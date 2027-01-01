import type { Context, MiddlewareHandler } from 'hono';
import { clubTeamSelect, isClubManager, managedByWhere } from '../utils/clubAuth';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { verify } from 'hono/jwt';
import type { HonoEnv } from '../types';
import { logger } from '../logger';

const toStatus = (code: number): ContentfulStatusCode =>
  code >= 200 && code < 600 && code !== 204 ? (code as ContentfulStatusCode) : 500;

// ── Admins ─────────────────────────────────────────────────────
// Built-in admins plus ADMIN_EMAILS (comma-separated).

export const isAdminEmail = (env: { ADMIN_EMAILS?: string }, email: string | null | undefined): boolean => {
  if (!email) return false;
  const admins = [
    'zynvosocial@gmail.com',
    'rishirajnatj@gmail.com',
    ...(env.ADMIN_EMAILS ?? '').split(',').map((e) => e.trim()).filter(Boolean),
  ].map((e) => e.toLowerCase());
  return admins.includes(email.toLowerCase());
};

// ── authMiddleware ─────────────────────────────────────────────
// Both private routes and personalised public reads must honour revocation.
async function activeSession(c: Context<HonoEnv>, eventId?: string) {
  const token = /^Bearer ([^\s]+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (!token || !c.env.JWT_SECRET) return null;
  let claims;
  try {
    claims = await verify(token, c.env.JWT_SECRET, 'HS256');
  } catch {
    return null;
  }
  // Existing expiring tokens predate the version column and belong to version 0.
  const { id, exp, sv = 0 } = claims;
  if (typeof id !== 'string' || !id.trim() || typeof exp !== 'number' ||
      !Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000) ||
      typeof sv !== 'number' || !Number.isSafeInteger(sv) || sv < 0) return null;
  const prisma = c.get('prisma');
  // Participant views can fetch the hosting team in the same round trip.
  const [user, event] = await Promise.all([
    prisma.user.findUnique({
      where: { id, isVerified: true, sessionVersion: sv },
      select: { email: true },
    }),
    eventId ? prisma.event.findUnique({
      where: { id: eventId },
      select: { club: { select: clubTeamSelect } },
    }) : null,
  ]);
  return user ? { id, email: user.email, version: sv, event } : null;
}

async function authenticate(c: Context<HonoEnv>, eventId?: string) {
  c.header('Cache-Control', 'private, no-store');
  const session = await activeSession(c, eventId);
  if (!session) return null;
  c.set('userId', session.id);
  c.set('userEmail', session.email);
  c.set('sessionVersion', session.version);
  c.set('isVerified', true);
  return session;
}

export const authMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  if (!await authenticate(c)) return c.json({ msg: 'Please login' }, 401);
  await next();
};

// ── optionalUserId ─────────────────────────────────────────────
// For public routes that personalise when a valid token is sent: returns the
// caller's id, or null for anonymous / invalid tokens (never rejects).

export const optionalUserId = async (c: Context<HonoEnv>): Promise<string | null> => {
  if (c.req.header('authorization')) c.header('Cache-Control', 'private, no-store');
  return (await activeSession(c))?.id ?? null;
};

// ── adminAuthMiddleware ────────────────────────────────────────
// Must run after authMiddleware. Checks if the user's email is in ADMIN_EMAILS.

export const adminAuthMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const userId = c.get('userId');
  if (!userId) return c.json({ message: 'Please login' }, toStatus(401));

  if (!isAdminEmail(c.env, c.get('userEmail'))) {
    return c.json({ message: 'Access denied. Administrator privileges required.' }, toStatus(403));
  }
  await next();
};

// ── clubHeadAuthMiddleware ─────────────────────────────────────
// Bind event creation to a club managed by the caller. Clients without a
// club selection keep their existing first-managed-club behavior.

