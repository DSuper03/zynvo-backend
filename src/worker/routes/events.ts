import { directoryPage } from '../event-directory';
import type { Prisma } from '@prisma/client';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppPrismaClient } from '../db';
import type { HonoEnv } from '../types';
import { authMiddleware, clubHeadAuthMiddleware, adminCoreAuthMiddleware, specificClubHeadAuthMiddleware, optionalUserId } from '../middleware/auth';
import { clubTeamSelect, headEmails, isClubManager, managedByWhere, managerEmails } from '../utils/clubAuth';
import { generateRequestId, jsonError } from '../utils/response';
import { withRetry } from '../utils/retry';
import { countTags, normalizeTag, parseTags } from '../eventTags';
import { moderateLobbyMessage } from '../lobby-moderation';
import { logger } from '../logger';
import { rateLimiter } from '../middleware/ratelimit';
import { collegeKey, sameCollege, isPlaceholderCollege } from '../utils/college';
import { createNotification, sendToMany } from '../utils/notification';
import { notifyCheckedIn, notifyEventAnnouncement, notifyEventCancelled, notifyEventChanges, notifyFollowersOfRegistration } from '../utils/event-notifications';
import type { FcmConfig } from '../fcm';
import { eventTime, isCalendarDate, registrationTimingError, validateEventDates } from '../utils/eventTime';
import { acceptsRegistrationReminders } from '../registration-reminders';
import { announceNewEvent, announceSelect, isScheduled, parsePublishAt, publishEvent, publishedWhere, wakeScheduledPublishing } from '../event-publish';
import { createEmailSender } from '../lib/email';
import { unsubscribeUrl } from '../lib/unsubscribe';
import { eventRegistrationEmail } from '../emails/eventRegistration';
import { inRankOrder, relatedEventIds } from '../search';
import { emptyReferralCounts, publicReferralLeaderboard, recordEventReferral, referralCounts, referralLeaderboard } from '../event-referrals';

const router = new Hono<HonoEnv>();

const getFcmCfg = (c: any): FcmConfig => ({
  projectId: c.env.FIREBASE_PROJECT_ID,
  clientEmail: c.env.FIREBASE_CLIENT_EMAIL,
  privateKey: c.env.FIREBASE_PRIVATE_KEY,
});

/**
 * Tells an event's organisers (club founder + core members, and the event
 * creator) about a new registration. Organizers can control these alerts
 * separately through the organizer registration notification channel.
 */
async function notifyOrganisersOfRegistration(
  prisma: any,
  fcmCfg: FcmConfig,
  input: { eventId: string; attendeeId: string; needsApproval: boolean; paymentToReview: boolean; autoApproved?: boolean },
): Promise<void> {
  try {
    const event = await prisma.event.findUnique({
      where: { id: input.eventId },
      select: { EventName: true, clubId: true, createdById: true, coHosts: { select: { userId: true } } },
    });
    if (!event) return;
    const [club, attendee] = await Promise.all([
      event.clubId
        ? prisma.clubs.findUnique({
            where: { id: event.clubId },
            select: clubTeamSelect,
          })
        : null,
      prisma.user.findUnique({ where: { id: input.attendeeId }, select: { name: true } }),
    ]);
    const emails = managerEmails(club);
    const managers = emails.length
      ? await prisma.user.findMany({
          where: { OR: emails.map((e) => ({ email: { equals: e, mode: 'insensitive' as const } })) },
          select: { id: true },
        })
      : [];
    const ids = new Set<string>(managers.map((m: any) => m.id));
    if (event.createdById) ids.add(event.createdById);
    for (const coHost of event.coHosts ?? []) ids.add(coHost.userId);
    ids.delete(input.attendeeId); // an organiser registering for their own event
    if (ids.size === 0) return;

    const who = attendee?.name || 'Someone';
    const action = input.needsApproval ? ' and is waiting for approval' : input.paymentToReview ? ' and sent a payment screenshot' : '';
    await sendToMany(prisma, fcmCfg, {
      userIds: [...ids],
      type: 'event_registration',
      message: {
        title: input.autoApproved ? 'Registration automatically approved' : input.needsApproval || input.paymentToReview ? `Action needed: ${event.EventName}` : `New registration: ${event.EventName}`,
        body: input.autoApproved ? `${who} was automatically approved by the same-college rule.` : `${who} registered${action}.`,
        // `route` is the app/inbox navigation contract (resolveNotificationRoute).
        data: { eventId: input.eventId, route: `/events/${input.eventId}?tab=manage` },
      },
      push: true,
    });
  } catch (err: any) {
    logger.error('notifyOrganisersOfRegistration failed', { error: err.message, eventId: input.eventId });
  }
}

export const templateDetailsSchema = z.record(
  z.string().regex(/^[A-Z][A-Za-z &/-]{0,49}$/),
  z.string().trim().max(300)
).refine(details => Object.keys(details).length <= 8);

const EventSchema = z.object({
  templateDetails: templateDetailsSchema.optional(),
  eventName: z.string(), description: z.string().optional(), whatsappLink: z.string().optional(),
  form: z.string().optional(), link1: z.string().optional(), link2: z.string().optional(),
  link3: z.string().optional(), fees: z.string().optional(), paymentAmount: z.union([z.string(), z.number()]).optional(),
  image: z.string().optional(), contactPhone: z.string().optional(),
  isPaid: z.boolean().optional(), isPaidEvent: z.boolean().optional(),
  qrCodeUrl: z.string().optional(), paymentQRCode: z.string().optional(),
  tagline: z.string().optional(), applicationStartDate: z.string().optional(),
  applicationEndDate: z.string().optional(),
  publishAt: z.string().nullable().optional(),
  draft: z.boolean().optional(),
  maxParticipants: z.union([z.number(), z.string()]).optional().nullable(),
  chatEnabled: z.boolean().optional(),
  coreTeamOnly: z.boolean().optional(),
  tags: z.union([z.array(z.string()), z.string()]).optional(),
  customQuestions: z.array(z.object({
    label: z.string().trim().min(1),
    type: z.enum(['text', 'url', 'select']),
    options: z.array(z.string()).optional(),
    required: z.boolean().optional(),
  }).refine((q) => q.type !== 'select' || q.options?.some((option) => option.trim()), {
    message: 'Dropdown questions need an option',
  })).max(10).optional(),
});

export const eventSelectBase = {
  id: true, EventName: true, description: true, tagline: true, EventMode: true,
  EventType: true, EventUrl: true, Venue: true, TeamSize: true, clubName: true,
  clubId: true, prizes: true, startDate: true, endDate: true, applicationStatus: true,
  applicationStartDate: true, applicationEndDate: true, university: true,
  collegeStudentsOnly: true, contactEmail: true, contactPhone: true,
  participationFee: true, posterUrl: true, createdAt: true,
  link1: true, link2: true, link3: true, whatsappLink: true,
  isPaid: true, qrCodeUrl: true, Fees: true, maxParticipants: true, acceptanceBased: true, autoApproveSameCollege: true, coreTeamOnly: true, desiredSponsors: true, tags: true, publishAt: true,
  _count: { select: { attendees: { where: { approvalStatus: { in: ['approved', 'pending'] } } } } },
  customQuestions: { orderBy: { sortOrder: 'asc' as const } },
} satisfies Prisma.eventSelect;

// ── GET /all ──────────────────────────────────────────────────

router.get('/all', async (c) => {
  const requestId = generateRequestId();
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1') || 1);
  const limit = 10;
  const skip = (page - 1) * limit;
  const prisma = c.get('prisma');
  try {
    const visible = publishedWhere();
    if (c.req.query('view') === 'directory') {
      if (!Number.isSafeInteger(page) || page > 100) return c.json({ msg: 'Invalid page' }, 400);
      return c.json(await directoryPage(prisma, c.env.ALERTS_KV, visible, page));
    }
    // Mobile lists use the same ordering and pagination but never render attendee names or questions.
    const cards = c.req.query('view') === 'cards';
    const cardSelect = {
      id: true, EventName: true, description: true, tagline: true, EventMode: true,
      EventType: true, Venue: true, TeamSize: true, clubName: true, clubId: true,
      prizes: true, startDate: true, endDate: true, applicationStatus: true,
      applicationStartDate: true, applicationEndDate: true, university: true,
      collegeStudentsOnly: true, participationFee: true, posterUrl: true, createdAt: true,
      isPaid: true, Fees: true, maxParticipants: true, acceptanceBased: true,
      coreTeamOnly: true, tags: true, publishAt: true,
    } satisfies Prisma.eventSelect;
    const userId = await optionalUserId(c);
    const user = userId ? await prisma.user.findUnique({ where: { id: userId }, select: { collegeName: true } }) : null;
    if (user && !isPlaceholderCollege(user.collegeName)) {
      // Match the free-text spellings used by signup and event creation before
      // paginating, so a college event on a later page is still promoted.
      const colleges = await prisma.event.findMany({
        where: visible, distinct: ['university' as const], select: { university: true },
      });
      const matchingNames = colleges.map((event) => event.university).filter((name) => sameCollege(name, user.collegeName));
      if (matchingNames.length) {
        const ownCollege = { AND: [visible, { university: { in: matchingNames } }] };
        const otherColleges = { AND: [visible, { university: { notIn: matchingNames } }] };
        const [ownCount, totalData] = await Promise.all([
          prisma.event.count({ where: ownCollege }),
          prisma.event.count({ where: visible }),
        ]);
        const ownTake = Math.max(0, Math.min(limit, ownCount - skip));
        const otherSkip = Math.max(0, skip - ownCount);
        const [own, other] = await Promise.all([
          ownTake ? prisma.event.findMany({ where: ownCollege, take: ownTake, skip, orderBy: { createdAt: 'desc' }, select: cards ? cardSelect : { ...eventSelectBase, attendees: { where: { approvalStatus: 'approved' }, select: { user: { select: { name: true } } } } } }) : Promise.resolve([]),
          ownTake < limit ? prisma.event.findMany({ where: otherColleges, take: limit - ownTake, skip: otherSkip, orderBy: { createdAt: 'desc' }, select: cards ? cardSelect : { ...eventSelectBase, attendees: { select: { user: { select: { name: true } } } } } }) : Promise.resolve([]),
        ]);
        const response = [...own, ...other];
        return c.json({ msg: response.length ? 'found' : 'No events found', response, totalPages: Math.ceil(totalData / limit) }, 200);
      }
    }
    const [response, totalData] = await Promise.all([
      prisma.event.findMany({
        where: visible, take: limit, skip, orderBy: { createdAt: 'desc' as const },
        select: cards ? cardSelect : { ...eventSelectBase, attendees: { select: { user: { select: { name: true } } } } },
      }),
      prisma.event.count({ where: visible }),
    ]);
    // An empty page is a normal answer (no events yet / past the last page), not a 404.
    return c.json({ msg: response.length ? 'found' : 'No events found', response, totalPages: Math.ceil(totalData / limit) }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /event/:id ────────────────────────────────────────────

const streamSchema = z.object({
  title: z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/),
  videoId: z.string().regex(/^[a-zA-Z0-9_-]{11}$/),
  startsAt: z.string().datetime().transform(value => new Date(value)),
  restricted: z.boolean(), notify: z.boolean(), reminderMinutes: z.union([z.literal(0), z.literal(60), z.literal(120)]).default(60),
});

router.get('/event/:id/livestream', async c => {
  c.header('Cache-Control', 'private, no-store');
  const eventId = c.req.param('id');
  const db = c.get('prisma');
  if (!(await canViewEventDetails(c, eventId))) return c.json({stream:null},404);
  const stream = await db.eventLivestream.findUnique({
    where: {eventId_slot:{eventId,slot:'main'}},
    include:{event:{select:{createdById:true,applicationStatus:true}}},
  });
  if (!stream || stream.cancelled || stream.event.applicationStatus === 'cancelled') return c.json({stream:null});
  const uid = await optionalUserId(c);
  const manager = uid && (stream.event.createdById === uid || (await managesEventClub(db,eventId,uid)).allowed);
  const allowed = manager || !stream.restricted || (uid && await db.userEvents.findFirst({
    where:{userId:uid,eventId,approvalStatus:'approved',paymentStatus:'CONFIRMED'},select:{userId:true}
  }));
  const {title,startsAt,restricted,videoId,notify,reminderMinutes} = stream;
  return c.json({stream:{title,startsAt,restricted,videoId:manager || (allowed && startsAt.getTime() <= Date.now()) ? videoId : null, locked:!allowed,
    ...(manager ? {notify,reminderMinutes} : {})}});
});

router.get('/event/:id', async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  try {
    const response = await prisma.event.findUnique({ where: { id: eventId }, select: { ...eventSelectBase, templateDetails: true, chatEnabled: true, createdById: true } });
    if (!response) return jsonError(c, requestId, 'no such event', 404);
    if (response.applicationStatus === 'draft' || isScheduled(response)) {
      // Only the people running a draft or scheduled event can see it before it goes live.
      const userId = await optionalUserId(c);
      const organiser = userId && (response.createdById === userId || (await managesEventClub(prisma, eventId, userId)).allowed);
      // The flags let the website show an access gate instead of a hard 404.
      if (!organiser) return c.json({ msg: 'This event is not live yet', scheduled: isScheduled(response), draft: response.applicationStatus === 'draft' }, 404);
    }
    const { createdById: _creator, ...event } = response;
    return c.json({ msg: 'event found', response: event }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal Server error', 500, err);
  }
});

// ── "Notify me" when registration opens ─────────────────────

const reminderEventSelect = {
  id: true, EventName: true, endDate: true, applicationStatus: true,
  applicationStartDate: true, applicationEndDate: true, publishAt: true,
} as const;

router.get('/event/:id/reminder', async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  try {
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: reminderEventSelect });
    if (!event) return jsonError(c, requestId, 'no such event', 404);
    const userId = await optionalUserId(c);
    const [count, mine] = await Promise.all([
      prisma.eventRegistrationReminder.count({ where: { eventId } }),
      userId
        ? prisma.eventRegistrationReminder.findUnique({ where: { userId_eventId: { userId, eventId } }, select: { userId: true } })
        : null,
    ]);
    return c.json({ available: acceptsRegistrationReminders(event), subscribed: Boolean(mine), count }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal Server error', 500, err);
  }
});

router.post('/event/:id/reminder', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('id');
  const userId = c.get('userId');
  const prisma = c.get('prisma');
  try {
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: reminderEventSelect });
    if (!event || isScheduled(event)) return jsonError(c, requestId, 'no such event', 404);
    if (!acceptsRegistrationReminders(event)) {
      return jsonError(c, requestId, 'Registration is not opening later for this event', 400);
    }
    await prisma.eventRegistrationReminder.upsert({
      where: { userId_eventId: { userId, eventId } },
      create: { userId, eventId },
      update: { notifiedAt: null },
    });
    const count = await prisma.eventRegistrationReminder.count({ where: { eventId } });
    return c.json({ subscribed: true, count }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal Server error', 500, err);
  }
});

