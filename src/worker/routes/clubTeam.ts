/**
 * Club heads and parent/sub-club links.
 *
 * Heads: the founder plus up to two more people (three in total), each with a
 * title the club chooses. Any head can add, retitle or remove other heads;
 * the founder's own seat only changes through ownership transfer. Each club
 * manages its own heads: a parent club has no say.
 *
 * Parent links are display-only (e.g. Moksha listed under Eclectica). A head of
 * the sub-club asks; a head of the parent approves. Site admins link directly.
 * One level only, same college only.
 */
import { Hono, type Context } from 'hono';
import type { HonoEnv } from '../types';
import { authMiddleware, isAdminEmail } from '../middleware/auth';
import { rateLimiter } from '../middleware/ratelimit';
import { generateRequestId, jsonError } from '../utils/response';
import { sameCollege } from '../utils/college';
import {
  MAX_CLUB_HEADS, cleanHeadTitle, ensureMembership, headEmails, isClubHead,
} from '../utils/clubAuth';
import { clubTeamSelect, managedByWhere } from '../utils/clubAuth';
import { createNotification } from '../utils/notification';
import { logger } from '../logger';
import { queueClubEmail } from '../clubEmail';
import {
  clubHeadAddedEmail, clubHeadRemovedEmail, clubLinkDecisionEmail, clubLinkRequestEmail,
} from '../emails/clubTeam';

const router = new Hono<HonoEnv>();

const clubUrl = (c: Context<HonoEnv>, clubId: string) =>
  `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/clubs/${clubId}`;

// The switcher must never expose emails or unrelated memberships.
router.get('/managed/leadership', authMiddleware, async c => {
  const db = c.get('prisma');
  const userId = c.get('userId');
  const user = await db.user.findUnique({where:{id:userId},select:{email:true}});
  c.header('Cache-Control','private, no-store');
  if (!user) return c.json({clubs:[]},404);
  const clubs = await db.clubs.findMany({
    where:managedByWhere(userId,user.email),
    select:{id:true,name:true,...clubTeamSelect}, orderBy:{name:'asc'},
  });
  return c.json({clubs:clubs.map(club=>({
    id:club.id, name:club.name, canEdit:isClubHead(club,userId,user.email),
  })), isAdmin:isAdminEmail(c.env,user.email)});
});

function alertMembers(c:Context<HonoEnv>, recipients:Promise<string[]>, clubId:string, type:string, title:string, body:string) {
  const env=c.env;
  const db=c.get('prisma');
  const task=recipients.then(ids=>Promise.all([...new Set(ids)].map(userId=>createNotification(db,{
    projectId:env.FIREBASE_PROJECT_ID, clientEmail:env.FIREBASE_CLIENT_EMAIL, privateKey:env.FIREBASE_PRIVATE_KEY,
  },{userId,type,title,body,push:true,data:{clubId,route:'/clubs/'+clubId}}))))
    .catch(()=>logger.warn('Club alert failed',{clubId,type}));
  try { c.executionCtx.waitUntil(task); } catch { void task; }
}

const readJson = async (c: Context<HonoEnv>): Promise<any> => {
  try { return await c.req.json(); } catch { return {}; }
};

const headsSelect = {
  id: true, userId: true, title: true, createdAt: true,
  user: { select: { id: true, name: true, email: true, profileAvatar: true } },
} as const;

type HeadRow = { id: string; userId: string; title: string; createdAt: Date; user: { id: string; name: string | null; email: string; profileAvatar: string | null } };

/** Loads a club with its heads, and the caller with admin/head flags. */
async function loadForCaller(c: Context<HonoEnv>, clubId: string) {
  const prisma = c.get('prisma') as any;
  const userId = c.get('userId');
  const [caller, club] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true } }),
    prisma.clubs.findUnique({
      where: { id: clubId },
      select: {
        id: true, name: true, collegeName: true, collegeStudentsOnly: true, founderEmail: true, parentClubId: true,
        heads: { select: headsSelect, orderBy: { createdAt: 'asc' } },
      },
    }),
  ]);
  const isAdmin = !!caller && isAdminEmail(c.env, caller.email);
  const isHead = !!caller && !!club && isClubHead(club, caller.id, caller.email);
  return { prisma, caller, club, isAdmin, isHead };
}

