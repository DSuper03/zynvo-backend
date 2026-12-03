import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../src/worker/middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => { c.set('userId', 'user-1'); await next(); },
}));
import router from '../../src/worker/routes/kolkata';
afterEach(() => vi.unstubAllGlobals());

it('reports city alerts enabled without requiring campus or device lookups', async () => {
  const app = new Hono();
  app.route('/', router);
  const response = await app.request('/alerts');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ enabled: true, area: null });
});

it.each([{ enabled: true, area: 'garia' }, { enabled: false }])('retires old campus preferences without changing devices or sending pushes: %j', async (body) => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const app = new Hono();
  app.route('/', router);
  const response = await app.request('/alerts', { method: 'PUT', body: JSON.stringify(body) });
  expect(response.status).toBe(410);
  expect(fetchMock).not.toHaveBeenCalled();
});
