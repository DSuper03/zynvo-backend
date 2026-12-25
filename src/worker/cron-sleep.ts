/**
 * Lets the every-minute cron leave the database alone when nothing is due, so
 * a database that suspends when idle (Neon scale-to-zero) can actually sleep.
 *
 * Each gated job keeps a "sleep until" time in KV. While it is in the future
 * the job returns before opening a database connection. A job never sleeps
 * past the next top of the hour: the hourly cron wakes the database then
 * anyway, so every gated job also takes one look per hour. That hourly look is
 * the safety net for a wake-up that was missed or arrived late (KV is
 * eventually consistent).
 *
 * Writes that can create new work clear the gates (wakeEventJobs), so the next
 * minute's run looks again.
 */
import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from './types';

export const STREAM_MAIL_SLEEP_KEY = 'cron:stream-mail:until';
export const REGISTRATION_REMINDERS_SLEEP_KEY = 'cron:registration-reminders:until';
export const KOLKATA_LUNCH_IDLE_KEY = 'cron:kolkata-lunch:idle-day';

const HOUR_MS = 60 * 60_000;

/** The next hh:00:00 strictly after now. */
export function nextHourStart(now: number): number {
  return Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
}

/** True while the job's gate says to skip the database this minute. */
export async function asleep(kv: KVNamespace | null | undefined, key: string, now: number): Promise<boolean> {
  if (!kv) return false;
  const until = Number(await kv.get(key).catch(() => null));
  return Number.isFinite(until) && until > now;
}

/**
 * Puts the job to sleep until its next due time, never past the next top of the
 * hour. A due time within the next minute clears the gate so the next run looks.
 */
export async function sleepUntil(
  kv: KVNamespace | null | undefined,
  key: string,
  now: number,
  nextDue: number | null,
): Promise<void> {
  if (!kv) return;
  const due = nextDue !== null && Number.isFinite(nextDue) ? nextDue : Infinity;
  const until = Math.min(due, nextHourStart(now));
  if (until - now <= 60_000) {
    await kv.delete(key).catch(() => undefined);
    return;
  }
  const ttl = Math.max(60, Math.ceil((until - now) / 1000) + 60);
  await kv.put(key, String(until), { expirationTtl: ttl }).catch(() => undefined);
}

/** Clears the gates of the jobs that act on events, registrations and livestreams. */
export async function wakeEventJobs(kv: KVNamespace | null | undefined): Promise<void> {
  if (!kv) return;
  await Promise.all([
    kv.delete(STREAM_MAIL_SLEEP_KEY).catch(() => undefined),
    kv.delete(REGISTRATION_REMINDERS_SLEEP_KEY).catch(() => undefined),
  ]);
}

/**
 * After a successful write (registration, approval, payment check, livestream
 * or event change, cancellation, "Notify me"), wake the gated event jobs so
 * they look at the database on the next minute.
 */
export const wakeEventJobsOnWrite: MiddlewareHandler<HonoEnv> = async (c, next) => {
  await next();
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) || c.res.status >= 400) return;
  const wake = wakeEventJobs(c.env.ALERTS_KV);
  try {
    c.executionCtx.waitUntil(wake);
  } catch {
    await wake; // no execution context (tests)
  }
};
