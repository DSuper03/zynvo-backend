import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { ExecutionContext } from '@cloudflare/workers-types';
import type { HonoEnv } from '../../src/worker/types';
import { maintenanceMiddleware } from '../../src/worker/maintenance';
import worker from '../../src/worker/index';

const env = {
  MAINTENANCE_MODE: 'true',
  FE_URL: 'https://www.zynvosocial.com',
  NODE_ENV: 'test',
} as any;

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const request = (path: string, method = 'GET') =>
  worker.fetch(new Request(`https://worker.test${path}`, { method }), env, ctx);

describe('maintenance middleware', () => {
  it('passes reads through', async () => {
    const app = new Hono<HonoEnv>();
    app.use('*', maintenanceMiddleware);
    app.get('/api/v1/events/all', (c) => c.json({ ok: true }));
    expect((await app.request('/api/v1/events/all', {}, env)).status).toBe(200);
  });
});

describe('maintenance mode', () => {
  it('keeps the health check available', async () => {
    expect((await request('/health')).status).toBe(200);
  });

  it('stops API writes with a retryable response', async () => {
    const res = await request('/api/v1/events/event', 'POST');
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('120');
    expect(await res.json()).toEqual({
      error: 'Service temporarily unavailable',
      code: 'MAINTENANCE_MODE',
    });
  });

  it('stops webhooks so the provider retries them later', async () => {
    const res = await request('/webhooks/clerk', 'POST');
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('120');
  });
});
