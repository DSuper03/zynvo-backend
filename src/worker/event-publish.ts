import { invalidateDirectory } from './event-directory';
import { createPrismaClient } from './db';
import type { CFEnv } from './types';
import type { FcmConfig } from './fcm';
import { logger } from './logger';
import { nextHourStart, wakeEventJobs } from './cron-sleep';
import { eventTime } from './utils/eventTime';
import { notifyCoreTeamOfEvent, notifyUsersOfPublicEvent } from './utils/event-notifications';

const MAX_SCHEDULE_MS = 180 * 86_400_000;

/** Prisma filter for events everyone can see: published and not scheduled. */
export const publishedWhere = (now = new Date()) => ({
  AND: [
    { applicationStatus: { not: 'draft' } },
    { OR: [{ publishAt: null }, { publishAt: { lte: now } }] },
  ],
});

/** True while the event is waiting to go live. */
export function isScheduled(event: { publishAt?: Date | string | null }, now = Date.now()): boolean {
  if (!event.publishAt) return false;
  const at = new Date(event.publishAt).getTime();
  return Number.isFinite(at) && at > now;
}

/**
 * Reads the requested go-live time. Empty means "publish now". A time must be
 * in the future, within 180 days, and not after the event starts.
 */
export function parsePublishAt(
  value: unknown,
  eventStart: string | null | undefined,
  now = Date.now(),
): { ok: true; value: Date | null } | { ok: false; msg: string } {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, msg: 'Choose a valid publish time' };
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return { ok: false, msg: 'Choose a valid publish time' };
  if (at <= now + 60_000) return { ok: false, msg: 'Publish time must be at least a minute from now' };
  if (at > now + MAX_SCHEDULE_MS) return { ok: false, msg: 'Publish time must be within 180 days' };
  const start = eventTime(eventStart, 'start');
  if (start !== null && at > start) return { ok: false, msg: 'Publish the event before it starts' };
  return { ok: true, value: new Date(at) };
}

type AnnounceEvent = { id: string; EventName: string; clubId: string; clubName: string; coreTeamOnly: boolean; createdById: string | null };

/** The alerts a new event sends, used at creation or when a scheduled event goes live. */
export async function announceNewEvent(prisma: any, fcm: FcmConfig, event: AnnounceEvent): Promise<void> {
  if (event.coreTeamOnly) {
    await notifyCoreTeamOfEvent(prisma, fcm, { id: event.id, name: event.EventName, clubId: event.clubId, creatorId: event.createdById ?? '' });
  } else {
    await notifyUsersOfPublicEvent(prisma, fcm, { id: event.id, name: event.EventName, clubName: event.clubName, clubId: event.clubId });
  }
}

export const announceSelect = {
  id: true, EventName: true, clubId: true, clubName: true, coreTeamOnly: true, createdById: true, applicationStatus: true,
} as const;

/**
 * Makes a scheduled event live now. Clearing publishAt is the claim, so the
 * cron and a "Publish now" tap cannot both announce it. Returns false when it
 * was already live.
 */
export async function publishEvent(prisma: any, fcm: FcmConfig, eventId: string): Promise<boolean> {
  const claimed = await prisma.event.updateMany({ where: { id: eventId, publishAt: { not: null } }, data: { publishAt: null } });
  if (claimed.count === 0) return false;
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: announceSelect });
  if (event && event.applicationStatus !== 'cancelled') {
    try {
      await announceNewEvent(prisma, fcm, event);
    } catch (error: any) {
      logger.error('Scheduled event announcement failed', { eventId, error: String(error?.message ?? error) });
    }
  }
  return true;
}

// The every-minute check skips the database until the next scheduled go-live
// time, which it keeps in KV. Anything that sets publishAt calls
// wakeScheduledPublishing() so the next run looks again. The wait is capped,
// at the next top of the hour, so a lost wake-up (KV is eventually consistent)
// delays a publish by at most an hour.
export const NEXT_PUBLISH_KEY = 'event-publish:next-at';
const PUBLISH_IDLE_MAX_MS = 60 * 60_000;

export async function wakeScheduledPublishing(kv: KVNamespace | null | undefined): Promise<void> {
  await kv?.delete(NEXT_PUBLISH_KEY).catch(() => undefined);
}

/** Runs every minute: publishes scheduled events whose time has come. */
export async function publishScheduledEvents(env: CFEnv, now = new Date()): Promise<void> {
  const kv = env.ALERTS_KV ?? null;
  const waitUntil = Number(await kv?.get(NEXT_PUBLISH_KEY).catch(() => null));
  if (waitUntil > now.getTime()) return;
  const prisma = createPrismaClient(env.HYPERDRIVE.connectionString);
  try {
    await publishDueEvents(prisma, kv, {
      projectId: env.FIREBASE_PROJECT_ID,
      clientEmail: env.FIREBASE_CLIENT_EMAIL,
      privateKey: env.FIREBASE_PRIVATE_KEY,
    }, now);
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

export async function publishDueEvents(prisma: any, kv: KVNamespace | null, fcm: FcmConfig, now = new Date()): Promise<void> {
  // One query finds both the due events and the next one coming up.
  const scheduled: { id: string; publishAt: Date }[] = await prisma.event.findMany({
    where: { publishAt: { not: null } },
    select: { id: true, publishAt: true },
    orderBy: { publishAt: 'asc' },
    take: 26,
  });
  const due = scheduled.filter((event) => new Date(event.publishAt) <= now).slice(0, 25);
  if (due.length === 0) {
    const next = scheduled[0] ? new Date(scheduled[0].publishAt).getTime() : Infinity;
    // Never past the next top of the hour, when the hourly cron wakes the
    // database anyway, so an idle database is not woken a second time.
    const until = Math.min(next, nextHourStart(now.getTime()));
    await kv?.put(NEXT_PUBLISH_KEY, String(until), { expirationTtl: Math.ceil(PUBLISH_IDLE_MAX_MS / 1000) + 60 })
      .catch(() => undefined);
    return;
  }
  await invalidateDirectory(kv);
  // Newly live events can owe "livestream scheduled" mail to their attendees.
  await wakeEventJobs(kv);
  for (const { id } of due) {
    try {
      if (await publishEvent(prisma, fcm, id)) logger.info('Scheduled event published', { eventId: id });
    } catch (error: any) {
      logger.error('Scheduled event publish failed', { eventId: id, error: String(error?.message ?? error) });
    }
  }
}
