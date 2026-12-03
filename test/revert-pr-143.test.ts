import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

it('reverses PR 143 while retaining existing events and student offers', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE "event" (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE "Offer" (id TEXT PRIMARY KEY, "redemptionLink" TEXT);
      INSERT INTO "event" VALUES ('event-1', 'Campus event');
      INSERT INTO "Offer" VALUES ('offer-1', 'https://example.com/offer');`);
    await db.exec(readFileSync('prisma/migrations/20260811173422_add_desired_sponsors/migration.sql', 'utf8'));
    await db.exec(readFileSync('prisma/migrations/20261203000000_revert_pr_143_sponsors/migration.sql', 'utf8'));
    await db.exec(`INSERT INTO "Offer" VALUES ('offer-2', NULL)`);
    expect((await db.query('SELECT * FROM "event"')).rows).toEqual([{ id: 'event-1', title: 'Campus event' }]);
    expect((await db.query('SELECT * FROM "Offer" ORDER BY id')).rows).toEqual([
      { id: 'offer-1', redemptionLink: 'https://example.com/offer' },
      { id: 'offer-2', redemptionLink: null },
    ]);
  } finally {
    await db.close();
  }
}, 30000);
