import { Hono } from 'hono';
import { readCache } from '../middleware/read-cache';
import type { HonoEnv } from '../types';
import { authMiddleware, isAdminEmail, optionalUserId } from '../middleware/auth';
import { generateRequestId, jsonError } from '../utils/response';
import { logger } from '../logger';
import { rateLimiter } from '../middleware/ratelimit';
import { founderClub, isClubManager, ownedClub, DEFAULT_HEAD_TITLE, MAX_CLUB_HEADS } from '../utils/clubAuth';
import { sameCollege } from '../utils/college';
import { addCoreMembersByEmail, parseEmails, settleLegacyClubInvites } from '../coreInvites';
import { queueClubEmail } from '../clubEmail';
import { coreInviteRevokedEmail } from '../emails/coreTeam';
import { isScheduled } from '../event-publish';
import { notifyClubDeleted } from '../utils/event-notifications';
import type { FcmConfig } from '../fcm';

const router = new Hono<HonoEnv>();

router.get('/:id/follow', authMiddleware, async (c) => {
  const prisma = c.get('prisma');
  const clubId = c.req.param('id');
  if (!await prisma.clubs.findUnique({ where: { id: clubId }, select: { id: true } })) return c.notFound();
  const follow = await prisma.clubFollow.findUnique({ where: { userId_clubId: { userId: c.get('userId'), clubId } } });
  return c.json({ following: !!follow });
});

router.put('/:id/follow', authMiddleware, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (typeof body?.following !== 'boolean') return c.json({ msg: 'following must be a boolean' }, 400);
  const prisma = c.get('prisma');
  const clubId = c.req.param('id');
  const userId = c.get('userId');
  if (!await prisma.clubs.findUnique({ where: { id: clubId }, select: { id: true } })) return c.notFound();
  if (body.following) {
    await prisma.clubFollow.upsert({ where: { userId_clubId: { userId, clubId } }, create: { userId, clubId }, update: {} });
  } else {
    await prisma.clubFollow.deleteMany({ where: { userId, clubId } });
  }
  return c.json({ following: body.following });
});

const clubSelectBase = {
  id: true, name: true, collegeName: true, collegeStudentsOnly: true,
  description: true, type: true, profilePicUrl: true,
} as const;

const publicClubSelect = {
  id: true, name: true, collegeName: true, description: true, type: true,
  profilePicUrl: true, clubContact: true, wings: true, instagram: true,
  twitter: true, linkedin: true, createdAt: true,
} as const;

// Membership lives in two places: the legacy single-club `User.clubId`
// (`clubs.members`, set for founders and pre-migration joins) and the
// `UserClubMembership` table that /user/joinClub writes. Select both and merge
// with `withAllMembers` so counts and member lists include everyone.
const memberBasicSelect = { id: true, name: true, email: true } as const;
const memberDetailSelect = {
  id: true, name: true, email: true, profileAvatar: true, course: true, year: true,
} as const;

const clubSelectWithMembers = {
  ...clubSelectBase, founderEmail: true, facultyEmail: true,
  members: { select: memberBasicSelect },
  memberships: { select: { user: { select: memberBasicSelect } } },
} as const;

function withAllMembers<M extends { id: string }, T extends { members: M[]; memberships: { user: M }[] }>(
  club: T,
): Omit<T, 'memberships'> {
  const { memberships, ...rest } = club;
  const byId = new Map<string, M>();
  for (const m of club.members) byId.set(m.id, m);
  for (const { user } of memberships) if (user && !byId.has(user.id)) byId.set(user.id, user);
  return { ...rest, members: [...byId.values()] };
}

// ── Email privacy ─────────────────────────────────────────────
// Club routes are public, so they never return the founder's, faculty's, core
// members' or members' emails. The founder is identified by id and name
// instead. Only the club's own heads and core members (and site admins) get
// the emails, on GET /:id, because the manage screens need them.

type WithEmail = { id: string; email?: string | null; name?: string | null };

