import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { Webhook } from 'svix';
import { createEmailSender } from '../../src/worker/lib/email';
import { welcomeEmail } from '../../src/worker/emails/welcome';
import router from '../../src/worker/routes/webhooks';
import type { HonoEnv } from '../../src/worker/types';
const secret = 'whsec_' + Buffer.from('welcome-test-secret').toString('base64');
const env = {
  ZEPTOMAIL_TOKEN: 'test-token',
  CLERK_WEBHOOK_SECRET: secret,
  WELCOME_EMAIL_ENABLED: 'true',
  PLAY_STORE_URL: 'https://play.google.com/store/apps/details?id=test',
  UNSUBSCRIBE_SECRET: 'welcome-test-unsubscribe',
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const message = {
  to: 'a@example.com',
  toName: 'Ada',
  subject: 'Hi',
  html: '<p>Hi</p>',
  text: 'Hi',
};
describe('sendEmail', () => {
  it('sends one recipient with exact headers and body', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ data: [{ code: 'EM_104' }] }, { status: 201 })
      );
    vi.stubGlobal('fetch', fetch);
    await createEmailSender(env)(message);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://cpaas.zoho.in/v1.1/email');
    expect(init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: 'Zoho-enczapikey test-token',
    });
    expect(JSON.parse(init.body)).toEqual({
      from: { address: 'team@zynvosocial.com', name: 'Zynvo' },
      to: [{ email_address: { address: message.to, name: 'Ada' } }],
      reply_to: [{ address: 'team@zynvosocial.com', name: 'Zynvo' }],
      subject: 'Hi',
      htmlbody: message.html,
      textbody: 'Hi',
    });
  });
  it.each([
    [500, 'EM_104'],
    [200, 'EM_104'],
    [201, 'OTHER'],
  ])('rejects status %s code %s', async (status, code) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ data: [{ code }] }, { status }))
    );
    await expect(createEmailSender(env)(message)).rejects.toThrow();
  });
  it('aborts after ten seconds', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) =>
            init.signal.addEventListener('abort', () =>
              reject(new Error('aborted'))
            )
          )
      )
    );
    const assertion = expect(createEmailSender(env)(message)).rejects.toThrow(
      'aborted'
    );
    await vi.advanceTimersByTimeAsync(10000);
    await assertion;
  });
});
describe('Clerk welcome webhook', () => {
  function setup(enabled = 'true', fail = false) {
    const claims = new Set();
    const db = {
      emailUnsubscribe: { findUnique: vi.fn(async () => null) },
      $executeRaw: vi.fn(async (sql: TemplateStringsArray, id: string) => {
        if (sql[0].startsWith('UPDATE')) return 1;
        if (claims.has(id)) return 0;
        claims.add(id);
        return 1;
      }),
    };
    const app = new Hono<HonoEnv>();
    app.use('*', async (c, next) => {
      c.set('prisma', db as any);
      await next();
    });
    app.route('/webhooks', router);
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json(
          { data: [{ code: 'EM_104' }] },
          { status: fail ? 500 : 201 }
        )
      );
    vi.stubGlobal('fetch', fetch);
    const pending: Promise<unknown>[] = [];
    const send = async (valid = true, id = 'user_1') => {
      const body = JSON.stringify({
        type: 'user.created',
        data: {
          id,
          first_name: 'Ada',
          primary_email_address_id: 'primary',
          email_addresses: [
            { id: 'other', email_address: 'wrong@example.com' },
            { id: 'primary', email_address: 'a@example.com' },
          ],
        },
      });
      const now = new Date();
      return app.request(
        '/webhooks/clerk',
        {
          method: 'POST',
          body,
          headers: valid
            ? {
                'svix-id': 'msg_1',
                'svix-timestamp': String(Math.floor(now.getTime() / 1000)),
                'svix-signature': new Webhook(secret).sign('msg_1', now, body),
              }
            : {},
        },
        { ...env, WELCOME_EMAIL_ENABLED: enabled } as any,
        { waitUntil: (p) => pending.push(p), passThroughOnException() {} }
      );
    };
    return { send, pending, fetch, db };
  }
  it('rejects unsigned requests', async () => {
    const s = setup();
    expect((await s.send(false)).status).toBe(400);
    expect(s.fetch).not.toHaveBeenCalled();
  });
  it('sends once even for concurrent duplicate events', async () => {
    const s = setup();
    const responses = await Promise.all([s.send(), s.send()]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    await Promise.all(s.pending);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(s.fetch.mock.calls[0][1].body).to[0].email_address.address
    ).toBe('a@example.com');
    expect(s.db.$executeRaw).toHaveBeenCalledTimes(3);
  });
  it('logs fetch failures with stage and redacts credentials while retaining the claim', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = setup();
    s.fetch.mockRejectedValue(
      new Error(`Connection failed ${env.ZEPTOMAIL_TOKEN} ${secret}`)
    );
    expect((await s.send()).status).toBe(200);
    await Promise.all(s.pending);
    expect(log).toHaveBeenCalledWith(
      'Welcome email failed; manual follow-up required',
      {
        clerkId: 'user_1',
        stage: 'send',
        error: 'Error: Connection failed [REDACTED] [REDACTED]',
      }
    );
    await s.send();
    await Promise.all(s.pending);
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });
  it('distinguishes a database failure after provider acceptance from a send failure', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = setup();
    s.db.$executeRaw
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error('Database unavailable'));
    expect((await s.send()).status).toBe(200);
    await Promise.all(s.pending);
    expect(log).toHaveBeenCalledWith(
      'Welcome email failed; manual follow-up required',
      {
        clerkId: 'user_1',
        stage: 'mark_sent',
        error: 'Error: Database unavailable',
      }
    );
  });
  it('honors the kill switch', async () => {
    const s = setup('false');
    expect((await s.send()).status).toBe(200);
    await Promise.all(s.pending);
    expect(s.fetch).not.toHaveBeenCalled();
    expect(s.db.$executeRaw).not.toHaveBeenCalled();
  });
  it('acknowledges provider failures and retains claim', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = setup('true', true);
    expect((await s.send()).status).toBe(200);
    await Promise.all(s.pending);
    await s.send();
    await Promise.all(s.pending);
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });
});
it('escapes names in HTML and includes equivalent text links', () => {
  const template = welcomeEmail('<Ada>', env.PLAY_STORE_URL);
  expect(template.html).toContain('&lt;Ada&gt;');
  expect(template.text).toContain(env.PLAY_STORE_URL);
});

