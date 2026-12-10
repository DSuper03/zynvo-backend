import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createEmailSender } from '../../src/worker/lib/email';
import {
  isUnsubscribed,
  markUnsubscribed,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from '../../src/worker/lib/unsubscribe';
import router from '../../src/worker/routes/unsubscribe';
import type { HonoEnv } from '../../src/worker/types';

const env = {
  UNSUBSCRIBE_SECRET: 'unsubscribe-test-secret',
  FE_URL: 'https://www.zynvosocial.com',
  MAIL_REPLY_TO: 'team@zynvosocial.com',
};

function makePrisma(initial: string[] = []) {
  const rows = new Set(initial);
  return {
    rows,
    emailUnsubscribe: {
      findUnique: vi.fn(async ({ where }: any) =>
        rows.has(where.email) ? { email: where.email } : null
      ),
      upsert: vi.fn(async ({ create }: any) => {
        rows.add(create.email);
        return create;
      }),
    },
  };
}

function routeApp(prisma: ReturnType<typeof makePrisma>) {
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => {
    c.set('prisma', prisma as any);
    await next();
  });
  app.route('/', router);
  return app;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('unsubscribe tokens', () => {
  it('round-trips the normalized address', async () => {
    const token = await signUnsubscribeToken('Ada@Example.com ', env);
    expect(await verifyUnsubscribeToken(token, env)).toBe('ada@example.com');
  });

  it('rejects a tampered signature or payload', async () => {
    const token = await signUnsubscribeToken('ada@example.com', env);
    const [payload, signature] = token.split('.');
    expect(await verifyUnsubscribeToken(`${payload}.${signature}x`, env)).toBe(
      null
    );
    const other = btoa('eve@example.com')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(await verifyUnsubscribeToken(`${other}.${signature}`, env)).toBe(
      null
    );
    expect(await verifyUnsubscribeToken('', env)).toBe(null);
  });
});

describe('opt-out store', () => {
  it('marks an address idempotently and detects it', async () => {
    const prisma = makePrisma();
    await markUnsubscribed(prisma as any, 'Ada@Example.com');
    await markUnsubscribed(prisma as any, 'ada@example.com');
    expect(prisma.rows.size).toBe(1);
    expect(await isUnsubscribed(prisma as any, 'ADA@example.com')).toBe(true);
  });
});

describe('marketing email', () => {
  it('adds List-Unsubscribe headers and a signed link', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ code: 'EM_104' }] }), {
          status: 201,
        })
    );
    vi.stubGlobal('fetch', fetch);
    await createEmailSender(
      { ZEPTOMAIL_TOKEN: 'token', ...env },
      makePrisma() as any
    )({
      to: 'ada@example.com',
      toName: 'Ada',
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
      marketing: true,
    });

    const body = JSON.parse(fetch.mock.calls[0][1].body as string);
    const headers = body.mime_headers;
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(headers['List-Unsubscribe']).toContain(
      'mailto:team@zynvosocial.com?subject=unsubscribe'
    );
    const link = headers['List-Unsubscribe'].match(
      /<(https:\/\/www\.zynvosocial\.com\/unsubscribe\?t=[^>]+)>/
    )[1];
    expect(await verifyUnsubscribeToken(new URL(link).searchParams.get('t'), env))
      .toBe('ada@example.com');
  });

  it('skips an unsubscribed address without calling ZeptoMail', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await createEmailSender(
      { ZEPTOMAIL_TOKEN: 'token', ...env },
      makePrisma(['ada@example.com']) as any
    )({
      to: 'ada@example.com',
      toName: 'Ada',
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
      marketing: true,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('/unsubscribe', () => {
  it('shows a confirmation page with a button on GET', async () => {
    const token = await signUnsubscribeToken('ada@example.com', env);
    const res = await routeApp(makePrisma()).request(
      `/unsubscribe?t=${encodeURIComponent(token)}`,
      { method: 'GET' },
      env as any
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Unsubscribe from ZynvoSocial email?');
    expect(html).toContain('ada@example.com');
    expect(html).toContain('<button type="submit"');
  });

  it('completes the one-click POST without interaction', async () => {
    const prisma = makePrisma();
    const token = await signUnsubscribeToken('ada@example.com', env);
    const res = await routeApp(prisma).request(
      `/unsubscribe?t=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      },
      env as any
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('You are unsubscribed');
    expect(prisma.rows.has('ada@example.com')).toBe(true);
  });

  it('rejects a missing or tampered token', async () => {
    const res = await routeApp(makePrisma()).request(
      '/unsubscribe?t=not-a-token',
      { method: 'GET' },
      env as any
    );
    expect(res.status).toBe(400);

    const post = await routeApp(makePrisma()).request(
      '/unsubscribe',
      { method: 'POST', body: 'List-Unsubscribe=One-Click' },
      env as any
    );
    expect(post.status).toBe(400);
  });
});
