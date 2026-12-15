import { Hono } from 'hono';
import { describe, it, expect, vi } from 'vitest';
import events from '../../src/worker/routes/events';
import { invalidateReadCache } from '../../src/worker/middleware/read-cache';
import type { HonoEnv } from '../../src/worker/types';

function fixture() {
  let cached: string | null = null;
  const kv = {
    get: vi.fn(async () => cached && JSON.parse(cached)),
    put: vi.fn(async (_key, body) => { cached = body; }),
    delete: vi.fn(async () => { cached = null; }),
  };
  const findMany = vi.fn(async (_args: any) => [{ id: 'a' }]);
  const count = vi.fn(async () => 101);
  const app = new Hono<HonoEnv>();
  app.use('*', invalidateReadCache);
  app.use('*', async (c, next) => { c.set('prisma', { event: { findMany, count } } as any); await next(); });
  app.put('/api/v1/events/event/a', c => c.json({ ok: true }));
  app.route('/api/v1/events', events);
  const request = (path: string, method = 'GET') =>
    app.request(path, { method }, { ALERTS_KV: kv } as any);
  const read = (page = 1) => request('/api/v1/events/all?view=directory&page=' + page).then(r => r.json());
  return { read, request, findMany, count, kv };
}

describe('anonymous directory', () => {
  it('uses one bounded scalar query and invalidates the snapshot after edits', async () => {
    const { read, request, findMany, count, kv } = fixture();
    expect(await read()).toEqual({ response: [{ id: 'a' }], totalPages: 1 });
    await read();
    expect(findMany).toHaveBeenCalledOnce();
    expect(count).not.toHaveBeenCalled();
    const args = findMany.mock.calls[0][0];
    expect(args.where).toMatchObject({ coreTeamOnly: false, AND: [
      { applicationStatus: { not: 'draft' } }, { OR: [{ publishAt: null }, { publishAt: { lte: expect.any(Date) } }] },
    ] });
    expect(args.take).toBe(101);
    for (const key of ['contactPhone', 'contactEmail', 'attendees', 'customQuestions', 'qrCodeUrl']) {
      expect(args.select).not.toHaveProperty(key);
    }
    await request('/api/v1/events/event/a', 'PUT');
    expect(kv.delete).toHaveBeenCalledOnce();
    await read();
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('does not truncate or cache a partial directory', async () => {
    const { read, findMany, kv } = fixture();
    findMany.mockResolvedValueOnce(Array.from({ length: 101 }, (_, i) => ({ id: String(i) })));
    const first: any = await read();
    expect(first.totalPages).toBe(2);
    expect(first.response).toHaveLength(100);
    await read(2);
    expect(findMany.mock.calls[1][0].skip).toBe(100);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('serves live results on KV failure and retries empty snapshots', async () => {
    const { read, findMany, kv } = fixture();
    kv.get.mockRejectedValue(new Error('offline'));
    kv.put.mockRejectedValue(new Error('offline'));
    findMany.mockResolvedValueOnce([]);
    expect(await read()).toEqual({ response: [], totalPages: 0 });
    expect(await read()).toEqual({ response: [{ id: 'a' }], totalPages: 1 });
  });
});
