import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../src/worker/middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('userId', 'user-1');
    await next();
  },
}));

import router from '../../src/worker/routes/kolkata';
import { clearAccessTokenCache } from '../../src/worker/fcm';

async function testPrivateKey() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
}

afterEach(() => { vi.unstubAllGlobals(); clearAccessTokenCache(); });

it('toggles alerts for a user with many devices in a handful of subrequests', async () => {
  const tokens = Array.from({ length: 12 }, (_, i) => ({ token: 'device-' + i }));
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'access', expires_in: 3600 });
    const { registration_tokens } = JSON.parse(String(init?.body));
    return Response.json({ results: registration_tokens.map(() => ({})) });
  });
  vi.stubGlobal('fetch', fetchMock);

  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue({ collegeName: null }) },
    deviceToken: { findMany: vi.fn().mockResolvedValue(tokens) },
    kolkataAlertSubscriber: { upsert: vi.fn(), deleteMany: vi.fn() },
  };
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('prisma' as never, prisma as never); await next(); });
  app.route('/', router);
  const env = { FIREBASE_PROJECT_ID: 'p', FIREBASE_CLIENT_EMAIL: 'svc@test', FIREBASE_PRIVATE_KEY: await testPrivateKey() };
  const put = (body: object) => app.request('/alerts', { method: 'PUT', body: JSON.stringify(body) }, env);

  const on = await put({ enabled: true, area: 'garia' });
  expect(on.status).toBe(200);
  const iid = fetchMock.mock.calls.filter(([url]) => url.includes('iid.googleapis.com'));
  // 3 stale topics removed + 1 target added, each as one batched call.
  expect(iid).toHaveLength(4);
  expect(fetchMock.mock.calls.filter(([url]) => url.includes('oauth2'))).toHaveLength(1);
  expect(prisma.kolkataAlertSubscriber.upsert).toHaveBeenCalled();

  fetchMock.mockClear();
  const off = await put({ enabled: false });
  expect(off.status).toBe(200);
  // Cached token: no new OAuth call; 4 topics removed.
  expect(fetchMock.mock.calls.map(([url]) => url).filter((u) => u.includes('oauth2'))).toHaveLength(0);
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(prisma.kolkataAlertSubscriber.deleteMany).toHaveBeenCalled();
});

it('skips a device token from another Firebase project instead of failing the toggle', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'access', expires_in: 3600 });
    const { registration_tokens } = JSON.parse(String(init?.body));
    return Response.json({ results: registration_tokens.map((t: string) => (t === 'foreign' ? { error: 'PERMISSION_DENIED' } : {})) });
  }));
  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue({ collegeName: null }) },
    deviceToken: { findMany: vi.fn().mockResolvedValue([{ token: 'foreign' }, { token: 'current' }]) },
    kolkataAlertSubscriber: { upsert: vi.fn(), deleteMany: vi.fn() },
  };
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('prisma' as never, prisma as never); await next(); });
  app.route('/', router);
  const env = { FIREBASE_PROJECT_ID: 'p', FIREBASE_CLIENT_EMAIL: 'svc@test', FIREBASE_PRIVATE_KEY: await testPrivateKey() };
  const res = await app.request('/alerts', { method: 'PUT', body: JSON.stringify({ enabled: true, area: 'beliaghata' }) }, env);
  expect(res.status).toBe(200);
  expect(prisma.kolkataAlertSubscriber.upsert).toHaveBeenCalled();
});
