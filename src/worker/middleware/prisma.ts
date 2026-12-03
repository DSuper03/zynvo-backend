/**
 * Middleware that gives this request its own Prisma client over Hyperdrive
 * and disconnects it once the request — including its waitUntil() background
 * work — is finished.
 */
import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from '../types';
import { createPrismaClient } from '../db';
import { logger } from '../logger';

const disconnect = (prisma: ReturnType<typeof createPrismaClient>) =>
  prisma.$disconnect().catch((err: any) => {
    logger.warn('Prisma disconnect failed', { error: String(err?.message ?? err).slice(0, 200) });
  });

export const prismaMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  // The health check never touches the database.
  if (c.req.path === '/health') return next();

  const prisma = createPrismaClient(c.env.HYPERDRIVE.connectionString);
  c.set('prisma', prisma as any);
  try {
    await next();
  } finally {
    let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
    try {
      ctx = c.executionCtx;
    } catch {
      // No execution context (tests): nothing runs after the response.
    }
    const pending = ((ctx as any)?.pendingWork as Promise<unknown>[] | undefined) ?? [];
    if (ctx && pending.length > 0) {
      ctx.waitUntil(Promise.allSettled([...pending]).then(() => disconnect(prisma)));
    } else {
      await disconnect(prisma);
    }
  }
};
