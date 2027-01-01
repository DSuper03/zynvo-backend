import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { expect, it, vi } from 'vitest';
import type { HonoEnv } from '../../src/worker/types';
import drops from '../../src/worker/routes/drops';
import posts from '../../src/worker/routes/post';
import users from '../../src/worker/routes/user';
import notifications from '../../src/worker/routes/notifications';
import events from '../../src/worker/routes/events';
import { emitQueryCounts, newQueryCounts } from '../../src/worker/query-counter';

function setup() {
  const db = {
    user: { findUnique: vi.fn().mockResolvedValue({ id: 'me' }) },
    campusDrop: { findFirst: vi.fn() },
    campusDropAnswer: { findUnique: vi.fn().mockResolvedValue({ option: 0 }) },
    notification: { count: vi.fn().mockResolvedValue(5) },
    createPost: { findMany: vi.fn().mockResolvedValue([]) },
    event: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(22) },
  };
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', db as any); await next(); });
  app.route('/drops', drops);
  app.route('/user', users);
  app.route('/notifications', notifications);
  app.route('/post', posts);
  app.route('/events', events);
  async function read(path: string, auth = true) {
    const env = { JWT_SECRET: 'read-test-key' } as any;
    const token = await sign({ id: 'me', exp: Math.floor(Date.now()/1000) + 60 }, env.JWT_SECRET);
    return app.request(path, { headers: auth ? { authorization: 'Bearer ' + token } : {} }, env);
  }
  return { db, read };
}

it('skips answer and streak reads while inactive and preserves option zero while live', async () => {
  const { db, read } = setup();
  const drop = { id: 'd', sentAt: new Date(0), closesAt: new Date(1) };
  db.campusDrop.findFirst.mockResolvedValueOnce(drop).mockResolvedValueOnce({ ...drop, closesAt: new Date(Date.now()+60000) });
  expect(await (await read('/drops/me?view=banner')).json()).toEqual({ drop: null, myAnswer: null });
  expect(db.campusDropAnswer.findUnique).not.toHaveBeenCalled();
  expect(await (await read('/drops/me?view=banner')).json()).toMatchObject({ drop: { live: true }, myAnswer: 0 });
  expect(db.campusDropAnswer.findUnique.mock.calls[0][0].where.dropId_userId).toEqual({ dropId: 'd', userId: 'me' });
});

it('scopes private views and leaves the inbox and event history unloaded', async () => {
  const { db, read } = setup();
  for (const path of ['/notifications?view=badge','/user/getUser?view=clubs','/drops/me?view=banner']) {
    expect((await read(path, false)).status).toBe(401);
  }
  expect(await (await read('/notifications?view=badge')).json()).toEqual({ unreadCount: 5 });
  expect(db.notification.count).toHaveBeenCalledWith({ where: { userId: 'me', read: false } });
  expect((await read('/user/getUser?view=clubs')).status).toBe(200);
  const args = db.user.findUnique.mock.calls.at(-1)![0];
  expect(args.where).toEqual({ id: 'me' });
  expect(args.select.clubMemberships).toBeTruthy();
  expect(args.select.eventAttended).toBeUndefined();
  expect(args.select.CreatePost).toBeUndefined();
});

it('limits batch size and counts visible comments in one query', async () => {
  const { db, read } = setup();
  expect((await read('/post/profile-cards?ids=' + Array(21).fill('x').join(','))).status).toBe(400);
  expect((await read('/post/profile-cards?ids=p1,p2')).status).toBe(200);
  expect(db.createPost.findMany).toHaveBeenCalledOnce();
  expect(db.createPost.findMany.mock.calls[0][0]).toMatchObject({
    where: { id: { in: ['p1','p2'] } },
    select: { _count: { select: { comments: { where: { isDeleted: false } } } } },
  });
});

it('keeps list pagination without loading attendees and custom questions', async () => {
  const { db, read } = setup();
  expect(await (await read('/events/all?view=cards&page=2', false)).json()).toMatchObject({ totalPages: 3 });
  const args = db.event.findMany.mock.calls[0][0];
  expect(args.skip).toBe(10);
  expect(args.select.posterUrl).toBe(true);
  expect(args.select.attendees).toBeUndefined();
  expect(args.select.customQuestions).toBeUndefined();
});

it('weights sampled SQL but counts high volume calls once', () => {
  const usage = { writeDataPoint: vi.fn() };
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    for (const total of [3, 20]) {
      emitQueryCounts({ ...newQueryCounts(), total }, { route: '/post/:id', method: 'GET' }, 0.1, usage as any);
    }
    expect(usage.writeDataPoint.mock.calls.map(([point]) => point.doubles)).toEqual([[30,10],[20,1]]);
    expect(usage.writeDataPoint.mock.calls[0][0].blobs).toEqual(['/post/:id','GET','default']);
  } finally { random.mockRestore(); }
});
