import { afterEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { SqlDriverAdapter, SqlQuery } from '@prisma/driver-adapter-utils';
import { newQueryCounts, runWithQueryCount } from '../../src/worker/query-counter';
const mock = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {
  provider = 'postgres'; adapterName = 'test-pglite'; connect = mock.connect;
} }));
import { createPrismaClient } from '../../src/worker/db';
let db: PGlite | undefined;
afterEach(async () => { await db?.close(); vi.restoreAllMocks(); });
describe('real Prisma SQL events against disposable PostgreSQL', () => {
  it('counts multiple statements from one relation read and preserves results', async () => {
    db = new PGlite();
    await db.exec(`CREATE TABLE "User" (id text PRIMARY KEY, name text);
      CREATE TABLE "UserClubMembership" (id text PRIMARY KEY, "userId" text, "clubId" text);
      INSERT INTO "User" VALUES ('u1', 'Test');
      INSERT INTO "UserClubMembership" VALUES ('m1', 'u1', 'club1');`);
    const executed: string[] = [];
    const adapter: SqlDriverAdapter = {
      provider: 'postgres', adapterName: 'test-pglite',
      async queryRaw(q: SqlQuery) {
        executed.push(q.sql);
        const result = await db!.query<Record<string, unknown>>(q.sql, q.args);
        return { columnNames: result.fields.map((f) => f.name), columnTypes: result.fields.map(() => 7),
          rows: result.rows.map((row) => result.fields.map((f) => row[f.name])) };
      },
      async executeRaw() { throw new Error('No application writes allowed'); },
      async executeScript() { throw new Error('No scripts allowed'); },
      async startTransaction() { throw new Error('No transactions expected'); },
      async dispose() {},
    };
    mock.connect.mockResolvedValue(adapter);
    const counts = newQueryCounts();
    const client = runWithQueryCount(counts, () => createPrismaClient('postgres://local-test-only'));
    try {
      const result = await client.user.findUnique({ where: { id: 'u1' }, select: { id: true, name: true, clubMemberships: { select: { clubId: true } } } });
      expect(result).toEqual({ id: 'u1', name: 'Test', clubMemberships: [{ clubId: 'club1' }] });
      expect(executed.length).toBeGreaterThan(1);
      expect(counts.total).toBe(executed.length);
      expect(counts.byStatement.get('SELECT')).toBe(executed.length);
    } finally { await client.$disconnect(); }
  }, 30_000); // Starting the in-memory Postgres alone can take several seconds.
});