export function redactClubEmails<T extends { founderEmail?: string | null; members?: WithEmail[] }>(
  club: T,
  founderUserId?: string | null,
) {
  const founderEmail = club.founderEmail?.trim().toLowerCase() || null;
  const members = club.members ?? [];
  const founder =
    (founderUserId ? members.find((m) => m.id === founderUserId) : undefined) ??
    (founderEmail ? members.find((m) => m.email?.trim().toLowerCase() === founderEmail) : undefined);
  const {
    founderEmail: _founderEmail, facultyEmail: _facultyEmail,
    coremember1: _c1, coremember2: _c2, coremember3: _c3, ...rest
  } = club as T & { facultyEmail?: unknown; coremember1?: unknown; coremember2?: unknown; coremember3?: unknown };
  return {
    ...rest,
    founderId: founder?.id ?? founderUserId ?? null,
    founderName: founder?.name ?? null,
    members: members.map(({ email: _email, ...m }) =>
      founder && m.id === founder.id ? { ...m, role: 'founder' as const } : m),
  };
}

// ── GET /getAll ───────────────────────────────────────────────

router.get('/getAll', async (c) => {
  const requestId = generateRequestId();
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1') || 1);
  const rawLimit = parseInt(c.req.query('limit') ?? '10');
  const limit = Math.min(Math.max(rawLimit, 1), 100);
  const skip = (page - 1) * limit;
  const prisma = c.get('prisma');
  try {
    const [resp, totalData] = await Promise.all([
      prisma.clubs.findMany({ skip, take: limit, select: clubSelectWithMembers, orderBy: [{ createdAt: 'desc' as const }, { id: 'asc' as const }] }),
      prisma.clubs.count(),
    ]);
    return c.json({ resp: resp.map((club) => redactClubEmails(withAllMembers(club))), totalPages: Math.ceil(totalData / limit) }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error fetching clubs', 500, err);
  }
});

// ── GET /public ───────────────────────────────────────────────

router.get('/public', readCache(30), async (c) => {
  const requestId = generateRequestId();
  const collegeName = c.req.query('collegeName');
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1') || 1);
  const rawLimit = parseInt(c.req.query('limit') ?? '20');
  const limit = Math.min(Math.max(rawLimit, 1), 100);
  const skip = (page - 1) * limit;
  const prisma = c.get('prisma');
  const where = collegeName ? { collegeName: { contains: collegeName, mode: 'insensitive' as const } } : undefined;
  try {
    const [clubs, totalData] = await Promise.all([
      prisma.clubs.findMany({ where, skip, take: limit, select: publicClubSelect, orderBy: [{ createdAt: 'desc' as const }, { id: 'asc' as const }] }),
      prisma.clubs.count({ where }),
    ]);
    return c.json({ clubs, totalPages: Math.ceil(totalData / limit), page, requestId }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error fetching clubs', 500, err);
  }
});

// ── GET /getClub ──────────────────────────────────────────────

router.get('/getClub', async (c) => {
  const requestId = generateRequestId();
  const { id, name, collegeName } = c.req.query() as Record<string, string>;
  const prisma = c.get('prisma');
  try {
    if (id) {
      // Explicit member fields: `members: true` used to leak every User column
      // (password hash, reset/verification tokens, phone) on this public route.
      const club = await prisma.clubs.findUnique({
        where: { id },
        select: {
          id: true, name: true, collegeName: true, description: true, founderEmail: true, facultyEmail: true,
          members: { select: memberDetailSelect },
          memberships: { select: { user: { select: memberDetailSelect } } },
        },
      });
      if (!club) return jsonError(c, requestId, 'no such club', 404);
      return c.json({ msg: 'club found', response: redactClubEmails(withAllMembers(club)), requestId }, 200);
    }
    if (name && collegeName) {
      const response = await prisma.clubs.findFirst({ where: { name, collegeName }, select: clubSelectBase });
      if (!response) return jsonError(c, requestId, 'no such club', 404);
      return c.json({ msg: 'club found', response, requestId }, 200);
    }
    if (collegeName) {
      const response = (await prisma.clubs.findMany({ where: { collegeName }, select: clubSelectWithMembers, orderBy: { createdAt: 'desc' } }))
        .map((club) => redactClubEmails(withAllMembers(club)));
      if (!response || response.length === 0) return c.json({ msg: 'no clubs found for this college', requestId }, 200);
      return c.json({ msg: 'clubs found', response, count: response.length, requestId }, 200);
    }
    if (name) {
      const response = await prisma.clubs.findMany({ where: { name }, select: clubSelectBase, orderBy: { createdAt: 'desc' } });
      return c.json({ msg: response.length ? 'clubs found' : 'no such club', response, requestId }, 200);
    }
    return jsonError(c, requestId, 'Please provide at least one parameter: id, name, or collegeName', 400);
  } catch (err: any) {
    return jsonError(c, requestId, 'server error', 500, err);
  }
});

// ── GET /getClubs/:college ────────────────────────────────────

router.get('/getClubs/:college', async (c) => {
  const requestId = generateRequestId();
  const collegeName = decodeURIComponent(c.req.param('college') ?? '');
  if (!collegeName.trim()) return jsonError(c, requestId, 'College name is required', 400);
  const prisma = c.get('prisma');
  const clubs = (await prisma.clubs.findMany({
    where: { collegeName: { contains: collegeName, mode: 'insensitive' as const } },
    select: clubSelectWithMembers, orderBy: { createdAt: 'desc' as const },
  })).map((club) => redactClubEmails(withAllMembers(club)));
  return c.json({ msg: `Clubs for ${collegeName} found`, clubs, count: clubs.length, requestId }, 200);
});

// ── GET /:id ──────────────────────────────────────────────────

router.get('/:id', async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('id');
  if (!clubId?.trim()) return jsonError(c, requestId, 'Club ID is required', 400);
  const prisma = c.get('prisma');
  try {
    const viewerId = await optionalUserId(c);
    const [club, viewer] = await Promise.all([prisma.clubs.findUnique({
      where: { id: clubId },
      select: {
        ...clubSelectBase, founderEmail: true, clubContact: true, requirements: true,
        facultyEmail: true, wings: true, coremember1: true, coremember2: true, coremember3: true,
        instagram: true, twitter: true, linkedin: true,
        announcements: { select: { id: true, Title: true, Description: true } },
        events: {
          select: {
            id: true, EventName: true, Venue: true, startDate: true, endDate: true, posterUrl: true,
            applicationStatus: true, publishAt: true, // only to hide unpublished events below
            announcements: { select: { id: true, Title: true, Description: true } },
          },
        },
        members: { select: memberDetailSelect },
        memberships: { select: { user: { select: memberDetailSelect } } },
        heads: { select: { id: true, userId: true, title: true, createdAt: true, user: { select: { name: true, email: true, profileAvatar: true } } }, orderBy: { createdAt: 'asc' } },
        parentClub: { select: { id: true, name: true, profilePicUrl: true } },
        subClubs: { select: { id: true, name: true, profilePicUrl: true, type: true }, orderBy: { name: 'asc' } },
      },
    }),
      viewerId ? prisma.user.findUnique({ where: { id: viewerId }, select: { id: true, email: true } }) : null,
    ]);
    if (!club) return jsonError(c, requestId, 'Club not found', 404);
    // Signed-in answers depend on who is asking: keep them out of shared caches.
    if (viewerId) c.header('Cache-Control', 'private, no-store');
    c.header('Vary', 'Authorization');
    const runsClub = !!viewer && (isClubManager(club, viewer.id, viewer.email) || isAdminEmail(c.env, viewer.email));
    // Heads are listed without emails; founder first.
    const founder = club.founderEmail?.trim().toLowerCase();
    const heads = (club.heads ?? [])
      .map((h: any) => ({ id: h.id, userId: h.userId, title: h.title, name: h.user?.name ?? null,
        profileAvatar: h.user?.profileAvatar ?? null, isFounder: h.user?.email?.toLowerCase() === founder, createdAt: h.createdAt }))
      .sort((a: any, b: any) => Number(b.isFounder) - Number(a.isFounder) || +new Date(a.createdAt) - +new Date(b.createdAt))
      .map(({ createdAt: _createdAt, ...h }: any) => h);
    const founderUserId = club.heads?.find((h: any) => h.user?.email?.toLowerCase() === founder)?.userId ?? null;
    // Drafts and scheduled events stay private to the people running the club until they go live.
    const events = (club.events ?? [])
      .filter((e) => runsClub || (e.applicationStatus !== 'draft' && !isScheduled(e)))
      .map(({ applicationStatus: _status, publishAt: _publishAt, ...e }) => e);
    const merged = { ...withAllMembers(club), heads: undefined, events };
    const redacted = redactClubEmails(merged, founderUserId);
    const body = runsClub
      ? {
          ...merged, founderId: redacted.founderId, founderName: redacted.founderName,
          members: merged.members.map((m: any) => (m.id === redacted.founderId ? { ...m, role: 'founder' } : m)),
        }
      : redacted;
    return c.json({ msg: 'Club details retrieved successfully', club: { ...body, heads, maxHeads: MAX_CLUB_HEADS }, requestId }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error retrieving club details', 500, err);
  }
});

// ── POST /club ────────────────────────────────────────────────

router.post('/club', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const userId = c.get('userId');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { name, description, type, FounderEmail, clubContact, requirements, facultyEmail, logo, wings, instagram, twitter, linkedin, collegeStudentsOnly } = body;
  if (!name || !description || !FounderEmail || !facultyEmail) {
    return jsonError(c, requestId, 'Missing required fields: name, description, FounderEmail, facultyEmail', 400);
  }

  const prisma = c.get('prisma');
  try {
    const [college, founder, alrFounder] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { collegeName: true } }),
      prisma.user.findUnique({ where: { email: FounderEmail }, select: { id: true, name: true, collegeName: true } }),
      prisma.clubs.findFirst({ where: { founderEmail: FounderEmail }, select: { id: true } }),
    ]);

    if (!college?.collegeName) return jsonError(c, requestId, 'User college information not found', 400);
    if (!founder) return jsonError(c, requestId, 'founder not found, ask him to register', 404);
    if (collegeStudentsOnly && !sameCollege(founder.collegeName, college.collegeName)) {
      return jsonError(c, requestId, 'Founder must belong to the same college', 400);
    }

    const duplicateClub = await prisma.clubs.findFirst({ where: { collegeName: college.collegeName, name }, select: { id: true } });
    if (duplicateClub) return c.json({ msg: 'club of this name already exists in your college', existingClubId: duplicateClub.id, requestId }, 409);
    if (alrFounder) return c.json({ msg: 'President is already a president of one club', existingClubId: alrFounder.id, requestId }, 400);

    const result = await prisma.$transaction(async (tx: any) => {
      const newClub = await tx.clubs.create({
        data: {
          name, collegeName: college.collegeName, description, type,
          founderEmail: FounderEmail, collegeStudentsOnly: Boolean(collegeStudentsOnly ?? true),
          clubContact, requirements, facultyEmail, profilePicUrl: logo,
          wings: wings || [], instagram: instagram || 'none', twitter: twitter || 'none', linkedin: linkedin || 'none',
        },
        select: { id: true, name: true },
      });
      await tx.user.update({ where: { email: FounderEmail }, data: { clubId: newClub.id, clubName: newClub.name } });
      // The founder is the club's first head; more heads can be added later.
      await tx.clubHead.create({ data: { clubId: newClub.id, userId: founder.id, title: DEFAULT_HEAD_TITLE, addedById: userId } });
      return newClub;
    });

    return c.json({ msg: 'club formed!', clubId: result.id, requestId }, 201);
  } catch (err: any) {
    if (err?.code === 'P2002') return jsonError(c, requestId, 'a club with these details already exists', 409, err);
    logger.error(`[${requestId}] createClub error`, { error: err.message });
    return jsonError(c, requestId, 'error creating club', 500, err);
  }
});