export const clubHeadAuthMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const userId = c.get('userId');
  if (!userId) return c.json({ msg: 'Please login' }, toStatus(401));

  const prisma = c.get('prisma');

  try {
    const email = c.get('userEmail');
    const body = await c.req.json().catch(() => null);
    const clubId = body?.clubId;
    if (clubId != null && (typeof clubId !== 'string' || !clubId.trim())) {
      return c.json({ message: 'Invalid club id' }, 400);
    }
    // Club head (founder or added head) or core member
    const club = await prisma.clubs.findFirst({
      where: { ...managedByWhere(userId, email), ...(clubId ? { id: clubId } : {}) },
      select: { id: true, name: true, collegeName: true },
    });
    if (!club) {
      return c.json(
        { message: 'Access denied. Only club heads and core members can perform this action.' },
        toStatus(403),
      );
    }

    c.set('clubId', club.id);
    c.set('clubName', club.name);
    c.set('clubCollege', club.collegeName);
    await next();
  } catch (err: any) {
    logger.error('clubHeadAuthMiddleware error', { error: err.message });
    return c.json({ msg: 'Internal server error' }, toStatus(500));
  }
};

// ── specificClubHeadAuthMiddleware ─────────────────────────────
// Must run after authMiddleware. Ensures the caller manages the specific club
// owning the resource: :eventId/:id (event) → club head, core member or event
// creator; :clubId → club head or core member. Mirrors Express
// SpecificClubHeadAuthMiddleware.

export const specificClubHeadAuthMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const userId = c.get('userId');
  if (!userId) return c.json({ msg: 'Please login' }, toStatus(401));

  const prisma = c.get('prisma');

  try {
    const email = c.get('userEmail');
    const clubIdParam = c.req.param('clubId');
    // Authorize the path resource. Only the speaker creation route has no path id.
    let eventId = c.req.param('eventId') || c.req.param('id');
    if (!eventId && !clubIdParam) {
      const body = await c.req.json().catch(() => null);
      if (typeof body?.eventId !== 'string' || !body.eventId.trim()) {
        return c.json({ message: 'Event id required' }, 400);
      }
      eventId = body.eventId;
    }

    const clubSelect = { id: true, name: true, ...clubTeamSelect } as const;
    const isManager = (club: Parameters<typeof isClubManager>[0]) => isClubManager(club, userId, email);

    if (eventId) {
      const event = await prisma.event.findUnique({
        where: { id: eventId },
        select: { clubId: true, createdById: true },
      });
      if (!event) return c.json({ message: 'Event not found' }, toStatus(404));

      const club = await prisma.clubs.findUnique({ where: { id: event.clubId }, select: clubSelect });
      if (!(club && isManager(club)) && event.createdById !== userId) {
        return c.json(
          { message: 'Access denied. Only club heads, core members, or event creators can manage this event.' },
          toStatus(403),
        );
      }
      if (club) {
        c.set('clubId', club.id);
        c.set('clubName', club.name);
      }
    } else if (clubIdParam) {
      const club = await prisma.clubs.findUnique({ where: { id: clubIdParam }, select: clubSelect });
      if (!club) return c.json({ message: 'Club not found' }, toStatus(404));
      if (!isManager(club)) {
        return c.json(
          { message: 'Access denied. Only club heads and core members can perform this action.' },
          toStatus(403),
        );
      }
      c.set('clubId', club.id);
      c.set('clubName', club.name);
    }

    await next();
  } catch (err: any) {
    logger.error('specificClubHeadAuthMiddleware error', { error: err.message });
    return c.json({ msg: 'Internal server error' }, toStatus(500));
  }
};

// ── adminCoreAuthMiddleware ────────────────────────────────────
// Authenticates and authorizes the site admin or the hosting team.

export const adminCoreAuthMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const eventId = c.req.param('id') || c.req.param('eventId');
  const session = await authenticate(c, eventId);
  if (!session) return c.json({ message: 'Please login' }, 401);
  const { id: userId, email, event } = session;
  if (isAdminEmail(c.env, email)) {
    await next();
    return;
  }

  // Check if user is a core member of the club hosting the event
  if (!eventId) return c.json({ message: 'Event id required' }, toStatus(400));
  if (!event) return c.json({ message: 'Event not found' }, toStatus(404));

  const club = event.club;
  if (!club) return c.json({ message: 'Club not found' }, toStatus(404));

  if (isClubManager(club, userId, email)) { await next(); return; }

  return c.json({ message: 'Access denied' }, toStatus(403));
};
