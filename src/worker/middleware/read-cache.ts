import { invalidateDirectory } from '../event-directory';
import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from '../types';

// Store only completed responses: Workers cannot share in-flight I/O between
// requests. Limit both entry count and body size to bound isolate memory.
const entries = new Map<string, { body: string; expires: number }>();
const MAX_ENTRIES = 128;
const MAX_BODY_BYTES = 64 * 1024;
let generation = 0;

export const invalidateReadCache: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
  if (write) { generation++; entries.clear(); }
  try {
    await next();
  } finally {
    // Also discard reads that completed while a write was in progress.
    if (write) {
      generation++;
      entries.clear();
      // Only metadata changes affect public listings, never chat or ticket writes.
      const path = c.req.path;
      const metadataWrite =
        /^\/api\/v1\/events\/event(?:\/[^/]+(?:\/(?:publish|publish-at|cancel|registration-state))?)?\/?$/.test(path) ||
        /^\/api\/v1\/clubs\/[^/]+\/(?:name|delete)\/?$/.test(path) ||
        /^\/api\/v2\/admin\/deleteEvent\//.test(path);
      if (c.res.ok && metadataWrite) {
        await invalidateDirectory(c.env.ALERTS_KV);
      }
    }
  }
};

/** Only attach to explicitly selected reads; private routes must authenticate first. */
export function readCache(ttlSeconds: number): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    // Never let browsers or shared proxies cache these responses.
    c.header('Cache-Control', 'no-store');
    const scope = c.env.HYPERDRIVE?.connectionString;
    if (!scope) return next();
    const key = JSON.stringify([scope, c.get('userId') ?? null, c.req.url]);
    const hit = entries.get(key);
    if (hit && hit.expires > Date.now()) {
      return c.body(hit.body, 200, { 'Content-Type': 'application/json; charset=UTF-8' });
    }
    entries.delete(key);
    const startedGeneration = generation;
    await next();
    if (c.res.status !== 200 || !c.res.headers.get('Content-Type')?.includes('application/json')) return;
    // Read a clone so the original response remains usable if caching fails.
    try {
      const body = await c.res.clone().text();
      if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES || startedGeneration !== generation) return;
      if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
      entries.set(key, { body, expires: Date.now() + ttlSeconds * 1000 });
    } catch { /* Cache failures must not turn a successful read into an error. */ }
  };
}
