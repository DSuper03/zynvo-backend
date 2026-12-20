import { Hono } from 'hono';
import type { HonoEnv } from '../types';
import { authMiddleware, specificClubHeadAuthMiddleware } from '../middleware/auth';
import { generateRequestId, jsonError } from '../utils/response';
import { founderClub, ownedClub, ensureMembership, DEFAULT_HEAD_TITLE } from '../utils/clubAuth';
import { findUsersByEmails } from '../coreInvites';
import { notifyClubAnnouncement, notifyCoreRemoved, notifyEventCancelled } from '../utils/event-notifications';
import type { FcmConfig } from '../fcm';
import { queueClubEmail } from '../clubEmail';
import {
  clubMemberRemovedEmail,
  coreTeamAddedEmail,
  coreTeamRemovedEmail,
  ownershipTransferredEmail,
} from '../emails/coreTeam';

const router = new Hono<HonoEnv>();

/** Lowercased email in a core slot, or null for blank / 'none' placeholders. */
const cleanSlotEmail = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s && s !== 'none' ? s : null;
};

// ── Inline admin check (re-used locally) ─────────────────────

const isAdmin = async (userId: string, adminEmails: string, prisma: any): Promise<boolean> => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) return false;
  const emails = [
    'zynvosocial@gmail.com', 'rishirajnatj@gmail.com',
    ...(adminEmails ?? '').split(',').map((e: string) => e.trim()).filter(Boolean),
  ].map((e: string) => e.toLowerCase());
  return emails.includes(user.email.toLowerCase());
};

// ── DELETE /clubs/:clubId/members — remove member ─────────────

router.delete('/clubs/:clubId/members', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const id = c.get('userId');
  const clubId = c.req.param('clubId');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { member } = body;
  if (!member || typeof member !== 'string') return jsonError(c, requestId, 'member id is required', 400);
  if (!clubId) return jsonError(c, requestId, 'clubId is required', 400);

  const prisma = c.get('prisma') as any;
  try {
    const founder = await founderClub(prisma, id, clubId);
    if (!founder) return jsonError(c, requestId, "You're not a head of this club", 403);
    const removedMember = await prisma.user.findUnique({ where: { id: member }, select: { id: true, email: true, name: true } });
    if (!removedMember) return jsonError(c, requestId, 'member not found', 404);

    await prisma.userClubMembership.delete({
      where: { userId_clubId: { userId: member, clubId } },
    });
    await prisma.user.update({
      where: { id: member },
      data: { clubId: null, clubName: null },
      select: { id: true },
    });
    queueClubEmail(c, removedMember.email, removedMember.name || removedMember.email, clubMemberRemovedEmail({
      clubName: founder.name,
      url: `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/clubs/${clubId}`,
    }));

    return c.json({ msg: 'member removed' }, 200);
  } catch (err: any) {
    if (err.code === 'P2025') return jsonError(c, requestId, 'member not found', 404);
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /users — list all users (admin only) ──────────────────

router.get('/users', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const userId = c.get('userId');
  const prisma = c.get('prisma') as any;
  if (!(await isAdmin(userId, c.env.ADMIN_EMAILS, prisma))) {
    return jsonError(c, requestId, 'Access denied', 403);
  }
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1') || 1);
  const limit = 20;
  const skip = (page - 1) * limit;
  const [users, total] = await Promise.all([
    prisma.user.findMany({ skip, take: limit, orderBy: { createdAt: 'desc' }, select: { id: true, name: true, email: true, collegeName: true, clubName: true, createdAt: true, isVerified: true } }),
    prisma.user.count(),
  ]);
  return c.json({ users, total, totalPages: Math.ceil(total / limit), page }, 200);
});

// ── DELETE /users/:userId — delete any user (admin only) ──────

router.delete('/users/:userId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const adminId = c.get('userId');
  const targetId = c.req.param('userId');
  const prisma = c.get('prisma') as any;
  if (!(await isAdmin(adminId, c.env.ADMIN_EMAILS, prisma))) {
    return jsonError(c, requestId, 'Access denied', 403);
  }
  try {
    await prisma.$transaction(async (tx: any) => {
      await tx.team.deleteMany({ where: { createdById: targetId } });
      await tx.teamMember.deleteMany({ where: { userId: targetId } });
      await tx.userEvents.deleteMany({ where: { userId: targetId } });
      await tx.registrationAnswer.deleteMany({ where: { userId: targetId } });
      await tx.eventQueue.deleteMany({ where: { userId: targetId } });
      await tx.postUpvote.deleteMany({ where: { userId: targetId } });
      await tx.postDownvote.deleteMany({ where: { userId: targetId } });
      await tx.deviceToken.deleteMany({ where: { userId: targetId } });
      await tx.notification.deleteMany({ where: { userId: targetId } });
      await tx.wave.deleteMany({ where: { OR: [{ senderId: targetId }, { receiverId: targetId }] } });
      await tx.createPost.deleteMany({ where: { authorId: targetId } });
      await tx.user.delete({ where: { id: targetId } });
    });
    return c.json({ success: true }, 200);
  } catch (err: any) {
    if (err.code === 'P2025') return c.json({ success: true }, 200);
    return jsonError(c, requestId, 'Internal server error', 500);
  }
});

