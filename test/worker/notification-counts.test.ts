import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HonoEnv } from '../../src/worker/types';

vi.mock('../../src/worker/middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => { c.set('userId', 'viewer'); await next(); },
  adminAuthMiddleware: async (_c: any, next: any) => next(),
}));
import notificationsRouter from '../../src/worker/routes/notifications';
const findMany = vi.fn();
const groupBy = vi.fn();
const count = vi.fn();
const app = new Hono<HonoEnv>();
app.use('*', async (c, next) => {
  c.set('prisma', { notification: { findMany, groupBy, count } } as any);
  await next();
});
app.route('/notifications', notificationsRouter);

beforeEach(() => { vi.resetAllMocks(); findMany.mockResolvedValue([]); });

describe('notification inbox counts', () => {
  it.each([
    [[], 0, 0],
    [[{ read: true, _count: { _all: 5 } }], 5, 0],
    [[{ read: false, _count: { _all: 3 } }], 3, 3],
    [[{ read: true, _count: { _all: 5 } }, { read: false, _count: { _all: 3 } }], 8, 3],
  ])('returns accurate totals from read-state groups', async (groups, total, unreadCount) => {
    groupBy.mockResolvedValue(groups);
    const res = await app.request('/notifications?page=2&limit=2');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ notifications: [], total, unreadCount, totalPages: Math.ceil(Number(total) / 2), page: 2, limit: 2 });
    expect(groupBy).toHaveBeenCalledWith({ by: ['read'], where: { userId: 'viewer' }, _count: { _all: true } });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'viewer' }, skip: 2, take: 2 }));
    expect(count).not.toHaveBeenCalled();
  });
});
