import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import { publicReferralLeaderboard, recordEventReferral, referralCounts, referralLeaderboard } from '../src/worker/event-referrals';

it('attributes a registration to the most recent eligible link', async () => {
  const self = '00000000-0000-4000-8000-000000000001';
  const recent = '00000000-0000-4000-8000-000000000002';
  const earlier = '00000000-0000-4000-8000-000000000003';
  const findMany = vi.fn().mockResolvedValue([
    { code: earlier, referrerId: 'maya' }, { code: recent, referrerId: 'priya' },
  ]);
  const create = vi.fn();
  const tx = { eventReferralLink: { findMany }, eventReferralAttribution: { create } } as unknown as Prisma.TransactionClient;
  await recordEventReferral(tx, 'event', 'guest', [self, 'invalid', recent, earlier]);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { eventId: 'event', referrerId: { not: 'guest' }, campaign: { enabled: true }, code: { in: [self, recent, earlier] } },
  }));
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith({ data: { eventId: 'event', userId: 'guest', referrerId: 'priya' } });
});

it('counts distinct registrations by status and removes a withdrawn registration from totals', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "User" (id text PRIMARY KEY, name text, "profileAvatar" text);
      CREATE TABLE "event" (id text PRIMARY KEY);
      CREATE TABLE "userEvents" (
        "userId" text, "eventId" text, "approvalStatus" text, "paymentStatus" text,
        "checkedInAt" timestamp, PRIMARY KEY ("userId", "eventId")
      );
      INSERT INTO "User" (id, name) VALUES ('p', 'Priya'), ('r', 'Rahul'), ('a', 'A'), ('b', 'B'), ('c', 'C');
      UPDATE "User" SET "profileAvatar" = 'https://example.com/priya.jpg' WHERE id = 'p';
      INSERT INTO "event" VALUES ('e'), ('other');
      INSERT INTO "userEvents" VALUES
        ('p', 'e', 'approved', 'CONFIRMED', NULL),
        ('a', 'e', 'approved', 'CONFIRMED', now()),
        ('b', 'e', 'approved', 'PENDING', NULL),
        ('c', 'e', 'waitlisted', 'CONFIRMED', NULL),
        ('c', 'other', 'approved', 'CONFIRMED', NULL);
    `);
    await db.exec(readFileSync('prisma/migrations/20261210120000_event_referrals/migration.sql', 'utf8'));
    await db.exec(`
      INSERT INTO "EventReferralCampaign" ("eventId") VALUES ('e'), ('other');
      INSERT INTO "EventReferralLink" VALUES ('e', 'p', 'priya-link'), ('e', 'r', 'rahul-link');
      INSERT INTO "EventReferralAttribution" VALUES ('e', 'a', 'p'), ('e', 'b', 'p'), ('e', 'c', 'r');
    `);
    await expect(db.exec(`INSERT INTO "EventReferralAttribution" VALUES ('e', 'a', 'r')`)).rejects.toThrow();
    await expect(db.exec(`INSERT INTO "EventReferralAttribution" VALUES ('e', 'p', 'p')`)).rejects.toThrow();
    await expect(db.exec(`INSERT INTO "EventReferralAttribution" VALUES ('other', 'c', 'p')`)).rejects.toThrow();
    const queryAdapter = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const query = Prisma.sql(strings, ...values);
        return (await db.query(query.text, query.values)).rows;
      },
    } as unknown as Prisma.TransactionClient;
    expect(await referralCounts(queryAdapter, 'e', 'p')).toEqual({ submitted: 2, pending: 1, approved: 1, checkedIn: 1 });
    expect(await referralCounts(queryAdapter, 'e')).toEqual({ submitted: 3, pending: 2, approved: 1, checkedIn: 1 });
    expect((await referralLeaderboard(queryAdapter, 'e')).map(row => row.name)).toEqual(['Priya', 'Rahul']);
    expect(await publicReferralLeaderboard(queryAdapter, 'e')).toEqual([
      { name: 'Priya', avatarUrl: 'https://example.com/priya.jpg', confirmed: 1 },
    ]);

    await db.exec(`UPDATE "userEvents" SET "paymentStatus" = 'CONFIRMED' WHERE "userId" = 'b' AND "eventId" = 'e'`);
    expect(await referralCounts(queryAdapter, 'e', 'p')).toEqual({ submitted: 2, pending: 0, approved: 2, checkedIn: 1 });
    await db.exec(`DELETE FROM "userEvents" WHERE "userId" = 'b' AND "eventId" = 'e'`);
    expect(await referralCounts(queryAdapter, 'e', 'p')).toEqual({ submitted: 1, pending: 0, approved: 1, checkedIn: 1 });
  } finally {
    await db.close();
  }
}, 20_000);