/** Heads in display order: founder first, then by when they were added. */
function orderedHeads(club: { founderEmail: string; heads: HeadRow[] }) {
  const founder = club.founderEmail?.trim().toLowerCase();
  return [...club.heads].sort((a, b) => {
    const af = a.user.email.toLowerCase() === founder ? 0 : 1;
    const bf = b.user.email.toLowerCase() === founder ? 0 : 1;
    return af - bf || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });
}

/** Seats used: head rows, plus the founder if they have no row (older data). */
function seatsUsed(club: { founderEmail: string; heads: HeadRow[] }) {
  const founder = club.founderEmail?.trim().toLowerCase();
  const founderHasRow = club.heads.some((h) => h.user.email.toLowerCase() === founder);
  return club.heads.length + (founder && founder !== 'none' && !founderHasRow ? 1 : 0);
}

const publicHead = (h: HeadRow, founderEmail: string) => ({
  id: h.id, userId: h.userId, name: h.user.name, profileAvatar: h.user.profileAvatar, title: h.title,
  isFounder: h.user.email.toLowerCase() === founderEmail?.trim().toLowerCase(),
});

/** Serialise head changes per club so two heads adding at once can't exceed three. */
async function lockClubTeam(tx: any, clubId: string) {
  if (typeof tx.$queryRaw === 'function') {
    const key = `club-team:${clubId}`;
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
  }
}

// ── GET /:clubId/team — public: heads, parent club and sub-clubs ──
// Names, photos and titles only; no emails.

router.get('/:clubId/team', async (c) => {
  const requestId = generateRequestId();
  const prisma = c.get('prisma') as any;
  const clubId = c.req.param('clubId');
  try {
    const club = await prisma.clubs.findUnique({
      where: { id: clubId },
      select: {
        id: true, founderEmail: true,
        heads: { select: headsSelect, orderBy: { createdAt: 'asc' } },
        parentClub: { select: { id: true, name: true, profilePicUrl: true, collegeName: true } },
        subClubs: { select: { id: true, name: true, profilePicUrl: true, type: true }, orderBy: { name: 'asc' } },
      },
    });
    if (!club) return jsonError(c, requestId, 'Club not found', 404);
    return c.json({
      heads: orderedHeads(club).map((h) => publicHead(h, club.founderEmail)),
      maxHeads: MAX_CLUB_HEADS,
      usedSeats: seatsUsed(club),
      parentClub: club.parentClub ?? null,
      subClubs: club.subClubs ?? [],
    }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error loading club team', 500, err);
  }
});

// ── POST /:clubId/heads { email, title } — a head adds a head ──

router.post('/:clubId/heads', authMiddleware, rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const body = await readJson(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const title = cleanHeadTitle(body.title);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonError(c, requestId, 'A valid email is required', 400);
  if (!title) return jsonError(c, requestId, 'Title must be 1 to 40 characters', 400);

  const { prisma, caller, club, isAdmin, isHead } = await loadForCaller(c, clubId);
  if (!club) return jsonError(c, requestId, 'Club not found', 404);
  if (!caller || !(isHead || isAdmin)) return jsonError(c, requestId, 'Only a head of this club can add heads', 403);

  try {
    const target = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true, name: true, email: true, collegeName: true },
    });
    if (!target) return jsonError(c, requestId, 'This person is not on ZynvoSocial yet. Ask them to sign up first.', 404);
    if (club.collegeStudentsOnly && !sameCollege(target.collegeName, club.collegeName)) {
      return jsonError(c, requestId, `Heads must be students of ${club.collegeName}`, 400);
    }

    const result = await prisma.$transaction(async (tx: any) => {
      await lockClubTeam(tx, clubId);
      const fresh = await tx.clubs.findUnique({
        where: { id: clubId },
        select: { founderEmail: true, heads: { select: headsSelect } },
      });
      if (fresh.heads.some((h: HeadRow) => h.userId === target.id) ||
          fresh.founderEmail?.trim().toLowerCase() === target.email.toLowerCase()) {
        return { status: 'exists' as const };
      }
      if (seatsUsed(fresh) >= MAX_CLUB_HEADS) return { status: 'full' as const };
      const head = await tx.clubHead.create({
        data: { clubId, userId: target.id, title, addedById: caller.id },
        select: { id: true },
      });
      await ensureMembership(tx, target.id, clubId);
      return { status: 'added' as const, id: head.id };
    });

    if (result.status === 'exists') return jsonError(c, requestId, 'This person is already a head of the club', 409);
    if (result.status === 'full') {
      return jsonError(c, requestId, `A club can have at most ${MAX_CLUB_HEADS} heads. Remove one first.`, 409);
    }
    alertMembers(c, Promise.resolve([target.id]), clubId, 'club_head_added',
      `You're now ${title} of ${club.name}`, 'Open the club to manage its team and events.');
    queueClubEmail(c, target.email, target.name || target.email, clubHeadAddedEmail({
      clubName: club.name, title, inviterName: caller.name || 'A club head', url: clubUrl(c, clubId),
    }));
    return c.json({ msg: 'Head added', head: { id: result.id, userId: target.id, name: target.name, title } }, 201);
  } catch (err: any) {
    if (err?.code === 'P2002') return jsonError(c, requestId, 'This person is already a head of the club', 409);
    return jsonError(c, requestId, 'Error adding head', 500, err);
  }
});

