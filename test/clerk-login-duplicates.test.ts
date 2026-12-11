import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { HonoEnv } from '../src/worker/types';

vi.mock('../src/worker/clerk', () => ({
  isClerkConfigured: () => true,
  verifyClerkSession: vi.fn(async () => ({ ok: true, session: { clerkId: 'clerk-1', emails: ['student@example.com'] } })),
}));
vi.mock('../src/worker/coreInvites', () => ({ convertPendingCoreInvites: vi.fn() }));
vi.mock('../src/worker/middleware/ratelimit', () => ({ rateLimiter: () => async (_c: unknown, next: () => Promise<void>) => next() }));
import auth from '../src/worker/routes/auth';

const user = { id: 'user-1', email: 'student@example.com', clerkId: 'clerk-1', name: 'Student', isVerified: true, collegeName: 'College', profileAvatar: null };
const duplicate = { code: 'P2002', message: 'Unique constraint failed' };
let prisma: any;
let app: Hono<HonoEnv>;

beforeEach(() => {
  prisma = { user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() } };
  app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', prisma); await next(); });
  app.route('/', auth);
});

const login = (path = '/clerkLogin') => app.request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: user.email, clerkId: user.clerkId, clerkToken: 'verified-token', collegeName: 'College' }),
}, { JWT_SECRET: 'test-secret-that-is-long-enough', CLERK_SECRET_KEY: 'test' });

describe('Clerk login duplicates', () => {
  it.each(['/clerkLogin', '/login'])('recovers a concurrent account creation on %s', async (path) => {
    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(user);
    prisma.user.create.mockRejectedValueOnce(duplicate);
    prisma.user.update.mockResolvedValue(user);
    const response = await login(path);
    expect(response.status).toBe(200);
    expect((await response.json()).token).toBeTruthy();
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
  });

  it('returns 409 when a linked Clerk ID persistently conflicts', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...user, clerkId: 'different-clerk-id' });
    prisma.user.update.mockRejectedValue(duplicate);
    const response = await login();
    expect(response.status).toBe(409);
    expect(prisma.user.update).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(await response.json())).toContain('already exists');
  });

  it('still reports unexpected database failures as server errors', async () => {
    prisma.user.findUnique.mockRejectedValue(new Error('connection unavailable'));
    expect((await login()).status).toBe(500);
  });

  it('rechecks ownership after a duplicate from a legacy client', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...user, clerkId: 'another-account' });
    prisma.user.create.mockRejectedValueOnce(duplicate);
    const response = await app.request('/clerkLogin', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, clerkId: user.clerkId, collegeName: 'College' }),
    }, { JWT_SECRET: 'test-secret-that-is-long-enough' });
    expect(response.status).toBe(401);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
