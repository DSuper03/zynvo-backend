import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const MIGRATION = 'prisma/migrations/20261220100000_club_heads_parent_clubs/migration.sql';

it('backfills founders as heads, keeps links display-only and cleans up on delete', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "User" (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, "createdAt" TIMESTAMP NOT NULL DEFAULT now());
      CREATE TABLE clubs (id TEXT PRIMARY KEY, name TEXT NOT NULL, "founderEmail" TEXT NOT NULL UNIQUE DEFAULT 'none');
      INSERT INTO "User" (id, email, "createdAt") VALUES
        ('pramit', 'Pramit@TMSL.test', now() - interval '2 days'),
        ('pramit-dup', 'pramit@tmsl.test', now()),
        ('kaniska', 'kaniska@tmsl.test', now());
      INSERT INTO clubs (id, name, "founderEmail") VALUES
        ('eclectica', 'Eclectica', 'pramit@tmsl.test'),
        ('qzone', 'Qzone-Eclectica', 'KANISKA@tmsl.test'),
        ('orphan', 'No account', 'gone@tmsl.test'),
        ('placeholder', 'Placeholder', 'none');
    `);
    await db.exec(readFileSync(MIGRATION, 'utf8'));

    const heads = (await db.query<{ clubId: string; userId: string; title: string }>(
      `SELECT "clubId", "userId", title FROM "ClubHead" ORDER BY "clubId"`)).rows;
    // exact-case match wins over an older account that differs only by case
    expect(heads).toEqual([
      { clubId: 'eclectica', userId: 'pramit-dup', title: 'Club Head' },
      { clubId: 'qzone', userId: 'kaniska', title: 'Club Head' },
    ]);

    // re-running the backfill part is harmless
    await expect(db.exec(`INSERT INTO "ClubHead" (id, "clubId", "userId") VALUES ('x', 'qzone', 'kaniska')`)).rejects.toThrow();
    // a club cannot be its own parent
    await expect(db.exec(`UPDATE clubs SET "parentClubId" = 'qzone' WHERE id = 'qzone'`)).rejects.toThrow();

    await db.exec(`UPDATE clubs SET "parentClubId" = 'eclectica' WHERE id = 'qzone'`);
    await db.exec(`INSERT INTO "ClubLinkRequest" (id, "childClubId", "parentClubId", "requestedById") VALUES ('r1', 'orphan', 'eclectica', 'kaniska')`);
    await expect(db.exec(`INSERT INTO "ClubLinkRequest" (id, "childClubId", "parentClubId", "requestedById") VALUES ('r2', 'orphan', 'eclectica', 'kaniska')`)).rejects.toThrow();
    await db.exec(`UPDATE "ClubLinkRequest" SET status = 'REJECTED' WHERE id = 'r1'`);
    await db.exec(`INSERT INTO "ClubLinkRequest" (id, "childClubId", "parentClubId", "requestedById") VALUES ('r3', 'orphan', 'eclectica', 'kaniska')`);

    // deleting the parent keeps the sub-club and drops its heads and requests
    await db.exec(`DELETE FROM clubs WHERE id = 'eclectica'`);
    expect((await db.query(`SELECT "parentClubId" FROM clubs WHERE id = 'qzone'`)).rows).toEqual([{ parentClubId: null }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM "ClubHead" WHERE "clubId" = 'eclectica'`)).rows).toEqual([{ n: 0 }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM "ClubLinkRequest"`)).rows).toEqual([{ n: 0 }]);
    // deleting a user removes their head seats
    await db.exec(`DELETE FROM "User" WHERE id = 'kaniska'`);
    expect((await db.query(`SELECT count(*)::int AS n FROM "ClubHead"`)).rows).toEqual([{ n: 0 }]);
  } finally { await db.close(); }
}, 30_000);