// ═══════════════════════════════════════════════════════════════
// Rename a club and update denormalized names used by members, events and posts.
router.put('/:clubId/name', authMiddleware, rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const prisma = c.get('prisma') as any;
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return jsonError(c, requestId, 'Invalid JSON', 400);
  }

  const name = typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
  if (name.length < 2 || name.length > 80) {
    return jsonError(c, requestId, 'Club name must be between 2 and 80 characters', 400);
  }

  try {
    const club = await founderClub(prisma, c.get('userId'), clubId);
    if (!club) return jsonError(c, requestId, 'Only the club head can rename this club', 403);
    if (name === club.name) return c.json({ msg: 'Club name is unchanged', name }, 200);

    const duplicate = await prisma.clubs.findFirst({
      where: {
        id: { not: clubId },
        collegeName: club.collegeName,
        name: { equals: name, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (duplicate) {
      return jsonError(c, requestId, 'A club with this name already exists at your college', 409);
    }

    await prisma.$transaction([
      prisma.clubs.update({ where: { id: clubId }, data: { name } }),
      prisma.user.updateMany({ where: { clubId }, data: { clubName: name } }),
      prisma.event.updateMany({ where: { clubId }, data: { clubName: name } }),
      prisma.createPost.updateMany({ where: { collegeId: club.collegeId }, data: { clubName: name } }),
    ]);
    return c.json({ msg: 'Club name updated', name, requestId }, 200);
  } catch (err: any) {
    if (err?.code === 'P2025') return jsonError(c, requestId, 'Club not found', 404);
    if (err?.code === 'P2002') {
      return jsonError(c, requestId, 'A club with this name already exists at your college', 409);
    }
    return jsonError(c, requestId, 'Could not update club name', 500, err);
  }
});

// Core team: add by email + pending invites. Club head (founder) only,
// enforced here on the server.
// ═══════════════════════════════════════════════════════════════

// ── POST /:clubId/core-members/by-email  { emails: string[] } ──

router.post('/:clubId/core-members/by-email', authMiddleware, rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const prisma = c.get('prisma') as any;
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  try {
    const club = await founderClub(prisma, c.get('userId'), clubId);
    if (!club) return jsonError(c, requestId, 'Only the club head can add core members', 403);

    const parsed = parseEmails(body?.emails);
    if (!parsed.ok) return jsonError(c, requestId, parsed.error, 400);

    const inviter = await prisma.user.findUnique({ where: { id: c.get('userId') }, select: { id: true, name: true } });
    const results = await addCoreMembersByEmail(c, club, inviter, parsed.entries);
    const summary = results.reduce<Record<string, number>>((acc, r) => {
      acc[r.status] = (acc[r.status] ?? 0) + 1;
      return acc;
    }, {});
    return c.json({ msg: 'Processed', results, summary }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── GET /:clubId/core-invites — list pending invitations ───────

router.get('/:clubId/core-invites', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const prisma = c.get('prisma') as any;
  try {
    const club = await founderClub(prisma, c.get('userId'), clubId);
    if (!club) return jsonError(c, requestId, 'Only the club head can view core invites', 403);
    // Settle verified users who had an invite before they created an account,
    // then return the remaining invitations without revoking them.
    const added = await settleLegacyClubInvites(prisma, c.env, clubId, c);
    const invites = await prisma.clubCoreInvite.findMany({
      where: { clubId, status: 'PENDING', expiresAt: { gt: new Date() } },
      select: { id: true, email: true, expiresAt: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return c.json({ invites, added }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── POST /:clubId/delete  { confirmName } — delete the club ───
// Club head only, and the typed club name must match. One transaction:
//  1. clear the legacy User.clubId/clubName pointer for anyone pointing here —
//     that FK is ON DELETE CASCADE, so without this step deleting the club would
//     delete those users' accounts;
//  2. delete the club's events (their registrations, teams, schedule, speakers,
//     judges, gallery, questions, queue … cascade in the database);
//  3. delete the club (memberships, core invites, announcements and the club's
//     posts cascade).

router.post('/:clubId/delete', authMiddleware, rateLimiter(5), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const prisma = c.get('prisma') as any;
  let body: any;
  try { body = await c.req.json(); } catch { body = {}; }
  try {
    // Deleting is owner-only: other heads can manage the club but not remove it.
    const club = await ownedClub(prisma, c.get('userId'), clubId);
    if (!club) return jsonError(c, requestId, 'Only the club founder can delete this club', 403);

    const typed = String(body?.confirmName ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const expected = String(club.name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!typed || typed !== expected) {
      return jsonError(c, requestId, 'Type the club name exactly to confirm deletion', 400);
    }

    const [memberships, legacy, events] = await Promise.all([
      prisma.userClubMembership.findMany({ where: { clubId }, select: { userId: true } }),
      prisma.user.findMany({ where: { clubId }, select: { id: true } }),
      prisma.event.findMany({ where: { clubId }, select: { attendees: { select: { userId: true } } } }),
    ]);
    const recipientIds = new Set<string>();
    for (const row of memberships) recipientIds.add(row.userId);
    for (const row of legacy) recipientIds.add(row.id);
    for (const event of events) for (const attendee of event.attendees) recipientIds.add(attendee.userId);
    recipientIds.delete(c.get('userId'));

    await prisma.$transaction([
      prisma.user.updateMany({ where: { clubId }, data: { clubId: null, clubName: null } }),
      prisma.event.deleteMany({ where: { clubId } }),
      prisma.clubs.delete({ where: { id: clubId } }),
    ]);
    logger.info('club deleted', { clubId, by: c.get('userId') });
    const fcm: FcmConfig = {
      projectId: c.env.FIREBASE_PROJECT_ID,
      clientEmail: c.env.FIREBASE_CLIENT_EMAIL,
      privateKey: c.env.FIREBASE_PRIVATE_KEY,
    };
    c.executionCtx.waitUntil(notifyClubDeleted(prisma, fcm, { clubName: club.name, userIds: [...recipientIds] }));
    return c.json({ msg: 'Club deleted' }, 200);
  } catch (err: any) {
    if (err?.code === 'P2025') return jsonError(c, requestId, 'Club not found', 404);
    return jsonError(c, requestId, 'Could not delete the club', 500, err);
  }
});

// ── DELETE /:clubId/core-invites/:inviteId — revoke ───────────

router.delete('/:clubId/core-invites/:inviteId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const inviteId = c.req.param('inviteId');
  const prisma = c.get('prisma') as any;
  try {
    const authorizedClub = await founderClub(prisma, c.get('userId'), clubId);
    if (!authorizedClub) return jsonError(c, requestId, 'Only the club head can revoke core invites', 403);
    // Scoped to this club and still pending: an invite id from another club
    // or an already-accepted invite can't be revoked here.
    const res = await prisma.clubCoreInvite.updateMany({
      where: { id: inviteId, clubId, status: 'PENDING' },
      data: { status: 'REVOKED' },
    });
    if (res.count === 0) return jsonError(c, requestId, 'Pending invite not found', 404);
    const [clubInfo, invite] = await Promise.all([
      prisma.clubs.findUnique({ where: { id: clubId }, select: { name: true } }),
      prisma.clubCoreInvite.findUnique({ where: { id: inviteId }, select: { email: true } }),
    ]);
    if (clubInfo && invite?.email) {
      queueClubEmail(c, invite.email, invite.email, coreInviteRevokedEmail({
        clubName: clubInfo.name,
        url: `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/clubs/${clubId}`,
      }));
    }
    return c.json({ msg: 'Invite revoked' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

export default router;
