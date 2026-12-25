import { createPrismaClient } from './db';
import { isFcmConfigured, sendToDeviceTokens } from './fcm';
import { lunchWindow } from './kolkata-areas';
import { kolkataTelegram } from './kolkata-curation';
import { kolkataBotToken, kolkataReviewChat } from './kolkata-bot';
import { readKccEvent } from './kolkata-source';
import { logger } from './logger';
import type { CFEnv } from './types';
import { KOLKATA_LUNCH_IDLE_KEY } from './cron-sleep';

export async function deliverKolkataLunchAlerts(env: CFEnv, now = new Date()) {
  const window = lunchWindow(now);
  const reviewChat = kolkataReviewChat(env);
  if (!window.open || !kolkataBotToken(env) || !reviewChat) return;
  const fcm = {
    projectId: env.FIREBASE_PROJECT_ID, clientEmail: env.FIREBASE_CLIENT_EMAIL, privateKey: env.FIREBASE_PRIVATE_KEY,
  };
  if (!isFcmConfigured(fcm)) return;
  // Once today's queue is empty, stop asking the database for the rest of the
  // window. Approving a pick in Telegram clears this (routes/kolkata.ts).
  const kv = env.ALERTS_KV ?? null;
  if (kv && (await kv.get(KOLKATA_LUNCH_IDLE_KEY).catch(() => null)) === window.day) return;
  const prisma = createPrismaClient(env.HYPERDRIVE.connectionString);
  async function tellReviewer(text: string) {
    await kolkataTelegram(env, 'sendMessage', { chat_id: reviewChat, text }).catch(() => undefined);
  }
  try {
    const pending = await prisma.curatedKolkataEvent.findMany({
      where: { notifyDay: window.day, alertArea: 'all', claimedAt: null, reviewedAt: { not: null } },
      take: 1,
    });
    if (pending.length === 0) {
      await kv?.put(KOLKATA_LUNCH_IDLE_KEY, window.day, { expirationTtl: 3600 }).catch(() => undefined);
      return;
    }
    for (const event of pending) {
      const claim = await prisma.curatedKolkataEvent.updateMany({
        where: { id: event.id, claimedAt: null },
        data: { claimedAt: now },
      });
      if (!claim.count) continue;
      try {
        const deadline = new Date(window.day + 'T14:00:00+05:30').getTime();
        const current = event.id.startsWith('spot-') ? event : await readKccEvent(event.sourceUrl);
        if (!current || current.endsAt <= now || current.fingerprint !== event.fingerprint ||
            current.dateLabel !== event.dateLabel || current.priceLabel !== event.priceLabel) {
          await tellReviewer('Skipped ' + event.title + ' because its source changed or expired before sending.');
          continue;
        }
        const remainingSeconds = Math.floor((deadline - Date.now()) / 1000);
        if (remainingSeconds < 1) continue;
        await prisma.curatedKolkataEvent.update({ where: { id: event.id }, data: { publishedAt: now } });
        // Direct device delivery includes existing installations, with no new
        // topic subscription or campus selection required.
        let afterId: string | undefined;
        for (;;) {
          const users: { id: string; name: string | null }[] = await prisma.user.findMany({
            where: {
              ...(afterId ? { id: { gt: afterId } } : {}),
              deviceTokens: { some: {} },
            },
            orderBy: { id: 'asc' }, take: 100,
            select: { id: true, name: true },
          });
          const devices = await prisma.deviceToken.findMany({
            where: { userId: { in: users.map(({ id }) => id) } }, select: { userId: true, token: true },
          });
          for (let i = 0; i < users.length; i += 10) {
            if (Date.now() >= deadline) break;
            const deliveries = await Promise.allSettled(users.slice(i, i + 10).map(async (user) => {
              const firstName = user.name?.trim().split(/\s+/)[0]?.slice(0, 30);
              const result = await sendToDeviceTokens(fcm, devices.filter(({ userId }) => userId === user.id).map(({ token }) => token), {
                title: event.title,
                body: [(firstName ? firstName + ', ' : '') + 'your Kolkata pick today', event.venue, event.dateLabel, event.priceLabel].filter(Boolean).join(' | ').slice(0, 250),
              }, {
                type: 'kolkata_event', externalUrl: event.sourceUrl, route: '/kolkata-events/' + event.id,
              }, { ttlSeconds: Math.max(0, Math.floor((deadline - Date.now()) / 1000)) });
              if (result.failureCount) logger.warn('Kolkata push failures', { userId: user.id, failed: result.failureCount });
              if (result.invalidTokens.length) await prisma.deviceToken.deleteMany({
                where: { userId: user.id, token: { in: result.invalidTokens } },
              });
            }));
            if (deliveries.some((result) => result.status === 'rejected')) {
              logger.error('Some Kolkata device deliveries could not be confirmed', { id: event.id });
              await tellReviewer('Some device deliveries failed for ' + event.title + '. Check worker logs.');
            }
          }
          if (users.length < 100 || Date.now() >= deadline) break;
          afterId = users[users.length - 1].id;
        }
      } catch {
        logger.error('Kolkata lunchtime push could not be confirmed', { id: event.id });
        await tellReviewer('Could not confirm delivery for ' + event.title + '.');
      }
    }
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}
