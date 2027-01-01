import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { describe, expect, it, vi } from 'vitest';
import userRouter from '../../src/worker/routes/user';
import type { HonoEnv } from '../../src/worker/types';

const env = { JWT_SECRET: 'test-secret', NODE_ENV: 'test' } as HonoEnv['Bindings'];

async function setup(user: unknown) {
  const findUnique = vi.fn().mockResolvedValue(user);
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => {
    c.set('prisma', { user: { findUnique: (args: any) => args.where.sessionVersion === 0 ? { email: 'viewer@example.test' } : findUnique(args) } } as HonoEnv['Variables']['prisma']);
    await next();
  });
  app.route('/api/v1/user', userRouter);
  const token = await sign({ id: 'signed-in-user', exp: Math.floor(Date.now() / 1000) + 60 }, env.JWT_SECRET);
  function request(query = '', authenticated = true) {
    return app.request('/api/v1/user/getUser' + query, {
      headers: authenticated ? { authorization: `Bearer ${token}` } : {},
    }, env);
  }
  return { findUnique, request };
}

describe('registration profile view', () => {
  it('lists the signed-in user’s event IDs without loading unrelated relations', async () => {
    const { findUnique, request } = await setup({
      id: 'signed-in-user', eventAttended: [{ eventId: 'event-1' }],
    });
    const response = await request('?view=registrations&userId=someone-else');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect((await response.json()).user.eventAttended).toEqual([{ event: { id: 'event-1' } }]);
    expect(findUnique).toHaveBeenCalledTimes(1);
    const query = findUnique.mock.calls[0][0];
    expect(query.where).toEqual({ id: 'signed-in-user' });
    expect(query.select).not.toHaveProperty('CreatePost');
    expect(query.select).not.toHaveProperty('clubMemberships');
    expect(query.select.eventAttended.select).toMatchObject({ eventId: true, uniquePassId: false });
    expect(query.select.eventAttended.select).not.toHaveProperty('event');
  });

  it('filters to one event and preserves the pass, approval, payment, and check-in fields', async () => {
    const registration = {
      uniquePassId: 'pass-1', checkedInAt: null, approvalStatus: 'approved', paymentStatus: 'CONFIRMED',
    };
    const { findUnique, request } = await setup({
      id: 'signed-in-user', eventAttended: [{ eventId: 'event-1', ...registration }],
    });
    const response = await request('?view=registrations&eventId=event-1');
    expect(response.status).toBe(200);
    expect((await response.json()).user.eventAttended).toEqual([{ ...registration, event: { id: 'event-1' } }]);
    expect(findUnique.mock.calls[0][0].select.eventAttended).toEqual({
      where: { eventId: 'event-1' },
      select: { eventId: true, uniquePassId: true, checkedInAt: true, approvalStatus: true, paymentStatus: true },
    });
  });

  it('requires authentication and rejects a blank event ID without querying', async () => {
    const { findUnique, request } = await setup(null);
    expect((await request('?view=registrations', false)).status).toBe(401);
    expect((await request('?view=registrations&eventId=')).status).toBe(400);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('keeps the full profile query for existing callers', async () => {
    const user = { id: 'signed-in-user', CreatePost: [], clubMemberships: [], eventAttended: [] };
    const { findUnique, request } = await setup(user);
    const response = await request();
    expect(await response.json()).toEqual({ user });
    expect(findUnique.mock.calls[0][0].select).toHaveProperty('CreatePost');
    expect(findUnique.mock.calls[0][0].select).toHaveProperty('clubMemberships');
  });
});
