/** Counts SQL query events, never query text, parameters or returned data. */
import { AsyncLocalStorage } from 'node:async_hooks';

export type QueryCounts = { total: number; byStatement: Map<string, number> };
const store = new AsyncLocalStorage<QueryCounts | undefined>();
export const newQueryCounts = (): QueryCounts => ({ total: 0, byStatement: new Map() });
export const runWithQueryCount = <T>(counts: QueryCounts | undefined, fn: () => T): T => store.run(counts, fn);
export const queryMetricsEnabled = (env: { DB_QUERY_METRICS_ENABLED?: string }) => env.DB_QUERY_METRICS_ENABLED !== 'false';
export function querySampleRate(env: { DB_QUERY_SAMPLE_RATE?: string }): number {
  if (!env.DB_QUERY_SAMPLE_RATE?.trim()) return 0.1;
  const rate = Number(env.DB_QUERY_SAMPLE_RATE);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0.1;
}

/** Capture this client's owning counter: event callbacks need not retain ALS. */
export function sqlQueryObserver(): ((event: { query: string }) => void) | undefined {
  const counts = store.getStore();
  if (!counts) return undefined;
  return (event) => {
    // Fixed vocabulary avoids leaking SQL identifiers, literals or parameters.
    const verb = /^\s*(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|SET|WITH)\b/i.exec(event.query)?.[1]?.toUpperCase() ?? 'OTHER';
    counts.total++;
    counts.byStatement.set(verb, (counts.byStatement.get(verb) ?? 0) + 1);
  };
}

/** One structured record. Telemetry failures must never fail application work. */
export function emitQueryCounts(counts: QueryCounts | undefined, context: { route: string; method?: string; status?: number }, rate = 1, usage?: AnalyticsEngineDataset, variant = 'default'): void {
  if (!counts?.total) return;
  const highVolume = counts.total >= 20;
  if (!highVolume && Math.random() >= rate) return;
  // Store only route templates and weighted totals. Never store URLs, SQL or parameters.
  const weight = highVolume ? 1 : 1 / rate;
  try {
    usage?.writeDataPoint({
      indexes: [context.route.slice(0, 90)],
      blobs: [context.route, context.method ?? 'CRON', variant],
      doubles: [counts.total * weight, weight],
    });
  } catch { /* Keep the log even if Analytics Engine is unavailable. */ }
  try {
    console.log({ event: 'db.queries', unit: 'sql_statements_observed', ...context,
      total: counts.total, statements: Object.fromEntries(counts.byStatement),
      sampleRate: highVolume ? 1 : rate, samplingReason: highVolume ? 'high-volume' : 'random',
    });
  } catch { /* Observability cannot change query results or cleanup. */ }
}
