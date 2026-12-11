import { createPrismaClient } from './db';
import type { CFEnv } from './types';
import type { FcmConfig } from './fcm';
import { logger } from './logger';
import { sendToMany } from './utils/notification';
import { eventTime, registrationTimingError } from './utils/eventTime';

type ReminderEvent = {
  id: string;
  EventName: string;
  endDate: string | null;
  applicationStatus: string | null;
  applicationStartDate: string | null;
  applicationEndDate: string | null;
};

/**
 * What to do with an event's waiting reminders right now:
 * - `send`: registration is open, tell everyone.
 * - `drop`: the event is over or cancelled, so registration will never open.
 * - `wait`: not open yet, or closed for now by the organiser (they may reopen).
 */
export function reminderAction(event: ReminderEvent, now = Date.now()): 'send' | 'drop' | 'wait' {
  if (event.applicationStatus === 'cancelled') return 'drop';
  const end = eventTime(event.endDate, 'end');
  if (end !== null && now >= end) return 'drop';
  const deadline = eventTime(event.applicationEndDate, 'end');
  if (deadline !== null && now >= deadline) return 'drop';
  return registrationTimingError(event, now) === null ? 'send' : 'wait';
}

/** True while an event takes "Notify me" sign-ups: its registration opens later. */
export function acceptsRegistrationReminders(event: ReminderEvent, now = Date.now()): boolean {
  if (reminderAction(event, now) !== 'wait') return false;
  const opens = eventTime(event.applicationStartDate, 'start');
  return opens !== null && now < opens;
}

/** Runs every five minutes. Tells people who tapped "Notify me" that registration opened. */
export async function sendRegistrationOpenReminders(env: CFEnv, now = Date.now()): Promise<void> {
  const prisma = createPrismaClient(env.HYPERDRIVE.connectionString);
  try {
    const waiting = await prisma.eventRegistrationReminder.groupBy({
      by: ['eventId'],
      where: { notifiedAt: null },
    });
    if (waiting.length === 0) return;
    const events: ReminderEvent[] = await prisma.event.findMany({
      where: { id: { in: waiting.map((row) => row.eventId) } },
      select: {
        id: true, EventName: true, endDate: true, applicationStatus: true,
        applicationStartDate: true, applicationEndDate: true,
      },
    });
    const fcm: FcmConfig = {
      projectId: env.FIREBASE_PROJECT_ID,
      clientEmail: env.FIREBASE_CLIENT_EMAIL,
      privateKey: env.FIREBASE_PRIVATE_KEY,
    };

    for (const event of events) {
      const action = reminderAction(event, now);
      if (action === 'wait') continue;
      try {
        // Claim the rows first so an overlapping run cannot notify twice.
        const stamp = new Date(now);
        const rows = await prisma.eventRegistrationReminder.findMany({
          where: { eventId: event.id, notifiedAt: null },
          select: { userId: true },
          take: 5000,
        });
        if (rows.length === 0) continue;
        const userIds = rows.map((row) => row.userId);
        const claimed = await prisma.eventRegistrationReminder.updateMany({
          where: { eventId: event.id, userId: { in: userIds }, notifiedAt: null },
          data: { notifiedAt: stamp },
        });
        if (action === 'drop' || claimed.count === 0) continue;
        const claimedIds = claimed.count === userIds.length
          ? userIds
          : (await prisma.eventRegistrationReminder.findMany({
              where: { eventId: event.id, userId: { in: userIds }, notifiedAt: stamp },
              select: { userId: true },
            })).map((row) => row.userId);
        await sendToMany(prisma, fcm, {
          userIds: claimedIds,
          type: 'event_registration_open',
          push: true,
          message: {
            title: 'Registration is open',
            body: `You can now register for ${event.EventName}.`,
            data: { eventId: event.id, route: `/events/${event.id}` },
          },
        });
        logger.info('Registration open reminders sent', { eventId: event.id, recipients: claimedIds.length });
      } catch (error: any) {
        logger.error('Registration open reminder failed', { error: error.message, eventId: event.id });
      }
    }
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}
