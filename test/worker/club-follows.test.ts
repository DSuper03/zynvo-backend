import { beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import router from '../../src/worker/routes/clubs';
import { notifyClubAnnouncement, notifyUsersOfPublicEvent, notifyEventChanges } from '../../src/worker/utils/event-notifications';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../src/worker/utils/notification', () => ({ sendToMany: mocks.send, createNotification: vi.fn() }));
const prisma = {
  user: { findUnique: async () => ({ email: "viewer@example.test" }) },
  clubs: { findUnique: vi.fn() },
  clubFollow: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
  event: { findUnique: vi.fn() }, userEvents: { findMany: vi.fn() },
};
beforeEach(() => {
  vi.resetAllMocks();
  prisma.clubs.findUnique.mockResolvedValue({ id: 'club' });
  prisma.clubFollow.findMany.mockResolvedValue([{ userId: 'follower' }, { userId: 'member' }]);
});
async function request(method: string, body?: unknown, authenticated = true) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('prisma' as never, prisma as never); await next(); });
  app.route('/', router);
  const JWT_SECRET = 'test-secret-with-at-least-thirty-two-characters';
  const token = await sign({ id: 'viewer', exp: Math.floor(Date.now() / 1000) + 60 }, JWT_SECRET);
  return app.request('/club/follow', {
    method, headers: { ...(authenticated ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, { JWT_SECRET });
}
it('requires authentication and a boolean preference', async () => {
  expect((await request('PUT', { following: true }, false)).status).toBe(401);
  expect((await request('PUT', { following: 'yes' })).status).toBe(400);
  expect(prisma.clubFollow.upsert).not.toHaveBeenCalled();
});
it('lets a non-member follow idempotently and unfollow only their own subscription', async () => {
  expect(await (await request('PUT', { following: true, userId: 'other' })).json()).toEqual({ following: true });
  expect(prisma.clubFollow.upsert).toHaveBeenCalledWith({
    where: { userId_clubId: { userId: 'viewer', clubId: 'club' } }, create: { userId: 'viewer', clubId: 'club' }, update: {},
  });
  expect((await request('PUT', { following: false })).status).toBe(200);
  expect(prisma.clubFollow.deleteMany).toHaveBeenCalledWith({ where: { userId: 'viewer', clubId: 'club' } });
});
it('rejects missing clubs and returns saved status', async () => {
  prisma.clubFollow.findUnique.mockResolvedValue({ userId: 'viewer' });
  expect(await (await request('GET')).json()).toEqual({ following: true });
  prisma.clubs.findUnique.mockResolvedValue(null);
  expect((await request('PUT', { following: true })).status).toBe(404);
});
it('deduplicates members and followers and excludes the announcement author', async () => {
  await notifyClubAnnouncement(prisma, {} as never, { clubId: 'club', clubName: 'Club', body: 'Hello', authorId: 'author', userIds: ['member', 'author'] });
  expect(mocks.send).toHaveBeenCalledWith(prisma, {}, expect.objectContaining({ userIds: ['member', 'follower'], push: true }));
});
it('new public events notify followers rather than every account', async () => {
  await notifyUsersOfPublicEvent(prisma, {} as never, { id: 'event', name: 'Event', clubName: 'Club', clubId: 'club' });
  expect(mocks.send).toHaveBeenCalledWith(prisma, {}, expect.objectContaining({ userIds: ['follower', 'member'], push: true, type: 'club_event' }));
});
it('includes followers for public changes but keeps core-only changes private', async () => {
  prisma.userEvents.findMany.mockResolvedValue([{ userId: 'attendee' }]);
  prisma.event.findUnique.mockResolvedValue({ clubId: 'club', coreTeamOnly: false });
  const change = { startChanged: true, endChanged: false, venueChanged: false, modeChanged: false, accessChanged: false };
  await notifyEventChanges(prisma, {} as never, 'event', 'Event', change);
  expect(mocks.send.mock.calls[0][2].userIds).toEqual(['attendee', 'follower', 'member']);
  prisma.event.findUnique.mockResolvedValue({ clubId: 'club', coreTeamOnly: true });
  await notifyEventChanges(prisma, {} as never, 'event', 'Event', change);
  expect(mocks.send.mock.calls[1][2].userIds).toEqual(['attendee']);
});
