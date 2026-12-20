import { createEmailSender } from '../lib/email';
import { Hono } from 'hono';
import type { HonoEnv } from '../types';
import { authMiddleware } from '../middleware/auth';
import { rateLimiter } from '../middleware/ratelimit';
import { turnstileGuard } from '../turnstile';
import { generateRequestId, jsonError } from '../utils/response';
import { sendMail, escapeHtml, CONTACT_INBOX, DEFAULT_CONTACT_FROM } from '../mail';
import { logger } from '../logger';

const router = new Hono<HonoEnv>();
const FEEDBACK_INBOX = 'anirbanghosh060@gmail.com';

// ── POST /contact — public contact form ───────────────────────

router.post('/contact', rateLimiter(5), turnstileGuard, async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { name, email, subject, message } = body ?? {};
  if (!message || !subject) return jsonError(c, requestId, 'subject and message are required', 400);

  try {
    const sent = await sendMail(c.env, {
      to: CONTACT_INBOX,
      from: c.env.SENDGRID_CONTACT_FROM ?? DEFAULT_CONTACT_FROM,
      subject: String(subject),
      html: `
        <h1>Message received from ${escapeHtml(name)} (${escapeHtml(email)})</h1>
        <h3>Message : ${escapeHtml(message)}</h3>
      `,
    });
    if (!sent) return jsonError(c, requestId, 'some error occured', 400);
    return c.json({ msg: 'sent' }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] contact error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

// ── POST /feedback — signed-in user feedback ──────────────────

router.post('/feedback', authMiddleware, rateLimiter(5), async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { subject, category, description, improvements } = body ?? {};
  const prisma = c.get('prisma');

  try {
    const user = await prisma.user.findUnique({
      where: { id: c.get('userId') },
      select: { email: true, name: true },
    });
    if (!user) return jsonError(c, requestId, 'user not found', 404);

    const title = String(subject || 'Feedback').replace(/[\r\n]+/g, ' ').slice(0, 200);
    const html = `
        <h2>Feedback Received</h2>
        <h3>from ${escapeHtml(user.name)} (${escapeHtml(user.email)})</h3>
        <p><strong>Category:</strong> ${escapeHtml(category)}</p>
        <p><strong>Description:</strong><br>${escapeHtml(description)}</p>
        ${improvements ? `<p><strong>Suggested Improvements:</strong><br>${escapeHtml(improvements)}</p>` : ''}
      `;
    try {
      if (c.env.ZEPTOMAIL_TOKEN) {
        await createEmailSender(c.env)({
          to: FEEDBACK_INBOX,
          toName: 'ZynvoSocial Team',
          replyTo: user.email,
          subject: title,
          html,
          text: [
            `From: ${user.name || ''} (${user.email})`,
            `Category: ${category || 'Feedback'}`,
            description,
            improvements && `Suggested improvements: ${improvements}`,
          ].filter(Boolean).join('\n\n'),
        });
      } else {
        const sent = await sendMail(c.env, {
          to: FEEDBACK_INBOX,
          from: c.env.SENDGRID_CONTACT_FROM ?? DEFAULT_CONTACT_FROM,
          subject: title,
          html,
        });
        if (!sent) throw new Error('Feedback delivery failed');
      }
    } catch {
      logger.error(`[${requestId}] feedback delivery failed`, {
        provider: c.env.ZEPTOMAIL_TOKEN ? 'ZeptoMail' : 'SendGrid',
      });
      return jsonError(c, requestId, 'We could not send your request. Please try again later.', 503);
    }
    return c.json({ msg: 'sent' }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] feedback error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

export default router;
