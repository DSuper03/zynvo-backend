/**
 * Middleware that gives this request its own Prisma client over Hyperdrive
 * and disconnects it once the request — including its waitUntil() background
 * work — is finished.
 *
 * It also counts the statements the request runs and logs them once, as
 * `db.queries`, so the cost of each route is visible in Workers Logs.
 */
import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from '../types';
import { createPrismaClient } from '../db';
import { logger } from '../logger';
import { newQueryCounts, runWithQueryCount, emitQueryCounts, queryMetricsEnabled, querySampleRate } from '../query-counter';

const disconnect = (prisma: ReturnType<typeof createPrismaClient>) =>
  prisma.$disconnect().catch((err: any) => {
    logger.warn('Prisma disconnect failed', { error: String(err?.message ?? err).slice(0, 200) });
  });

export const prismaMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  // The health check never touches the database.
  if (c.req.path === '/health') return next();

  // Cache hits, rejected authentication and non-database routes need no client.
  // Resolve the proxy only when a handler actually accesses a Prisma model.
  let prisma: ReturnType<typeof createPrismaClient> | undefined;
  const lazy = new Proxy({} as ReturnType<typeof createPrismaClient>, {
    get(_target, property) {
      prisma ??= createPrismaClient(c.env.HYPERDRIVE.connectionString);
      const value = Reflect.get(prisma, property);
      return typeof value === 'function' ? value.bind(prisma) : value;
    },
  });
  c.set('prisma', lazy as any);
  const counts = queryMetricsEnabled(c.env) ? newQueryCounts() : undefined;
  const logQueries = () => {
    if (!counts?.total) return;
    const view = c.req.query('view');
    // Keep variant cardinality bounded and never log arbitrary query values.
    const variant = view && ['directory', 'cards', 'banner', 'badge', 'clubs', 'registrations', 'preview', 'discover'].includes(view)
      ? view : 'default';
    emitQueryCounts(counts, {
      route: c.req.routePath || 'unmatched', method: c.req.method, status: c.res?.status,
    }, querySampleRate(c.env), c.env.QUERY_USAGE, variant);
  };
  try {
    await runWithQueryCount(counts, next);
  } finally {
    let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
    try {
      ctx = c.executionCtx;
    } catch {
      // No execution context (tests): nothing runs after the response.
    }
    const pending = ((ctx as any)?.pendingWork as Promise<unknown>[] | undefined) ?? [];
    if (ctx && pending.length > 0) {
      // Background work keeps the same counter, so log after it settles.
      ctx.waitUntil(
        Promise.allSettled([...pending]).then(() => {
          logQueries();
          return prisma ? disconnect(prisma) : undefined;
        }),
      );
    } else {
      logQueries();
      if (prisma) await disconnect(prisma);
    }
  }
};
