import { afterEach, expect, it, vi } from 'vitest';
import {
  KOLKATA_WEBHOOK_URL,
  ensureKolkataWebhook,
  isKolkataReviewer,
  kolkataBotToken,
  kolkataReviewChat,
  kolkataWebhookSecret,
} from '../../src/worker/kolkata-bot';

afterEach(() => vi.unstubAllGlobals());

const alertBot = { TELEGRAM_BOT_TOKEN: 'alert-token', TELEGRAM_CHAT_ID: '42' } as any;

it('falls back to the error-alert bot and chat', () => {
  expect(kolkataBotToken(alertBot)).toBe('alert-token');
  expect(kolkataReviewChat(alertBot)).toBe('42');
  const dedicated = { ...alertBot, KOLKATA_BOT_TOKEN: 'k', KOLKATA_REVIEWER_ID: '7' };
  expect(kolkataBotToken(dedicated)).toBe('k');
  expect(kolkataReviewChat(dedicated)).toBe('7');
  expect(kolkataBotToken({} as any)).toBeUndefined();
});

it('derives a stable webhook secret from the token unless one is set', async () => {
  const derived = await kolkataWebhookSecret(alertBot);
  expect(derived).toMatch(/^[0-9a-f]{64}$/);
  expect(await kolkataWebhookSecret(alertBot)).toBe(derived);
  expect(await kolkataWebhookSecret({ ...alertBot, TELEGRAM_BOT_TOKEN: 'other' })).not.toBe(derived);
  expect(await kolkataWebhookSecret({ ...alertBot, KOLKATA_WEBHOOK_SECRET: 'set' })).toBe('set');
  expect(await kolkataWebhookSecret({} as any)).toBeUndefined();
});

it('private review chat needs the reviewer; a group chat accepts its members', () => {
  expect(isKolkataReviewer(alertBot, 42, 42)).toBe(true);
  expect(isKolkataReviewer(alertBot, 42, 43)).toBe(false);
  expect(isKolkataReviewer(alertBot, 99, 42)).toBe(false);
  const group = { ...alertBot, TELEGRAM_CHAT_ID: '-1001' };
  expect(isKolkataReviewer(group, -1001, 5)).toBe(true);
  expect(isKolkataReviewer(group, -2, 5)).toBe(false);
  expect(isKolkataReviewer({} as any, 1, 1)).toBe(false);
});

function stubTelegram(currentUrl: string) {
  const calls: { method: string; body: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = url.split('/').pop()!;
    calls.push({ method, body: JSON.parse(String(init.body)) });
    const result = method === 'getWebhookInfo' ? { url: currentUrl } : true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }));
  return calls;
}

it('sets the webhook with the derived secret when none or ours is set', async () => {
  for (const current of ['', KOLKATA_WEBHOOK_URL]) {
    const calls = stubTelegram(current);
    await ensureKolkataWebhook(alertBot);
    expect(calls.map((call) => call.method)).toEqual(['getWebhookInfo', 'setWebhook']);
    expect(calls[1].body).toMatchObject({
      url: KOLKATA_WEBHOOK_URL,
      secret_token: await kolkataWebhookSecret(alertBot),
      allowed_updates: ['message', 'callback_query'],
    });
  }
});

it('never replaces a webhook that points elsewhere', async () => {
  const calls = stubTelegram('https://example.com/hook');
  await ensureKolkataWebhook(alertBot);
  expect(calls.map((call) => call.method)).toEqual(['getWebhookInfo']);
});
