/**
 * A small in-memory cache per isolate for near-static answers.
 *
 * `memo()` skips Prisma entirely (saving Free-plan CPU), but each isolate has
 * its own copy and writes don't clear it, so use it only where a few minutes of
 * staleness is harmless.
 */

const MEMO_MAX_ENTRIES = 500;
const memoStore = new Map<string, { value: unknown; expires: number }>();

export async function memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = memoStore.get(key);
  if (hit && hit.expires > now) return hit.value as T;

  const value = await load();
  if (memoStore.size >= MEMO_MAX_ENTRIES) {
    // Drop the oldest entry (Map keeps insertion order).
    const oldest = memoStore.keys().next().value;
    if (oldest !== undefined) memoStore.delete(oldest);
  }
  memoStore.delete(key);
  memoStore.set(key, { value, expires: now + ttlMs });
  return value;
}
