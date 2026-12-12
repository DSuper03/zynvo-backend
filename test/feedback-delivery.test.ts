import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import contact from '../src/worker/routes/contact';

vi.mock('../src/worker/middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => { c.set('userId', 'u1'); await next(); },
}));
vi.mock('../src/worker/middleware/ratelimit', () => ({
  rateLimiter: () => async (_: unknown, next: () => Promise<void>) => next(),
}));

afterEach(() => vi.unstubAllGlobals());

function submit(env: Record<string, string>) {
  const app = new Hono();
  app.use('*', async (c: any, next) => {
    c.set('prisma', { user: { findUnique: async () => ({ name: 'Student', email: 'student@example.com' }) } });
    await next();
  });
  app.route('/', contact);
  return app.request('/feedback', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject: 'Request', description: '<details>', improvements: 'Add filters' }),
  }, env);
}

it('sends feedback through ZeptoMail with the authenticated reply address', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ data: [{ code: 'EM_104' }] }, { status: 201 }));
  vi.stubGlobal('fetch', send);
  expect((await submit({ ZEPTOMAIL_TOKEN: 'test' })).status).toBe(200);
  const message = JSON.parse(send.mock.calls[0][1].body);
  expect(message.to[0].email_address.address).toBe('anirbanghosh060@gmail.com');
  expect(message.reply_to[0].address).toBe('student@example.com');
  expect(message.htmlbody).toContain('&lt;details&gt;');
  expect(message.textbody).toContain('Add filters');
});

it('reports a provider rejection without sending twice', async () => {
  const send = vi.fn().mockResolvedValue(new Response('rejected', { status: 400 }));
  vi.stubGlobal('fetch', send);
  expect((await submit({ ZEPTOMAIL_TOKEN: 'test', SENDGRID_API_KEY: 'test' })).status).toBe(503);
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps SendGrid-only deployments working', async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', send);
  expect((await submit({ SENDGRID_API_KEY: 'test' })).status).toBe(200);
  expect(JSON.parse(send.mock.calls[0][1].body).personalizations[0].to[0].email).toBe('anirbanghosh060@gmail.com');
});
