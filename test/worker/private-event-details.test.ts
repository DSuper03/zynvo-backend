import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import type { HonoEnv } from '../../src/worker/types';
import eventsRouter from '../../src/worker/routes/events';

const env = { JWT_SECRET: 'test-secret', NODE_ENV: 'test' } as any;
const paths = ['/getSpeakers?id=e1', '/e1/judges', '/schedule/e1'];

function makeApp(status: string, publishAt: Date | null = null) {
  const db = {
    event: { findUnique: async () => ({ id: 'e1', applicationStatus: status, publishAt, createdById: 'creator', clubId: 'club', coHosts: [] }) },
    user: { findUnique: async ({ where }: any) => ({ email: where.id === 'leader' ? 'leader@example.test' : 'other@example.test' }) },
    clubs: { findUnique: async () => ({ founderEmail: 'leader@example.test' }) },
    speakers: { findMany: async () => [{ id: 's1', name: 'Speaker', email: 'private@example.test', profilePic: '', about: '', eventId: 'e1' }] },
    judges: { findMany: async () => [{ id: 'j1', name: 'Judge' }] },
    scheduleDay: { findMany: async () => [{ id: 'd1', day: 1, sessions: [{ title: 'Private session' }] }] },
  };
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', db as any); await next(); });
  app.route('/api/v1/events', eventsRouter);
  return app;
}

async function token(id: string) {
  return sign({ id, exp: Math.floor(Date.now() / 1000) + 3600 }, env.JWT_SECRET);
}

describe('event subresource privacy', () => {
  for (const [status, publishAt] of [['draft', null], ['open', new Date('2099-01-01T00:00:00Z')]] as const) {
    it(`restricts ${status} event details to organizers`, async () => {
      const app = makeApp(status, publishAt);
      const outsider = await token('outsider');
      const leader = await token('leader');
      for (const path of paths) {
        expect((await app.request('/api/v1/events' + path, {}, env)).status).toBe(404);
        expect((await app.request('/api/v1/events' + path, { headers: { authorization: `Bearer ${outsider}` } }, env)).status).toBe(404);
        const allowed = await app.request('/api/v1/events' + path, { headers: { authorization: `Bearer ${leader}` } }, env);
        expect(allowed.status).toBe(200);
        expect(allowed.headers.get('cache-control')).toContain('no-store');
      }
    });
  }

  it('keeps published details public without speaker emails', async () => {
    const app = makeApp('open');
    for (const path of paths) expect((await app.request('/api/v1/events' + path, {}, env)).status).toBe(200);
    const body = await (await app.request('/api/v1/events/getSpeakers?id=e1', {}, env)).text();
    expect(body).not.toContain('private@example.test');
    expect(body).not.toContain('email');
  });
});
