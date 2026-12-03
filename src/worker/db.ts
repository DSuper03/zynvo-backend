import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

/**
 * Create a Prisma client bound to a Hyperdrive connection string.
 *
 * Hyperdrive pools connections to Postgres, so each Worker request or
 * background job gets its own short-lived Prisma client and disconnects when
 * its work is done. The client's `pg` pool talks TCP through `nodejs_compat`.
 */
export function createPrismaClient(connectionString: string) {
  if (!connectionString) {
    throw new Error('Hyperdrive connection string is missing');
  }
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      max: 3,
      connectionTimeoutMillis: 5000,
    }),
  });
}

export type AppPrismaClient = ReturnType<typeof createPrismaClient>;