router.delete('/event/:id/reminder', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('id');
  const userId = c.get('userId');
  const prisma = c.get('prisma');
  try {
    await prisma.eventRegistrationReminder.deleteMany({ where: { userId, eventId } });
    const count = await prisma.eventRegistrationReminder.count({ where: { eventId } });
    return c.json({ subscribed: false, count }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal Server error', 500, err);
  }
});

// ── POST /event ───────────────────────────────────────────────

router.post('/event', authMiddleware, clubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON payload', 400); }

  const stream = streamSchema.nullish().safeParse(body?.livestream);
  if (!stream.success) return jsonError(c, requestId, 'Invalid livestream', 400);
  const parsedData = EventSchema.safeParse(body);
  if (!parsedData.success) return jsonError(c, requestId, 'incorrect format', 400);

  const userId = c.get('userId');
  const clubId = c.get('clubId')!;
  const clubName = c.get('clubName')!;
  const clubCollege = c.get('clubCollege')!;

  const rawCapacity = parsedData.data.maxParticipants;
  const capacity = rawCapacity == null || rawCapacity === '' ? null : Number(rawCapacity);
  if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1)) {
    return jsonError(c, requestId, 'Max participants must be a positive whole number', 400);
  }

  const tagResult = parseTags(parsedData.data.tags);
  if (!tagResult.ok) return jsonError(c, requestId, tagResult.msg, 400);

  const schedule = parsePublishAt(parsedData.data.publishAt, body.eventStartDate);
  if (!schedule.ok) return jsonError(c, requestId, schedule.msg, 400);
  if (parsedData.data.draft && schedule.value) {
    return jsonError(c, requestId, 'A draft cannot also have a publish time', 400);
  }

  const prisma = c.get('prisma');
  try {
    const response = await prisma.event.create({
      data: {
        EventName: parsedData.data.eventName, description: parsedData.data.description || '',
        tagline: parsedData.data.tagline || '', EventMode: body.eventMode, EventType: body.eventType,
        templateDetails: parsedData.data.templateDetails,
        EventUrl: body.eventWebsite || '', Venue: body.venue,
        TeamSize: parseInt(String(body.maxTeamSize), 10),
        clubName, clubId, prizes: body.prizes || '',
        startDate: body.eventStartDate, endDate: body.eventEndDate,
        applicationStartDate: parsedData.data.applicationStartDate || '',
        applicationEndDate: parsedData.data.applicationEndDate || '',
        applicationStatus: parsedData.data.draft ? 'draft' : 'open',
        university: clubCollege, collegeStudentsOnly: body.collegeStudentsOnly,
        contactEmail: body.contactEmail, contactPhone: parsedData.data.contactPhone || body.contactPhone || '',
        participationFee: body.noParticipationFee,
        posterUrl: parsedData.data.image, eventHeaderImage: parsedData.data.image,
        Form: parsedData.data.form || 'none',
        Fees: String(parsedData.data.paymentAmount || parsedData.data.fees || 'none'),
        maxParticipants: capacity,
        acceptanceBased: !!body.acceptanceBased,
        coreTeamOnly: parsedData.data.coreTeamOnly ?? false,
        chatEnabled: parsedData.data.chatEnabled ?? true,
        tags: tagResult.tags,
        customQuestions: parsedData.data.customQuestions ? {
          create: parsedData.data.customQuestions.map((q, index) => ({
            label: q.label, type: q.type,
            options: q.type === 'select' ? (q.options || []).map((option) => option.trim()).filter(Boolean) : [], required: !!q.required, sortOrder: index,
          })),
        } : undefined,
        link1: parsedData.data.link1 ?? null, link2: parsedData.data.link2 ?? null, link3: parsedData.data.link3 ?? null,
        livestreams: stream.data ? {create:stream.data} : undefined,
        whatsappLink: parsedData.data.whatsappLink || '',
        isPaid: parsedData.data.isPaidEvent ?? parsedData.data.isPaid ?? false,
        qrCodeUrl: parsedData.data.paymentQRCode || parsedData.data.qrCodeUrl || null,
        createdById: userId,
        publishAt: schedule.value,
      },
      select: { id: true },
    });
    // A scheduled event announces itself when the cron publishes it.
    if (schedule.value) await wakeScheduledPublishing(c.env.ALERTS_KV);
    if (!schedule.value) {
      c.executionCtx.waitUntil(announceNewEvent(prisma, getFcmCfg(c), {
        id: response.id, EventName: parsedData.data.eventName, clubName, clubId,
        coreTeamOnly: parsedData.data.coreTeamOnly ?? false, createdById: userId,
      }).catch((err: any) => logger.error('New event announcement failed', { eventId: response.id, error: err?.message })));
    }
    return c.json({ msg: 'event created', id: response.id, publishAt: schedule.value }, 201);
  } catch (err: any) {
    logger.error(`[${requestId}] createEvent error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /founder-event-count ──────────────────────────────────
// Number of events created by the caller's club (0 if not a club head/core member).

router.get('/founder-event-count', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const prisma = c.get('prisma');
  try {
    const user = await prisma.user.findUnique({ where: { id: c.get('userId') }, select: { email: true } });
    if (!user) return c.json({ count: 0 }, 200);
    const club = await prisma.clubs.findFirst({
      where: managedByWhere(c.get('userId'), user.email),
      select: { id: true },
    });
    const count = club ? await prisma.event.count({ where: { clubId: club.id } }) : 0;
    return c.json({ count }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /getSpeakers ──────────────────────────────────────────

async function canViewEventDetails(c: Context<HonoEnv>, eventId: string): Promise<boolean> {
  const prisma = c.get('prisma');
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: {
    applicationStatus: true, publishAt: true, createdById: true,
  } });
  if (!event) return false;
  if (event.applicationStatus !== 'draft' && !isScheduled(event)) return true;
  const userId = await optionalUserId(c);
  return Boolean(userId && (event.createdById === userId || (await managesEventClub(prisma, eventId, userId)).allowed));
}

router.get('/getSpeakers', async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.query('id') ?? '';
  if (!eventId) return jsonError(c, requestId, 'Event ID is required', 400);
  const prisma = c.get('prisma');
  try {
    c.header('Cache-Control', 'private, no-store');
    if (!(await canViewEventDetails(c, eventId))) return jsonError(c, requestId, 'Event not found', 404);
    const speakers = await withRetry(() => prisma.speakers.findMany({
      where: { eventId },
      select: { id: true, profilePic: true, about: true, name: true, eventId: true },
    }));
    // No speakers yet is a normal state: 200 with an empty list (callers use `speakers || []`).
    return c.json({ msg: speakers.length ? 'speakers are there' : 'No speakers added for the event',
      speakers: speakers.map(({ id, profilePic, about, name, eventId }) => ({ id, profilePic, about, name, eventId })) }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /attendees/:id ────────────────────────────────────────

router.get('/attendees/:id', adminCoreAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  try {
    const event = await prisma.event.findUnique({
      where: { id: eventId },
      select: {
        EventName: true,
        attendees: {
          select: {
            userId: true, joinedAt: true, uniquePassId: true,
            paymentStatus: true, approvalStatus: true, paymentScreenshotUrl: true,
            user: { select: { id: true, name: true, email: true, profileAvatar: true, collegeName: true } },
          },
        },
      },
    });
    if (!event) return jsonError(c, requestId, 'Event not found', 404);

    // registrationAnswers hangs off event/User, not userEvents — fetch once and group per attendee
    const answers = await prisma.registrationAnswer.findMany({
      where: { eventId },
      select: { userId: true, answer: true, question: { select: { label: true, type: true } } },
    });
    const attendees = event.attendees.map((a) => ({
      ...a,
      registrationAnswers: answers
        .filter((ans) => ans.userId === a.userId)
        .map(({ answer, question }) => ({ answer, question })),
    }));

    return c.json({ msg: 'attendees fetched', event: { ...event, attendees } }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── POST /register/:id ────────────────────────────────────────

router.post('/register/:id', authMiddleware, async (c) => {
  const body = await readJson(c);
  return registerEvent(c, { ...body, eventId: c.req.param('id'), customAnswers: body.customAnswers ?? body.answers }, true);
});

router.delete('/unregister/:id', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('id');
  const userId = c.get('userId');
  const prisma = c.get('prisma');
  try {
    const promoted = await prisma.$transaction(async (tx) => {
      const event = await lockEventRegistration(tx, eventId);
      const registration = await tx.userEvents.findUnique({
        where: { userId_eventId: { userId, eventId } },
        select: { approvalStatus: true, checkedInAt: true },
      });
      if (!registration) return { error: 'Registration not found', status: 404 } as const;
      if (!event || registration.checkedInAt || eventHasEnded(event)) {
        return { error: 'This registration can no longer be withdrawn', status: 409 } as const;
      }
      await tx.userEvents.delete({ where: { userId_eventId: { userId, eventId } } });
      await tx.registrationAnswer.deleteMany({ where: { eventId, userId } });
      await tx.eventQueue.deleteMany({ where: { eventId, userId } });
      return event ? promoteWaitlist(tx, event) : [];
    });
    if (!Array.isArray(promoted)) return jsonError(c, requestId, promoted.error, promoted.status);
    deliverPromotions(c, eventId, promoted);
    return c.json({ msg: 'unregistered successfully' }, 200);
  } catch (err: any) {
    if (err.code === 'P2025') return jsonError(c, requestId, 'Registration not found', 404);
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ═══════════════════════════════════════════════════════════════
// Routes ported from the Express EventRouter (Cloud Run retirement)
// ═══════════════════════════════════════════════════════════════

// Surface payment amount under friendlier keys for responses.
export const mapEventFees = <T extends { Fees?: string | null }>(event: T) => ({
  ...event,
  paymentAmount: event.Fees,
  fees: event.Fees,
});

const generatePassId = (): string => `Zynvo ${crypto.randomUUID()}`;

const readJson = async (c: any): Promise<any> => {
  try { return await c.req.json(); } catch { return {}; }
};

async function isEventClubCoreMember(prisma: any, clubId: string, userId: string): Promise<boolean> {
  const [user, club] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    prisma.clubs.findUnique({ where: { id: clubId }, select: clubTeamSelect }),
  ]);
  return isClubManager(club, userId, user?.email);
}

// Whether the user is the founder or a core member of the event's club.
const managesEventClub = async (prisma: any, eventId: string, userId: string) => {
  const [user, event] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    prisma.event.findUnique({ where: { id: eventId }, select: {
      clubId: true, EventName: true, applicationStatus: true, coreTeamOnly: true, publishAt: true, endDate: true,
      coHosts: { where: { userId }, select: { userId: true }, take: 1 },
    } }),
  ]);
  if (!user || !event) return { user, event, allowed: false, manager: false };
  const club = await prisma.clubs.findUnique({
    where: { id: event.clubId },
    select: clubTeamSelect,
  });
  const manager = isClubManager(club, userId, user.email);
  return { user, event, manager, allowed: manager || Boolean(event.coHosts?.length) };
};

// The Lobby polls every few seconds, and the access check below costs four
// queries. A granted check is remembered per isolate for a short while, so
// repeat polls only read messages. Denials are never remembered (a new
// registrant gets in at once); closing the Lobby or changing co-hosts takes
// effect within LOBBY_ACCESS_TTL_MS.
type LobbyAccess = { founder?: string; heads: string[]; core: (string | undefined)[]; hosts: Set<string>; createdById: string | null };
const LOBBY_ACCESS_TTL_MS = 30_000;
const LOBBY_ACCESS_MAX = 2000;
const lobbyAccess = new Map<string, { access: LobbyAccess; expires: number }>();

export function forgetLobbyAccess(eventId?: string) {
  if (!eventId) return lobbyAccess.clear();
  for (const key of lobbyAccess.keys()) if (key.startsWith(eventId + ':')) lobbyAccess.delete(key);
}

const normalizeEmail = (email?: string | null) => email?.trim().toLowerCase();

async function loadLobbyAccess(prisma: any, eventId: string, userId: string): Promise<LobbyAccess | 'closed' | 'denied'> {
  const key = eventId + ':' + userId;
  const cached = lobbyAccess.get(key);
  if (cached && cached.expires > Date.now()) return cached.access;
  lobbyAccess.delete(key);

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      club: { select: clubTeamSelect },
      chatEnabled: true, clubId: true, createdById: true,
      attendees: { where: { userId, approvalStatus: { in: ['approved', 'pending', 'waitlisted'] } }, take: 1, select: { userId: true } },
      coHosts: { select: { userId: true } },
    },
  });
  if (!event?.chatEnabled) return 'closed';
  const access: LobbyAccess = {
    founder: normalizeEmail(event.club.founderEmail),
    heads: headEmails(event.club),
    core: [event.club.coremember1, event.club.coremember2, event.club.coremember3].map(normalizeEmail),
    hosts: new Set(event.coHosts.map((host: { userId: string }) => host.userId)),
    createdById: event.createdById,
  };
  if (!event.attendees.length && !access.hosts.has(userId) && event.createdById !== userId &&
      !await isEventClubCoreMember(prisma, event.clubId, userId)) {
    return 'denied';
  }
  if (lobbyAccess.size >= LOBBY_ACCESS_MAX) lobbyAccess.delete(lobbyAccess.keys().next().value!);
  lobbyAccess.set(key, { access, expires: Date.now() + LOBBY_ACCESS_TTL_MS });
  return access;
}

router.use('/event/:id/chat', authMiddleware, async (c, next) => {
  const access = await loadLobbyAccess(c.get('prisma'), c.req.param('id')!, c.get('userId'));
  if (access === 'closed') return c.json({ msg: 'The organiser has closed the Lobby.' }, 403);
  if (access === 'denied') return c.json({ msg: 'Register for the event to join its Lobby.' }, 403);
  c.set('chatRoleFor', author => {
    const email = normalizeEmail(author.email);
    if (email && email === access.founder) return 'Club founder';
    if (email && access.heads.includes(email)) return 'Club head';
    if (author.id === access.createdById || access.hosts.has(author.id)) return 'Organiser';
    if (email && access.core.includes(email)) return 'Core team';
    return 'Attendee';
  });
  c.header('Cache-Control', 'private, no-store');
  await next();
});

const chatMessageSelect = {
  id: true, text: true, createdAt: true, author: { select: { id: true, name: true, email: true } },
} as const;

function publicChatMessage(message: Prisma.EventChatMessageGetPayload<{ select: typeof chatMessageSelect }>, roleFor: HonoEnv['Variables']['chatRoleFor']) {
  const { id, name } = message.author;
  return { ...message, author: { id, name, role: roleFor(message.author) } };
}

const messageCursor = z.coerce.number().int().positive().max(2147483647).optional();

router.get('/event/:id/chat', async (c) => {
  const cursor = messageCursor.safeParse(c.req.query('before'));
  const after = messageCursor.safeParse(c.req.query('after'));
  if (!cursor.success || !after.success) return c.json({ msg: 'Invalid message cursor.' }, 400);
  if (after.data !== undefined) {
    // Polling for new messages: only what arrived after the newest one the
    // client has, oldest first. A client that gets 40 back polls again.
    const rows = await c.get('prisma').eventChatMessage.findMany({
      where: { eventId: c.req.param('id'), id: { gt: after.data } },
      select: chatMessageSelect, orderBy: { id: 'asc' }, take: 40,
    });
    return c.json({ messages: rows.map(row => publicChatMessage(row, c.get('chatRoleFor'))), before: null });
  }
  const rows = await c.get('prisma').eventChatMessage.findMany({
    where: { eventId: c.req.param('id'), id: { lt: cursor.data } },
    select: chatMessageSelect, orderBy: { id: 'desc' }, take: 41,
  });
  const messages = rows.slice(0, 40).reverse().map(row => publicChatMessage(row, c.get('chatRoleFor')));
  return c.json({ messages, before: rows.length > 40 ? messages[0].id : null });
});

router.post('/event/:id/chat', async (c) => {
  const body = z.object({ text: z.string().trim().min(1).max(1000) }).strict().safeParse(await readJson(c));
  if (!body.success) return c.json({ msg: 'Send a text message of up to 1,000 characters.' }, 400);
  const checked = await moderateLobbyMessage(c.env, body.data.text);
  if (!checked) return c.json({ msg: 'Message checks are temporarily unavailable. Try again shortly.' }, 503);
  const message = await c.get('prisma').eventChatMessage.create({
    data: { eventId: c.req.param('id'), userId: c.get('userId'), text: checked.text },
    select: chatMessageSelect,
  });
  return c.json({ message: publicChatMessage(message, c.get('chatRoleFor')), warning: checked.masked ? 'Part or all of your message was hidden for offensive content. Please keep the Lobby respectful.' : null }, 201);
});

router.get('/event/:id/organizer', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  const { event, manager, allowed } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!allowed) return c.json({ role: null });
  const coHosts = manager ? await prisma.eventCoHost.findMany({
    where: { eventId }, orderBy: { userId: 'asc' },
    select: { userId: true, user: { select: { name: true, email: true } } },
  }) : [];
  return c.json({
    role: manager ? 'manager' : 'cohost', coHosts, status: event.applicationStatus,
    draft: event.applicationStatus === 'draft',
    publishAt: isScheduled(event) ? event.publishAt : null,
  });
});

// Makes a scheduled event live straight away instead of waiting for its time.
router.post('/event/:id/publish', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only club organizers can publish an event' }, 403);
  if (event.applicationStatus === 'cancelled') return c.json({ msg: 'This event was cancelled' }, 409);
  if (event.applicationStatus === 'draft') {
    const published = await prisma.event.updateMany({ where: { id: eventId, applicationStatus: 'draft' }, data: { applicationStatus: 'closed' } });
    if (published.count) {
      const details = await prisma.event.findUnique({ where: { id: eventId }, select: announceSelect });
      if (details) c.executionCtx.waitUntil(announceNewEvent(prisma, getFcmCfg(c), details));
    }
    return c.json({ published: published.count > 0, status: published.count > 0 ? 'closed' : 'draft', publishAt: null }, 200);
  }
  const published = await publishEvent(prisma, getFcmCfg(c), eventId);
  return c.json({ published, publishAt: null }, 200);
});

// Moves a scheduled event's go-live time. Live events cannot be unpublished.
router.put('/event/:id/publish-at', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const body = await readJson(c);
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only club organizers can schedule an event' }, 403);
  const current = await prisma.event.findUnique({ where: { id: eventId }, select: { startDate: true } });
  const schedule = parsePublishAt(body.publishAt, current?.startDate);
  if (!schedule.ok) return c.json({ msg: schedule.msg }, 400);
  if (!schedule.value) return c.json({ msg: 'Choose a publish time, or use Publish now' }, 400);
  const moved = await prisma.event.updateMany({
    where: { id: eventId, publishAt: { gt: new Date() } },
    data: { publishAt: schedule.value },
  });
  if (moved.count === 0) return c.json({ msg: 'This event is already live' }, 409);
  await wakeScheduledPublishing(c.env.ALERTS_KV);
  return c.json({ publishAt: schedule.value }, 200);
});

router.put('/event/:id/cohosts', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const input = z.object({ email: z.string().trim().email().max(254) }).safeParse(await readJson(c));
  if (!input.success) return c.json({ msg: 'Enter a valid email for an existing Zynvo account' }, 400);
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only club organizers can assign co-hosts' }, 403);
  const target = await prisma.user.findFirst({
    where: { email: { equals: input.data.email, mode: 'insensitive' }, isVerified: true },
    select: { id: true },
  });
  if (!target) return c.json({ msg: 'No verified Zynvo account found for that email' }, 404);
  const targetAccess = await managesEventClub(prisma, eventId, target.id);
  if (targetAccess.manager) return c.json({ msg: 'This person already manages the event' }, 409);
  await prisma.eventCoHost.upsert({
    where: { eventId_userId: { eventId, userId: target.id } },
    create: { eventId, userId: target.id }, update: {},
  });
  return c.json({ msg: 'Co-host added' });
});

router.delete('/event/:id/cohosts/:userId', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only club organizers can remove co-hosts' }, 403);
  await prisma.eventCoHost.deleteMany({ where: { eventId, userId: c.req.param('userId') } });
  forgetLobbyAccess(eventId);
  return c.json({ msg: 'Co-host removed' });
});

function validEventDay(day: string) {
  const time = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

router.post('/event/:id/clone', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(validEventDay);
  const input = z.object({ name: z.string().trim().min(1).max(180), start: day, end: day }).safeParse(await readJson(c));
  if (!input.success) return c.json({ msg: 'Enter a title and valid start and end dates (YYYY-MM-DD)' }, 400);
  const { name, start, end } = input.data;
  if (start > end || eventTime(start, 'end')! < Date.now()) return c.json({ msg: 'Choose an upcoming date range' }, 400);
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only club organizers can copy an event' }, 403);
  const source = await prisma.event.findUnique({
    where: { id: eventId }, include: { customQuestions: true },
  });
  if (!source) return c.json({ msg: 'Event not found' }, 404);
  try {
    const copy = await prisma.event.create({
      data: {
        EventName: name, createdById: c.get('userId'), clubId: source.clubId, clubName: source.clubName,
        description: source.description, tagline: source.tagline, EventMode: source.EventMode, EventType: source.EventType,
        templateDetails: (source.templateDetails ?? undefined) as Prisma.InputJsonValue | undefined,
        Venue: source.Venue, TeamSize: source.TeamSize, posterUrl: source.posterUrl, eventHeaderImage: source.eventHeaderImage,
        prizes: source.prizes, university: source.university, contactEmail: source.contactEmail, contactPhone: source.contactPhone,
        collegeStudentsOnly: source.collegeStudentsOnly, coreTeamOnly: source.coreTeamOnly,
        maxParticipants: source.maxParticipants, acceptanceBased: source.acceptanceBased, tags: source.tags,
        startDate: start, endDate: end, applicationStatus: 'closed',
        customQuestions: { create: source.customQuestions.map(({ label, type, options, required, sortOrder }) => ({ label, type, options, required, sortOrder })) },
      },
      select: { id: true },
    });
    return c.json(copy, 201);
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') return c.json({ msg: 'An event already uses that title' }, 409);
    throw error;
  }
});

router.put('/event/:id/registration-state', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const input = z.object({ open: z.boolean() }).safeParse(await readJson(c));
  if (!input.success) return c.json({ msg: 'Choose whether to open registration' }, 400);
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only club organizers can change registration' }, 403);
  const result = await prisma.$transaction(async (tx) => {
    const current = await lockEventRegistration(tx, eventId);
    if (!current || current.applicationStatus === 'cancelled' || current.applicationStatus === 'draft' || eventHasEnded(current)) return null;
    const applicationStatus = input.data.open ? 'open' : 'closed';
    await tx.event.update({ where: { id: eventId }, data: { applicationStatus } });
    return applicationStatus;
  });
  return result ? c.json({ status: result }) : c.json({ msg: 'Registration cannot be changed for this event' }, 409);
});

router.post('/event/:id/cancel', authMiddleware, async (c) => {
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only club organizers can cancel an event' }, 403);
  const cancellation = await prisma.$transaction(async (tx) => {
    const current = await lockEventRegistration(tx, eventId);
    if (!current || eventHasEnded(current)) return null;
    if (current.applicationStatus === 'cancelled') return { name: current.EventName, userIds: [] };
    await tx.event.update({ where: { id: eventId }, data: { applicationStatus: 'cancelled' } });
    const registrations = await tx.userEvents.findMany({
      where: { eventId, approvalStatus: { in: ['approved', 'pending', 'waitlisted'] } }, select: { userId: true },
    });
    const followers = !event.coreTeamOnly
      ? await tx.clubFollow.findMany({ where: { clubId: event.clubId }, select: { userId: true } }) : [];
    return { name: current.EventName, userIds: [...registrations, ...followers].map(row => row.userId) };
  });
  if (!cancellation) return c.json({ msg: 'This event cannot be cancelled' }, 409);
  if (cancellation.userIds.length) {
    c.executionCtx.waitUntil(notifyEventCancelled(prisma, getFcmCfg(c), { id: eventId, ...cancellation }));
  }
  return c.json({ status: 'cancelled' });
});


router.post('/checkEventDates', async (c) => {
  const requestId = generateRequestId();
  const fields = (await readJson(c)) ?? {};
  const prisma = c.get('prisma');
  try {
    const { start, end, errors, warnings } = validateEventDates(fields);
    const result: {
      isValid: boolean; errors: string[]; warnings: string[]; info: string[];
      sameDayEventsAllowed: boolean; existingEvents?: any[];
    } = { isValid: errors.length === 0, errors, warnings, info: [], sameDayEventsAllowed: true };

    if (result.isValid && start !== null && end !== null) {
      const s = isCalendarDate(fields.eventStartDate) ? fields.eventStartDate.trim() : new Date(start).toISOString();
      const e = new Date(end - 1).toISOString();
      const existingEvents = await prisma.event.findMany({
        where: {
          OR: [
            { startDate: { lte: s }, endDate: { gte: s } },
            { startDate: { lte: e }, endDate: { gte: e } },
            { startDate: { gte: s }, endDate: { lte: e } },
          ],
        },
        select: { id: true, EventName: true, startDate: true, endDate: true, clubName: true, Venue: true },
        take: 10,
      });
      if (existingEvents.length > 0) {
        // Informational only: same-period events must not block submission.
        result.existingEvents = existingEvents;
        result.info.push(`${existingEvents.length} other event(s) exist during the same period. This does not prevent creating your event.`);
      }
    }

    return c.json({ msg: 'Event dates validated', ...result }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── GET /eventByClub/:id ──────────────────────────────────────

router.get('/eventByClub/:id', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('id');
  const prisma = c.get('prisma');
  try {
    // Club organisers also see their scheduled events; everyone else only live ones.
    const organiser = await isEventClubCoreMember(prisma, clubId, c.get('userId'));
    const events = await prisma.event.findMany({
      where: organiser ? { clubId } : { AND: [{ clubId }, publishedWhere()] },
      select: eventSelectBase, orderBy: { createdAt: 'desc' },
    });
    // A club with no events yet: 200 with an empty list.
    return c.json({ msg: events.length ? 'fetched' : 'no events yet', event: events.map(mapEventFees) }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal Server error', 500, err);
  }
});

// ── GET /search ───────────────────────────────────────────────

// ── GET /tags ─────────────────────────────────────────────────
// Most used tags, for suggestions in the event form and the tag filter.
// ?q=ha narrows to tags starting with "ha"; ?limit=20 (max 50).

router.get('/tags', async (c) => {
  const requestId = generateRequestId();
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '') || 20, 1), 50);
  const prefix = normalizeTag(c.req.query('q') ?? '');
  const prisma = c.get('prisma');
  try {
    const rows = await prisma.event.findMany({
      where: { AND: [{ tags: { isEmpty: false } }, publishedWhere()] }, select: { tags: true }, orderBy: { createdAt: 'desc' as const }, take: 1000,
    });
    const tags = countTags(rows, 1000)
      .filter((entry) => !prefix || entry.tag.startsWith(prefix))
      .slice(0, limit);
    return c.json({ tags }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

router.get('/search', async (c) => {
  const requestId = generateRequestId();
  const q = (k: string) => c.req.query(k)?.trim();
  const term = (q('q') ?? q('name') ?? '').substring(0, 200);
  const eventType = q('eventType')?.substring(0, 100);
  const eventMode = q('eventMode')?.substring(0, 50);
  const university = (q('university') ?? q('college'))?.substring(0, 200);
  const isPaidRaw = q('isPaid')?.toLowerCase();
  const clubId = q('clubId');
  const tag = normalizeTag(q('tag') ?? '');
  const upcomingRaw = q('upcoming')?.toLowerCase();

  const rawPage = parseInt(c.req.query('page') ?? '');
  const rawLimit = parseInt(c.req.query('limit') ?? '');
  const page = Number.isNaN(rawPage) || rawPage < 1 ? 1 : rawPage;
  const limit = Number.isNaN(rawLimit) ? 10 : Math.min(Math.max(rawLimit, 1), 50);
  const skip = (page - 1) * limit;

  const andFilters: any[] = [];
  if (term) {
    const termTag = normalizeTag(term);
    andFilters.push({
      OR: [
        { EventName: { contains: term, mode: 'insensitive' } },
        { tagline: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
        { clubName: { contains: term, mode: 'insensitive' } },
        // Searching "hackathon" also finds events tagged hackathon.
        ...(termTag ? [{ tags: { has: termTag } }] : []),
      ],
    });
  }
  if (tag) andFilters.push({ tags: { has: tag } });
  if (eventType) andFilters.push({ EventType: { equals: eventType, mode: 'insensitive' } });
  if (eventMode) andFilters.push({ EventMode: { equals: eventMode, mode: 'insensitive' } });
  if (university) andFilters.push({ university: { contains: university, mode: 'insensitive' } });
  if (clubId) andFilters.push({ clubId: { equals: clubId } });
  if (isPaidRaw === 'true' || isPaidRaw === 'false') andFilters.push({ isPaid: isPaidRaw === 'true' });
  if (upcomingRaw === 'true') {
    andFilters.push({ startDate: { gte: new Date().toISOString().substring(0, 10) } });
  }
  andFilters.push(publishedWhere());
  const where = { AND: andFilters };

  const prisma = c.get('prisma');
  try {
    const [keywordEvents, keywordTotal] = await Promise.all([
      prisma.event.findMany({ where, take: limit, skip, orderBy: { createdAt: 'desc' }, select: eventSelectBase }),
      prisma.event.count({ where }),
    ]);
    let events = keywordEvents;
    let total = keywordTotal;

    // Close spellings and related events follow the exact matches, under the
    // same filters (andFilters[0] is the keyword filter whenever term is set).
    const ids = term ? await relatedEventIds(c.env, prisma, term) : [];
    if (ids.length) {
      // Exact matches are removed by id: a SQL NOT over nullable columns would
      // also drop events that have no tagline.
      const [candidates, exact] = await Promise.all([
        prisma.event.findMany({ where: { AND: [...andFilters.slice(1), { id: { in: ids } }] }, select: eventSelectBase }),
        prisma.event.findMany({ where: { AND: [...andFilters, { id: { in: ids } }] }, select: { id: true } }),
      ]);
      const seen = new Set(exact.map((event) => event.id));
      const related = inRankOrder(candidates.filter((event) => !seen.has(event.id)), ids);
      total += related.length;
      const from = Math.max(0, skip - keywordTotal);
      events = [...events, ...related.slice(from, from + limit - events.length)];
    }
    return c.json({
      msg: 'search completed', response: events.map(mapEventFees),
      total, page, totalPages: Math.ceil(total / limit),
    }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── POST /registerEvent ───────────────────────────────────────

async function lockEventRegistration(tx: Prisma.TransactionClient, eventId: string) {
  // Every seat mutation locks the same event row before counting or updating.
  await tx.$queryRaw`SELECT "id" FROM "event" WHERE "id" = ${eventId} FOR UPDATE`;
  return tx.event.findUnique({
    where: { id: eventId },
    include: { customQuestions: { select: { id: true, label: true, required: true } } },
  });
}

function eventHasEnded(event: { endDate: string | null }) {
  const end = eventTime(event.endDate, 'end');
  return end !== null && end <= Date.now();
}

const referralEventSelect = { coreTeamOnly: true, applicationStatus: true, publishAt: true, endDate: true } as const;
type ReferralEvent = Prisma.eventGetPayload<{ select: typeof referralEventSelect }>;

function canShareReferral(event: ReferralEvent) {
  return !event.coreTeamOnly && !isScheduled(event) && !eventHasEnded(event)
    && event.applicationStatus !== 'draft' && event.applicationStatus !== 'cancelled';
}

async function lockReferralEvent(tx: Prisma.TransactionClient, eventId: string) {
  const [event] = await tx.$queryRaw<ReferralEvent[]>`
    SELECT "coreTeamOnly", "applicationStatus", "publishAt", "endDate"
    FROM "event" WHERE "id" = ${eventId} FOR UPDATE
  `;
  return event;
}

router.get('/referrals/:eventId/me', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const referrerId = c.get('userId');
  const db = c.get('prisma');
  const campaign = await db.eventReferralCampaign.findUnique({
    where: { eventId }, select: { enabled: true, event: { select: referralEventSelect } },
  });
  if (!campaign || campaign.event.coreTeamOnly || isScheduled(campaign.event) || campaign.event.applicationStatus === 'draft') {
    return c.json({ enabled: false, canShare: false, code: null, counts: emptyReferralCounts });
  }
  const link = await db.eventReferralLink.findUnique({
    where: { eventId_referrerId: { eventId, referrerId } }, select: { code: true },
  });
  const canShare = campaign.enabled && canShareReferral(campaign.event);
  const counts = link ? await referralCounts(db, eventId, referrerId) : emptyReferralCounts;
  return c.json({ enabled: campaign.enabled, canShare, code: canShare ? link?.code ?? null : null, counts });
});

router.get('/referrals/:eventId/leaderboard', async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.get('prisma');
  c.header('Cache-Control', 'no-store');
  const campaign = await db.eventReferralCampaign.findUnique({
    where: { eventId }, select: { enabled: true, event: { select: referralEventSelect } },
  });
  const event = campaign?.event;
  if (!campaign?.enabled || !event || event.coreTeamOnly || isScheduled(event)
      || event.applicationStatus === 'draft' || event.applicationStatus === 'cancelled') {
    return c.json({ enabled: false, leaders: [] });
  }
  return c.json({ enabled: true, leaders: await publicReferralLeaderboard(db, eventId) });
});

router.post('/referrals/:eventId/me', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const referrerId = c.get('userId');
  const db = c.get('prisma');
  const link = await db.$transaction(async (tx) => {
    const event = await lockReferralEvent(tx, eventId);
    if (!event || !canShareReferral(event)) return null;
    const campaign = await tx.eventReferralCampaign.findUnique({ where: { eventId }, select: { enabled: true } });
    if (!campaign?.enabled) return null;
    return tx.eventReferralLink.upsert({
      where: { eventId_referrerId: { eventId, referrerId } },
      create: { eventId, referrerId },
      update: {},
      select: { code: true },
    });
  });
  return link ? c.json(link) : c.json({ msg: 'Referral links are unavailable for this event.' }, 409);
});

router.get('/eventQueue/:eventId/referrals', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.get('prisma');
  const { event, allowed, manager } = await managesEventClub(db, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!allowed) return c.json({ msg: 'Only event organizers can view referrals' }, 403);
  const campaign = await db.eventReferralCampaign.findUnique({ where: { eventId }, select: { enabled: true } });
  const [counts, leaders] = campaign
    ? await Promise.all([referralCounts(db, eventId), referralLeaderboard(db, eventId)])
    : [emptyReferralCounts, []];
  return c.json({
    enabled: campaign?.enabled ?? false,
    canEdit: manager && Boolean(campaign?.enabled || canShareReferral(event)),
    counts,
    leaders,
  });
});

router.put('/eventQueue/:eventId/referrals', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.get('prisma');
  const parsed = z.object({ enabled: z.boolean() }).safeParse(await readJson(c));
  if (!parsed.success) return c.json({ msg: 'Choose whether to enable referrals' }, 400);
  const { event, manager } = await managesEventClub(db, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only event managers can change referrals' }, 403);
  const { enabled } = parsed.data;
  const saved = await db.$transaction(async (tx) => {
    const current = await lockReferralEvent(tx, eventId);
    if (!current || (enabled && !canShareReferral(current))) return false;
    if (enabled) {
      await tx.eventReferralCampaign.upsert({ where: { eventId }, create: { eventId }, update: { enabled } });
    } else {
      await tx.eventReferralCampaign.updateMany({ where: { eventId }, data: { enabled } });
    }
    return true;
  });
  return saved ? c.json({ enabled }) : c.json({ msg: 'Referrals are available for published public events.' }, 409);
});

type SeatEvent = Pick<Prisma.eventGetPayload<Record<string, never>>, 'id' | 'EventName' | 'maxParticipants' | 'endDate' | 'isPaid' | 'acceptanceBased' | 'autoApproveSameCollege' | 'university' | 'applicationStatus'>;

function autoApproves(event: SeatEvent, college: string | null | undefined) {
  return event.acceptanceBased && !event.isPaid && event.autoApproveSameCollege
    && !isPlaceholderCollege(event.university) && !isPlaceholderCollege(college ?? '')
    && collegeKey(event.university) === collegeKey(college);
}

async function seatsAvailable(tx: Prisma.TransactionClient, event: SeatEvent) {
  if (event.maxParticipants == null) return Infinity;
  const reserved = await tx.userEvents.count({
    where: { eventId: event.id, approvalStatus: { in: ['approved', 'pending'] } },
  });
  return Math.max(0, event.maxParticipants - reserved);
}

type Promotion = { userId: string; approved: boolean; autoApproved: boolean; eventName: string };

async function promoteWaitlist(tx: Prisma.TransactionClient, event: SeatEvent): Promise<Promotion[]> {
  if (event.isPaid || event.applicationStatus === 'cancelled' || eventHasEnded(event)) return [];
  const available = await seatsAvailable(tx, event);
  if (!available) return [];
  const next: { userId: string; user: { collegeName: string } }[] = await tx.userEvents.findMany({
    where: { eventId: event.id, approvalStatus: 'waitlisted' },
    orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
    select: { userId: true, user: { select: { collegeName: true } } },
    take: Math.min(available, 500),
  });
  const groups = { approved: [] as string[], automatic: [] as string[], pending: [] as string[] };
  const promotions = next.map(({ userId, user }) => {
    const autoApproved = Boolean(autoApproves(event, user.collegeName));
    const approved = !event.acceptanceBased || autoApproved;
    groups[autoApproved ? 'automatic' : approved ? 'approved' : 'pending'].push(userId);
    return { userId, approved, autoApproved, eventName: event.EventName };
  });
  for (const [group, ids] of Object.entries(groups)) {
    if (!ids.length) continue;
    await tx.userEvents.updateMany({
      where: { eventId: event.id, userId: { in: ids }, approvalStatus: 'waitlisted' },
      data: { approvalStatus: group === 'pending' ? 'pending' : 'approved', approvalSource: group === 'automatic' ? 'same_college' : 'waitlist' },
    });
  }
  if (groups.pending.length) await tx.eventQueue.createMany({
    data: groups.pending.map((userId) => ({ userId, eventId: event.id })),
    skipDuplicates: true,
  });
  return promotions;
}

function deliverPromotions(c: Context<HonoEnv>, eventId: string, promotions: Promotion[]) {
  if (!promotions.length) return;
  const prisma = c.get('prisma');
  const cfg = getFcmCfg(c);
  for (const approved of [true, false]) {
    const group = promotions.filter((person) => person.approved === approved);
    if (!group.length) continue;
    c.executionCtx.waitUntil(sendToMany(prisma as unknown as AppPrismaClient, cfg, {
      userIds: group.map((person) => person.userId),
      type: 'waitlist',
      push: true,
      message: { title: 'A seat opened up',
      body: approved ? `You're confirmed for ${group[0].eventName}.` : `Your registration for ${group[0].eventName} is now awaiting organizer approval.`,
      data: { eventId, route: '/events/' + eventId } },
    }));
  }
  for (const promotion of promotions) {
    if (promotion.approved && !promotion.autoApproved) continue;
    c.executionCtx.waitUntil(notifyOrganisersOfRegistration(prisma, cfg, {
      eventId, attendeeId: promotion.userId, needsApproval: !promotion.approved,
      paymentToReview: false, autoApproved: promotion.autoApproved,
    }));
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function shortEventDate(value: string | null | undefined) {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return value;
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${Number(match[3])} ${month} ${match[1]}` : value;
}

function eventWhenLabel(start: string, end: string | null) {
  const from = shortEventDate(start);
  if (!from) return undefined;
  const to = end && end !== start ? shortEventDate(end) : null;
  return to ? `${from} - ${to}` : from;
}

type EmailEvent = {
  id: string;
  EventName: string;
  clubName: string;
  startDate: string;
  endDate: string | null;
  Venue: string;
  EventMode: string;
};

async function sendRegistrationEmail(
  prisma: HonoEnv['Variables']['prisma'],
  env: HonoEnv['Bindings'],
  event: EmailEvent,
  userId: string
) {
  // Confirmations only. Paid registrations wait for payment verification.
  if (!env.ZEPTOMAIL_TOKEN) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, name: true },
  });
  if (!user?.email) return;
  const firstName = user.name?.trim().split(/\s+/)[0] || 'there';
  const template = eventRegistrationEmail({
    firstName,
    eventName: event.EventName,
    clubName: event.clubName || undefined,
    eventDate: eventWhenLabel(event.startDate, event.endDate),
    eventVenue:
      event.EventMode?.toLowerCase() === 'online'
        ? 'Online'
        : event.Venue || undefined,
    playStoreUrl:
      env.PLAY_STORE_URL ||
      'https://play.google.com/store/apps/details?id=com.zynvosocial.app',
  });
  // Transactional confirmation: no unsubscribe footer or opt-out check.
  await createEmailSender(env, prisma)({
    to: user.email,
    toName: firstName,
    ...template,
  });
}

function queueRegistrationEmail(
  c: Context<HonoEnv>,
  prisma: HonoEnv['Variables']['prisma'],
  event: EmailEvent,
  userId: string
) {
  c.executionCtx.waitUntil(
    sendRegistrationEmail(prisma, c.env, event, userId).catch((error) =>
      logger.error('Event registration email failed', {
        eventId: event.id,
        userId,
        error: error instanceof Error ? error.message : String(error),
      })
    )
  );
}

router.post('/registerEvent', authMiddleware, async (c) => registerEvent(c, await readJson(c)));

async function registerEvent(c: Context<HonoEnv>, body: any, legacy = false) {
  const requestId = generateRequestId();
  const userId = c.get('userId');
  const { eventId, paymentScreenshotUrl, paymentProofUrl, customAnswers } = body;
  const paymentScreenshot = paymentScreenshotUrl ?? paymentProofUrl;
  if (typeof eventId !== 'string' || !eventId) return jsonError(c, requestId, 'Event ID is required', 400);
  const prisma = c.get('prisma');
  try {
    const result = await prisma.$transaction(async (tx) => {
      const event = await lockEventRegistration(tx, eventId);
      if (!event || isScheduled(event)) return { error: 'Event not found', status: 404 } as const;
      if (event.coreTeamOnly && !(await isEventClubCoreMember(tx, event.clubId, userId))) {
        return { error: 'This event is restricted to the hosting club core team', status: 403 } as const;
      }
      const timingError = registrationTimingError(event);
      if (timingError) return { error: timingError, status: 400 } as const;
      const user = await tx.user.findUnique({ where: { id: userId }, select: { collegeName: true } });
      if (!user) return { error: 'User not found', status: 404 } as const;
      if (event.collegeStudentsOnly && !sameCollege(event.university, user.collegeName)) {
        return { error: 'This event is restricted to students of the organizer college', status: 403 } as const;
      }
      const existing = await tx.userEvents.findUnique({ where: { userId_eventId: { userId, eventId } }, select: { userId: true } });
      if (existing) return { error: 'You are already registered for this event', status: 409 } as const;
      const questions = new Set<string>(event.customQuestions.map((q: { id: string }) => q.id));
      const answers = new Map<string, string>();
      if (Array.isArray(customAnswers)) for (const item of customAnswers) {
        if (questions.has(item?.questionId) && typeof item.answer === 'string' && item.answer.trim()) {
          answers.set(item.questionId, item.answer);
        }
      }
      const missing = event.customQuestions.filter((q: { id: string; required: boolean }) => q.required && !answers.has(q.id));
      if (missing.length) return { error: 'Please answer all required questions: ' + missing.map((q: { label: string }) => q.label).join(', '), status: 400 } as const;

      if (event.isPaid && await seatsAvailable(tx, event) === 0) {
        return { error: 'Participation limit reached for this event', status: 409 } as const;
      }
      if (event.isPaid && (typeof paymentScreenshot !== 'string' || !paymentScreenshot.trim())) {
        return { error: 'Payment screenshot is required for paid events', status: 400 } as const;
      }
      const promotions = await promoteWaitlist(tx, event);
      const full = await seatsAvailable(tx, event) === 0;
      const autoApproved = !full && Boolean(autoApproves(event, user.collegeName));
      const approvalStatus = full ? 'waitlisted' : event.acceptanceBased && !autoApproved ? 'pending' : 'approved';
      const registration = await tx.userEvents.create({
        data: {
          eventId, userId, uniquePassId: generatePassId(),
          paymentScreenshotUrl: event.isPaid ? paymentScreenshot : null, paymentStatus: event.isPaid ? 'PENDING' : 'CONFIRMED',
          approvalStatus, approvalSource: autoApproved ? 'same_college' : null,
        },
        select: { userId: true, eventId: true, uniquePassId: true, paymentStatus: true, approvalStatus: true },
      });
      if (canShareReferral(event)) await recordEventReferral(tx, eventId, userId, body.referralCodes);
      if (answers.size) await tx.registrationAnswer.createMany({
        data: [...answers].map(([questionId, answer]) => ({ questionId, userId, eventId, answer })),
      });
      if (approvalStatus === 'pending') await tx.eventQueue.create({ data: { eventId, userId } });
      return { registration, event, autoApproved, promotions };
    });
    if ('error' in result && result.status) return jsonError(c, requestId, result.error, result.status);
    if (!result.registration || !result.event) throw new Error('Registration transaction returned no result');
    const { registration, event, autoApproved, promotions } = result;
    const { approvalStatus } = registration;
    deliverPromotions(c, eventId, promotions);
    if (approvalStatus === 'approved' && !event.isPaid) {
      queueRegistrationEmail(c, prisma, event, userId);
    }
    if (approvalStatus !== 'waitlisted') {
      c.executionCtx.waitUntil(notifyOrganisersOfRegistration(prisma, getFcmCfg(c), {
        eventId, attendeeId: userId, needsApproval: approvalStatus === 'pending', paymentToReview: Boolean(event.isPaid), autoApproved,
      }));
    }
    if (approvalStatus === 'approved') {
      c.executionCtx.waitUntil(notifyFollowersOfRegistration(prisma, getFcmCfg(c), { userId, eventId, eventName: event.EventName }));
    }
    const guestUpdate = approvalStatus === 'waitlisted'
      ? { title: 'You joined the waitlist', body: 'We will let you know if a place opens up for ' + event.EventName + '.' }
      : approvalStatus === 'pending'
        ? { title: 'Registration request received', body: 'Your request for ' + event.EventName + ' is awaiting approval.' }
        : event.isPaid
          ? { title: 'Payment submitted', body: 'The organizer will review your payment for ' + event.EventName + '.' }
          : { title: 'Registration confirmed', body: 'You are registered for ' + event.EventName + '.' };
    c.executionCtx.waitUntil(createNotification(prisma as unknown as AppPrismaClient, getFcmCfg(c), {
      userId, type: 'event_approval', ...guestUpdate,
      data: { eventId, route: '/events/' + eventId }, push: true,
    }));
    const msg = approvalStatus === 'waitlisted' ? 'You joined the waitlist'
      : approvalStatus === 'pending' ? 'Registered and awaiting approval' : 'Registered successfully';
    const pass = approvalStatus === 'waitlisted' ? null : registration.uniquePassId;
    if (legacy) return c.json({ msg, registration: { ...registration, uniquePassId: pass } }, 201);
    return c.json({
      msg, ForkedUpId: pass, paymentStatus: registration.paymentStatus,
      requiresPaymentVerification: event.isPaid,
      approvalStatus: approvalStatus === 'approved' ? 'confirmed' : approvalStatus,
    }, 200);
  } catch (err: any) {
    if (err?.code === 'P2002') return jsonError(c, requestId, 'You are already registered for this event', 409);
    logger.error(`[${requestId}] registerEvent error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
}
router.post('/addSpeakers', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const { profilePic, about, name, email, eventId } = await readJson(c);
  if (!eventId) return jsonError(c, requestId, 'Event ID is required', 400);
  const prisma = c.get('prisma');
  try {
    const speaker = await prisma.speakers.create({
      data: { profilePic: profilePic || '', about, name, email, eventId },
      select: { id: true },
    });
    return c.json({ msg: 'Speaker added', id: speaker.id }, 200);
  } catch (err: any) {
    // speakers.email has a global unique constraint
    if (err.code === 'P2002') return jsonError(c, requestId, 'A speaker with this email already exists', 409);
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /ver-event ────────────────────────────────────────────

router.get('/ver-event', async (c) => {
  const requestId = generateRequestId();
  const id = c.req.query('id') ?? '';
  if (!id.startsWith('Z')) return c.json({ status: 'invalid' }, 400);
  const prisma = c.get('prisma');
  try {
    const found = await prisma.userEvents.findFirst({ where: { uniquePassId: id, event: { applicationStatus: { not: 'cancelled' } } }, select: { uniquePassId: true } });
    return found ? c.json({ status: 'registered' }, 200) : c.json({ status: 'unregistered' }, 404);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /event-details ────────────────────────────────────────

router.get('/event-details', async (c) => {
  const requestId = generateRequestId();
  const id = c.req.query('id') ?? '';
  if (!id.startsWith('Z')) return c.json({ status: 'invalid' }, 400);
  const prisma = c.get('prisma');
  try {
    const found = await prisma.userEvents.findFirst({
      where: { uniquePassId: id },
      select: {
        event: {
          select: {
            EventName: true, clubName: true, club: { select: { collegeName: true } },
            startDate: true, Venue: true, posterUrl: true, applicationStatus: true,
          },
        },
        user: { select: { profileAvatar: true } },
        approvalStatus: true,
        paymentStatus: true,
      },
    });
    if (!found) return c.json({ data: {} }, 404);
    return c.json({
      data: {
        eventName: found.event.EventName,
        clubName: found.event.clubName,
        collegeName: found.event.club.collegeName,
        startDate: found.event.startDate,
        profilePic: found.user.profileAvatar,
        approvalStatus: found.event.applicationStatus === 'cancelled' ? 'cancelled' : found.approvalStatus,
        paymentStatus: found.paymentStatus,
        // Same rule as checkInPass: only a pass the scanner would accept is valid.
        ticketValid: found.event.applicationStatus !== 'cancelled' && found.approvalStatus === 'approved'
          && !['PENDING', 'REJECTED'].includes(String(found.paymentStatus).toUpperCase()),
        venue: found.event.Venue,
        posterUrl: found.event.posterUrl,
      },
    }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /user-details ─────────────────────────────────────────

router.get('/user-details', async (c) => {
  const requestId = generateRequestId();
  // c.req.query already URL-decodes; trim whitespace only
  const id = (c.req.query('id') ?? '').trim();
  if (!id) return c.json({ status: 'error', message: 'Pass ID is required', requestId }, 400);
  if (!id.startsWith('Z')) return c.json({ status: 'invalid', message: 'Invalid pass ID format', requestId }, 400);

  const prisma = c.get('prisma');
  try {
    const registration = await prisma.userEvents.findFirst({
      where: { uniquePassId: { equals: id, mode: 'insensitive' } },
      select: {
        uniquePassId: true, joinedAt: true, paymentStatus: true,
        event: { select: { EventName: true } },
        user: {
          select: {
            id: true, name: true, email: true, collegeName: true,
            course: true, year: true, profileAvatar: true,
          },
        },
      },
    });
    if (!registration) {
      return c.json({ status: 'error', message: 'Registration not found', data: {}, requestId }, 404);
    }
    return c.json({
      status: 'success',
      data: {
        passId: registration.uniquePassId,
        eventName: registration.event?.EventName ?? '',
        joinedAt: registration.joinedAt,
        paymentStatus: registration.paymentStatus,
        user: registration.user,
      },
      requestId,
    }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── Announcements ─────────────────────────────────────────────
// The frontend sends the announcement id as ?id=; Express read ?annId=. Accept both.

const annIdFrom = (c: any): string => String(c.req.query('annId') || c.req.query('id') || '');

/**
 * Reads an announcement's title and text. The app sends Title/Description; the
 * website sends title/description (and its deadline prompt sends content).
 */
export const announcementFields = (body: any): { title: string; description: string } => {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return {
    title: text(body?.Title) || text(body?.title),
    description: text(body?.Description) || text(body?.description) || text(body?.content),
  };
};

router.get('/getAnn/:eventId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } });
    if (!event) return c.json({ msg: 'no event found' }, 404);
    const data = await prisma.eventAnnouncement.findMany({ where: { eventId }, orderBy: { createdAt: 'desc' } });
    return c.json({ msg: 'announcements fetched', data }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

router.post('/announcement/:eventId', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const { title: Title, description: Description } = announcementFields(await readJson(c));
  if (!Title || !Description) return c.json({ msg: 'title and description are required' }, 400);
  const prisma = c.get('prisma');
  try {
    const data = await prisma.eventAnnouncement.create({ data: { Title, Description, eventId } });
    const event = await prisma.event.findUnique({
      where: { id: eventId },
      select: { EventName: true, applicationStatus: true, attendees: { select: { userId: true } } },
    });
    if (event) {
      c.executionCtx.waitUntil(notifyEventAnnouncement(prisma, getFcmCfg(c), {
        eventId,
        eventName: event.EventName,
        title: String(Title ?? ''),
        body: String(Description ?? ''),
        authorId: c.get('userId'),
        userIds: event.attendees.map((row: { userId: string }) => row.userId),
      }));
    }
    return c.json({ msg: 'Announcement published', data }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

router.put('/announcement/:eventId', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const annId = annIdFrom(c);
  if (!annId) return c.json({ msg: 'announcement id (annId) required in query' }, 400);
  const { title: Title, description: Description } = announcementFields(await readJson(c));
  const prisma = c.get('prisma');
  try {
    const ann = await prisma.eventAnnouncement.findUnique({ where: { id: annId } });
    if (!ann || ann.eventId !== eventId) return c.json({ msg: 'announcement not found for this event' }, 404);
    const data = await prisma.eventAnnouncement.update({
      where: { id: annId },
      data: { Title: Title || ann.Title, Description: Description || ann.Description },
    });
    return c.json({ msg: 'announcement updated', data }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

router.delete('/announcement/:eventId', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const annId = annIdFrom(c);
  if (!annId) return c.json({ msg: 'announcement id (annId) required in query' }, 400);
  const prisma = c.get('prisma');
  try {
    const ann = await prisma.eventAnnouncement.findUnique({ where: { id: annId } });
    if (!ann || ann.eventId !== eventId) return c.json({ msg: 'announcement not found for this event' }, 404);
    await prisma.eventAnnouncement.delete({ where: { id: annId } });
    return c.json({ msg: 'announcement deleted' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── Gallery ───────────────────────────────────────────────────

router.get('/:eventId/gallery', async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } });
    if (!event) return jsonError(c, requestId, 'Event not found', 404);
    const data = await prisma.eventGallery.findMany({ where: { eventId }, orderBy: { createdAt: 'desc' } });
    return c.json({ msg: 'Gallery fetched successfully', data }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.post('/:eventId/gallery', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const { imageUrl, caption } = await readJson(c);
  if (!imageUrl) return jsonError(c, requestId, 'Image URL is required', 400);
  const prisma = c.get('prisma');
  try {
    const data = await prisma.eventGallery.create({ data: { imageUrl, caption: caption || '', eventId } });
    return c.json({ msg: 'Image added to gallery', data }, 201);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.put('/:eventId/gallery', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const galleryId = c.req.query('galleryId');
  if (!galleryId) return jsonError(c, requestId, 'Gallery ID is required in query parameters', 400);
  const { imageUrl, caption } = await readJson(c);
  const prisma = c.get('prisma');
  try {
    const existing = await prisma.eventGallery.findFirst({ where: { id: galleryId, eventId } });
    if (!existing) return jsonError(c, requestId, 'Gallery item not found for this event', 404);
    const data = await prisma.eventGallery.update({
      where: { id: galleryId },
      data: {
        imageUrl: imageUrl ?? existing.imageUrl,
        caption: caption !== undefined ? caption : existing.caption,
      },
    });
    return c.json({ msg: 'Gallery item updated', data }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.delete('/:eventId/gallery', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const galleryId = c.req.query('galleryId');
  if (!galleryId) return jsonError(c, requestId, 'Gallery ID is required in query parameters', 400);
  const prisma = c.get('prisma');
  try {
    const existing = await prisma.eventGallery.findFirst({ where: { id: galleryId, eventId } });
    if (!existing) return jsonError(c, requestId, 'Gallery item not found for this event', 404);
    await prisma.eventGallery.delete({ where: { id: galleryId } });
    return c.json({ msg: 'Gallery item deleted successfully' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── Judges ────────────────────────────────────────────────────

router.get('/:eventId/judges', async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    c.header('Cache-Control', 'private, no-store');
    if (!(await canViewEventDetails(c, eventId))) return jsonError(c, requestId, 'Event not found', 404);
    const data = await prisma.judges.findMany({ where: { eventId }, orderBy: { createdAt: 'desc' } });
    return c.json({ msg: 'Judges fetched successfully', data }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.post('/:eventId/judges', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const { name, description, achievement } = await readJson(c);
  if (!name || !description || !achievement) {
    return jsonError(c, requestId, 'Name, description, and achievement are required', 400);
  }
  const prisma = c.get('prisma');
  try {
    const data = await prisma.judges.create({ data: { name, description, achievement, eventId } });
    return c.json({ msg: 'Judge added successfully', data }, 201);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.put('/:eventId/judges/:judgeId', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const judgeId = c.req.param('judgeId');
  const { name, description, achievement } = await readJson(c);
  const prisma = c.get('prisma');
  try {
    const existing = await prisma.judges.findFirst({ where: { id: judgeId, eventId } });
    if (!existing) return jsonError(c, requestId, 'Judge not found for this event', 404);
    const data = await prisma.judges.update({
      where: { id: judgeId },
      data: {
        name: name ?? existing.name,
        description: description ?? existing.description,
        achievement: achievement ?? existing.achievement,
      },
    });
    return c.json({ msg: 'Judge updated successfully', data }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.delete('/:eventId/judges/:judgeId', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const judgeId = c.req.param('judgeId');
  const prisma = c.get('prisma');
  try {
    const existing = await prisma.judges.findFirst({ where: { id: judgeId, eventId } });
    if (!existing) return jsonError(c, requestId, 'Judge not found for this event', 404);
    await prisma.judges.delete({ where: { id: judgeId } });
    return c.json({ msg: 'Judge deleted successfully' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── PUT /event/:id ────────────────────────────────────────────

const UPDATABLE_EVENT_FIELDS = [
  'EventName', 'description', 'tagline', 'EventMode', 'EventType',
  'EventUrl', 'Venue', 'TeamSize', 'prizes', 'startDate', 'endDate',
  'applicationStartDate', 'applicationEndDate', 'collegeStudentsOnly',
  'contactEmail', 'contactPhone', 'participationFee', 'posterUrl',
  'link1', 'link2', 'link3', 'whatsappLink', 'qrCodeUrl', 'maxParticipants',
  'eventHeaderImage', 'Form', 'Fees', 'desiredSponsors', 'acceptanceBased', 'isPaid', 'coreTeamOnly', 'chatEnabled',
];

router.put('/event/:eventId', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const body = await readJson(c);
  if ('chatEnabled' in body && typeof body.chatEnabled !== 'boolean') {
    return jsonError(c, requestId, 'chatEnabled must be a boolean', 400);
  }
  if ('coreTeamOnly' in body && typeof body.coreTeamOnly !== 'boolean') {
    return jsonError(c, requestId, 'coreTeamOnly must be a boolean', 400);
  }
  const updateData: Record<string, any> = {};
  if ('templateDetails' in body) {
    const parsed = templateDetailsSchema.safeParse(body.templateDetails);
    if (!parsed.success) return jsonError(c,requestId,'Invalid event template details',400);
    updateData.templateDetails = parsed.data;
  }
  if ('livestream' in body) {
    const parsed = streamSchema.nullable().safeParse(body.livestream);
    if (!parsed.success) return jsonError(c,requestId,'Invalid livestream',400);
    const data = parsed.data;
    const where = {eventId_slot:{eventId,slot:'main'}};
    const old = await c.get('prisma').eventLivestream.findUnique({where});
    if (!data && old && !old.cancelled) {
      updateData.livestreams = {update:{where,data:{cancelled:true,revision:{increment:1}}}};
    } else if (data && (!old || old.cancelled || old.videoId !== data.videoId ||
      old.title !== data.title || +old.startsAt !== +data.startsAt || old.restricted !== data.restricted ||
      old.notify !== data.notify || old.reminderMinutes !== data.reminderMinutes)) {
      updateData.livestreams = {upsert:{where,create:data,update:{...data,cancelled:false,revision:{increment:1}}}};
    }
  }
  for (const field of UPDATABLE_EVENT_FIELDS) {
    if (field in body) updateData[field] = body[field];
  }
  if ('tags' in body) {
    const tagResult = parseTags(body.tags);
    if (!tagResult.ok) return jsonError(c, requestId, tagResult.msg, 400);
    updateData.tags = tagResult.tags;
  }
  // The website edit form sends the same date names used for creation.
  if ('eventStartDate' in body && !('startDate' in body)) updateData.startDate = body.eventStartDate;
  if ('eventEndDate' in body && !('endDate' in body)) updateData.endDate = body.eventEndDate;
  if (Object.keys(updateData).length === 0 && !('customQuestions' in body)) {
    return c.json({ msg: 'No valid fields provided for update' }, 400);
  }
  if (Array.isArray(body.customQuestions)) {
    updateData.customQuestions = {
      deleteMany: {},
      create: body.customQuestions.map((q: any) => ({
        label: q.label, type: q.type || 'text', options: q.options || [],
        required: q.required || false, sortOrder: q.sortOrder || 0,
      })),
    };
  }
  const prisma = c.get('prisma');
  try {
    const previous = await prisma.event.findUnique({ where: { id: eventId }, select: { startDate: true, endDate: true, Venue: true, EventMode: true, whatsappLink: true, coreTeamOnly: true, collegeStudentsOnly: true, acceptanceBased: true } });
    if (!previous) return c.json({ msg: 'Event not found' }, 404);
    const { updated, promotions } = updateData.maxParticipants !== undefined ? await prisma.$transaction(async (tx) => {
      const current = await lockEventRegistration(tx, eventId);
      const updated = await tx.event.update({ where: { id: eventId }, data: updateData, select: eventSelectBase });
      const promotions = current && current.maxParticipants !== updated.maxParticipants
        ? await promoteWaitlist(tx, updated) : [];
      return { updated, promotions };
    }) : { updated: await prisma.event.update({ where: { id: eventId }, data: updateData, select: eventSelectBase }), promotions: [] };
    deliverPromotions(c, eventId, promotions);
    if ('chatEnabled' in updateData) forgetLobbyAccess(eventId);
    const same =(left: unknown, right: unknown) => String(left ?? '') === String(right ?? '');
    const previousWhatsApp = previous.whatsappLink?.trim() || '';
    const updatedWhatsApp = updated.whatsappLink?.trim() || '';
    const whatsappChange = previousWhatsApp === updatedWhatsApp ? undefined
      : !updatedWhatsApp ? 'removed' as const
      : previousWhatsApp ? 'changed' as const : 'added' as const;
    const change = {
      startChanged: !same(previous.startDate, updated.startDate),
      endChanged: !same(previous.endDate, updated.endDate),
      venueChanged: !same(previous.Venue, updated.Venue),
      modeChanged: !same(previous.EventMode, updated.EventMode),
      accessChanged: previous.coreTeamOnly !== updated.coreTeamOnly || previous.collegeStudentsOnly !== updated.collegeStudentsOnly || previous.acceptanceBased !== updated.acceptanceBased,
      startDate: updated.startDate,
      endDate: updated.endDate,
      venue: updated.Venue,
      mode: updated.EventMode,
      whatsappChange,
    };
    if (!isScheduled(updated) && (change.startChanged || change.endChanged || change.venueChanged || change.modeChanged || change.accessChanged || change.whatsappChange)) {
      c.executionCtx.waitUntil(notifyEventChanges(prisma, getFcmCfg(c), eventId, updated.EventName, change));
    }
    return c.json({ msg: 'Event updated successfully', response: mapEventFees(updated) }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] updateEvent error`, { error: err.message });
    return c.json({ msg: 'Internal server error' }, 500);
  }
});

// ── DELETE /event/:id ─────────────────────────────────────────

router.delete('/event/:id', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  try {
    const existing = await prisma.event.findUnique({
      where: { id: eventId },
      select: { EventName: true, clubId: true, coreTeamOnly: true, applicationStatus: true, attendees: { select: { userId: true } } },
    });
    const followers = existing && !existing.coreTeamOnly
      ? await prisma.clubFollow.findMany({ where: { clubId: existing.clubId }, select: { userId: true } }) : [];
    await prisma.$transaction([
      prisma.registrationAnswer.deleteMany({ where: { eventId } }),
      prisma.eventCustomQuestion.deleteMany({ where: { eventId } }),
      prisma.eventAnnouncement.deleteMany({ where: { eventId } }),
      prisma.eventGallery.deleteMany({ where: { eventId } }),
      prisma.judges.deleteMany({ where: { eventId } }),
      prisma.speakers.deleteMany({ where: { eventId } }),
      prisma.userEvents.deleteMany({ where: { eventId } }),
      prisma.teamMember.deleteMany({ where: { team: { eventId } } }),
      prisma.team.deleteMany({ where: { eventId } }),
      prisma.scheduleSession.deleteMany({ where: { scheduleDay: { eventId } } }),
      prisma.scheduleDay.deleteMany({ where: { eventId } }),
      prisma.event.delete({ where: { id: eventId } }),
    ]);
    if (existing && existing.applicationStatus !== 'cancelled') {
      c.executionCtx.waitUntil(notifyEventCancelled(prisma, getFcmCfg(c), {
        id: eventId,
        name: existing.EventName,
        userIds: [...existing.attendees, ...followers].map((row: { userId: string }) => row.userId),
      }));
    }
    return c.json({ msg: 'Event deleted successfully' }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] deleteEvent error`, { error: err.message });
    return c.json({ msg: 'Internal server error' }, 500);
  }
});

// ── Event queue (acceptance-based registrations) ──────────────

router.get('/eventQueue/:eventId', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    const { user, event, allowed } = await managesEventClub(prisma, eventId, c.get('userId'));
    if (!user) return c.json({ msg: 'User not found' }, 404);
    if (!event) return c.json({ msg: 'Event not found' }, 404);
    if (!allowed) {
      return c.json({ msg: 'Access denied. Only club heads or core members can view the event queue' }, 403);
    }

    const queueEntries = await prisma.eventQueue.findMany({ where: { eventId }, orderBy: { createdAt: 'asc' } });
    const userIds = queueEntries.map((q) => q.userId);
    const [registrationAnswers, registrationInfo] = await Promise.all([
      prisma.registrationAnswer.findMany({
        where: { eventId, userId: { in: userIds } },
        select: { question: true, answer: true, userId: true },
      }),
      prisma.userEvents.findMany({
        where: { eventId, userId: { in: userIds } },
        select: {
          userId: true, uniquePassId: true, paymentStatus: true, paymentScreenshotUrl: true,
          paymentVerifiedAt: true, joinedAt: true,
          user: { select: { name: true, email: true, collegeName: true } },
        },
      }),
    ]);

    const queue = queueEntries.map((entry) => ({
      ...entry,
      registration: registrationInfo.find((r) => r.userId === entry.userId),
      registrationAnswers: registrationAnswers.filter((a) => a.userId === entry.userId),
    }));
    return c.json({ msg: 'Event queue fetched successfully', total: queueEntries.length, queue }, 200);
  } catch (err: any) {
    return c.json({ msg: 'Internal server error' }, 500);
  }
});


const decisionSchema = z.object({
  userId: z.string().min(1).optional(),
  userIds: z.array(z.string().min(1)).min(1).max(5000).optional(),
  accepted: z.boolean(),
}).refine((body) => Boolean(body.userId) !== Boolean(body.userIds));

router.put('/eventQueue/:eventId/approve', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const parsed = decisionSchema.safeParse(await readJson(c));
  if (!parsed.success) return c.json({ msg: 'Select registrants and an approval decision' }, 400);
  const { userId, userIds, accepted } = parsed.data;
  const ids = userIds ?? [userId!];
  const prisma = c.get('prisma');
  const { event, allowed } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!allowed) return c.json({ msg: 'Only event organizers can decide registrations' }, 403);

  const result = await prisma.$transaction(async (tx) => {
    const currentEvent = await lockEventRegistration(tx, eventId);
    if (!currentEvent) return null;
    if (currentEvent.applicationStatus === 'cancelled') return { cancelled: true } as const;
    const pending = await tx.userEvents.findMany({
      where: { eventId, userId: { in: ids }, approvalStatus: 'pending' },
      orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
      select: { userId: true },
    });
    let available = pending.length;
    if (accepted && currentEvent.maxParticipants != null) {
      const approved = await tx.userEvents.count({ where: { eventId, approvalStatus: 'approved' } });
      available = Math.max(0, currentEvent.maxParticipants - approved);
    }
    if (accepted && eventHasEnded(currentEvent)) available = 0;
    const updatedUserIds = pending.slice(0, available).map(({ userId }) => userId);
    if (updatedUserIds.length) {
      await tx.userEvents.updateMany({
        where: { eventId, userId: { in: updatedUserIds }, approvalStatus: 'pending' },
        data: { approvalStatus: accepted ? 'approved' : 'rejected', approvalSource: 'manual' },
      });
      await tx.eventQueue.deleteMany({ where: { eventId, userId: { in: updatedUserIds } } });
    }
    const promotions = !accepted && updatedUserIds.length ? await promoteWaitlist(tx, currentEvent) : [];
    return { updatedUserIds, promotions, capacityBlocked: pending.length > updatedUserIds.length, emailEvent: currentEvent };
  });
  if (!result) return c.json({ msg: 'Event not found' }, 404);
  if ('cancelled' in result && result.cancelled) return c.json({ msg: 'This event was cancelled' }, 409);
  if (!result.updatedUserIds.length && userId) {
    return result.capacityBlocked
      ? c.json({ msg: 'No seats available, or the event has ended' }, 409)
      : c.json({ msg: 'No pending registration found' }, 404);
  }
  const { updatedUserIds, promotions, capacityBlocked } = result;
  deliverPromotions(c, eventId, promotions);
  if (accepted && result.emailEvent && !result.emailEvent.isPaid) {
    for (const id of updatedUserIds) queueRegistrationEmail(c, prisma, result.emailEvent, id);
  }
  if (updatedUserIds.length) {
    c.executionCtx.waitUntil(sendToMany(prisma as unknown as AppPrismaClient, getFcmCfg(c), {
      userIds: updatedUserIds,
      type: 'event_approval',
      push: true,
      message: { title: accepted ? 'Registration approved' : 'Registration declined',
      body: accepted ? 'You were approved for ' + event.EventName + '.' : 'Your registration for ' + event.EventName + ' was declined.',
      data: { eventId, route: '/events/' + eventId } },
    }));
    if (accepted && userId) c.executionCtx.waitUntil(notifyFollowersOfRegistration(prisma, getFcmCfg(c), { userId, eventId, eventName: event.EventName }));
  }
  return c.json({ msg: accepted ? 'Registrations approved' : 'Registrations declined', updatedUserIds, capacityBlocked }, 200);
});

router.get('/eventQueue/:eventId/insights', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  const { event, allowed, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!allowed) return c.json({ msg: 'Only event organizers can view insights' }, 403);
  const [settings, statuses, checkedIn, ratings, autoApprovedCount, autoApproved] = await Promise.all([
    prisma.event.findUnique({ where: { id: eventId }, select: { acceptanceBased: true, isPaid: true, autoApproveSameCollege: true, maxParticipants: true } }),
    prisma.userEvents.groupBy({ by: ['approvalStatus'], where: { eventId }, _count: { _all: true } }),
    prisma.userEvents.count({ where: { eventId, approvalStatus: 'approved', checkedInAt: { not: null } } }),
    prisma.userEvents.groupBy({ by: ['eventRating'], where: { eventId, eventRating: { not: null } }, _count: { _all: true } }),
    prisma.userEvents.count({ where: { eventId, approvalSource: 'same_college', approvalStatus: 'approved' } }),
    prisma.userEvents.findMany({
      where: { eventId, approvalSource: 'same_college', approvalStatus: 'approved' },
      orderBy: [{ joinedAt: 'desc' }, { userId: 'asc' }], take: 50,
      select: { userId: true, user: { select: { name: true, collegeName: true } } },
    }),
  ]);
  const counts = Object.fromEntries(statuses.map((row) => [row.approvalStatus, row._count._all]));
  const ratingCount = ratings.reduce((sum, row) => sum + row._count._all, 0);
  const ratingAverage = ratingCount
    ? ratings.reduce((sum, row) => sum + (row.eventRating ?? 0) * row._count._all, 0) / ratingCount
    : null;
  const approved = counts.approved ?? 0;
  return c.json({
    settings: { ...settings, canEdit: manager && event.applicationStatus !== 'cancelled' }, counts, checkedIn, autoApprovedCount, autoApproved, ratingCount, ratingAverage,
    showUpRate: approved ? checkedIn / approved : null,
    ratingDistribution: ratings.map((row) => ({ rating: row.eventRating, count: row._count._all })),
  });
});

router.put('/eventQueue/:eventId/settings', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const parsed = z.object({ autoApproveSameCollege: z.boolean() }).safeParse(await readJson(c));
  if (!parsed.success) return c.json({ msg: 'Choose whether same-college auto-approval is enabled' }, 400);
  const prisma = c.get('prisma');
  const { event, manager } = await managesEventClub(prisma, eventId, c.get('userId'));
  if (!event) return c.json({ msg: 'Event not found' }, 404);
  if (!manager) return c.json({ msg: 'Only event organizers can change approval settings' }, 403);
  const result = await prisma.$transaction(async (tx) => {
    const current = await lockEventRegistration(tx, eventId);
    if (!current || current.applicationStatus === 'cancelled') return null;
    if (parsed.data.autoApproveSameCollege && (!current.acceptanceBased || current.isPaid || isPlaceholderCollege(current.university))) return null;
    return tx.event.update({ where: { id: eventId }, data: parsed.data, select: { autoApproveSameCollege: true } });
  });
  return result ? c.json(result, 200) : c.json({ msg: 'Auto-approval requires a free approval-based event with a named college' }, 409);
});

router.get('/my-upcoming-reminders', authMiddleware, async (c) => {
  const prisma = c.get('prisma');
  const now = Date.now();
  const from = new Date(now - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const registrations = await prisma.userEvents.findMany({
    where: { userId: c.get('userId'), approvalStatus: 'approved', paymentStatus: 'CONFIRMED', event: { startDate: { gte: from }, applicationStatus: { not: 'cancelled' } } },
    orderBy: { event: { startDate: 'asc' } }, take: 100,
    select: { event: { select: { id: true, EventName: true, startDate: true, Venue: true } } },
  });
  const events = registrations.flatMap(({ event }) => {
    const start = eventTime(event.startDate, 'start');
    return start !== null && start > now ? [{
      eventId: event.id, eventName: event.EventName, startDate: new Date(start).toISOString(), venue: event.Venue,
    }] : [];
  });
  return c.json({ events });
});

router.get('/event/:id/feedback', authMiddleware, async (c) => {
  const prisma = c.get('prisma');
  const eventId = c.req.param('id');
  const registration = await prisma.userEvents.findUnique({
    where: { userId_eventId: { userId: c.get('userId'), eventId } },
    select: { approvalStatus: true, eventRating: true, event: { select: { endDate: true, applicationStatus: true } } },
  });
  const eligible = Boolean(registration?.approvalStatus === 'approved' && registration.event.applicationStatus !== 'cancelled' && eventHasEnded(registration.event));
  return c.json({ eligible, rating: eligible ? registration?.eventRating ?? null : null });
});

router.put('/event/:id/feedback', authMiddleware, async (c) => {
  const parsed = z.object({ rating: z.number().int().min(1).max(10) }).safeParse(await readJson(c));
  if (!parsed.success) return c.json({ msg: 'Choose a rating from 1 to 10' }, 400);
  const eventId = c.req.param('id');
  const prisma = c.get('prisma');
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { endDate: true, applicationStatus: true } });
  if (!event || event.applicationStatus === 'cancelled' || !eventHasEnded(event)) return c.json({ msg: 'Feedback opens after the event' }, 409);
  const result = await prisma.userEvents.updateMany({
    where: { userId: c.get('userId'), eventId, approvalStatus: 'approved' },
    data: { eventRating: parsed.data.rating },
  });
  if (!result.count) return c.json({ msg: 'Only approved registrants can rate this event' }, 403);
  return c.json({ rating: parsed.data.rating }, 200);
});


const csvCell = (v: unknown): string => {
  if (v == null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// Filters shared by the attendee list, its CSV and its email export:
//   q=         name, email, college, course, pass ID or any registration answer
//   checkedIn= yes | no
//   payment=   CONFIRMED | PENDING | REJECTED   (rows with no status count as CONFIRMED)
//   approval=  pending | approved | rejected    (acceptance-based events)
type AttendeeFilters = { where: any; filtered: boolean; key: string };

const PAYMENT_FILTERS = ['CONFIRMED', 'PENDING', 'REJECTED'];
const APPROVAL_FILTERS = ['pending', 'approved', 'rejected', 'waitlisted'];

async function attendeeFilters(prisma: any, eventId: string, query: (k: string) => string | undefined): Promise<AttendeeFilters> {
  const q = (query('q') ?? '').trim().slice(0, 100);
  const checkedIn = (query('checkedIn') ?? '').toLowerCase();
  const payment = (query('payment') ?? '').toUpperCase();
  const approval = (query('approval') ?? '').toLowerCase();

  const and: any[] = [];
  if (q) {
    const contains = { contains: q, mode: 'insensitive' as const };
    const answerMatches = await prisma.registrationAnswer.findMany({
      where: { eventId, answer: contains },
      select: { userId: true },
      distinct: ['userId'],
      take: 1000,
    });
    and.push({
      OR: [
        { user: { name: contains } },
        { user: { email: contains } },
        { user: { collegeName: contains } },
        { user: { course: contains } },
        { uniquePassId: contains },
        ...(answerMatches.length ? [{ userId: { in: answerMatches.map((a: any) => a.userId) } }] : []),
      ],
    });
  }
  if (checkedIn === 'yes') and.push({ checkedInAt: { not: null } });
  if (checkedIn === 'no') and.push({ checkedInAt: null });
  if (PAYMENT_FILTERS.includes(payment)) {
    and.push(payment === 'CONFIRMED'
      ? { OR: [{ paymentStatus: 'CONFIRMED' }, { paymentStatus: null }] }
      : { paymentStatus: payment });
  }
  if (APPROVAL_FILTERS.includes(approval)) and.push({ approvalStatus: approval });

  const key = [q, checkedIn === 'yes' || checkedIn === 'no' ? checkedIn : '', PAYMENT_FILTERS.includes(payment) ? payment : '', APPROVAL_FILTERS.includes(approval) ? approval : ''].join('|');
  return { where: and.length ? { eventId, AND: and } : { eventId }, filtered: and.length > 0, key };
}

router.get('/participants/:eventId', adminCoreAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    const format = c.req.query('format');
    // Independent queries run together (these three used to run one after
    // another). The email export needs no questions.
    const [event, filters, customQuestions] = await Promise.all([
      prisma.event.findUnique({ where: { id: eventId }, select: { id: true, isPaid: true } }),
      attendeeFilters(prisma, eventId, (k) => c.req.query(k)),
      format === 'emails'
        ? Promise.resolve([] as any[])
        : prisma.eventCustomQuestion.findMany({ where: { eventId }, orderBy: { sortOrder: 'asc' } }),
    ]);
    if (!event) return c.json({ message: 'Event not found' }, 404);
    // Payment columns/fields only mean something for paid events.
    const isPaid = Boolean(event.isPaid);
    const { where, filtered, key } = filters;

    if (format === 'emails') {
      // For "Email all": every matching attendee's address, not one page.
      const rows = await prisma.userEvents.findMany({
        where, orderBy: { joinedAt: 'desc' }, take: 5000,
        select: { user: { select: { email: true } } },
      });
      const emails = [...new Set(rows.map((r: any) => r.user?.email).filter(Boolean))];
      return c.json({ emails, total: emails.length }, 200);
    }

    if (format === 'csv') {
      const sinceParam = c.req.query('since');
      let since: Date | null = null;
      if (sinceParam) {
        since = new Date(sinceParam);
        if (Number.isNaN(since.getTime())) return c.json({ message: 'Invalid since timestamp' }, 400);
      }

      const [latest, total] = await Promise.all([
        prisma.userEvents.findFirst({ where, orderBy: { joinedAt: 'desc' }, select: { joinedAt: true } }),
        prisma.userEvents.count({ where }),
      ]);
      // Columns depend on isPaid and rows on the filters, so both are part of
      // the ETag: a cached CSV with other columns/rows must not be served.
      const etag = `${latest ? `${total}-${latest.joinedAt.getTime()}` : `0-${total}`}-${isPaid ? 'p' : 'f'}${filtered ? `-${key}` : ''}`;
      if (c.req.header('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-cache' } });
      }

      const rows = await prisma.userEvents.findMany({
        where: since ? { AND: [where, { joinedAt: { gt: since } }] } : where,
        orderBy: { joinedAt: 'desc' },
        select: {
          joinedAt: true, uniquePassId: true, paymentStatus: true, paymentScreenshotUrl: true, checkedInAt: true,
          user: { select: { id: true, name: true, email: true, collegeName: true } },
        },
      });
      // Answers belong to custom questions (deleted with them), so none exist without any.
      const answers = customQuestions.length === 0 ? [] : await prisma.registrationAnswer.findMany({
        where: { eventId, userId: { in: rows.map((r: any) => r.user.id).filter(Boolean) } },
      });
      const byUser: Record<string, Record<string, string>> = {};
      for (const a of answers) (byUser[a.userId] ??= {})[a.questionId] = a.answer;

      const header = [
        'User ID', 'Name', 'Email', 'College', 'Joined At', 'Pass ID',
        ...(isPaid ? ['Payment Status', 'Payment Screenshot URL'] : []),
        'Checked In At',
        ...customQuestions.map((q: any) => q.label),
      ];
      const lines = [header.map(csvCell).join(',')];
      for (const r of rows as any[]) {
        const u = r.user;
        const ua = (u.id && byUser[u.id]) || {};
        lines.push([
          u.id ?? '', u.name ?? '', u.email ?? '', u.collegeName ?? '', r.joinedAt.toISOString(),
          r.uniquePassId ?? '',
          ...(isPaid ? [r.paymentStatus ?? 'CONFIRMED', r.paymentScreenshotUrl ?? ''] : []),
          r.checkedInAt ? r.checkedInAt.toISOString() : '',
          ...customQuestions.map((q: any) => ua[q.id] || ''),
        ].map(csvCell).join(','));
      }
      return new Response('﻿' + lines.join('\n') + '\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="participants_${eventId}.csv"`,
          ETag: etag,
          'Cache-Control': 'no-cache',
        },
      });
    }

    const page = Math.max(parseInt(c.req.query('page') ?? '1') || 1, 1);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 100);

    const [participants, total, totalAll] = await Promise.all([
      prisma.userEvents.findMany({
        where,
        take: limit,
        skip: (page - 1) * limit,
        orderBy: { joinedAt: 'desc' },
        select: {
          joinedAt: true, uniquePassId: true, checkedInAt: true, approvalStatus: true,
          ...(isPaid ? { paymentStatus: true, paymentScreenshotUrl: true } : {}),
          user: { select: { id: true, name: true, email: true, collegeName: true, course: true, year: true } },
        },
      }),
      prisma.userEvents.count({ where }),
      filtered ? prisma.userEvents.count({ where: { eventId } }) : Promise.resolve(null),
    ]);
    const answers = customQuestions.length === 0 ? [] : await prisma.registrationAnswer.findMany({
      where: { eventId, userId: { in: participants.map((p: any) => p.user?.id).filter(Boolean) } },
      include: { question: { select: { label: true } } },
    });
    const answersByUser: Record<string, { label: string; answer: string }[]> = {};
    for (const a of answers as any[]) (answersByUser[a.userId] ??= []).push({ label: a.question.label, answer: a.answer });

    return c.json({
      msg: 'participants fetched',
      data: participants.map((p: any) => ({
        joinedAt: p.joinedAt,
        passId: p.uniquePassId,
        checkedInAt: p.checkedInAt,
        approvalStatus: p.approvalStatus ?? null,
        ...(isPaid ? { paymentStatus: p.paymentStatus ?? 'CONFIRMED', paymentScreenshotUrl: p.paymentScreenshotUrl ?? null } : {}),
        user: p.user,
        customAnswers: (p.user?.id && answersByUser[p.user.id]) || [],
      })),
      // Event-level info so clients can match the CSV's columns on every
      // page: payment columns only for paid events, and every custom
      // question in its configured order.
      isPaid,
      questions: customQuestions.map((qq: any) => qq.label),
      pagination: {
        page, limit, total, totalPages: Math.ceil(total / limit),
        totalAll: totalAll ?? total,
      },
    }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] participants error`, { error: err.message, eventId });
    return jsonError(c, requestId, 'Internal server error', 500);
  }
});

// ── Schedule ──────────────────────────────────────────────────
// Ported from Express. Managing sessions is open to the club's founder/core
// members and the event's creator.

const canManageSchedule = async (prisma: any, eventId: string, userId: string) => {
  const { event, manager } = await managesEventClub(prisma, eventId, userId);
  if (!event) return { status: 404 as const, msg: 'Event not found' };
  if (manager) return null;
  const creator = await prisma.event.findUnique({ where: { id: eventId }, select: { createdById: true } });
  if (creator?.createdById === userId) return null;
  return { status: 403 as const, msg: 'Access denied. Only club heads, core members, or event creators can manage this event.' };
};

router.get('/schedule/:eventId', async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    c.header('Cache-Control', 'private, no-store');
    if (!(await canViewEventDetails(c, eventId))) return jsonError(c, requestId, 'Event not found', 404);
    const days = await withRetry(() => prisma.scheduleDay.findMany({
      where: { eventId },
      include: { sessions: true },
      orderBy: { day: 'asc' as const },
    }));
    if (days.length === 0) {
      return c.json({ response: [{ id: 'default-day-1', day: 1, date: 'Day 1', name: 'Day 1', sessions: [] }] }, 200);
    }
    return c.json({ response: days }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.post('/schedule/:eventId/session', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const body = await readJson(c);
  const { day, time, title, description, location, speakers } = body ?? {};

  const dayNum = Number(day);
  if (!Number.isInteger(dayNum) || dayNum < 1) return c.json({ msg: 'day must be a positive integer' }, 400);
  if (!time || !title || !location) return c.json({ msg: 'time, title and location are required' }, 400);

  const prisma = c.get('prisma');
  try {
    const denied = await canManageSchedule(prisma, eventId, c.get('userId'));
    if (denied) return c.json({ msg: denied.msg }, denied.status);

    const scheduleDay = await prisma.scheduleDay.upsert({
      where: { eventId_day: { eventId, day: dayNum } },
      create: { eventId, day: dayNum, date: `Day ${dayNum}`, name: `Day ${dayNum}` },
      update: {},
    });
    const session = await prisma.scheduleSession.create({
      data: {
        scheduleDayId: scheduleDay.id,
        time, title, location,
        description: description || '',
        speakers: speakers || [],
      },
    });
    return c.json({ msg: 'Session added', response: session }, 201);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

router.put('/schedule/:eventId/session/:sessionId', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const sessionId = c.req.param('sessionId');
  const body = await readJson(c);
  const parsed = z.object({
    time: z.string().trim().min(1), title: z.string().trim().min(1),
    location: z.string().trim().min(1), description: z.string(), speakers: z.array(z.string()),
  }).safeParse(body);
  if (!parsed.success) return c.json({ msg: 'Valid time, title and location are required' }, 400);
  const prisma = c.get('prisma');
  const denied = await canManageSchedule(prisma, eventId, c.get('userId'));
  if (denied) return c.json({ msg: denied.msg }, denied.status);
  const updated = await prisma.scheduleSession.updateMany({
    where: { id: sessionId, scheduleDay: { eventId } }, data: parsed.data,
  });
  if (!updated.count) return c.json({ msg: 'Session not found' }, 404);
  return c.json({ msg: 'Session updated' });
});

router.delete('/schedule/:eventId/session/:sessionId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const sessionId = c.req.param('sessionId');
  const prisma = c.get('prisma');
  try {
    const denied = await canManageSchedule(prisma, eventId, c.get('userId'));
    if (denied) return c.json({ msg: denied.msg }, denied.status);

    // Only delete sessions that belong to this event's schedule.
    const { count } = await prisma.scheduleSession.deleteMany({
      where: { id: sessionId, scheduleDay: { eventId } },
    });
    if (count === 0) return c.json({ msg: 'Session not found' }, 404);
    return c.json({ msg: 'Session deleted' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── GET /friends-going?ids=a,b,c ──────────────────────────────
// Per event: total registrations plus up to 5 people the caller follows who
// registered. Batched so event lists need one request.

router.get('/friends-going', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const ids = [...new Set((c.req.query('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 50);
  if (ids.length === 0) return c.json({ events: {} }, 200);

  const prisma = c.get('prisma');
  try {
    const follows = await withRetry(() => prisma.follow.findMany({ where: { followerId: c.get('userId') }, select: { followingId: true } }));
    const followingIds = follows.map((f) => f.followingId);
    const [friendRows, totals] = await Promise.all([
      followingIds.length === 0
        ? Promise.resolve([])
        : prisma.userEvents.findMany({
          where: { eventId: { in: ids }, userId: { in: followingIds } },
          orderBy: { joinedAt: 'desc' },
          select: { eventId: true, user: { select: { id: true, name: true, profileAvatar: true } } },
        }),
      prisma.userEvents.groupBy({ by: ['eventId'], where: { eventId: { in: ids } }, _count: { _all: true } }),
    ]);

    type Friend = { id: string; name: string | null; profileAvatar: string | null };
    const events: Record<string, { total: number; friendsCount: number; friends: Friend[] }> = {};
    for (const id of ids) events[id] = { total: 0, friendsCount: 0, friends: [] };
    for (const t of totals) events[t.eventId].total = t._count._all;
    for (const r of friendRows as { eventId: string; user: Friend }[]) {
      const e = events[r.eventId];
      e.friendsCount++;
      if (e.friends.length < 5) e.friends.push(r.user);
    }
    return c.json({ events }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── QR check-in ───────────────────────────────────────────────
// Organisers (club founder/core members, event creator) scan a pass QR.
// QRs encode .../verify-event/<passId> (app) or .../verify-pass/<passId>
// (web); a bare pass id is accepted too.

const passIdFromScan = (raw: string): string => {
  if (raw.length > 2048) return '';
  const value = raw.trim();
  const last = value.includes('/') ? value.split('?')[0].replace(/\/+$/, '').split('/').pop() ?? '' : value;
  try {
    const id = decodeURIComponent(last).trim();
    return id.length <= 256 && id.toLowerCase() !== 'none' ? id : '';
  } catch { return ''; }
};

type CheckInResult = {
  httpStatus: 200 | 400 | 404 | 409;
  /** Set only when this call newly checked the pass in. */
  userId?: string;
  body: { status: string; msg: string; checkedInAt?: Date | null; attendee?: unknown };
};

/**
 * One pass, the same rules for a live scan, a manual check-in from the
 * attendee list, and an offline scan synced later. `at` is when the scan
 * happened (offline scans); it defaults to now.
 */
async function checkInPass(prisma: AppPrismaClient, eventId: string, passId: string, byUserId: string, at?: Date): Promise<CheckInResult> {
  const reg = await prisma.userEvents.findFirst({
    where: { eventId, uniquePassId: passId },
    select: {
      userId: true, checkedInAt: true, approvalStatus: true, paymentStatus: true,
      event: { select: { applicationStatus: true } },
      user: { select: { id: true, name: true, profileAvatar: true, collegeName: true } },
    },
  });
  if (!reg) return { httpStatus: 404, body: { status: 'invalid', msg: 'This pass is not for this event.' } };
  if (reg.event?.applicationStatus === 'cancelled') return { httpStatus: 409, body: { status: 'not_approved', msg: 'This event was cancelled.' } };
  if (reg.approvalStatus !== 'approved') {
    return { httpStatus: 409, body: { status: 'not_approved', msg: 'This registration has not been approved.', attendee: reg.user } };
  }
  if (['PENDING', 'REJECTED'].includes(String(reg.paymentStatus).toUpperCase())) {
    return { httpStatus: 409, body: { status: 'payment_pending', msg: 'Payment for this pass is not confirmed.', attendee: reg.user } };
  }
  if (reg.checkedInAt) {
    return { httpStatus: 200, body: { status: 'already', msg: 'Already checked in.', checkedInAt: reg.checkedInAt, attendee: reg.user } };
  }
  // Compare and set in one statement. Only the first writer sends a notification.
  const pass = { userId: reg.userId, eventId, uniquePassId: passId };
  const checkedInAt = at ?? new Date();
  const updated = await prisma.userEvents.updateMany({
    where: {
      ...pass, checkedInAt: null, approvalStatus: 'approved', paymentStatus: reg.paymentStatus,
      event: { applicationStatus: { not: 'cancelled' } },
    },
    data: { checkedInAt, checkedInById: byUserId },
  });
  if (!updated.count) {
    const current = await prisma.userEvents.findFirst({ where: pass, select: { checkedInAt: true } });
    if (current?.checkedInAt) {
      return { httpStatus: 200, body: { status: 'already', msg: 'Already checked in.', checkedInAt: current.checkedInAt, attendee: reg.user } };
    }
    return { httpStatus: 409, body: { status: 'invalid', msg: 'Registration changed. Refresh and scan again.' } };
  }
  return { httpStatus: 200, userId: reg.userId, body: { status: 'checked_in', msg: 'Checked in.', checkedInAt, attendee: reg.user } };
}

router.post('/:eventId/check-in', authMiddleware, rateLimiter(100, { scope: 'user' }), async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const body = await readJson(c);
  const passId = typeof body?.passId === 'string' ? passIdFromScan(body.passId) : '';
  if (!passId) return c.json({ status: 'invalid', msg: 'No pass found in this QR code.' }, 400);

  const prisma = c.get('prisma');
  const userId = c.get('userId');
  try {
    const denied = await canManageSchedule(prisma, eventId, userId);
    if (denied) return c.json({ msg: denied.msg }, denied.status);
    const result = await checkInPass(prisma, eventId, passId, userId);
    if (result.userId) {
      const event = await prisma.event.findUnique({ where: { id: eventId }, select: { EventName: true } });
      if (event?.EventName) {
        c.executionCtx.waitUntil(notifyCheckedIn(prisma, getFcmCfg(c), { userId: result.userId, eventId, eventName: event.EventName }));
      }
    }
    return c.json(result.body, result.httpStatus);
  } catch (err: any) {
    logger.error(`[${requestId}] check-in error`, { error: err.message, eventId });
    return jsonError(c, requestId, 'Internal server error', 500);
  }
});

// ── Offline check-in ──────────────────────────────────────────
// Before doors open the scanner downloads the roster, validates scans on the
// device without network, and posts the queued scans when back online.

router.get('/:eventId/check-in/roster', authMiddleware, rateLimiter(10, { scope: 'user' }), async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    const denied = await canManageSchedule(prisma, eventId, c.get('userId'));
    if (denied) return c.json({ msg: denied.msg }, denied.status);
    const rows = await prisma.userEvents.findMany({
      where: { eventId, event: { applicationStatus: { not: 'cancelled' } } },
      take: 10000,
      select: {
        uniquePassId: true, approvalStatus: true, paymentStatus: true, checkedInAt: true,
        user: { select: { name: true, collegeName: true } },
      },
    });
    return c.json({
      generatedAt: new Date().toISOString(),
      roster: rows.map((r: any) => ({
        passId: r.uniquePassId,
        name: r.user?.name ?? null,
        collegeName: r.user?.collegeName ?? null,
        approvalStatus: r.approvalStatus ?? null,
        paymentStatus: r.paymentStatus ?? null,
        checkedInAt: r.checkedInAt,
      })),
    }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] check-in roster error`, { error: err.message, eventId });
    return jsonError(c, requestId, 'Internal server error', 500);
  }
});

const MAX_OFFLINE_SKEW_MS = 3 * 24 * 60 * 60 * 1000;

router.post('/:eventId/check-in/batch', authMiddleware, rateLimiter(10, { scope: 'user' }), async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const body = await readJson(c);
  const items: any[] = Array.isArray(body?.items) ? body.items : [];
  if (items.length > 500) return c.json({ msg: 'Send up to 500 scans per batch.' }, 400);
  if (items.length === 0) return c.json({ msg: 'items is required' }, 400);

  const prisma = c.get('prisma');
  const userId = c.get('userId');
  try {
    const denied = await canManageSchedule(prisma, eventId, userId);
    if (denied) return c.json({ msg: denied.msg }, denied.status);

    const now = Date.now();
    const results = [];
    const checkedInIds: string[] = [];
    for (const item of items) {
      const passId = typeof item?.passId === 'string' ? passIdFromScan(item.passId) : '';
      if (!passId) {
        results.push({ passId: item?.passId ?? null, status: 'invalid', msg: 'No pass id.' });
        continue;
      }
      // Keep the real scan time, but never a future or implausibly old one.
      const scanned = item?.scannedAt ? new Date(item.scannedAt) : null;
      const at = scanned && !Number.isNaN(scanned.getTime()) && scanned.getTime() <= now && now - scanned.getTime() < MAX_OFFLINE_SKEW_MS
        ? scanned
        : undefined;
      const result = await checkInPass(prisma, eventId, passId, userId, at);
      if (result.userId) checkedInIds.push(result.userId);
      results.push({ passId, ...result.body });
    }
    if (checkedInIds.length > 0) {
      const event = await prisma.event.findUnique({ where: { id: eventId }, select: { EventName: true } });
      if (event?.EventName) {
        const fcm = getFcmCfg(c);
        c.executionCtx.waitUntil(Promise.all(checkedInIds.map((attendeeId) => notifyCheckedIn(prisma, fcm, { userId: attendeeId, eventId, eventName: event.EventName }))));
      }
    }
    return c.json({ results }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] check-in batch error`, { error: err.message, eventId });
    return jsonError(c, requestId, 'Internal server error', 500);
  }
});

router.get('/:eventId/check-in/stats', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    const denied = await canManageSchedule(prisma, eventId, c.get('userId'));
    if (denied) return c.json({ msg: denied.msg }, denied.status);
    const [registered, checkedIn] = await Promise.all([
      prisma.userEvents.count({ where: { eventId } }),
      prisma.userEvents.count({ where: { eventId, checkedInAt: { not: null } } }),
    ]);
    return c.json({ registered, checkedIn }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] check-in stats error`, { error: err.message, eventId });
    return jsonError(c, requestId, 'Internal server error', 500);
  }
});

// ── PUT /:eventId/payment — organiser confirms or rejects a payment ──
// Registrations with a screenshot are stored as CONFIRMED immediately; this
// lets organisers reject a bad screenshot (or confirm a pending one) from the
// attendee list. The attendee gets an in-app + push notification.

router.put('/:eventId/payment', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const body = await readJson(c);
  const attendeeId = typeof body?.userId === 'string' ? body.userId : '';
  const status = typeof body?.status === 'string' ? body.status.toUpperCase() : '';
  if (!attendeeId) return c.json({ msg: 'userId is required' }, 400);
  if (!['CONFIRMED', 'REJECTED'].includes(status)) return c.json({ msg: 'status must be CONFIRMED or REJECTED' }, 400);

  const prisma = c.get('prisma');
  try {
    const denied = await canManageSchedule(prisma, eventId, c.get('userId'));
    if (denied) return c.json({ msg: denied.msg }, denied.status);
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: { isPaid: true, EventName: true, id: true, clubName: true, startDate: true, endDate: true, Venue: true, EventMode: true } });
    if (!event?.isPaid) return c.json({ msg: 'This event is free.' }, 400);

    const updated = await prisma.userEvents.updateMany({
      where: { eventId, userId: attendeeId },
      data: { paymentStatus: status, paymentVerifiedAt: new Date() },
    });
    if (updated.count === 0) return c.json({ msg: 'This person is not registered for this event.' }, 404);

    c.executionCtx.waitUntil(createNotification(prisma as any, getFcmCfg(c), {
      userId: attendeeId,
      type: 'event_payment',
      title: status === 'CONFIRMED' ? 'Payment confirmed' : 'Payment not accepted',
      body: status === 'CONFIRMED'
        ? `Your payment for ${event.EventName} is confirmed. See you there!`
        : `The organisers couldn't verify your payment for ${event.EventName}. Please contact them.`,
      data: { eventId, route: `/events/${eventId}` },
      push: true,
    }));
    if (status === 'CONFIRMED') queueRegistrationEmail(c, prisma, event, attendeeId);
    return c.json({ msg: status === 'CONFIRMED' ? 'Payment confirmed' : 'Payment rejected', paymentStatus: status }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] payment decision error`, { error: err.message, eventId });
    return jsonError(c, requestId, 'Internal server error', 500);
  }
});

export default router;
