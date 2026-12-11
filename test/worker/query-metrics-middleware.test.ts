import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HonoEnv } from '../../src/worker/types';
import { sqlQueryObserver } from '../../src/worker/query-counter';

const mock = vi.hoisted(() => ({ disconnect: vi.fn(async () => {}), active: vi.fn() }));
vi.mock('../../src/worker/db', () => ({ createPrismaClient: () => {
  const listener = sqlQueryObserver();
  mock.active(Boolean(listener));
  return { user: { findMany: async () => { listener?.({ query: 'SELECT secret FROM private_table' }); return []; } }, $disconnect: mock.disconnect };
} }));
import { prismaMiddleware } from '../../src/worker/middleware/prisma';

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
function setup() {
  const app = new Hono<HonoEnv>();
  app.use('*', prismaMiddleware);
  app.get('/users/:id', async (c) => c.json(await c.get('prisma').user.findMany()));
  return app;
}
const env = { HYPERDRIVE: { connectionString: 'postgres://fake' }, DB_QUERY_SAMPLE_RATE: '1' } as any;

describe('request telemetry controls', () => {
  it('uses the matched route template without identifiers or query parameters', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await setup().request('/users/private-user?token=secret', {}, env);
    expect(res.status).toBe(200);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'db.queries', route: '/users/:id', total: 1 }));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    expect(mock.disconnect).toHaveBeenCalledOnce();
  });
  it('disables event listeners and logging without changing the response', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await setup().request('/users/a', {}, { ...env, DB_QUERY_METRICS_ENABLED: 'false' });
    expect(await res.json()).toEqual([]);
    expect(mock.active).toHaveBeenCalledWith(false);
    expect(log).not.toHaveBeenCalled();
    expect(mock.disconnect).toHaveBeenCalledOnce();
  });
  it('still cleans up and responds if telemetry output fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('log unavailable'); });
    const res = await setup().request('/users/a', {}, env);
    expect(res.status).toBe(200);
    expect(mock.disconnect).toHaveBeenCalledOnce();
  });
  it('includes a client first accessed by background work before logging and cleanup', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const pendingWork: Promise<unknown>[] = [];
    const app = new Hono<HonoEnv>();
    app.use('*', prismaMiddleware);
    app.get('/background', (c) => {
      c.executionCtx.waitUntil((async () => {
        await gate;
        await c.get('prisma').user.findMany();
      })());
      return c.json({ ok: true });
    });
    const res = await app.fetch(new Request('https://test/background'), env, {
      waitUntil: (task: Promise<unknown>) => { pendingWork.push(task); }, pendingWork,
    } as any);
    expect(res.status).toBe(200);
    expect(log).not.toHaveBeenCalled();
    expect(mock.disconnect).not.toHaveBeenCalled();
    finish();
    await Promise.all([...pendingWork]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'db.queries', route: '/background', total: 1 }));
    expect(mock.disconnect).toHaveBeenCalledOnce();
  });
});
