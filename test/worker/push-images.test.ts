import { afterEach, expect, it, vi } from 'vitest';
import { ZYNVO_PUSH_LOGO, pushImage, sendToTopic } from '../../src/worker/fcm';
import { eventPoster } from '../../src/worker/utils/notification';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('only absolute https images are sent', () => {
  expect(pushImage(' https://cdn.example.com/poster.jpg ')).toBe('https://cdn.example.com/poster.jpg');
  for (const bad of [undefined, null, '', 'none', 'http://x.com/a.png', '/poster.png', 'https://a b.png', 'https://' + 'a'.repeat(2050)]) {
    expect(pushImage(bad as any)).toBeUndefined();
  }
});

function stubFcm() {
  const sent: any[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 't' }));
    sent.push(JSON.parse(String(init.body)).message);
    return new Response('{}');
  }));
  vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
  vi.spyOn(crypto.subtle, 'sign').mockResolvedValue(new ArrayBuffer(8));
  return sent;
}

const cfg = { projectId: 'p', clientEmail: 'e', privateKey: 'AAAA' };

it('puts a valid image on the FCM notification and drops a bad one', async () => {
  const sent = stubFcm();
  await sendToTopic(cfg, 'all_users', { title: 'T', body: 'B', image: ZYNVO_PUSH_LOGO });
  await sendToTopic(cfg, 'all_users', { title: 'T', body: 'B', image: 'none' });
  await sendToTopic(cfg, 'all_users', { title: 'T', body: 'B' });
  expect(sent.map((message) => message.notification)).toEqual([
    { title: 'T', body: 'B', image: ZYNVO_PUSH_LOGO },
    { title: 'T', body: 'B' },
    { title: 'T', body: 'B' },
  ]);
});

it('event poster falls back to the header image, then nothing', async () => {
  const prisma = (event: any) => ({ event: { findUnique: vi.fn().mockResolvedValue(event) } });
  expect(await eventPoster(prisma({ posterUrl: 'https://img/p.jpg', eventHeaderImage: 'https://img/h.jpg' }), 'e1')).toBe('https://img/p.jpg');
  expect(await eventPoster(prisma({ posterUrl: '', eventHeaderImage: 'https://img/h.jpg' }), 'e1')).toBe('https://img/h.jpg');
  expect(await eventPoster(prisma({ posterUrl: '', eventHeaderImage: 'none' }), 'e1')).toBeUndefined();
  expect(await eventPoster(prisma(null), 'e1')).toBeUndefined();
  expect(await eventPoster(prisma({}), undefined)).toBeUndefined();
  const broken = { event: { findUnique: vi.fn().mockRejectedValue(new Error('db down')) } };
  expect(await eventPoster(broken, 'e1')).toBeUndefined();
});
