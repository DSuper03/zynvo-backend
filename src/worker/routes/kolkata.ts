import { Hono } from 'hono';
import { html } from 'hono/html';
import type { CFEnv, HonoEnv } from '../types';
import { authMiddleware } from '../middleware/auth';
import { isFcmConfigured } from '../fcm';
import { kolkataReviewButtons, kolkataTelegram } from '../kolkata-curation';
import { isKolkataArea, kolkataAreas, lunchWindow } from '../kolkata-areas';
import { readKccEvent } from '../kolkata-source';
import { isKolkataReviewer, kolkataBotToken, kolkataReviewChat, kolkataWebhookSecret } from '../kolkata-bot';
import { KOLKATA_LUNCH_IDLE_KEY } from '../cron-sleep';

const router = new Hono<HonoEnv>();
const eventFields = {
  id: true, title: true, venue: true, dateLabel: true, priceLabel: true, sourceUrl: true,
} as const;

const fcmConfig = (env: CFEnv) => ({
  projectId: env.FIREBASE_PROJECT_ID, clientEmail: env.FIREBASE_CLIENT_EMAIL, privateKey: env.FIREBASE_PRIVATE_KEY,
});

// Older app builds still request this collection.
router.get('/', (c) => c.json({ events: [] }));

// Compatibility for older builds. City alerts no longer have in-app preferences.
router.get('/alerts', authMiddleware, (c) => c.json({ enabled: true, area: null }));
router.put('/alerts', authMiddleware, (c) => c.json({ msg: 'Update Zynvo: campus alert preferences have been removed.' }, 410));

