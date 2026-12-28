import { Hono } from 'hono';
import type { HonoEnv } from '../types';
import { authMiddleware } from '../middleware/auth';
import { publishedWhere } from '../event-publish';
import { inRankOrder, recommendedIds } from '../search';
import { generateRequestId, jsonError } from '../utils/response';
import { eventSelectBase, mapEventFees } from './events';
import { logger } from '../logger';

const router = new Hono<HonoEnv>();
const LIMIT = 10;

async function ranked(c: any, kind: 'event' | 'club'): Promise<string[]> {
  try {
    return await recommendedIds(c.env, c.get('prisma'), c.get('userId'), kind);
  } catch (error: any) {
    // Recommendations are a bonus: fall back to the newest ones.
    logger.warn('Recommendations failed', { error: String(error?.message ?? error) });
    return [];
  }
}

// ── GET /events — upcoming events the student has not joined ──

router.get('/events', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  try {
    const prisma = c.get('prisma');
    const ids = await ranked(c, 'event');
    const open = {
      AND: [
        publishedWhere(),
        { coreTeamOnly: false },
        { applicationStatus: { not: 'cancelled' } },
        { startDate: { gte: new Date().toISOString().substring(0, 10) } },
        { attendees: { none: { userId: c.get('userId') } } },
      ],
    };
    let events = ids.length
      ? inRankOrder(await prisma.event.findMany({ where: { AND: [open, { id: { in: ids } }] }, select: eventSelectBase }), ids).slice(0, LIMIT)
      : [];
    const personalised = events.length > 0;
    if (!personalised) {
      events = await prisma.event.findMany({ where: open, orderBy: { createdAt: 'desc' }, take: LIMIT, select: eventSelectBase });
    }
    return c.json({ personalised, response: events.map(mapEventFees) }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

// ── GET /clubs — clubs the student has not joined ─────────────

const clubSelect = { id: true, name: true, collegeName: true, description: true, type: true, profilePicUrl: true } as const;

router.get('/clubs', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  try {
    const prisma = c.get('prisma');
    const ids = await ranked(c, 'club');
    const notJoined = { memberships: { none: { userId: c.get('userId') } } };
    let clubs = ids.length
      ? inRankOrder(await prisma.clubs.findMany({ where: { AND: [notJoined, { id: { in: ids } }] }, select: clubSelect }), ids).slice(0, LIMIT)
      : [];
    const personalised = clubs.length > 0;
    if (!personalised) {
      clubs = await prisma.clubs.findMany({ where: notJoined, take: LIMIT, select: clubSelect });
    }
    return c.json({ personalised, response: clubs }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'internal server error', 500, err);
  }
});

export default router;
