import type { PrismaClient } from '@prisma/client';

// ── Cloudflare Worker environment bindings ────────────────────
// These come from wrangler.toml [vars] and `wrangler secret put`
/** Cloudflare Rate Limiting binding (wrangler.toml [[ratelimits]]). */
export type RateLimitBinding = { limit(options: { key: string }): Promise<{ success: boolean }> };

export type CFEnv = {
  /** Set false to disable SQL metrics, including query-event listeners. */
  DB_QUERY_METRICS_ENABLED?: string;
  /** Request sampling probability 0..1, default 0.1; >=20 statements always logged. */
  DB_QUERY_SAMPLE_RATE?: string;
  QUERY_USAGE?: AnalyticsEngineDataset;
  ZEPTOMAIL_TOKEN?: string;
  CLERK_WEBHOOK_SECRET?: string;
  ZEPTOMAIL_API_URL?: string;
  MAIL_FROM?: string;
  MAIL_FROM_NAME?: string;
  MAIL_REPLY_TO?: string;
  PLAY_STORE_URL?: string;
  WELCOME_EMAIL_ENABLED?: string;
  /** Signs unsubscribe links; falls back to JWT_SECRET when unset. */
  UNSUBSCRIBE_SECRET?: string;
  /** Cloudflare Hyperdrive binding (wrangler.toml [[hyperdrive]]). */
  HYPERDRIVE: { connectionString: string };
  /** 'true' pauses API writes, webhooks, and scheduled work during cutover. */
  MAINTENANCE_MODE?: string;
  JWT_SECRET: string;
  FE_URL: string;
  ADMIN_EMAILS: string;
  FIREBASE_PROJECT_ID: string;
  FIREBASE_CLIENT_EMAIL: string;
  FIREBASE_PRIVATE_KEY: string;
  CLERK_SECRET_KEY: string;
  SENDGRID_API_KEY?: string;
  SENDGRID_FROM?: string;
  SENDGRID_CONTACT_FROM?: string;
  /** 'true' once every client sends a Clerk session token to clerkLogin. */
  REQUIRE_CLERK_TOKEN?: string;
  /** Shared with the Next.js proxy; marks requests whose x-zynvo-client-ip can be trusted. */
  INTERNAL_PROXY_SECRET?: string;
  /** Telegram bot for alerts and the daily digest (set as secrets). */
  TELEGRAM_BOT_TOKEN?: string;
  KOLKATA_BOT_TOKEN?: string;
  KOLKATA_REVIEWER_ID?: string;
  KOLKATA_WEBHOOK_SECRET?: string;
  TELEGRAM_CHAT_ID?: string;
  /** Alert dedup + 48h alert history for the digest (wrangler.toml [[kv_namespaces]]). */
  ALERTS_KV?: KVNamespace;
  /** Neon AI Gateway, for smart search and recommendations. Unset = keyword and typo search only. */
  NEON_AI_GATEWAY_BASE_URL?: string;
  NEON_AI_GATEWAY_TOKEN?: string;
  /** 'true' once web and app can upload ID cards: changing a college then needs one. */
  COLLEGE_ID_CHECK?: string;
  /** Workers AI (wrangler.toml [ai]); moderates content and summarises alerts no rule explains. */
  AI?: Ai;
  /** Production Expo Updates feed. Defaults match the published Zynvo app. */
  EXPO_UPDATES_URL?: string;
  EXPO_UPDATE_CHANNEL?: string;
  EXPO_RUNTIME_VERSION?: string;
  /** Cloudflare Turnstile secret; without it bot checks are skipped. */
  TURNSTILE_SECRET_KEY?: string;
  /** 'true' once every client sends a Turnstile token; until then missing tokens are allowed. */
  TURNSTILE_ENFORCE?: string;
  RL_5?: RateLimitBinding;
  RL_10?: RateLimitBinding;
  RL_20?: RateLimitBinding;
  RL_30?: RateLimitBinding;
  RL_100?: RateLimitBinding;
  /** 'true' turns on Campus Drop (daily planning, push, topic backfill). */
  CAMPUS_DROP_ENABLED?: string;
  NODE_ENV: string;
};

// ── Variables set by middleware within a single request ────────
export type ChatRole = 'Club founder' | 'Club head' | 'Organiser' | 'Core team' | 'Attendee';

export type HonoVariables = {
  chatRoleFor: (author: { id: string; email: string }) => ChatRole;
  userId: string;
  isVerified: boolean;
  userEmail: string;
  // club head context (set by clubHeadAuth middleware)
  clubId?: string;
  clubName?: string;
  clubCollege?: string;
  // prisma client bound to this request's DB URL
  prisma: PrismaClient;
};

// ── Top-level Hono env type used throughout all routes ─────────
export type HonoEnv = {
  Bindings: CFEnv;
  Variables: HonoVariables;
};
