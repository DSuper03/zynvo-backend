import { createPrismaClient } from './db';
import type { CFEnv } from './types';
import { listKccEvents, readKccEvent } from './kolkata-source';
import { logger } from './logger';
import type { KolkataArea } from './kolkata-areas';
import { ensureKolkataWebhook, kolkataBotToken, kolkataReviewChat } from './kolkata-bot';

export const KOLKATA_TOPIC = 'kolkata_events';

export function kolkataReviewButtons(id: string, area?: KolkataArea) {
  return { inline_keyboard: [
    [{ text: 'Approve for all users', callback_data: 'notify:' + id + ':all' }],
    [{ text: 'Skip', callback_data: 'skip:' + id }],
  ] };
}

export async function kolkataTelegram(env: CFEnv, method: string, payload: object) {
  const response = await fetch('https://api.telegram.org/bot' + kolkataBotToken(env) + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(7_000),
  }).catch(() => null);
  if (!response?.ok) throw new Error('Telegram request failed: ' + (response?.status ?? 'network error'));
  const result = await response.json<{ ok: boolean; result: { message_id: number } }>();
  if (!result.ok) throw new Error('Telegram rejected the request');
  return result.result;
}

export async function scanKolkataEvents(env: CFEnv) {
  const reviewChat = kolkataReviewChat(env);
  if (!kolkataBotToken(env) || !reviewChat) {
    logger.warn('Kolkata review bot is not configured; no listings sent');
    return;
  }
  // Without the webhook the review buttons do nothing, so fix it before sending.
  await ensureKolkataWebhook(env).catch(() => logger.warn('Kolkata review webhook could not be set'));
  const prisma = createPrismaClient(env.HYPERDRIVE.connectionString);
  try {
    // Re-review manually supplied spots as well as scraped listings after an
    // audience change. A spot's old area approval must not become a broadcast.
    const spots = await prisma.curatedKolkataEvent.findMany({
      where: { id: { startsWith: 'spot-' }, reviewedAt: null, reviewMessageId: null, endsAt: { gt: new Date() } },
      take: 3,
    });
    for (const spot of spots) {
      const result = await kolkataTelegram(env, 'sendMessage', {
        chat_id: reviewChat,
        text: [spot.title, spot.venue, spot.dateLabel, 'Audience: all users'].join('\n'),
        reply_markup: kolkataReviewButtons(spot.id),
      });
      await prisma.curatedKolkataEvent.update({ where: { id: spot.id }, data: { reviewMessageId: result.message_id } });
    }
    const listings = (await listKccEvents()).map((url) => ({
      url, id: 'kcc-' + new URL(url).pathname.split('/')[2],
    }));
    if (!listings.length) return;
    const existing = await prisma.curatedKolkataEvent.findMany({
      where: { id: { in: listings.map(({ id }) => id) } },
      select: { id: true, reviewedAt: true, reviewMessageId: true },
    });
    const known = new Map(existing.map((event) => [event.id, event]));
    let queued = 0;
    for (const { url, id } of listings) {
      if (queued >= 3) break;
      try {
        const previous = known.get(id);
        if (previous?.reviewMessageId || previous?.reviewedAt) continue;
        const event = await readKccEvent(url);
        if (!event || event.endsAt.getTime() <= Date.now()) continue;
        if (previous) {
          const refreshed = await prisma.curatedKolkataEvent.updateMany({
            where: { id, reviewedAt: null, reviewMessageId: null },
            data: event,
          });
          if (!refreshed.count) continue;
        } else {
          const inserted = await prisma.curatedKolkataEvent.createMany({ data: [event], skipDuplicates: true });
          if (!inserted.count) continue;
        }
        const result = await kolkataTelegram(env, 'sendMessage', {
          chat_id: reviewChat,
          text: [event.title, event.dateLabel, event.venue, event.priceLabel ?? 'Price: see organizer', event.sourceUrl].join('\n'),
          link_preview_options: { is_disabled: true },
          reply_markup: kolkataReviewButtons(event.id),
        });
        await prisma.curatedKolkataEvent.update({ where: { id: event.id }, data: { reviewMessageId: result.message_id } });
        queued++;
      } catch {
        logger.warn('Kolkata listing could not be queued', { url });
      }
    }
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}
