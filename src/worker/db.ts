import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { recordQuery } from './query-counter';

export type QueryObserver = (model: string | undefined, operation: string) => void;

/**
 * Create a Prisma client bound to a Hyperdrive connection string.
 *
 * Hyperdrive pools connections to Postgres, so each Worker request or
 * background job gets its own short-lived Prisma client and disconnects when
 * its work is done. The client's `pg` pool talks TCP through `nodejs_compat`.
 *
 * Every statement is reported to `onQuery` (by default the per-request
 * counter) so route and cron costs can be measured from Workers Logs.
 */
export function createPrismaClient(
  connectionString: string,
  onQuery: QueryObserver = recordQuery,
) {
  if (!connectionString) {
    throw new Error('Hyperdrive connection string is missing');
  }
  const client = new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      max: 3,
      connectionTimeoutMillis: 5000,
    }),
  });
  // $extends hands back a structurally identical client; the cast keeps the
  // exported type unchanged for every caller and the Hono context.
  return client.$extends({
    query: {
      $allOperations({ model, operation, args, query }: any) {
        onQuery(model, operation);
        return query(args);
      },
    },
  }) as unknown as PrismaClient;
}

export type AppPrismaClient = ReturnType<typeof createPrismaClient>;
