import { beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../src/worker/db', () => ({ createPrismaClient: vi.fn() }));
import { createPrismaClient } from '../../src/worker/db';
import {
  KOLKATA_LUNCH_IDLE_KEY,
  REGISTRATION_REMINDERS_SLEEP_KEY,
  STREAM_MAIL_SLEEP_KEY,
  asleep,
  nextHourStart,
  sleepUntil,
  wakeEventJobsOnWrite,
} from '../../src/worker/cron-sleep';
import { deliverStreamMail } from '../../src/worker/stream-mail';
import { sendRegistrationOpenReminders } from '../../src/worker/registration-reminders';
import { deliverKolkataLunchAlerts } from '../../src/worker/kolkata-lunch';

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
    delete: vi.fn(async (key: string) => { store.delete(key); }),
  };
}

const at = (iso: string) => Date.parse(iso);
const env = (kv: any, extra: Record<string, unknown> = {}) =>
  ({ ALERTS_KV: kv, HYPERDRIVE: { connectionString: 'postgres://x' }, ...extra }) as any;

beforeEach(() => vi.mocked(createPrismaClient).mockReset());

it('rounds up to the next top of the hour', () => {
  expect(nextHourStart(at('2026-12-25T10:20:00Z'))).toBe(at('2026-12-25T11:00:00Z'));
  expect(nextHourStart(at('2026-12-25T10:00:00Z'))).toBe(at('2026-12-25T11:00:00Z'));
});

it('sleeps until the due time, never past the next hour, and clears when due within a minute', async () => {
  const kv = fakeKv();
  const now = at('2026-12-25T10:20:00Z');
  await sleepUntil(kv as any, 'k', now, at('2026-12-25T10:45:00Z'));
  expect(kv.store.get('k')).toBe(String(at('2026-12-25T10:45:00Z')));
  await sleepUntil(kv as any, 'k', now, null);
  expect(kv.store.get('k')).toBe(String(at('2026-12-25T11:00:00Z')));
  await sleepUntil(kv as any, 'k', now, now + 30_000);
  expect(kv.store.has('k')).toBe(false);
  expect(await asleep(kv as any, 'k', now)).toBe(false);
  kv.store.set('k', String(now + 5 * 60_000));
  expect(await asleep(kv as any, 'k', now)).toBe(true);
});

it('wakes the event jobs only after a successful write', async () => {
  const kv = fakeKv({ [STREAM_MAIL_SLEEP_KEY]: '9', [REGISTRATION_REMINDERS_SLEEP_KEY]: '9' });
  const app = new Hono();
  app.use('*', wakeEventJobsOnWrite as any);
  app.get('/x', (c) => c.text('ok'));
  app.post('/bad', (c) => c.text('no', 400));
  app.post('/x', (c) => c.text('ok'));
  await app.request('/x', {}, { ALERTS_KV: kv });
  await app.request('/bad', { method: 'POST' }, { ALERTS_KV: kv });
  expect(kv.store.size).toBe(2);
  await app.request('/x', { method: 'POST' }, { ALERTS_KV: kv });
  expect(kv.store.size).toBe(0);
});

it('livestream mail skips the database while asleep', async () => {
  const now = at('2026-12-25T10:20:00Z');
  const kv = fakeKv({ [STREAM_MAIL_SLEEP_KEY]: String(now + 10 * 60_000) });
  await deliverStreamMail(env(kv), now);
  expect(createPrismaClient).not.toHaveBeenCalled();
});

it('livestream mail sleeps until the next reminder when nothing is due', async () => {
  const now = at('2026-12-25T10:20:00Z');
  const kv = fakeKv();
  const db = {
    $queryRaw: vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ next: new Date('2026-12-25T10:50:00Z') }]),
    $disconnect: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(createPrismaClient).mockReturnValue(db as any);
  await deliverStreamMail(env(kv), now);
  expect(kv.store.get(STREAM_MAIL_SLEEP_KEY)).toBe(String(at('2026-12-25T10:50:00Z')));
});

it('registration reminders sleep until the next waiting event opens', async () => {
  const now = at('2026-12-25T10:20:00Z');
  const kv = fakeKv();
  const opens = '2026-12-25T10:40:00.000Z';
  const db = {
    event: { findMany: vi.fn().mockResolvedValue([{
      id: 'e', EventName: 'E', endDate: null, applicationStatus: 'open',
      applicationStartDate: opens, applicationEndDate: null,
    }]) },
    $disconnect: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(createPrismaClient).mockReturnValue(db as any);
  await sendRegistrationOpenReminders(env(kv), now);
  const until = Number(kv.store.get(REGISTRATION_REMINDERS_SLEEP_KEY));
  expect(until).toBeGreaterThan(now);
  expect(until).toBeLessThanOrEqual(at('2026-12-25T11:00:00Z'));

  vi.mocked(createPrismaClient).mockClear();
  await sendRegistrationOpenReminders(env(kv), now + 60_000);
  expect(createPrismaClient).not.toHaveBeenCalled();
});

it('lunch alerts stop asking the database once the day queue is empty', async () => {
  const now = new Date('2026-12-25T07:40:00Z'); // 13:10 IST
  const kv = fakeKv();
  const db = {
    curatedKolkataEvent: { findMany: vi.fn().mockResolvedValue([]) },
    $disconnect: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(createPrismaClient).mockReturnValue(db as any);
  const lunchEnv = env(kv, {
    KOLKATA_BOT_TOKEN: 't', KOLKATA_REVIEWER_ID: '1',
    FIREBASE_PROJECT_ID: 'p', FIREBASE_CLIENT_EMAIL: 'e', FIREBASE_PRIVATE_KEY: 'k',
  });
  await deliverKolkataLunchAlerts(lunchEnv, now);
  expect(kv.store.get(KOLKATA_LUNCH_IDLE_KEY)).toBe('2026-12-25');
  vi.mocked(createPrismaClient).mockClear();
  await deliverKolkataLunchAlerts(lunchEnv, new Date(now.getTime() + 60_000));
  expect(createPrismaClient).not.toHaveBeenCalled();
});
