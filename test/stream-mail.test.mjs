import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

test('only eligible attendees receive each current phase once', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "event"(id text PRIMARY KEY,"EventName" text,"applicationStatus" text,"publishAt" timestamp);
      CREATE TABLE "User"(id text PRIMARY KEY,email text,name text);
      CREATE TABLE "userEvents"("eventId" text,"userId" text,"approvalStatus" text,"paymentStatus" text);
      INSERT INTO "event" VALUES ('e','Fest','draft',NULL);
      INSERT INTO "User" VALUES ('a','a@example.com','A'),('b','b@example.com','B'),('c','c@example.com','C');
      INSERT INTO "userEvents" VALUES ('e','a','approved','CONFIRMED'),('e','b','pending','CONFIRMED'),('e','c','approved','PENDING');
    `);
    await db.exec(readFileSync('prisma/migrations/20261222000100_event_livestream/migration.sql','utf8'));
    await db.exec(`INSERT INTO "EventLivestream" VALUES ('e','main','Opening','abcdefghijk',now()+interval '1 day',true,true,60)`);
    const sql=readFileSync('src/worker/stream-mail.ts','utf8').split('`')[1];
    const phases=async()=> (await db.query(sql)).rows.map(r=>r.userId+'-'+r.kind);
    assert.deepEqual(await phases(),[]);
    await db.exec(`UPDATE "event" SET "applicationStatus"='open'`);
    assert.deepEqual(await phases(),['a-schedule']);
    assert.deepEqual(await phases(),[]);
    await db.exec(`UPDATE "StreamDelivery" SET sent=true; UPDATE "EventLivestream" SET "startsAt"=now()+interval '60 minutes'`);
    assert.deepEqual(await phases(),['a-reminder']);
    await db.exec(`UPDATE "EventLivestream" SET "startsAt"=now()+interval '121 minutes', "reminderMinutes"=120, revision=2`);
    assert.deepEqual(await phases(),['a-schedule']);
    await db.exec(`UPDATE "EventLivestream" SET "startsAt"=now()+interval '120 minutes'`);
    assert.deepEqual(await phases(),['a-reminder']);
    assert.deepEqual(await phases(),[]);
    await db.exec(`UPDATE "EventLivestream" SET "startsAt"=now()`);
    assert.deepEqual(await phases(),['a-start']);
    await db.exec(`UPDATE "EventLivestream" SET cancelled=true, revision=3`);
    assert.deepEqual(await phases(),['a-cancelled']);
    assert.deepEqual(await phases(),[]);
  } finally { await db.close(); }
});