// ── PATCH /:clubId/heads/:headId { title } — rename a head's title ──

router.patch('/:clubId/heads/:headId', authMiddleware, rateLimiter(20), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const headId = c.req.param('headId');
  const body = await readJson(c);
  const title = typeof body.title === 'string' && body.title.trim() ? cleanHeadTitle(body.title) : null;
  if (!title) return jsonError(c, requestId, 'Title must be 1 to 40 characters', 400);

  const { prisma, caller, club, isAdmin, isHead } = await loadForCaller(c, clubId);
  if (!club) return jsonError(c, requestId, 'Club not found', 404);
  if (!caller || !(isHead || isAdmin)) return jsonError(c, requestId, 'Only a head of this club can change titles', 403);
  if (!club.heads.some((h: HeadRow) => h.id === headId)) return jsonError(c, requestId, 'Head not found', 404);
  try {
    await prisma.clubHead.update({ where: { id: headId }, data: { title }, select: { id: true } });
    return c.json({ msg: 'Title updated', head: { id: headId, title } }, 200);
  } catch (err: any) {
    if (err?.code === 'P2025') return jsonError(c, requestId, 'Head not found', 404);
    return jsonError(c, requestId, 'Error updating title', 500, err);
  }
});

// ── DELETE /:clubId/heads/:headId — remove a head, or step down ──
// The founder's seat is permanent until ownership is transferred.