// ═══════════════════════════════════════════════════════════════
// Club-founder controls ported from Express adminControls (Cloud Run retirement)
// Membership uses UserClubMembership (multi-club), not the legacy user.clubId.
// ═══════════════════════════════════════════════════════════════

const readJson = async (c: any): Promise<any> => {
  try { return await c.req.json(); } catch { return {}; }
};

const fcmOf = (c: any): FcmConfig => ({
  projectId: c.env.FIREBASE_PROJECT_ID,
  clientEmail: c.env.FIREBASE_CLIENT_EMAIL,
  privateKey: c.env.FIREBASE_PRIVATE_KEY,
});

// ── POST /createAnn/:clubId — club founder posts an announcement ──

router.post('/createAnn/:clubId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { Title, Description } = body ?? {};
  if (!Title || !Description) return jsonError(c, requestId, 'title and description both are mandatory', 403);

  const prisma = c.get('prisma');
  try {
    const club = await founderClub(prisma, c.get('userId'), clubId);
    if (!club) return jsonError(c, requestId, 'forbidden access', 403);
    await prisma.clubAnnouncement.create({ data: { Title, Description, clubId } });
    const [memberships, legacy] = await Promise.all([
      prisma.userClubMembership.findMany({ where: { clubId }, select: { userId: true } }),
      prisma.user.findMany({ where: { clubId }, select: { id: true } }),
    ]);
    c.executionCtx.waitUntil(notifyClubAnnouncement(prisma, fcmOf(c), {
      clubId,
      clubName: club.name,
      body: String(Description),
      authorId: c.get('userId'),
      userIds: [
        ...memberships.map((row: { userId: string }) => row.userId),
        ...legacy.map((row: { id: string }) => row.id),
      ],
    }));
    return c.json({ msg: 'Announcement published' }, 201);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── PUT /updateClubLinks/:id ──────────────────────────────────

router.put('/updateClubLinks/:id', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('id');
  const { instagram, twitter, linkedin } = await readJson(c);
  const prisma = c.get('prisma');
  try {
    if (!(await founderClub(prisma, c.get('userId'), clubId))) {
      return c.json({ msg: 'Invalid founder ID' }, 403);
    }
    const updated: Record<string, string> = {};
    if (instagram) updated.instagram = instagram;
    if (twitter) updated.twitter = twitter;
    if (linkedin) updated.linkedin = linkedin;
    if (Object.keys(updated).length === 0) return c.json({ msg: 'No social links provided to update' }, 400);
    await prisma.clubs.update({ where: { id: clubId }, data: updated });
    return c.json({ msg: 'Social links updated successfully', updated }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── PUT /updateClubLogo/:clubId  { logo } ─────────────────────
// Club head or core member (specificClubHeadAuthMiddleware on :clubId).
// Only https ImageKit URLs: the web/app upload flow stores logos there.

const LOGO_HOSTS = ['ik.imagekit.io'];

export const isAllowedLogoUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 1000) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && LOGO_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
};

router.put('/updateClubLogo/:clubId', authMiddleware, specificClubHeadAuthMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const { logo } = await readJson(c);
  if (!isAllowedLogoUrl(logo)) {
    return jsonError(c, requestId, 'logo must be an https ImageKit URL', 400);
  }
  const prisma = c.get('prisma');
  try {
    const club = await prisma.clubs.update({
      where: { id: clubId },
      data: { profilePicUrl: logo },
      select: { id: true, profilePicUrl: true },
    });
    return c.json({ msg: 'Club logo updated', club }, 200);
  } catch (err: any) {
    if (err.code === 'P2025') return jsonError(c, requestId, 'Club not found', 404);
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── PUT /addWings/:id ─────────────────────────────────────────

router.put('/addWings/:id', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('id');
  const { wings } = await readJson(c);
  const prisma = c.get('prisma');
  try {
    if (!(await founderClub(prisma, c.get('userId'), clubId))) {
      return c.json({ msg: 'Invalid Founder id' }, 403);
    }
    await prisma.clubs.update({ where: { id: clubId }, data: { wings: wings || [] } });
    return c.json({ msg: 'wings added' }, 201);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── POST /removeMember/:clubId ────────────────────────────────

router.post('/removeMember/:clubId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const { member } = await readJson(c);
  if (!member || typeof member !== 'string') return c.json({ msg: 'member id is required' }, 400);
  const prisma = c.get('prisma');
  try {
    if (!(await founderClub(prisma, c.get('userId'), clubId))) {
      return c.json({ msg: 'Youre not the club president' }, 403);
    }
    const [club, removedMember] = await Promise.all([
      prisma.clubs.findUnique({ where: { id: clubId }, select: { id: true, name: true } }),
      prisma.user.findUnique({ where: { id: member }, select: { id: true, email: true, name: true } }),
    ]);
    if (!club) return jsonError(c, requestId, 'Club not found', 404);
    if (!removedMember) return jsonError(c, requestId, 'member not found', 404);
    await prisma.$transaction([
      prisma.userClubMembership.deleteMany({ where: { userId: member, clubId } }),
      // Clear the legacy single-club pointer too, if it points at this club
      prisma.user.updateMany({ where: { id: member, clubId }, data: { clubId: null, clubName: null } }),
    ]);
    queueClubEmail(c, removedMember.email, removedMember.name || removedMember.email, clubMemberRemovedEmail({
      clubName: club.name,
      url: `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/clubs/${clubId}`,
    }));
    return c.json({ msg: 'members remove' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── PUT /transferOwnership/:clubId ────────────────────────────

router.put('/transferOwnership/:clubId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const body = await readJson(c);
  // The frontend sends newOwnerEmail; Express read email. Accept both.
  const email: string | undefined = body.newOwnerEmail ?? body.email;
  if (!email) return c.json({ msg: 'New owner email is required' }, 400);
  const prisma = c.get('prisma');
  try {
    // Only the owner (founder) can hand over ownership; other heads cannot.
    const club = await ownedClub(prisma, c.get('userId'), clubId);
    if (!club) return c.json({ msg: 'Only the club founder can transfer ownership' }, 403);
    const [newOwner, previousOwner] = await Promise.all([
      prisma.user.findUnique({ where: { email }, select: { id: true, email: true, name: true } }),
      prisma.user.findUnique({ where: { email: club.founderEmail }, select: { id: true, email: true, name: true } }),
    ]);
    if (!newOwner) return c.json({ msg: 'The user is not present on Zynvo Social' }, 404);
    if (newOwner.id === previousOwner?.id) return c.json({ msg: 'This user is already the club head' }, 200);
    await prisma.$transaction(async (tx: any) => {
      await tx.clubs.update({ where: { id: clubId }, data: { founderEmail: newOwner.email } });
      await ensureMembership(tx, newOwner.id, clubId);
      // The founder's head seat moves to the new owner, keeping its title, so
      // the club never exceeds three heads. The previous owner stops being a
      // head; the remaining heads can add them back.
      const seat = previousOwner
        ? await tx.clubHead.findUnique({ where: { clubId_userId: { clubId, userId: previousOwner.id } } })
        : null;
      const existing = await tx.clubHead.findUnique({ where: { clubId_userId: { clubId, userId: newOwner.id } } });
      if (seat) await tx.clubHead.delete({ where: { id: seat.id } });
      if (!existing) {
        await tx.clubHead.create({ data: {
          clubId, userId: newOwner.id, title: seat?.title ?? DEFAULT_HEAD_TITLE, addedById: c.get('userId'),
        } });
      }
    });
    const url = `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/clubs/${clubId}`;
    queueClubEmail(c, newOwner.email, newOwner.name || newOwner.email, ownershipTransferredEmail({
      clubName: club.name,
      counterpartName: previousOwner?.name || previousOwner?.email || 'The previous club head',
      url,
      role: 'new_owner',
    }));
    if (previousOwner?.email) {
      queueClubEmail(c, previousOwner.email, previousOwner.name || previousOwner.email, ownershipTransferredEmail({
        clubName: club.name,
        counterpartName: newOwner.name || newOwner.email,
        url,
        role: 'previous_owner',
      }));
    }
    return c.json({ msg: 'Founder updated, your sacrifices will go down in history.' }, 201);
  } catch (err: any) {
    // founderEmail is unique: the new owner already founds another club
    if (err.code === 'P2002') return c.json({ msg: 'That user already owns another club' }, 409);
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── POST /addCoreMembers/:clubId ──────────────────────────────

router.post('/addCoreMembers/:clubId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const { coremember1, coremember2, coremember3 } = await readJson(c);
  const prisma = c.get('prisma');
  try {
    const club = await founderClub(prisma, c.get('userId'), clubId);
    if (!club) return c.json({ msg: "You're not the club president" }, 403);

    // Blank slots and the legacy 'none' placeholder mean "leave this slot as is".
    const slots = [coremember1, coremember2, coremember3].map(cleanSlotEmail);
    const coreMembers = [...new Set(slots.filter((e): e is string => !!e))];
    const users = await findUsersByEmails(prisma, coreMembers);
    const byLower = new Map(users.map((u) => [u.email.toLowerCase(), u]));
    const missingMembers = coreMembers.filter((email) => !byLower.has(email));
    if (missingMembers.length > 0) {
      return c.json({ msg: 'Some members are not on Zynvo Social', missingMembers }, 400);
    }

    const currentCore = new Set([club.coremember1, club.coremember2, club.coremember3]
      .map(cleanSlotEmail)
      .filter((email): email is string => !!email));
    const finalCore = [0, 1, 2].map((index) => slots[index] || [club.coremember1, club.coremember2, club.coremember3][index])
      .map(cleanSlotEmail)
      .filter((email): email is string => !!email);
    const pendingInvites = await prisma.clubCoreInvite.findMany({
      where: { clubId, status: 'PENDING', expiresAt: { gt: new Date() } },
      select: { email: true },
    });
    const pendingCount = pendingInvites.filter((invite: { email: string }) =>
      !new Set(finalCore.map((email) => email.toLowerCase())).has(invite.email.toLowerCase()),
    ).length;
    if (new Set(finalCore).size + pendingCount > 3) {
      return c.json({ msg: 'Pending core-team invitations reserve the remaining slots. Revoke an invite or wait for it to expire.' }, 409);
    }

    // Store each user's own email (exact casing) so every core check matches.
    const value = (picked: string | null, current: string | null) =>
      picked ? byLower.get(picked)!.email : current;
    const previousCore = currentCore;
    await prisma.$transaction([
      prisma.clubs.update({
        where: { id: clubId },
        data: {
          coremember1: value(slots[0], club.coremember1),
          coremember2: value(slots[1], club.coremember2),
          coremember3: value(slots[2], club.coremember3),
        },
      }),
      ...users.map((u) => ensureMembership(prisma, u.id, clubId)),
      prisma.clubCoreInvite.updateMany({
        where: { clubId, status: 'PENDING', email: { in: finalCore } },
        data: { status: 'ACCEPTED' },
      }),
    ]);
    const clubUrl = `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/clubs/${clubId}`;
    const inviter = await prisma.user.findUnique({ where: { id: c.get('userId') }, select: { name: true } });
    for (const user of users) {
      if (previousCore.has(user.email.toLowerCase())) continue;
      queueClubEmail(c, user.email, user.email, coreTeamAddedEmail({
        clubName: club.name,
        inviterName: inviter?.name || 'The club head',
        url: clubUrl,
      }));
    }
    return c.json({ msg: 'Core members added successfully', added: users.map((u) => u.email) }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── POST /removeCoremembers/:clubId ───────────────────────────
// Removes the core role only; the users stay members of the club.

router.post('/removeCoremembers/:clubId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const { coremember1, coremember2, coremember3 } = await readJson(c);
  const prisma = c.get('prisma');
  try {
    const club = await founderClub(prisma, c.get('userId'), clubId);
    if (!club) return c.json({ msg: "You're not the club president" }, 403);

    const toRemove = [coremember1, coremember2, coremember3]
      .map(cleanSlotEmail)
      .filter((e): e is string => !!e);
    if (toRemove.length === 0) return c.json({ msg: 'No core members provided to remove' }, 400);

    const current = [club.coremember1, club.coremember2, club.coremember3].map(cleanSlotEmail);
    const invalidMembers = toRemove.filter((email) => !current.includes(email));
    if (invalidMembers.length > 0) {
      return c.json({ msg: 'Some users are not core members of this club', invalidMembers }, 400);
    }

    const keep = (email: string | null) => {
      const e = cleanSlotEmail(email);
      return e && toRemove.includes(e) ? null : email;
    };
    await prisma.clubs.update({
      where: { id: clubId },
      data: {
        coremember1: keep(club.coremember1),
        coremember2: keep(club.coremember2),
        coremember3: keep(club.coremember3),
      },
    });
    const removed = await findUsersByEmails(prisma, toRemove);
    c.executionCtx.waitUntil(notifyCoreRemoved(prisma, fcmOf(c), {
      clubId,
      clubName: club.name,
      userIds: removed.map((user) => user.id),
    }));
    const clubUrl = `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/clubs/${clubId}`;
    for (const user of removed) {
      queueClubEmail(c, user.email, user.email, coreTeamRemovedEmail({ clubName: club.name, url: clubUrl }));
    }
    return c.json({ msg: 'Core members removed successfully', removed: toRemove }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

// ── Event-level founder controls ──────────────────────────────

const founderOfEventClub = async (prisma: any, userId: string, eventId: string) => {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { clubId: true } });
  if (!event) return { event: null, allowed: false };
  return { event, allowed: !!(await founderClub(prisma, userId, event.clubId)) };
};

router.post('/deleteEvent/:eventId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const prisma = c.get('prisma');
  try {
    const { event, allowed } = await founderOfEventClub(prisma, c.get('userId'), eventId);
    if (!event) return c.json({ msg: 'no such event found' }, 404);
    if (!allowed) return c.json({ msg: 'unauthorized access' }, 403);
    const doomed = await prisma.event.findUnique({
      where: { id: eventId },
      select: { EventName: true, attendees: { select: { userId: true } } },
    });
    // Delete dependents first; several relations don't cascade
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
    if (doomed) {
      const fcm: FcmConfig = {
        projectId: c.env.FIREBASE_PROJECT_ID,
        clientEmail: c.env.FIREBASE_CLIENT_EMAIL,
        privateKey: c.env.FIREBASE_PRIVATE_KEY,
      };
      c.executionCtx.waitUntil(notifyEventCancelled(prisma, fcm, {
        id: eventId,
        name: doomed.EventName,
        userIds: doomed.attendees.map((row: { userId: string }) => row.userId),
      }));
    }
    return c.json({ msg: 'event deleted, refresh page' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

router.put('/updateEventLinks/:eventId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const eventId = c.req.param('eventId');
  const { link1, link2, link3 } = await readJson(c);
  const prisma = c.get('prisma');
  try {
    const { event, allowed } = await founderOfEventClub(prisma, c.get('userId'), eventId);
    if (!event || !allowed) return c.json({ msg: "you're forbidden sir" }, 403);
    const updated: Record<string, string> = {};
    if (link1) updated.link1 = link1;
    if (link2) updated.link2 = link2;
    if (link3) updated.link3 = link3;
    if (Object.keys(updated).length === 0) return c.json({ msg: 'No links provided to update' }, 400);
    await prisma.event.update({ where: { id: eventId }, data: updated });
    return c.json({ msg: 'Event links updated successfully', updated }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Internal server error', 500, err);
  }
});

export default router;
