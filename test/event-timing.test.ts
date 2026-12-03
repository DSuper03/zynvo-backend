import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HonoEnv } from '../src/worker/types';
import { eventTime } from '../src/worker/utils/eventTime';

vi.mock('../src/worker/middleware/auth', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  clubHeadAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  adminCoreAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  specificClubHeadAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));

import events from '../src/worker/routes/events';

afterEach(() => vi.useRealTimers());

function setup(eventDates: Record<string, string> = {}) {
  const create = vi.fn().mockResolvedValue({ uniquePassId: 'pass', paymentStatus: 'CONFIRMED', approvalStatus: 'approved' });
  const prisma = {
    event: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'event-1', EventName: 'Workshop', applicationStatus: 'open',
        customQuestions: [], _count: { attendees: 0 }, ...eventDates,
      }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    user: { findUnique: vi.fn().mockResolvedValue({ collegeName: 'College' }) },
    follow: { findMany: vi.fn().mockResolvedValue([]) },
    userEvents: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), create },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $transaction: vi.fn(async (run) => run(prisma)),
  };
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => {
    c.set('prisma', prisma as unknown as HonoEnv['Variables']['prisma']);
    c.set('userId', 'user-1');
    await next();
  });
  app.route('/', events);
  const post = (path: string, body: Record<string, string>) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, {}, { waitUntil: () => {}, passThroughOnException: () => {} } as ExecutionContext);
  return { create, post };
}

describe.each(['/register/event-1', '/registerEvent'])('%s', (path) => {
  it('accepts registrations through the last millisecond of a calendar deadline in India', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { create, post } = setup({ applicationEndDate: '2026-11-28' });
    const body = { eventId: 'event-1' };
    vi.setSystemTime(new Date('2026-11-28T18:29:59.999Z'));
    expect((await post(path, body)).ok).toBe(true);
    vi.setSystemTime(new Date('2026-11-28T18:30:00.000Z'));
    const closed = await post(path, body);
    expect(closed.status).toBe(400);
    expect(await closed.json()).toMatchObject({ msg: 'Registration is closed for this event' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('enforces the opening time and exact event end even without a registration deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { create, post } = setup({
      applicationStartDate: '2026-11-28T10:00',
      endDate: '2026-11-28T17:00:00+05:30',
    });
    const body = { eventId: 'event-1' };
    vi.setSystemTime(new Date('2026-11-28T04:29:59Z'));
    const early = await post(path, body);
    expect(early.status).toBe(400);
    expect(await early.json()).toMatchObject({ msg: 'Registration has not opened yet' });
    vi.setSystemTime(new Date('2026-11-28T04:30:00Z'));
    expect((await post(path, body)).ok).toBe(true);
    vi.setSystemTime(new Date('2026-11-28T11:30:00Z'));
    const ended = await post(path, body);
    expect(ended.status).toBe(400);
    expect(await ended.json()).toMatchObject({ msg: 'This event has ended' });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

it('preserves an explicit UTC deadline without extending it through the day', () => {
  const deadline = '2026-11-28T14:00:00Z';
  expect(eventTime(deadline, 'end')).toBe(Date.parse(deadline));
});

it('accepts a same-day event and returns validation errors for invalid calendar dates', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
  const { post } = setup();
  const sameDay = await post('/checkEventDates', {
    eventStartDate: '2026-11-28', eventEndDate: '2026-11-28', applicationEndDate: '2026-11-28',
  });
  expect(sameDay.status).toBe(200);
  expect(await sameDay.json()).toMatchObject({ isValid: true, warnings: [] });
  const invalid = await post('/checkEventDates', {
    eventStartDate: '2026-11-28', eventEndDate: '2026-11-31',
  });
  expect(invalid.status).toBe(200);
  expect(await invalid.json()).toMatchObject({ isValid: false, errors: ['Event end date must be a valid date'] });
});