router.delete('/:clubId/heads/:headId', authMiddleware, rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const headId = c.req.param('headId');
  const { prisma, caller, club, isAdmin, isHead } = await loadForCaller(c, clubId);
  if (!club) return jsonError(c, requestId, 'Club not found', 404);
  if (!caller || !(isHead || isAdmin)) return jsonError(c, requestId, 'Only a head of this club can remove heads', 403);
  const head = club.heads.find((h: HeadRow) => h.id === headId);
  if (!head) return jsonError(c, requestId, 'Head not found', 404);
  if (head.user.email.toLowerCase() === club.founderEmail?.trim().toLowerCase()) {
    return jsonError(c, requestId, 'The founder cannot be removed. Transfer ownership first.', 400);
  }
  try {
    await prisma.clubHead.deleteMany({ where: { id: headId, clubId } });
    if (head.userId !== caller.id) {
      queueClubEmail(c, head.user.email, head.user.name || head.user.email, clubHeadRemovedEmail({
        clubName: club.name, url: clubUrl(c, clubId),
      }));
    }
    return c.json({ msg: head.userId === caller.id ? 'You stepped down as head' : 'Head removed' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error removing head', 500, err);
  }
});

// ═══════════════════════ Parent / sub-club links ═══════════════════════

/** Why `child` cannot be listed under `parent`, or null if it can. */
async function linkProblem(prisma: any, child: any, parent: any): Promise<string | null> {
  if (!parent) return 'Parent club not found';
  if (parent.id === child.id) return 'A club cannot be listed under itself';
  if (!sameCollege(child.collegeName, parent.collegeName)) return 'Both clubs must be from the same college';
  if (parent.parentClubId) return `${parent.name} is itself listed under another club`;
  const ownSubClubs = await prisma.clubs.count({ where: { parentClubId: child.id } });
  if (ownSubClubs > 0) return `${child.name} has its own sub-clubs, so it cannot be listed under another club`;
  if (child.parentClubId === parent.id) return `${child.name} is already listed under ${parent.name}`;
  return null;
}

const linkClubSelect = {
  id: true, name: true, collegeName: true, parentClubId: true, founderEmail: true,
  heads: { select: { userId: true, user: { select: { email: true, name: true } } } },
} as const;

// ── POST /:clubId/parent { parentClubId } — ask to be listed under a parent ──

router.post('/:clubId/parent', authMiddleware, rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const body = await readJson(c);
  const parentClubId = typeof body.parentClubId === 'string' ? body.parentClubId.trim() : '';
  if (!parentClubId) return jsonError(c, requestId, 'parentClubId is required', 400);
  const prisma = c.get('prisma') as any;
  const userId = c.get('userId');
  try {
    const [caller, child, parent] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true } }),
      prisma.clubs.findUnique({ where: { id: clubId }, select: linkClubSelect }),
      prisma.clubs.findUnique({ where: { id: parentClubId }, select: linkClubSelect }),
    ]);
    if (!child) return jsonError(c, requestId, 'Club not found', 404);
    const isAdmin = !!caller && isAdminEmail(c.env, caller.email);
    if (!caller || !(isAdmin || isClubHead(child, caller.id, caller.email))) {
      return jsonError(c, requestId, 'Only a head of this club can request a parent club', 403);
    }
    const problem = await linkProblem(prisma, child, parent);
    if (problem) return jsonError(c, requestId, problem, parent ? 400 : 404);

    // A head of both clubs, or a site admin, links at once.
    const direct = isAdmin || isClubHead(parent, caller.id, caller.email);
    const request = await prisma.$transaction(async (tx: any) => {
      await tx.clubLinkRequest.updateMany({
        where: { childClubId: clubId, status: 'PENDING' },
        data: { status: 'CANCELLED', decidedAt: new Date(), decidedById: caller.id },
      });
      const row = await tx.clubLinkRequest.create({
        data: {
          childClubId: clubId, parentClubId, requestedById: caller.id,
          ...(direct ? { status: 'APPROVED', decidedById: caller.id, decidedAt: new Date() } : {}),
        },
        select: { id: true, status: true },
      });
      if (direct) await tx.clubs.update({ where: { id: clubId }, data: { parentClubId }, select: { id: true } });
      return row;
    });

    if (direct) {
      return c.json({ msg: `${child.name} is now listed under ${parent.name}`, status: 'APPROVED', requestId: request.id }, 201);
    }
    const recipients = headEmails(parent);
    alertMembers(c, prisma.user.findMany({
      where: {email:{in:recipients,mode:'insensitive'}},select:{id:true},
    }).then((users:{id:string}[])=>users.map(u=>u.id)), parent.id, 'club_link_request',
      'New sub-club request', `${child.name} wants to join ${parent.name}. Review it in Admin controls.`);
    for (const email of recipients) {
      queueClubEmail(c, email, email, clubLinkRequestEmail({
        childName: child.name, parentName: parent.name, requesterName: caller.name || 'A club head',
        url: `${(c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '')}/admin/${parent.id}#leadership`,
      }));
    }
    return c.json({ msg: `Request sent to the heads of ${parent.name}`, status: 'PENDING', requestId: request.id }, 201);
  } catch (err: any) {
    if (err?.code === 'P2002') return jsonError(c, requestId, 'A request for this club is already pending', 409);
    return jsonError(c, requestId, 'Error requesting parent club', 500, err);
  }
});

// ── DELETE /:clubId/parent — unlink (a head of either club, or an admin) ──

router.delete('/:clubId/parent', authMiddleware, rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const prisma = c.get('prisma') as any;
  const userId = c.get('userId');
  try {
    const [caller, child] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } }),
      prisma.clubs.findUnique({ where: { id: clubId }, select: linkClubSelect }),
    ]);
    if (!child) return jsonError(c, requestId, 'Club not found', 404);
    if (!child.parentClubId) return c.json({ msg: 'This club is not listed under a parent' }, 200);
    const parent = await prisma.clubs.findUnique({ where: { id: child.parentClubId }, select: linkClubSelect });
    const allowed = !!caller && (isAdminEmail(c.env, caller.email) ||
      isClubHead(child, caller.id, caller.email) || isClubHead(parent, caller.id, caller.email));
    if (!allowed) return jsonError(c, requestId, 'Only a head of either club can remove this link', 403);
    await prisma.clubs.updateMany({ where: { id: clubId, parentClubId: child.parentClubId }, data: { parentClubId: null } });
    return c.json({ msg: 'Link removed' }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error removing link', 500, err);
  }
});

