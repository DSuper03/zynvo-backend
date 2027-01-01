import { deliverStreamMail } from './stream-mail';
import webhooksRouter from './routes/webhooks';
/**
 * Cloudflare Worker entry point — fully isolated from the Express app.
 * All routes are self-contained under src/worker/.
 * Zero imports from src/index.ts or any Express/Node-specific code.
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { CFEnv, HonoEnv } from './types';
import { prismaMiddleware } from './middleware/prisma';
import { invalidateReadCache } from './middleware/read-cache';
import { alertingMiddleware, normalizePath } from './middleware/alerting';
import { maintenanceMiddleware } from './maintenance';
import { logger } from './logger';
import { raiseAlert } from './alerts';
import { sendDailyDigest } from './digest';
import { remindOrganizersOfPendingApprovals } from './pending-registrations';
import kolkataRouter from './routes/kolkata';
import recommendationsRouter from './routes/recommendations';
import { indexForSearch } from './search';
import { scanKolkataEvents } from './kolkata-curation';
import { deliverKolkataLunchAlerts } from './kolkata-lunch';
import { wakeEventJobsOnWrite } from './cron-sleep';
import { announceLiveAppUpdate } from './app-update';
import { runCampusDrop } from './campus-drop/run';
import { backfillAllUsersTopic } from './push-topic-backfill';
import { publishScheduledEvents } from './event-publish';
import { sendRegistrationOpenReminders } from './registration-reminders';
import { newQueryCounts, runWithQueryCount, emitQueryCounts, queryMetricsEnabled } from './query-counter';

// ── Route imports ─────────────────────────────────────────────
import authRouter from './routes/auth';
import userRouter from './routes/user';
import postRouter from './routes/post';
import eventsRouter from './routes/events';
import clubTeamRouter from './routes/clubTeam';
import clubsRouter from './routes/clubs';
import leaderboardRouter from './routes/leaderboard';
import teamsRouter from './routes/teams';
import offersRouter from './routes/offers';
import notificationsRouter from './routes/notifications';
import waveRouter from './routes/wave';
import adminRouter from './routes/admin';
import contactRouter from './routes/contact';
import reportsRouter from './routes/reports';
import opsRouter from './routes/ops';
import dropsRouter from './routes/drops';
import unsubscribeRouter from './routes/unsubscribe';
import collegeIdRouter from './routes/collegeId';

const app = new Hono<HonoEnv>();

// ── CORS ──────────────────────────────────────────────────────

app.use('*', async (c, next) => {
  const FE_URL = c.env.FE_URL;
  const origins = [
    FE_URL,
    'http://localhost:3000',
    'https://www.zynvosocial.com',
    'https://zynvosocial.com',
    'https://zynvo-main.vercel.app',
  ].filter(Boolean) as string[];

  return cors({
    origin: origins,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  })(c, next);
});

// ── Request logger ────────────────────────────────────────────
// Record the route pattern only. Raw URLs can contain private IDs and codes.
app.use('*', async (c, next) => {
  const start = Date.now();
  await next();
  logger.info('request', {
    method: c.req.method, route: c.req.routePath ?? 'unmatched',
    status: c.res.status, elapsedMs: Date.now() - start,
  });
});

// ── Maintenance gate (runs before alerts and the database) ────
app.use('*', maintenanceMiddleware);

// ── Telegram alerts for 5xx / logged errors ───────────────────
app.use('*', alertingMiddleware);
app.use('*', invalidateReadCache);

// ── Prisma client (one per request, disconnected after work) ──
app.use('*', prismaMiddleware);

// ── Wake the sleeping event cron jobs after event/admin writes ─
app.use('/api/v1/events/*', wakeEventJobsOnWrite);
app.use('/api/v2/admin/*', wakeEventJobsOnWrite);

// ── Health check ──────────────────────────────────────────────
app.get('/health', (c) => c.json({ msg: 'good health', runtime: 'cloudflare-workers' }));

// ── API routes ────────────────────────────────────────────────

// Auth + user (share /api/v1/user prefix, same as Express)
app.route('/webhooks', webhooksRouter);
app.route('/api/v1/user', authRouter);
app.route('/api/v1/user', userRouter);
app.route('/api/v1/user', collegeIdRouter);

// V2 auth alias
app.route('/api/v2/user/auth', authRouter);

// Resources
app.route('/api/v1/post', postRouter);
app.route('/api/v1/events', eventsRouter);
app.route('/api/v1/clubs', clubTeamRouter);   // heads and parent/sub-club links
app.route('/api/v1/clubs', clubsRouter);
app.route('/api/v1/leaderboard', leaderboardRouter);
app.route('/api/v1/teams', teamsRouter);
app.route('/api/v1/offers', offersRouter);
app.route('/api/v1/notifications', notificationsRouter);
app.route('/api/v1/contact', contactRouter);
app.route('/api/v1/reports', reportsRouter);
app.route('/api/v1/drops', dropsRouter);
app.route('/api/v1/recommendations', recommendationsRouter);
app.route('/api/v1/kolkata-events', kolkataRouter);
app.route('/api/v1/users', waveRouter);    // wave: POST /api/v1/users/:userId

// Admin
app.route('/api/v2/admin', adminRouter);

// Internal ops (alerts from the website, test message, digest) — secret-protected
app.route('/api/v1/ops', opsRouter);

// Public unsubscribe page and Gmail one-click POST (also aliased under /api/v1).
app.route('/', unsubscribeRouter);

// ── 404 fallback ──────────────────────────────────────────────
app.notFound((c) => c.json({ msg: 'Not found' }, 404));

// ── Error handler ─────────────────────────────────────────────
app.onError((err, c) => {
  // Logged through logger so the alerting middleware includes it in the alert.
  logger.error(`Unhandled Worker error: ${err?.message ?? err}`, {
    stack: String(err?.stack ?? '').split('\n').slice(0, 4).join(' | '),
  });
  return c.json({ error: 'Internal server error' }, 500);
});

// ── CF Worker export ──────────────────────────────────────────
/** Everything we can learn about a thrown value, including non-Error throws. */
function describeThrown(err: unknown): string {
  if (err instanceof Error) {
    const extra = Object.entries(err as any)
      .filter(([k]) => !['message', 'stack'].includes(k))
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ')
      .slice(0, 400);
    return [
      `${err.constructor?.name ?? 'Error'}: ${err.message}`,
      extra && `fields: ${extra}`,
      String(err.stack ?? '').split('\n').slice(1, 6).join('\n'),
    ].filter(Boolean).join('\n');
  }
  let json = '';
  try { json = JSON.stringify(err); } catch { /* circular */ }
  return `non-Error thrown (${typeof err}${err && typeof err === 'object' ? `, ${(err as any).constructor?.name}` : ''}): ${json || String(err)}`.slice(0, 1200);
}

