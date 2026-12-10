import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HonoEnv } from '../../src/worker/types';
import { invalidateReadCache, readCache } from '../../src/worker/middleware/read-cache';

afterEach(() => vi.useRealTimers());

function setup() {
  const app = new Hono<HonoEnv>();
  app.onError((_err, c) => c.json({ error: 'failed' }, 500));
  const load = vi.fn(async (id: string) => ({ name: id, version: load.mock.calls.length }));
  const env = { HYPERDRIVE: { connectionString: crypto.randomUUID() } } as any;
  app.use('*', invalidateReadCache);
  app.get('/sidebar', async (c, next) => {
    const id = c.req.header('Authorization');
    if (!id) return c.json({ error: 'unauthorized' }, 401);
    c.set('userId', id);
    await next();
  }, readCache(30), async (c) => c.json(await load(c.get('userId'))));
  app.post('/avatar', (c) => c.json({ ok: true }));
  const get = (id = 'alice', path = '/sidebar', otherEnv = env) =>
    app.request(path, { headers: id ? { Authorization: id } : {} }, otherEnv);
  return { app, load, env, get };
}

describe('selected read caching', () => {
  it('reuses completed reads while keeping users and databases isolated', async () => {
    const { get, load } = setup();
    const first = await get();
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    expect(await (await get()).json()).toEqual(await first.json());
    expect(load).toHaveBeenCalledTimes(1);
    expect(await (await get('bob')).json()).toMatchObject({ name: 'bob' });
    await get('alice', '/sidebar', { HYPERDRIVE: { connectionString: 'another-db' } });
    expect(load).toHaveBeenCalledTimes(3);
    expect((await get('')).status).toBe(401);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('refreshes expired reads and invalidates after a mutation', async () => {
    vi.useFakeTimers();
    const { app, get, load, env } = setup();
    await get();
    vi.advanceTimersByTime(30_001);
    await get();
    expect(load).toHaveBeenCalledTimes(2);
    await app.request('/avatar', { method: 'POST' }, env);
    await get();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('does not cache failures', async () => {
    const { get, load } = setup();
    load.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await get()).status).toBe(500);
    expect((await get()).status).toBe(200);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not cache a read that overlaps a mutation', async () => {
    const { app, get, load, env } = setup();
    let finish!: (value: { name: string; version: number }) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    load.mockImplementationOnce(() => { started(); return new Promise((resolve) => { finish = resolve; }); });
    const pending = get();
    await ready;
    await app.request('/avatar', { method: 'POST' }, env);
    finish({ name: 'alice', version: 1 });
    await pending;
    await get();
    expect(load).toHaveBeenCalledTimes(2);
  });
});
