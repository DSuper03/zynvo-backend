/**
 * Smart search and recommendations.
 *
 * - Typos: pg_trgm similarity on event and club names (no AI needed).
 * - Meaning: cosine similarity between the search term and the stored vectors.
 * - Recommendations: events and clubs closest to what a student already joined.
 *
 * Everything here returns ids in rank order. Callers apply their own
 * visibility filters before showing anything.
 */
import { createPrismaClient, type AppPrismaClient } from './db';
import { embed, embeddingsConfigured, toVector } from './lib/embeddings';
import { publishedWhere } from './event-publish';
import { logger } from './logger';
import type { CFEnv } from './types';

/** Below this a match is noise. Tune against real searches. */
export const MIN_TYPO_SIMILARITY = 0.42;
export const MIN_MEANING_SIMILARITY = 0.45;
const MAX_RELATED = 20;
const QUERY_CACHE_SECONDS = 7 * 24 * 60 * 60;

type Db = Pick<AppPrismaClient, '$queryRaw'>;
type Ranked = { id: string };

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const join = (...parts: (string | null | undefined)[]) =>
  parts.map((p) => p?.trim()).filter(Boolean).join('\n').slice(0, 2000);

export const eventText = (e: {
  EventName: string; tagline?: string | null; EventType?: string | null; EventMode?: string | null;
  tags?: string[]; clubName?: string | null; university?: string | null; description?: string | null;
}) => join(e.EventName, e.tagline, e.EventType, e.EventMode, e.tags?.join(', '), e.clubName, e.university, e.description);

export const clubText = (c: { name: string; type?: string | null; collegeName?: string | null; description?: string | null }) =>
  join(c.name, c.type, c.collegeName, c.description);

// ── Indexing (hourly cron) ───────────────────────────────────

