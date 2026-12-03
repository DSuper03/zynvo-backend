import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

it('migrates follows with uniqueness and cascading cleanup, and resets pending area approvals', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "User" (id TEXT PRIMARY KEY);
      CREATE TABLE clubs (id TEXT PRIMARY KEY);
      CREATE TABLE "CuratedKolkataEvent" (
        id TEXT PRIMARY KEY, "reviewedAt" TIMESTAMP, "reviewMessageId" INTEGER,
        "notifyDay" TEXT, "alertArea" TEXT, "claimedAt" TIMESTAMP
      );
      INSERT INTO "User" VALUES ('u'); INSERT INTO clubs VALUES ('c');
      INSERT INTO "CuratedKolkataEvent" VALUES
        ('pending', now(), 1, '2026-12-04', 'garia', NULL),
        ('sent', now(), 2, '2026-12-03', 'garia', now());
    `);
    await db.exec(readFileSync('prisma/migrations/20261203000000_club_follows_city_alerts/migration.sql', 'utf8'));
    await db.exec(`INSERT INTO "ClubFollow" ("userId", "clubId") VALUES ('u', 'c')`);
    await expect(db.exec(`INSERT INTO "ClubFollow" ("userId", "clubId") VALUES ('u', 'c')`)).rejects.toThrow();
    const pending = await db.query(`SELECT * FROM "CuratedKolkataEvent" WHERE id = 'pending'`);
    expect(pending.rows[0]).toMatchObject({ reviewedAt: null, reviewMessageId: null, notifyDay: null, alertArea: null });
    const sent = await db.query(`SELECT * FROM "CuratedKolkataEvent" WHERE id = 'sent'`);
    expect(sent.rows[0]).toMatchObject({ notifyDay: '2026-12-03', alertArea: 'garia' });
    await db.exec(`DELETE FROM clubs WHERE id = 'c'`);
    expect((await db.query(`SELECT * FROM "ClubFollow"`)).rows).toEqual([]);
  } finally { await db.close(); }
}, 20_000);