/** Counts the statements a scheduled job runs and logs them as `db.queries`. */
function countedJob(name: string, env: CFEnv, job: () => Promise<unknown>): Promise<unknown> {
  const counts = queryMetricsEnabled(env) ? newQueryCounts() : undefined;
  return runWithQueryCount(counts, async () => {
    try {
      return await job();
    } finally {
      emitQueryCounts(counts, { route: `cron:${name}` }, 1, env.QUERY_USAGE);
    }
  });
}

export default {
  // Hono handles errors inside routes (onError → 500 JSON), but anything that
  // escapes it (e.g. a non-Error throw, which Hono re-throws) used to surface
  // as Cloudflare's "Error 1101: Worker threw exception" with no details.
  // Catch it here: the visitor gets a normal 500 and we get the exact cause.
  async fetch(request: Request, env: CFEnv, ctx: ExecutionContext) {
    // Records this request's waitUntil() work so its database client is only
    // handed to another request once that background work is done too.
    const pendingWork: Promise<unknown>[] = [];
    const trackedCtx = Object.assign(Object.create(ctx), {
      waitUntil: (p: Promise<unknown>) => {
        pendingWork.push(p);
        ctx.waitUntil(p);
      },
      passThroughOnException: () => ctx.passThroughOnException(),
      pendingWork,
    }) as ExecutionContext;
    try {
      return await app.fetch(request, env, trackedCtx);
    } catch (err) {
      const url = new URL(request.url);
      const detail = describeThrown(err);
      logger.error(`Uncaught worker exception: ${request.method} ${url.pathname}`, { detail });
      ctx.waitUntil(
        raiseAlert(env, {
          key: `uncaught ${request.method} ${normalizePath(url.pathname)} ${detail.split('\n')[0].slice(0, 120)}`,
          title: `💥 Crash on ${request.method} ${normalizePath(url.pathname)} (was Error 1101)`,
          detail,
          source: 'worker',
        }).catch(() => {}),
      );
      return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
  },
  // Daily digest stays on its 03:30 UTC cron. The hourly cron reminds organizers
  // and announces app updates. The every-minute cron runs Campus Drop, lunch
  // alerts, scheduled event publishing and "registration is open" reminders.
  async scheduled(event: ScheduledController, env: CFEnv, ctx: ExecutionContext) {
    if (env.MAINTENANCE_MODE === 'true') {
      logger.info('Scheduled work skipped during maintenance');
      return;
    }
    if (event.cron === '* * * * *') {
      ctx.waitUntil(deliverStreamMail(env).catch(() => logger.warn('Livestream email job failed')));
      ctx.waitUntil(
        countedJob('kolkata-lunch', env, () => deliverKolkataLunchAlerts(env)).catch(() =>
          logger.warn('Kolkata lunchtime queue failed'),
        ),
      );
      ctx.waitUntil(
        countedJob('scheduled-publish', env, () => publishScheduledEvents(env)).catch((err: any) =>
          logger.error('Scheduled event publishing failed', { error: String(err?.message ?? err) }),
        ),
      );
      ctx.waitUntil(
        countedJob('registration-reminders', env, () => sendRegistrationOpenReminders(env)).catch((err: any) =>
          logger.error('Registration open reminders failed', { error: String(err?.message ?? err) }),
        ),
      );
      ctx.waitUntil(
        countedJob('campus-drop', env, () => runCampusDrop(env)).catch((err: any) =>
          raiseAlert(env, {
            key: 'campus-drop-failed',
            title: 'Campus Drop failed',
            detail: String(err?.message ?? err),
            source: 'cron',
          }),
        ),
      );
      return;
    }
    if (event.cron === '30 3 * * *') {
      ctx.waitUntil(
        countedJob('daily-digest', env, () => sendDailyDigest(env)).catch((err: any) =>
          raiseAlert(env, {
            key: 'daily-digest-failed',
            title: 'Daily digest failed',
            detail: String(err?.message ?? err),
            source: 'cron',
          }),
        ),
      );
    }
    ctx.waitUntil(
      countedJob('pending-approvals', env, () => remindOrganizersOfPendingApprovals(env)).catch((err: any) =>
        logger.error('Pending registration reminder failed', { error: String(err?.message ?? err) }),
      ),
    );
    if (event.cron === '0 * * * *') {
      ctx.waitUntil(
        countedJob('kolkata-scan', env, () => scanKolkataEvents(env)).catch(() =>
          logger.warn('Kolkata calendar scan failed'),
        ),
      );
      ctx.waitUntil(
        countedJob('search-index', env, () => indexForSearch(env)).catch((err: any) =>
          logger.error('Search indexing failed', { error: String(err?.message ?? err) }),
        ),
      );
    }
    ctx.waitUntil(
      countedJob('app-update', env, () => announceLiveAppUpdate(env)).catch((err: any) =>
        logger.error('App update announcement failed', { error: String(err?.message ?? err) }),
      ),
    );
    ctx.waitUntil(
      countedJob('push-backfill', env, () => backfillAllUsersTopic(env)).catch((error) =>
        logger.error('Push topic backfill failed', { error: String(error) }),
      ),
    );
  },
};