/** Embeds new and changed events and clubs, and drops rows for removed ones. */
export async function indexForSearch(env: CFEnv): Promise<number> {
  if (!embeddingsConfigured(env)) return 0;
  const prisma = createPrismaClient(env.HYPERDRIVE.connectionString);
  try {
    const [events, clubs, stored] = await Promise.all([
      prisma.event.findMany({
        where: publishedWhere(),
        select: {
          id: true, EventName: true, tagline: true, EventType: true, EventMode: true,
          tags: true, clubName: true, university: true, description: true,
        },
      }),
      prisma.clubs.findMany({ select: { id: true, name: true, type: true, collegeName: true, description: true } }),
      prisma.$queryRaw<{ kind: string; refId: string; hash: string }[]>`SELECT "kind", "refId", "hash" FROM "SearchEmbedding"`,
    ]);
    const current = [
      ...events.map((e) => ({ kind: 'event', refId: e.id, text: eventText(e) })),
      ...clubs.map((c) => ({ kind: 'club', refId: c.id, text: clubText(c) })),
    ];
    const known = new Map(stored.map((row) => [`${row.kind}:${row.refId}`, row.hash]));
    const changed: { kind: string; refId: string; text: string; hash: string }[] = [];
    for (const item of current) {
      const hash = await sha256(item.text);
      if (known.get(`${item.kind}:${item.refId}`) !== hash) changed.push({ ...item, hash });
      known.delete(`${item.kind}:${item.refId}`);
    }
    if (changed.length) {
      const vectors = (await embed(env, changed.map((c) => c.text)))!;
      for (const [i, item] of changed.entries()) {
        await prisma.$executeRaw`
          INSERT INTO "SearchEmbedding" ("kind", "refId", "hash", "embedding", "updatedAt")
          VALUES (${item.kind}, ${item.refId}, ${item.hash}, ${toVector(vectors[i])}::vector, now())
          ON CONFLICT ("kind", "refId")
          DO UPDATE SET "hash" = EXCLUDED."hash", "embedding" = EXCLUDED."embedding", "updatedAt" = now()`;
      }
      logger.info('Search index updated', { embedded: changed.length });
    }
    for (const key of known.keys()) {
      const [kind, refId] = key.split(':');
      await prisma.$executeRaw`DELETE FROM "SearchEmbedding" WHERE "kind" = ${kind} AND "refId" = ${refId}`;
    }
    return changed.length;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

// ── Search ───────────────────────────────────────────────────

/** The search term's vector, cached so repeat searches cost nothing. */
async function queryVector(env: CFEnv, term: string): Promise<string | null> {
  if (!embeddingsConfigured(env)) return null;
  const key = `emb:q:${await sha256(term.toLowerCase())}`;
  const cached = await env.ALERTS_KV?.get(key).catch(() => null);
  if (cached) return cached;
  const vectors = await embed(env, [term], 3000);
  if (!vectors) return null;
  const vector = toVector(vectors[0]);
  await env.ALERTS_KV?.put(key, vector, { expirationTtl: QUERY_CACHE_SECONDS }).catch(() => undefined);
  return vector;
}

/**
 * Event ids related to a term: close spellings first, then close in meaning.
 * Never throws; search falls back to plain keyword results.
 */
export async function relatedEventIds(env: CFEnv, prisma: Db, term: string): Promise<string[]> {
  if (term.length < 3) return [];
  const ids: string[] = [];
  try {
    const typos = await prisma.$queryRaw<Ranked[]>`
      SELECT "id" FROM (
        SELECT "id", GREATEST(
          word_similarity(lower(${term}), lower("EventName")),
          word_similarity(lower(${term}), lower("clubName"))
        ) AS score FROM "event"
      ) s WHERE score >= ${MIN_TYPO_SIMILARITY} ORDER BY score DESC LIMIT ${MAX_RELATED}`;
    ids.push(...typos.map((r) => r.id));
  } catch (error: any) {
    logger.warn('Typo search failed', { error: String(error?.message ?? error) });
  }
  try {
    const vector = await queryVector(env, term);
    if (vector) {
      const near = await prisma.$queryRaw<Ranked[]>`
        SELECT "refId" AS "id" FROM "SearchEmbedding"
        WHERE "kind" = 'event' AND 1 - ("embedding" <=> ${vector}::vector) >= ${MIN_MEANING_SIMILARITY}
        ORDER BY "embedding" <=> ${vector}::vector LIMIT ${MAX_RELATED}`;
      ids.push(...near.map((r) => r.id));
    }
  } catch (error: any) {
    logger.warn('Meaning search failed', { error: String(error?.message ?? error) });
  }
  return [...new Set(ids)];
}

// ── Recommendations ──────────────────────────────────────────

/**
 * Ids of events or clubs, best match first, for one student. Based on what
 * they registered for and joined; a new student is matched on their course,
 * college and interests. Empty when there is nothing to go on.
 */
export async function recommendedIds(
  env: CFEnv, prisma: AppPrismaClient, userId: string, kind: 'event' | 'club',
): Promise<string[]> {
  const history = await prisma.$queryRaw<Ranked[]>`
    WITH mine AS (
      SELECT s."embedding" FROM "SearchEmbedding" s
        JOIN "userEvents" r ON s."kind" = 'event' AND s."refId" = r."eventId" WHERE r."userId" = ${userId}
      UNION ALL
      SELECT s."embedding" FROM "SearchEmbedding" s
        JOIN "UserClubMembership" m ON s."kind" = 'club' AND s."refId" = m."clubId" WHERE m."userId" = ${userId}
    ), taste AS (SELECT avg("embedding") AS v FROM mine)
    SELECT s."refId" AS "id" FROM "SearchEmbedding" s, taste
    WHERE s."kind" = ${kind} AND taste.v IS NOT NULL
    ORDER BY s."embedding" <=> taste.v LIMIT 100`;
  if (history.length) return history.map((r) => r.id);

  const user = await prisma.user.findUnique({
    where: { id: userId }, select: { course: true, collegeName: true, tags: true },
  });
  const college = user?.collegeName === 'not joined' ? '' : user?.collegeName;
  const profile = join(user?.tags?.join(', '), user?.course, college);
  if (!profile) return [];
  const vectors = await embed(env, [profile], 3000);
  if (!vectors) return [];
  const near = await prisma.$queryRaw<Ranked[]>`
    SELECT "refId" AS "id" FROM "SearchEmbedding" WHERE "kind" = ${kind}
    ORDER BY "embedding" <=> ${toVector(vectors[0])}::vector LIMIT 100`;
  return near.map((r) => r.id);
}

/** Puts rows in the order of `ids`; rows not listed keep their order at the end. */
export function inRankOrder<T extends { id: string }>(rows: T[], ids: string[]): T[] {
  const rank = new Map(ids.map((id, i) => [id, i]));
  return [...rows].sort((a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length));
}