router.post('/telegram', async (c) => {
  const secret = await kolkataWebhookSecret(c.env);
  if (!secret || !kolkataBotToken(c.env) || c.req.header('X-Telegram-Bot-Api-Secret-Token') !== secret) {
    return c.notFound();
  }
  const update = await c.req.json().catch(() => null);
  const query = update?.callback_query;
  const reviewer = kolkataReviewChat(c.env);
  const message = update?.message;
  if (reviewer && isKolkataReviewer(c.env, message?.chat?.id, message?.from?.id) &&
      typeof message.text === 'string' && message.text.startsWith('/spot ')) {
    const [area, title, venue, tip, extra] = message.text.slice(6).split('|').map((part: string) => part.trim());
    if (!isKolkataArea(area) || !title || !venue || !tip || extra || title.length > 80 || venue.length > 120 || tip.length > 110) {
      await kolkataTelegram(c.env, 'sendMessage', {
        chat_id: reviewer, text: 'Use /spot area | title | address | useful tip. Areas: beliaghata, garia, sector-v.',
      });
      return c.json({ ok: true });
    }
    const id = 'spot-' + String(message.message_id);
    const prisma = c.get('prisma');
    const now = new Date();
    await prisma.curatedKolkataEvent.createMany({
      data: [{ id, fingerprint: id, title, venue, dateLabel: tip, startsAt: now,
        endsAt: new Date(now.getTime() + 7 * 86_400_000), alertArea: area,
        sourceUrl: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(title + ', ' + venue) }],
      skipDuplicates: true,
    });
    const listing = await prisma.curatedKolkataEvent.findUnique({ where: { id } });
    if (!listing?.reviewedAt && !listing?.reviewMessageId) {
      const result = await kolkataTelegram(c.env, 'sendMessage', {
        chat_id: reviewer, text: [kolkataAreas[area], title, venue, tip].join('\n'),
        reply_markup: kolkataReviewButtons(id, area),
      });
      await prisma.curatedKolkataEvent.update({ where: { id }, data: { reviewMessageId: result.message_id } });
    }
    return c.json({ ok: true });
  }
  if (!reviewer || !isKolkataReviewer(c.env, query?.message?.chat?.id, query?.from?.id) ||
      typeof query.id !== 'string' || typeof query.data !== 'string') return c.json({ ok: true });
  if (/^publish:kcc-\d+$/.test(query.data)) {
    await kolkataTelegram(c.env, 'answerCallbackQuery', {
      callback_query_id: query.id, text: 'Use Publish + Notify or Skip on this older review card.',
    }).catch(() => undefined);
    return c.json({ ok: true });
  }
  const input = /^(notify|skip):((?:kcc|spot)-\d+)(?::([a-z-]+))?$/.exec(query.data);
  if (!input) return c.json({ ok: true });
  const [, action, id, area] = input;
  const prisma = c.get('prisma');
  const answer = async (text: string) => {
    await kolkataTelegram(c.env, 'answerCallbackQuery', { callback_query_id: query.id, text }).catch(() => undefined);
    return c.json({ ok: true });
  };
  const event = await prisma.curatedKolkataEvent.findUnique({ where: { id } });
  if (!event || event.reviewedAt || event.reviewMessageId !== query.message.message_id) {
    return answer('This review is no longer pending.');
  }

  const now = new Date();
  const fcm = fcmConfig(c.env);
  if (action === 'notify' && !isFcmConfigured(fcm)) return answer('Push is unavailable. Try again later.');
  const window = lunchWindow(now);
  if (action === 'notify') {
    if (area !== 'all') {
      await kolkataTelegram(c.env, 'editMessageReplyMarkup', {
        chat_id: reviewer, message_id: query.message.message_id, reply_markup: kolkataReviewButtons(id),
      }).catch(() => undefined);
      return answer('Audience changed: approve again to notify all users.');
    }
    if (event.endsAt <= window.startsAt) return answer('This pick expires before the next lunchtime window.');
  }
  if (action === 'notify' && id.startsWith('kcc-')) {
    const current = await readKccEvent(event.sourceUrl).catch(() => null);
    if (!current || current.endsAt <= window.startsAt) return answer('Could not verify the listing for the next lunchtime window.');
    if (current.fingerprint !== event.fingerprint || current.dateLabel !== event.dateLabel || current.priceLabel !== event.priceLabel) {
      await prisma.curatedKolkataEvent.updateMany({
        where: { id, reviewedAt: null, reviewMessageId: event.reviewMessageId },
        data: { ...current, reviewMessageId: null },
      });
      return answer('The listing changed. A fresh review will be queued.');
    }
  }

  const notifyDay = action === 'notify' ? window.nextDay : null;
  try {
    const result = await prisma.curatedKolkataEvent.updateMany({
      where: { id, reviewedAt: null, reviewMessageId: event.reviewMessageId },
      data: { reviewedAt: now, notifyDay, alertArea: notifyDay ? area : null },
    });
    if (!result.count) return answer('Already reviewed.');
    if (notifyDay) await c.env.ALERTS_KV?.delete(KOLKATA_LUNCH_IDLE_KEY).catch(() => undefined);
  } catch (error) {
    if (notifyDay && typeof error === 'object' && error && 'code' in error && error.code === 'P2002') {
      return answer('An alert is already queued for all users on this date.');
    }
    throw error;
  }

  return answer(notifyDay ? 'Queued for 1–2 pm IST on ' + notifyDay + '.' : 'Skipped.');
});

router.get('/:id', async (c) => {
  const event = await c.get('prisma').curatedKolkataEvent.findFirst({
    where: { id: c.req.param('id'), publishedAt: { not: null } },
    select: eventFields,
  });
  if (!event) return c.notFound();
  if (c.req.query('view') !== 'web') return c.json({ event });
  return c.html(html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${event.title} | Zynvo</title>
        <style>
          body { margin: 3rem auto; padding: 0 1.25rem; max-width: 36rem; background: #111; color: #eee; font: 1.1rem/1.6 system-ui; }
          a { display: inline-block; color: #ffd700; margin: 0 .75rem .5rem 0; }
        </style>
      </head>
      <body><main>
        <h1>${event.title}</h1>
        <p>${event.dateLabel}</p>
        <p>${event.venue}</p>
        <p>${event.priceLabel ?? 'See the organizer for pricing'}</p>
        <p>
          <a href="${event.sourceUrl}">Organizer details</a>
          <a href="zynvo://kolkata-events/${event.id}">Open in Zynvo</a>
          <a href="https://play.google.com/store/apps/details?id=com.zynvosocial.app">Get Zynvo</a>
        </p>
      </main></body>
    </html>`);
});

export default router;
