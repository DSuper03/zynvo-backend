import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const notification = vi.hoisted(() => ({ createNotification: vi.fn(), sendToMany: vi.fn() }));
vi.mock('../src/worker/utils/notification', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/worker/utils/notification')>()), ...notification,
}));
const sendToTopic = vi.hoisted(() => vi.fn());
vi.mock('../src/worker/fcm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/worker/fcm')>()),
  isFcmConfigured: () => true,
  sendToTopic,
}));
vi.mock('../src/worker/middleware/auth', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  clubHeadAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  adminCoreAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  specificClubHeadAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));
import events from '../src/worker/routes/events';

describe('event lifecycle notifications', () => {
  beforeEach(() => vi.clearAllMocks());
  const env = { NODE_ENV: 'test' };
  function setup(prisma: any) {
    prisma.clubFollow ??= { findMany: vi.fn().mockResolvedValue([]) };
    prisma.$queryRaw ??= vi.fn().mockResolvedValue([]);
    prisma.$transaction ??= vi.fn(fn => fn(prisma));
    const tasks: Promise<unknown>[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('prisma' as never, prisma as never); c.set('userId' as never, 'organizer' as never); c.set('clubId' as never, 'club' as never); c.set('clubName' as never, 'Club' as never); c.set('clubCollege' as never, 'College' as never); await next(); });
    app.route('/', events);
    return { app, tasks, ctx: { waitUntil: (task: Promise<unknown>) => tasks.push(task), passThroughOnException: () => {} } as any };
  }
  const post = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const put = (body: unknown) => ({ ...post(body), method: 'PUT' });
  const del = { method: 'DELETE' };

  it('alerts the other core members only for a core-team event', async () => {
    const prisma: any = { event: { create: vi.fn().mockResolvedValue({ id: 'e1' }) }, clubs: { findUnique: vi.fn().mockResolvedValue({ founderEmail: 'founder@x.test', coremember1: 'core@x.test', coremember2: null, coremember3: null }) }, user: { findMany: vi.fn().mockResolvedValue([{ id: 'organizer' }, { id: 'core' }, { id: 'core' }]) } };
    const { app, ctx, tasks } = setup(prisma);
    expect((await app.request('/event', post({ eventName: 'Private', coreTeamOnly: true, maxTeamSize: 1 }), env, ctx)).status).toBe(201);
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({ userIds: ['core'], push: true, message: expect.objectContaining({ data: { eventId: 'e1', route: '/events/e1' } }) }));
    expect(sendToTopic).not.toHaveBeenCalled();
    tasks.length = 0; vi.clearAllMocks();
    prisma.clubFollow.findMany.mockResolvedValue([{ userId: 'member' }, { userId: 'nonmember' }, { userId: 'member' }]);
    await app.request('/event', post({ eventName: 'Public', coreTeamOnly: false, maxTeamSize: 1 }), env, ctx);
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({
        userIds: ['member', 'nonmember'], push: true,
      type: 'club_event',
      message: expect.objectContaining({ title: 'New from Club', body: 'Club is hosting Public.' }),
    }));
    expect(sendToTopic).not.toHaveBeenCalled();
  });

  function approvalPrisma(pending: string[], capacity: number | null = null) {
    return {
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'founder@x.test' }) },
      clubs: { findUnique: vi.fn().mockResolvedValue({ founderEmail: 'founder@x.test' }) },
      follow: { findMany: vi.fn().mockResolvedValue([]) },
      event: { findUnique: vi.fn().mockResolvedValue({ id: 'e1', clubId: 'club', EventName: 'Event', maxParticipants: capacity, isPaid: false }) },
      userEvents: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockImplementation(({ where }) => Promise.resolve(where.approvalStatus === 'pending'
          ? pending.filter(id => where.userId.in.includes(id)).map(userId => ({ userId })) : [])),
        updateMany: vi.fn().mockImplementation(({ where }) => {
          for (const id of where.userId.in) pending.splice(pending.indexOf(id), 1);
          return Promise.resolve({ count: where.userId.in.length });
        }),
      },
      eventQueue: { deleteMany: vi.fn() },
    };
  }

  it('notifies only after a pending approval changes and avoids duplicates', async () => {
    const prisma = approvalPrisma(['attendee']);
    const { app, ctx, tasks } = setup(prisma);
    expect((await app.request('/eventQueue/e1/approve', put({ userId: 'attendee', accepted: true }), env, ctx)).status).toBe(200);
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({ userIds: ['attendee'], push: true, type: 'event_approval' }));
    expect((await app.request('/eventQueue/e1/approve', put({ userId: 'attendee', accepted: true }), env, ctx)).status).toBe(404);
    expect(notification.sendToMany.mock.calls.filter(call => call[2]?.type === 'event_approval')).toHaveLength(1);
  });

  it('reports bulk approvals that fit and leaves remaining applications pending', async () => {
    const pending = ['first', 'second'];
    const prisma = approvalPrisma(pending, 1);
    const { app, ctx, tasks } = setup(prisma);
    const response = await app.request('/eventQueue/e1/approve', put({ userIds: ['second', 'first', 'stale'], accepted: true }), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ updatedUserIds: ['first'], capacityBlocked: true });
    expect(pending).toEqual(['second']);
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({ userIds: ['first'] }));
  });

  it('notifies the attendee when a registration is declined', async () => {
    const prisma = approvalPrisma(['attendee']);
    const { app, ctx, tasks } = setup(prisma);
    expect((await app.request('/eventQueue/e1/approve', put({ userId: 'attendee', accepted: false }), env, ctx)).status).toBe(200);
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({
      userIds: ['attendee'], message: expect.objectContaining({ title: 'Registration declined', data: { eventId: 'e1', route: '/events/e1' } }),
    }));
  });


  it.each([
    { capacity: 1, reserved: 1, college: 'College A', status: 'waitlisted', expectedSource: null },
    { capacity: 1, reserved: 0, college: 'College A', status: 'approved', expectedSource: 'same_college' },
    { capacity: 1, reserved: 0, college: 'College B', status: 'pending', expectedSource: null },
  ])('applies seats before auto-approval for $status registrations', async ({ capacity, reserved, college, status, expectedSource }) => {
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue({
        id: 'e1', clubId: 'club', EventName: 'Campus event', acceptanceBased: true,
        maxParticipants: capacity, university: 'College A', autoApproveSameCollege: true, customQuestions: [],
      }) },
      user: { findUnique: vi.fn().mockResolvedValue({ collegeName: college }) },
      userEvents: {
        count: vi.fn().mockResolvedValue(reserved),
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockImplementation(({ data }) => Promise.resolve(data)),
      },
      clubs: { findUnique: vi.fn().mockResolvedValue(null) },
      follow: { findMany: vi.fn().mockResolvedValue([]) },
      eventQueue: { create: vi.fn() },
    };
    const { app, ctx, tasks } = setup(prisma);
    const response = await app.request('/registerEvent', post({ eventId: 'e1' }), env, ctx);
    expect(response.status).toBe(200);
    expect(prisma.userEvents.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ approvalStatus: status, approvalSource: expectedSource }),
    }));
    const result = await response.json();
    if (status === 'waitlisted') expect(result.ForkedUpId).toBeNull();
    if (status === 'pending') expect(prisma.eventQueue.create).toHaveBeenCalledTimes(1);
    await Promise.all(tasks);
  });

  it('promotes the first waitlisted guest when a registration is withdrawn', async () => {
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue({ id: 'e1', EventName: 'Event', maxParticipants: 2, isPaid: false }) },
      userEvents: {
        findUnique: vi.fn().mockResolvedValue({ checkedInAt: null }),
        delete: vi.fn(),
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([{ userId: 'first-in-line', user: { collegeName: 'College' } }]),
        updateMany: vi.fn(),
      },
      eventQueue: { deleteMany: vi.fn() },
      registrationAnswer: { deleteMany: vi.fn() },
    };
    const { app, ctx, tasks } = setup(prisma);
    expect((await app.request('/unregister/e1', del, env, ctx)).status).toBe(200);
    expect(prisma.userEvents.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventId: 'e1', approvalStatus: 'waitlisted' },
      orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }], take: 1,
    }));
    expect(prisma.userEvents.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { approvalStatus: 'approved', approvalSource: 'waitlist' },
    }));
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({
      userIds: ['first-in-line'], type: 'waitlist', push: true,
    }));
  });

  it('accepts only bounded ratings from approved registrants after the event', async () => {
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue({ endDate: '2000-01-01' }) },
      userEvents: { updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }) },
    };
    const { app, ctx } = setup(prisma);
    expect((await app.request('/event/e1/feedback', put({ rating: 11 }), env, ctx)).status).toBe(400);
    expect((await app.request('/event/e1/feedback', put({ rating: 7 }), env, ctx)).status).toBe(403);
    expect((await app.request('/event/e1/feedback', put({ rating: 7 }), env, ctx)).status).toBe(200);
    expect(prisma.userEvents.updateMany).toHaveBeenLastCalledWith({
      where: { userId: 'organizer', eventId: 'e1', approvalStatus: 'approved' }, data: { eventRating: 7 },
    });
  });



  it('limits co-host permissions to the assigned event queue', async () => {
    const prisma = approvalPrisma(['guest']);
    prisma.user.findUnique.mockResolvedValue({ email: 'cohost@x.test' });
    prisma.event.findUnique.mockImplementation(async ({ where }) => ({
      id: where.id, clubId: 'club', EventName: 'Event', applicationStatus: 'open',
      coHosts: where.id === 'e1' ? [{ userId: 'organizer' }] : [],
    }));
    const { app, ctx, tasks } = setup(prisma);
    const role = await app.request('/event/e1/organizer', {}, env, ctx);
    expect(await role.json()).toMatchObject({ role: 'cohost', coHosts: [] });
    expect((await app.request('/eventQueue/e2/approve', put({ userId: 'guest', accepted: true }), env, ctx)).status).toBe(403);
    expect((await app.request('/event/e1/cancel', post({}), env, ctx)).status).toBe(403);
    expect((await app.request('/event/e1/cohosts', put({ email: 'other@x.test' }), env, ctx)).status).toBe(403);
    expect((await app.request('/eventQueue/e1/approve', put({ userId: 'guest', accepted: true }), env, ctx)).status).toBe(200);
    await Promise.all(tasks);
  });

  it('copies event setup into a new closed registration without notifying guests', async () => {
    const original = {
      clubId: 'club', EventName: 'Design Meetup', description: 'Join us', tags: ['design'],
      paymentScreenshotUrl: 'private', isPaid: true, qrCodeUrl: 'old-qr', whatsappLink: 'old-invite',
      customQuestions: [{ id: 'old-question', label: 'College?', type: 'text', options: [], required: true, sortOrder: 1 }],
    };
    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'founder@x.test' }) },
      clubs: { findUnique: vi.fn().mockResolvedValue({ founderEmail: 'founder@x.test' }) },
      event: { findUnique: vi.fn().mockResolvedValue(original), create: vi.fn().mockResolvedValue({ id: 'copy' }) },
    };
    const { app, ctx, tasks } = setup(prisma);
    const response = await app.request('/event/e1/clone', post({ name: 'New Meetup', start: '2099-02-01', end: '2099-02-02' }), env, ctx);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: 'copy' });
    const data = prisma.event.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ EventName: 'New Meetup', description: 'Join us', applicationStatus: 'closed', startDate: '2099-02-01' });
    expect(data.customQuestions.create).toEqual([{ label: 'College?', type: 'text', options: [], required: true, sortOrder: 1 }]);
    for (const field of ['attendees', 'coHosts', 'whatsappLink', 'qrCodeUrl', 'isPaid']) expect(data).not.toHaveProperty(field);
    expect(tasks).toHaveLength(0);
  });

  it('cancels without deleting the event, notifies guests once, and disables check-in', async () => {
    const event = { id: 'e1', EventName: 'Meetup', clubId: 'club', applicationStatus: 'open' };
    const prisma = {
      clubFollow: { findMany: vi.fn().mockResolvedValue([{ userId: 'follower' }, { userId: 'guest' }]) },
      user: { findUnique: vi.fn().mockResolvedValue({ email: 'founder@x.test' }) },
      clubs: { findUnique: vi.fn().mockResolvedValue({ founderEmail: 'founder@x.test' }) },
      event: {
        findUnique: vi.fn().mockResolvedValue(event),
        update: vi.fn().mockImplementation(({ data }) => { Object.assign(event, data); return Promise.resolve(event); }),
      },
      userEvents: {
        findMany: vi.fn().mockResolvedValue([{ userId: 'guest' }]),
        findFirst: vi.fn().mockResolvedValue({ approvalStatus: 'approved', event }),
        update: vi.fn(),
      },
    };
    const { app, ctx, tasks } = setup(prisma);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await app.request('/event/e1/cancel', post({}), env, ctx)).status).toBe(200);
    }
    await Promise.all(tasks);
    expect(event.applicationStatus).toBe('cancelled');
    expect(prisma.event.update).toHaveBeenCalledTimes(1);
    expect(notification.sendToMany).toHaveBeenCalledExactlyOnceWith(prisma, expect.anything(), expect.objectContaining({
      userIds: ['guest', 'follower'], type: 'event_cancelled', push: true,
    }));
    expect((await app.request('/event/e1/registration-state', put({ open: true }), env, ctx)).status).toBe(409);
    expect((await app.request('/eventQueue/e1/approve', put({ userId: 'guest', accepted: true }), env, ctx)).status).toBe(409);
    expect((await app.request('/e1/check-in', post({ passId: 'Z12345' }), env, ctx)).status).toBe(409);
    expect(prisma.userEvents.update).not.toHaveBeenCalled();
  });


  it('notifies attendees of meaningful changes but not a description edit', async () => {
    const original = { startDate: '2026-12-01', endDate: '2026-12-02', Venue: 'Hall', EventMode: 'offline', coreTeamOnly: false, collegeStudentsOnly: false, acceptanceBased: false };
    const prisma = { event: { findUnique: vi.fn().mockResolvedValue(original), update: vi.fn().mockImplementation(async ({ data }) => ({ ...original, ...data, EventName: 'Event' })) }, userEvents: { findMany: vi.fn().mockResolvedValue([{ userId: 'a' }, { userId: 'a' }, { userId: 'b' }]) } };
    const { app, ctx, tasks } = setup(prisma);
    await app.request('/event/e1', put({ description: 'A typo fix' }), env, ctx);
    expect(tasks).toHaveLength(0);
    await app.request('/event/e1', put({ Venue: 'New hall' }), env, ctx);
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({ userIds: ['a', 'b'], message: expect.objectContaining({ title: 'Event update', body: expect.stringContaining('New hall') }) }));
    notification.sendToMany.mockClear(); tasks.length = 0;
    await app.request('/event/e1', put({ eventStartDate: '2026-12-03' }), env, ctx);
    await Promise.all(tasks);
    expect(prisma.event.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ startDate: '2026-12-03' }) }));
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({ message: expect.objectContaining({ body: expect.stringContaining('now starts') }) }));
  });

  it.each([
    ['', 'https://chat.whatsapp.com/new', 'added'],
    ['https://chat.whatsapp.com/old', 'https://chat.whatsapp.com/new', 'changed'],
    ['https://chat.whatsapp.com/old', '', 'removed'],
    ['https://chat.whatsapp.com/old', ' https://chat.whatsapp.com/old ', null],
  ])('handles a WhatsApp-only edit from %s to %s', async (before, after, change) => {
    const prisma = {
      event: {
        findUnique: vi.fn().mockResolvedValue({ whatsappLink: before }),
        update: vi.fn().mockResolvedValue({ EventName: 'Design Meetup', whatsappLink: after }),
      },
      userEvents: { findMany: vi.fn().mockResolvedValue([{ userId: 'attendee' }]) },
    };
    const { app, ctx, tasks } = setup(prisma);
    expect((await app.request('/event/e1', put({ whatsappLink: after }), env, ctx)).status).toBe(200);
    await Promise.all(tasks);
    if (!change) {
      expect(notification.sendToMany).not.toHaveBeenCalled();
      return;
    }
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), {
      userIds: ['attendee'],
      type: 'event_update',
      push: true,
      message: {
        title: 'Event update',
        body: `The WhatsApp group link for "Design Meetup" was ${change}. Open the event for details.`,
        data: { eventId: 'e1', route: '/events/e1' },
      },
    });
  });

  it('tells registered people when the event is deleted', async () => {
    const prisma = {
      event: {
        findUnique: vi.fn().mockResolvedValue({ EventName: 'Design Meetup', attendees: [{ userId: 'a' }, { userId: 'a' }, { userId: 'b' }] }),
        delete: vi.fn(),
      },
      registrationAnswer: { deleteMany: vi.fn() },
      eventCustomQuestion: { deleteMany: vi.fn() },
      eventAnnouncement: { deleteMany: vi.fn() },
      eventGallery: { deleteMany: vi.fn() },
      judges: { deleteMany: vi.fn() },
      speakers: { deleteMany: vi.fn() },
      userEvents: { deleteMany: vi.fn() },
      teamMember: { deleteMany: vi.fn() },
      team: { deleteMany: vi.fn() },
      scheduleSession: { deleteMany: vi.fn() },
      scheduleDay: { deleteMany: vi.fn() },
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const { app, ctx, tasks } = setup(prisma);
    expect((await app.request('/event/e1', del, env, ctx)).status).toBe(200);
    await Promise.all(tasks);
    expect(notification.sendToMany).toHaveBeenCalledWith(prisma, expect.anything(), expect.objectContaining({
      userIds: ['a', 'b'],
      type: 'event_cancelled',
      message: expect.objectContaining({ title: 'Event cancelled', body: '"Design Meetup" has been cancelled. Tap for details.' }),
    }));
  });
});
