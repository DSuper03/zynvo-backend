import { createNotification } from './utils/notification';
import { createPrismaClient } from './db';
import { createEmailSender } from './lib/email';
import type { CFEnv } from './types';
import { STREAM_MAIL_SLEEP_KEY, asleep, sleepUntil } from './cron-sleep';

type Job = { appSent:boolean; eventId:string; slot:string; userId:string; revision:number; kind:string;
  title:string; startsAt:Date; email:string; name:string; eventName:string };

/**
 * The next moment a livestream needs mail: a reminder or start time, or a
 * claimed delivery that becomes retryable. Null when nothing is coming up.
 */
async function nextStreamMailDue(db:any): Promise<number|null> {
  const [row] = await db.$queryRaw<{ next: Date|null }[]>`
    SELECT min(t) AS next FROM (
      SELECT s."startsAt" - s."reminderMinutes"*interval '1 minute' AS t FROM "EventLivestream" s
        WHERE s."notify" AND NOT s.cancelled AND s."reminderMinutes" > 0
      UNION ALL
      SELECT s."startsAt" FROM "EventLivestream" s WHERE s."notify" AND NOT s.cancelled
      UNION ALL
      SELECT d."claimedAt" + interval '5 minutes' FROM "StreamDelivery" d
        JOIN "EventLivestream" s USING ("eventId",slot)
        WHERE NOT d.sent AND s."startsAt" > now()-interval '30 minutes'
    ) due WHERE t > now()`;
  return row?.next ? new Date(row.next).getTime() : null;
}

export async function deliverStreamMail(env:CFEnv, now = Date.now()) {
  // Leave the database asleep until a reminder, a start or new work is due.
  const kv = env.ALERTS_KV ?? null;
  if (await asleep(kv, STREAM_MAIL_SLEEP_KEY, now)) return;

  const db = createPrismaClient(env.HYPERDRIVE.connectionString);
  try {
    const send = createEmailSender(env,db);
    // Claim only the current phase. A late registration never gets stale reminders.
    const jobs = await db.$queryRaw<Job[]>`
      WITH eligible AS (
        SELECT s."eventId", s.slot, r."userId", s.revision,
          CASE WHEN s.cancelled OR e."applicationStatus"='cancelled' THEN 'cancelled'
            WHEN s."startsAt" <= now() THEN 'start'
            WHEN s."reminderMinutes" > 0 AND s."startsAt" <= now()+s."reminderMinutes"*interval '1 minute'  THEN 'reminder'
            ELSE 'schedule' END AS kind
        FROM "EventLivestream" s JOIN "event" e ON e.id=s."eventId"
        JOIN "userEvents" r ON r."eventId"=s."eventId"
        WHERE s."notify" AND s."startsAt" > now()-interval '30 minutes'
          AND e."applicationStatus" <> 'draft' AND (e."publishAt" IS NULL OR e."publishAt" <= now())
          AND r."approvalStatus"='approved' AND r."paymentStatus"='CONFIRMED'
          AND (NOT (s.cancelled OR e."applicationStatus"='cancelled') OR EXISTS (
            SELECT 1 FROM "StreamDelivery" prior WHERE prior."eventId"=s."eventId"
            AND prior.slot=s.slot AND prior."userId"=r."userId" AND (prior.sent OR prior."appSent") AND prior.kind <> 'cancelled'
          ))
      ), claimed AS (
        INSERT INTO "StreamDelivery" ("eventId",slot,"userId",revision,kind,"claimedAt")
        SELECT a.*,now() FROM eligible a LEFT JOIN "StreamDelivery" d
          USING ("eventId",slot,"userId",revision,kind)
        WHERE d."claimedAt" IS NULL OR (NOT d.sent AND d."claimedAt"<now()-interval '5 minutes')
        ORDER BY (a.kind='schedule'), a."eventId", a."userId" LIMIT 50
        ON CONFLICT ("eventId",slot,"userId",revision,kind) DO UPDATE SET "claimedAt"=now()
          WHERE NOT "StreamDelivery".sent AND "StreamDelivery"."claimedAt"<now()-interval '5 minutes'
        RETURNING *
      )
      SELECT c.*,s.title,s."startsAt",u.email,u.name,e."EventName" AS "eventName"
      FROM claimed c JOIN "EventLivestream" s USING ("eventId",slot)
      JOIN "User" u ON u.id=c."userId" JOIN "event" e ON e.id=c."eventId"`;
    // Work found: look again next minute. Nothing found: sleep until the next due time.
    if (jobs.length === 0) await sleepUntil(kv, STREAM_MAIL_SLEEP_KEY, now, await nextStreamMailDue(db));
    else await kv?.delete(STREAM_MAIL_SLEEP_KEY).catch(() => undefined);
    for (let i=0;i<jobs.length;i+=5) {
      await Promise.all(jobs.slice(i,i+5).map(async job=>{
        const {eventId,slot,userId,revision,kind}=job;
        const url='https://www.zynvosocial.com/events/'+encodeURIComponent(eventId);
        const label=kind==='cancelled'?'Livestream cancelled':kind==='start'?'Scheduled to start now':
          kind==='reminder'?'Starting soon':revision>1?'Updated livestream':'Livestream scheduled';
        const when=job.startsAt.toLocaleString('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'})+' IST';
        const subject=label+' - '+job.title;
        const details=job.eventName+' | '+when;
        const escape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
        try {
          const where = {eventId_slot_userId_revision_kind:{eventId,slot,userId,revision,kind}};
          if (!job.appSent) {
            await createNotification(db, {
              projectId:env.FIREBASE_PROJECT_ID, clientEmail:env.FIREBASE_CLIENT_EMAIL,
              privateKey:env.FIREBASE_PRIVATE_KEY,
            }, {userId, type:'event', title:subject, body:details, data:{eventId,url}, push:true});
            await db.streamDelivery.update({where,data:{appSent:true}});
          }
          if (!env.ZEPTOMAIL_TOKEN) return;
          await send({to:job.email,toName:job.name||'Attendee',marketing:true,subject,
            text:subject+'\n'+details+'\n'+url,
            html:'<h2>'+escape(subject)+'</h2><p>'+escape(details)+'</p><a href="'+url+'">View event on Zynvo</a>'});
          await db.streamDelivery.update({where,data:{sent:true}});
        } catch { console.warn('Livestream delivery pending retry',eventId,kind); }
      }));
    }
  } finally { await db.$disconnect(); }
}
