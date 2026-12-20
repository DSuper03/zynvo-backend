import { afterEach, describe, expect, it, vi } from 'vitest';
import { newQueryCounts, runWithQueryCount, sqlQueryObserver, emitQueryCounts, querySampleRate } from '../../src/worker/query-counter';
afterEach(() => vi.restoreAllMocks());
describe('SQL event counters', () => {
  it('does not install an observer outside an enabled scope', () => {
    expect(sqlQueryObserver()).toBeUndefined();
    runWithQueryCount(undefined, () => expect(sqlQueryObserver()).toBeUndefined());
  });
  it('binds a listener to its owning request outside its async context', () => {
    const a = newQueryCounts(); const b = newQueryCounts();
    const listener = runWithQueryCount(a, () => sqlQueryObserver()!);
    runWithQueryCount(b, () => listener({ query: "SELECT 'private literal' FROM secret_table" }));
    expect(a.total).toBe(1); expect(b.total).toBe(0);
    expect([...a.byStatement]).toEqual([['SELECT', 1]]);
  });
  it('keeps parallel requests isolated', async () => {
    const a = newQueryCounts(); const b = newQueryCounts();
    await Promise.all([runWithQueryCount(a, async () => {
      const record = sqlQueryObserver()!; await Promise.resolve();
      record({ query: 'SELECT 1' }); record({ query: 'COMMIT' });
    }), runWithQueryCount(b, async () => sqlQueryObserver()!({ query: 'UPDATE table_name' }))]);
    expect(a.total).toBe(2); expect(b.total).toBe(1);
  });
  it('emits structured metadata with no SQL or values', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const counts = newQueryCounts();
    runWithQueryCount(counts, () => sqlQueryObserver()!({ query: "SELECT 'private-value' FROM private_table" }));
    emitQueryCounts(counts, { route: '/user/:id', method: 'GET', status: 200 });
    expect(log).toHaveBeenCalledWith({ event: 'db.queries', unit: 'sql_statements_observed', route: '/user/:id', method: 'GET', status: 200,
      total: 1, statements: { SELECT: 1 }, sampleRate: 1, samplingReason: 'random' });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });
  it('samples ordinary requests while retaining high-volume requests', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const counts = newQueryCounts(); counts.total = 1;
    emitQueryCounts(counts, { route: '/a' }, 0.1); expect(log).not.toHaveBeenCalled();
    counts.total = 20; emitQueryCounts(counts, { route: '/a' }, 0.1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 1, samplingReason: 'high-volume' }));
  });
  it('ignores empty scopes, validates configuration and isolates logging failures', () => {
    expect(querySampleRate({})).toBe(0.1);
    for (const bad of ['-1', 'NaN', '2']) expect(querySampleRate({ DB_QUERY_SAMPLE_RATE: bad })).toBe(0.1);
    expect(querySampleRate({ DB_QUERY_SAMPLE_RATE: '0' })).toBe(0);
    const log = vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('log failure'); });
    emitQueryCounts(newQueryCounts(), { route: '/empty' }); expect(log).not.toHaveBeenCalled();
    const counts = newQueryCounts(); counts.total = 1;
    expect(() => emitQueryCounts(counts, { route: '/a' })).not.toThrow();
  });
});
