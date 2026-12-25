import { expect, it, vi } from 'vitest';
import { NEXT_PUBLISH_KEY, publishDueEvents, publishScheduledEvents, wakeScheduledPublishing } from '../../src/worker/event-publish';

vi.mock('../../src/worker/db', () => ({ createPrismaClient: vi.fn() }));
import { createPrismaClient } from '../../src/worker/db';

const fcm = { projectId: '', clientEmail: '', privateKey: '' };
const now = new Date('2026-12-13T10:00:00Z');

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
    delete: vi.fn(async (key: string) => { store.delete(key); }),
  };
}

function fakeDb(scheduled: { id: string; publishAt: Date }[]) {
  return {
    event: {
      findMany: vi.fn().mockResolvedValue(scheduled),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({ applicationStatus: 'cancelled' }),
    },
    $disconnect: vi.fn().mockResolvedValue(undefined),
  };
}

it('remembers the next go-live time when nothing is due', async () => {
  const kv = fakeKv();
  const db = fakeDb([{ id: 'later', publishAt: new Date('2026-12-13T10:07:00Z') }]);
  await publishDueEvents(db, kv as any, fcm, now);
  expect(db.event.updateMany).not.toHaveBeenCalled();
  expect(kv.store.get(NEXT_PUBLISH_KEY)).toBe(String(Date.parse('2026-12-13T10:07:00Z')));
});

it('caps the idle wait at the next top of the hour, even with nothing scheduled', async () => {
  const kv = fakeKv();
  await publishDueEvents(fakeDb([]), kv as any, fcm, new Date('2026-12-13T10:20:00Z'));
  expect(kv.store.get(NEXT_PUBLISH_KEY)).toBe(String(Date.parse('2026-12-13T11:00:00Z')));
});

it('publishes due events and does not mark the queue idle', async () => {
  const kv = fakeKv();
  const db = fakeDb([
    { id: 'due', publishAt: new Date('2026-12-13T09:59:00Z') },
    { id: 'later', publishAt: new Date('2026-12-13T11:00:00Z') },
  ]);
  await publishDueEvents(db, kv as any, fcm, now);
  expect(db.event.updateMany).toHaveBeenCalledTimes(1);
  expect(db.event.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'due', publishAt: { not: null } } }));
  expect(kv.put).not.toHaveBeenCalled();
});

it('skips the database until the remembered time, and looks again once woken', async () => {
  const kv = fakeKv({ [NEXT_PUBLISH_KEY]: String(now.getTime() + 5 * 60_000) });
  const db = fakeDb([]);
  vi.mocked(createPrismaClient).mockReturnValue(db as any);
  const env = { ALERTS_KV: kv, HYPERDRIVE: { connectionString: 'x' } } as any;

  await publishScheduledEvents(env, now);
  expect(createPrismaClient).not.toHaveBeenCalled();

  await wakeScheduledPublishing(kv as any);
  await publishScheduledEvents(env, now);
  expect(db.event.findMany).toHaveBeenCalledTimes(1);
  expect(db.$disconnect).toHaveBeenCalled();
});

it('still works without KV', async () => {
  const db = fakeDb([{ id: 'due', publishAt: new Date('2026-12-13T09:00:00Z') }]);
  vi.mocked(createPrismaClient).mockReturnValue(db as any);
  await publishScheduledEvents({ HYPERDRIVE: { connectionString: 'x' } } as any, now);
  expect(db.event.updateMany).toHaveBeenCalledTimes(1);
});
