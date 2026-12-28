import { afterEach, expect, it, vi } from 'vitest';
import { embed } from '../../src/worker/lib/embeddings';
import { eventText, inRankOrder, relatedEventIds } from '../../src/worker/search';

afterEach(() => vi.unstubAllGlobals());
const env = { NEON_AI_GATEWAY_BASE_URL: 'https://gw.example/', NEON_AI_GATEWAY_TOKEN: 't' } as any;

it('is off without credentials', async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  expect(await embed({} as any, ['hello'])).toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('returns vectors in input order', async () => {
  const fetchSpy = vi.fn().mockResolvedValue(Response.json({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }));
  vi.stubGlobal('fetch', fetchSpy);
  expect(await embed(env, ['a', 'b'])).toEqual([[1], [2]]);
  expect(fetchSpy.mock.calls[0][0]).toBe('https://gw.example/v1/embeddings');
});

it('lists typo matches before meaning matches without repeats', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [{ index: 0, embedding: [1] }] })));
  const db = { $queryRaw: vi.fn().mockResolvedValueOnce([{ id: 'a' }]).mockResolvedValueOnce([{ id: 'b' }, { id: 'a' }]) };
  expect(await relatedEventIds(env, db as any, 'hackaton')).toEqual(['a', 'b']);
});

it('keeps typo matches when the AI call fails, and skips very short terms', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 403 })));
  const db = { $queryRaw: vi.fn().mockResolvedValueOnce([{ id: 'a' }]) };
  expect(await relatedEventIds(env, db as any, 'hackaton')).toEqual(['a']);
  expect(await relatedEventIds(env, db as any, 'ai')).toEqual([]);
});

it('orders rows by rank and builds compact event text', () => {
  expect(inRankOrder([{ id: 'x' }, { id: 'y' }], ['y', 'x']).map((r) => r.id)).toEqual(['y', 'x']);
  expect(eventText({ EventName: ' Hack ', tags: ['ai', 'web'], description: '' })).toBe('Hack\nai, web');
});