// ── GET /:clubId/link-requests — pending requests to and from this club (heads) ──

router.get('/:clubId/link-requests', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const clubId = c.req.param('clubId');
  const { prisma, caller, club, isAdmin, isHead } = await loadForCaller(c, clubId);
  if (!club) return jsonError(c, requestId, 'Club not found', 404);
  if (!caller || !(isHead || isAdmin)) return jsonError(c, requestId, 'Only heads can see link requests', 403);
  c.header('Cache-Control', 'private, no-store');
  try {
    const clubCard = { select: { id: true, name: true, profilePicUrl: true } };
    const [incoming, outgoing] = await Promise.all([
      prisma.clubLinkRequest.findMany({
        where: { parentClubId: clubId, status: 'PENDING' }, orderBy: { createdAt: 'asc' },
        select: { id: true, createdAt: true, childClub: clubCard, requestedBy: { select: { name: true } } },
      }),
      prisma.clubLinkRequest.findMany({
        where: { childClubId: clubId, status: 'PENDING' }, take: 1,
        select: { id: true, createdAt: true, parentClub: clubCard },
      }),
    ]);
    return c.json({ incoming, outgoing: outgoing[0] ?? null }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error loading link requests', 500, err);
  }
});

// ── POST /link-requests/:id/(approve|reject|cancel) ──
// approve/reject: a head of the parent (or admin). cancel: a head of the sub-club.

router.post('/link-requests/:id/:action', authMiddleware, rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const action = c.req.param('action');
  if (!['approve', 'reject', 'cancel'].includes(action)) return jsonError(c, requestId, 'Unknown action', 404);
  const prisma = c.get('prisma') as any;
  const userId = c.get('userId');
  try {
    const [caller, request] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } }),
      prisma.clubLinkRequest.findUnique({
        where: { id: c.req.param('id') },
        select: { id: true, status: true, childClubId: true, parentClubId: true, requestedById: true },
      }),
    ]);
    if (!request || request.status !== 'PENDING') return jsonError(c, requestId, 'This request is no longer pending', 404);
    const [child, parent] = await Promise.all([
      prisma.clubs.findUnique({ where: { id: request.childClubId }, select: linkClubSelect }),
      prisma.clubs.findUnique({ where: { id: request.parentClubId }, select: linkClubSelect }),
    ]);
    const isAdmin = !!caller && isAdminEmail(c.env, caller.email);
    const decider = action === 'cancel' ? child : parent;
    if (!caller || !(isAdmin || isClubHead(decider, caller.id, caller.email))) {
      return jsonError(c, requestId, action === 'cancel'
        ? 'Only a head of the sub-club can cancel this request'
        : 'Only a head of the parent club can decide this request', 403);
    }
    if (action === 'approve') {
      const problem = child && parent ? await linkProblem(prisma, child, parent) : 'Club not found';
      if (problem) return jsonError(c, requestId, problem, 400);
    }

    const status = action === 'approve' ? 'APPROVED' : action === 'reject' ? 'REJECTED' : 'CANCELLED';
    const done = await prisma.$transaction(async (tx: any) => {
      const claimed = await tx.clubLinkRequest.updateMany({
        where: { id: request.id, status: 'PENDING' },
        data: { status, decidedById: caller.id, decidedAt: new Date() },
      });
      if (claimed.count !== 1) return false;
      if (status === 'APPROVED') {
        await tx.clubs.update({ where: { id: request.childClubId }, data: { parentClubId: request.parentClubId }, select: { id: true } });
      }
      return true;
    });
    if (!done) return jsonError(c, requestId, 'This request is no longer pending', 409);

    if (action !== 'cancel' && child && parent) {
      const requester = await prisma.user.findUnique({ where: { id: request.requestedById }, select: { email: true, name: true } });
      if (requester) {
        alertMembers(c, Promise.resolve([request.requestedById]), child.id, 'club_link_decision',
          `Sub-club request ${status === 'APPROVED' ? 'approved' : 'declined'}`, `${child.name} and ${parent.name}`);
        queueClubEmail(c, requester.email, requester.name || requester.email, clubLinkDecisionEmail({
          childName: child.name, parentName: parent.name, approved: status === 'APPROVED', url: clubUrl(c, child.id),
        }));
      }
    }
    return c.json({ msg: `Request ${status.toLowerCase()}`, status }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'Error updating link request', 500, err);
  }
});

export default router;
