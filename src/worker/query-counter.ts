/**
 * Per-request / per-cron database query counts.
 *
 * Prisma's dashboard only reports a running total, so this tracks how many
 * statements each route or scheduled job runs and logs the result as JSON.
 * Workers Logs can then be grouped by `route` to find the real consumers.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type QueryCounts = {
  total: number;
  byModel: Map<string, number>;
};

const store = new AsyncLocalStorage<QueryCounts>();

export function newQueryCounts(): QueryCounts {
  return { total: 0, byModel: new Map() };
}

/** Called by the Prisma client for every statement, from whichever client. */
export function recordQuery(model: string | undefined, operation: string): void {
  const counts = store.getStore();
  if (!counts) return;
  counts.total += 1;
  const key = model ? `${model}.${operation}` : operation;
  counts.byModel.set(key, (counts.byModel.get(key) ?? 0) + 1);
}

/**
 * Runs `fn` with a counter attached. Promises it starts (including
 * `waitUntil` work) keep the same counter after `fn` resolves.
 */
export function runWithQueryCount<T>(counts: QueryCounts, fn: () => T): T {
  return store.run(counts, fn);
}

/** `["User.findUnique:7", "Post.findMany:2", ...]`, largest first. */
export function topQueries(counts: QueryCounts, limit = 5): string[] {
  return [...counts.byModel.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, calls]) => `${name}:${calls}`);
}
