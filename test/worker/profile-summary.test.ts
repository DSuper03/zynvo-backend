import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HonoEnv } from '../../src/worker/types';
import userRouter from '../../src/worker/routes/user';

const findUnique = vi.fn();
const app = new Hono<HonoEnv>();
const env = { JWT_SECRET: 'a-test-secret-with-at-least-32-characters' } as any;
app.use('*', async (c, next) => {
  c.set('prisma', { user: { findUnique: (args: any) => args.where.sessionVersion === 0 ? { email: 'viewer@example.test' } : findUnique(args) } } as any);
  await next();
});
app.route('/user', userRouter);
const request = async (id = 'signed-in-user') => app.request('/user/getProfileSummary?id=someone-else', {
  headers: { authorization: `Bearer ${await sign({ id, exp: Math.floor(Date.now() / 1000) + 60 }, env.JWT_SECRET)}` },
}, env);

beforeEach(() => vi.resetAllMocks());

describe('profile summary', () => {
  it('authenticates before reading the database', async () => {
    const res = await app.request('/user/getProfileSummary', {}, env);
    expect(res.status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('reads only scalar summary fields for the authenticated user', async () => {
    const user = { id: 'signed-in-user', name: 'Test', collegeName: 'College', clubId: null };
    findUnique.mockResolvedValue(user);
    const res = await request();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ user });
    expect(findUnique).toHaveBeenCalledOnce();
    const args = findUnique.mock.calls[0][0];
    expect(args.where).toEqual({ id: 'signed-in-user' });
    expect(Object.keys(args.select).sort()).toEqual(['id', 'name', 'email', 'profileAvatar', 'collegeName', 'clubId', 'clubName', 'year', 'course', 'isVerified'].sort());
    expect(Object.values(args.select).every((field) => field === true)).toBe(true);
  });

  it('returns 404 for a deleted account', async () => {
    findUnique.mockResolvedValue(null);
    expect((await request()).status).toBe(404);
  });
});