it('preserves punctuation and non-ASCII names in both email bodies over JSON', async () => {
  const template = welcomeEmail('Jos\u00e9', env.PLAY_STORE_URL);
  const fetch = vi
    .fn()
    .mockResolvedValue(
      Response.json({ data: [{ code: 'EM_104' }] }, { status: 201 })
    );
  vi.stubGlobal('fetch', fetch);
  await createEmailSender(env)({
    to: 'a@example.com',
    toName: 'Jos\u00e9',
    ...template,
  });
  const wire = new TextDecoder('utf-8', { fatal: true }).decode(
    new TextEncoder().encode(fetch.mock.calls[0][1].body)
  );
  const body = JSON.parse(wire);
  expect(body.htmlbody).toContain('<meta charset="utf-8">');
  expect(body.htmlbody).toContain('Hi Jos\u00e9,');
  expect(body.htmlbody).toContain('Team Zynvo');
  // Transactional: no images, no unsubscribe footer, exactly one link.
  expect(body.htmlbody).not.toMatch(/<img|unsubscribe/i);
  expect(body.htmlbody.match(/<a /g)).toHaveLength(1);
  expect(body.textbody).toContain('Hi Jos\u00e9,');
  expect(body.textbody).toContain(env.PLAY_STORE_URL);
  expect(body.textbody).toContain('Team Zynvo');
});

describe('sender configuration', () => {
  it('reads "Name <address>" from MAIL_FROM, and a bare address with MAIL_FROM_NAME', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ data: [{ code: 'EM_104' }] }, { status: 201 }));
    vi.stubGlobal('fetch', fetch);
    await createEmailSender({ ...env, MAIL_FROM: 'Zynvo Team <hello@zynvosocial.com>' })(message);
    await createEmailSender({ ...env, MAIL_FROM: 'old@zynvosocial.com', MAIL_FROM_NAME: 'Old' })(message);
    await createEmailSender({ ...env, MAIL_REPLY_TO: 'help@zynvosocial.com' })({ ...message, replyTo: 'student@example.com' });
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies[0].from).toEqual({ address: 'hello@zynvosocial.com', name: 'Zynvo Team' });
    expect(bodies[1].from).toEqual({ address: 'old@zynvosocial.com', name: 'Old' });
    // A send-specific Reply-To wins over MAIL_REPLY_TO.
    expect(bodies[2].reply_to).toEqual([{ address: 'student@example.com' }]);
  });
});
