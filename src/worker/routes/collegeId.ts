/**
 * POST /api/v1/user/verifyCollegeId — change college by showing a student ID.
 * multipart/form-data: collegeName, image (JPEG or PNG, up to 2 MB).
 *
 * Limits: signed in, 5 requests a minute, 3 checked cards a day and 10 a month
 * per user, one at a time, and a site-wide daily cap on AI calls.
 */
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { HonoEnv } from '../types';
import { authMiddleware } from '../middleware/auth';
import { rateLimiter } from '../middleware/ratelimit';
import { logger } from '../logger';
import { generateRequestId, jsonError } from '../utils/response';
import { cleanCollegeName, isPlaceholderCollege } from '../utils/college';
import {
  MAX_IMAGE_BYTES, collegeIdConfigured, imageTooLarge, inspectImage, judgeIdCard, readIdCard,
  type Rejection,
} from '../lib/collegeId';

export const DAILY_CHECKS = 3;
export const MONTHLY_CHECKS = 10;
/** Every attempt counts here, including ones the AI service failed. */
export const DAILY_ATTEMPTS = 10;
/** About 52 neurons a card, so this stays within half the free 10,000 a day; moderation shares it. */
export const SITE_DAILY_CHECKS = 100;
const BUSY_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const REASONS: Record<Rejection, string> = {
  not_id_card: 'That does not look like a student ID card.',
  unreadable: 'We could not read the card. Retake the photo in good light with the whole card in frame.',
  college_mismatch: 'The college on the card does not match the one you picked.',
  name_mismatch: 'The name on the card does not match your profile name.',
  expired: 'This ID card has expired.',
};

const router = new Hono<HonoEnv>();

const TOO_BIG = 'The photo is too large. Upload an image under 2 MB.';

router.post(
  '/verifyCollegeId',
  rateLimiter(5),
  authMiddleware,
  bodyLimit({
    // Room for the form fields and multipart boundaries around the image.
    maxSize: MAX_IMAGE_BYTES + 16 * 1024,
    onError: (c) => c.json({ msg: TOO_BIG }, 413),
  }),
  async (c) => {
    const requestId = generateRequestId();
    const userId = c.get('userId');
    if (!collegeIdConfigured(c.env)) return jsonError(c, requestId, 'ID verification is not available right now.', 503);

    let form: Record<string, unknown>;
    try {
      form = await c.req.parseBody();
    } catch (err: any) {
      // Without a Content-Length header the size limit fails while the body is read.
      if (err?.name === 'BodyLimitError') return jsonError(c, requestId, TOO_BIG, 413);
      return jsonError(c, requestId, 'Send the college name and a photo of your ID card.', 400);
    }

    const collegeName = cleanCollegeName(typeof form.collegeName === 'string' ? form.collegeName : '');
    if (collegeName.length < 2 || collegeName.length > 200 || isPlaceholderCollege(collegeName)) {
      return jsonError(c, requestId, 'Pick the college you want to change to.', 400);
    }
    const file = form.image;
    if (!(file instanceof Blob)) return jsonError(c, requestId, 'Attach a photo of your ID card.', 400);
    if (file.size > MAX_IMAGE_BYTES) return jsonError(c, requestId, TOO_BIG, 413);

    const image = new Uint8Array(await file.arrayBuffer());
    const info = inspectImage(image);
    if (!info) return jsonError(c, requestId, 'Only JPEG or PNG photos are accepted.', 415);
    if (imageTooLarge(info)) return jsonError(c, requestId, TOO_BIG, 413);

    const prisma = c.get('prisma');
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
    if (!user?.name || user.name === 'New User') {
      return jsonError(c, requestId, 'Add your full name to your profile first, as printed on your ID card.', 400);
    }

    // Reserve before counting, so parallel uploads cannot slip past a limit:
    // whichever request inserts last sees all the others.
    const now = Date.now();
    const check = await prisma.collegeIdCheck.create({
      data: { userId, collegeName, status: 'pending' },
      select: { id: true },
    });
    const since = (ms: number) => ({ gt: new Date(now - ms) });
    const counted = { in: ['pending', 'approved', 'rejected'] };
    const [day, month, attempts, busy, site] = await Promise.all([
      prisma.collegeIdCheck.count({ where: { userId, status: counted, createdAt: since(DAY_MS) } }),
      prisma.collegeIdCheck.count({ where: { userId, status: counted, createdAt: since(30 * DAY_MS) } }),
      prisma.collegeIdCheck.count({ where: { userId, createdAt: since(DAY_MS) } }),
      prisma.collegeIdCheck.count({ where: { userId, status: 'pending', createdAt: since(BUSY_MS) } }),
      prisma.collegeIdCheck.count({ where: { createdAt: since(DAY_MS) } }),
    ]);

    const refuse = async (msg: string) => {
      await prisma.collegeIdCheck.delete({ where: { id: check.id } });
      // 429, not 503: the website replaces 5xx messages with a generic one.
      return jsonError(c, requestId, msg, 429);
    };
    if (busy > 1) return refuse('Your last card is still being checked. Wait a moment.');
    if (day > DAILY_CHECKS || attempts > DAILY_ATTEMPTS) return refuse('You have used all your tries for today. Try again tomorrow.');
    if (month > MONTHLY_CHECKS) return refuse('You have used all your tries for this month.');
    if (site > SITE_DAILY_CHECKS) {
      logger.warn(`[${requestId}] college ID daily cap reached`, { cap: SITE_DAILY_CHECKS, notify: true });
      return refuse('ID verification is busy today. Please try again tomorrow.');
    }

    const finish = (status: 'approved' | 'rejected' | 'error') =>
      prisma.collegeIdCheck.update({ where: { id: check.id }, data: { status }, select: { id: true } });

    let rejection: Rejection | null;
    try {
      const card = await readIdCard(c.env, image, info.type);
      rejection = judgeIdCard(card, { collegeName, studentName: user.name });
    } catch (err: any) {
      // Never log the request body: it holds the card.
      logger.error(`[${requestId}] college ID check failed`, { error: err.message });
      await finish('error');
      return jsonError(c, requestId, 'We could not check your card right now. Please try again.', 503);
    }

    const triesLeft = Math.max(0, DAILY_CHECKS - day);
    if (rejection) {
      await finish('rejected');
      return c.json({ msg: REASONS[rejection], code: rejection, triesLeft, requestId }, 422);
    }

    const updated = await prisma.user.update({
      where: { id: userId }, data: { collegeName }, select: { id: true, collegeName: true },
    });
    await finish('approved');
    return c.json({ msg: 'College verified and updated', user: updated }, 200);
  },
);

export default router;
