import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { sqlQueryObserver } from './query-counter';

/**
 * Create a Prisma client bound to a Hyperdrive connection string.
 *
 * Hyperdrive pools connections to Postgres, so each Worker request or
 * background job gets its own short-lived Prisma client and disconnects when
 * its work is done. The client's `pg` pool talks TCP through `nodejs_compat`.
 *
 * Query events are observed only inside an enabled metrics scope. This is
 * diagnostic SQL telemetry, not an exact Prisma billing counter.
 */
export function createPrismaClient(
  connectionString: string,
) {
  if (!connectionString) {
    throw new Error('Hyperdrive connection string is missing');
  }
  const observe = sqlQueryObserver();
  const client = new PrismaClient({
    log: observe ? [{ emit: 'event', level: 'query' }] : [],
    adapter: new PrismaPg({
      connectionString,
      max: 3,
      connectionTimeoutMillis: 5000,
    }),
  });
  if (observe) client.$on('query', observe);
  return client;
}

export type AppPrismaClient = ReturnType<typeof createPrismaClient>;
