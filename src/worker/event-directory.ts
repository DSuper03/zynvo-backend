import type { Prisma } from '@prisma/client';
import type { AppPrismaClient } from './db';

const KEY = 'public:event-directory:v1';
const LIMIT = 100;
const fields = {
  id: true, EventName: true, description: true, clubName: true, clubId: true,
  university: true, Venue: true, EventMode: true, startDate: true, endDate: true,
  applicationEndDate: true, applicationStatus: true, posterUrl: true,
} satisfies Prisma.eventSelect;
type Listing = { response: Prisma.eventGetPayload<{ select: typeof fields }>[]; totalPages: number };

export async function invalidateDirectory(kv?: KVNamespace | null) {
  try { await kv?.delete(KEY); } catch { /* The snapshot also expires independently. */ }
}

// Cache only a complete, anonymous snapshot. Never mix pages of different ages.
export async function directoryPage(prisma: AppPrismaClient, kv: KVNamespace | undefined,
  visible: Prisma.eventWhereInput, page: number): Promise<Listing> {
  const started = Date.now();
  if (page === 1 && kv) {
    try {
      const hit = await kv.get<Listing & { expires: number }>(KEY, 'json');
      if (hit && hit.expires > started && Array.isArray(hit.response) && hit.totalPages === 1) {
        return { response: hit.response, totalPages: 1 };
      }
    } catch { /* Read from Postgres if KV is unavailable. */ }
  }
  const where = { ...visible, coreTeamOnly: false };
  const rows = await prisma.event.findMany({
    where, select: fields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    skip: (page - 1) * LIMIT, take: LIMIT + 1,
  });
  const complete = page === 1 && rows.length <= LIMIT;
  const totalPages = complete ? Number(rows.length > 0) : Math.ceil(await prisma.event.count({ where }) / LIMIT);
  const listing = { response: rows.slice(0, LIMIT), totalPages };
  if (complete && totalPages && kv) {
    try {
      const body = JSON.stringify({ ...listing, expires: started + 60_000 });
      if (body.length <= 256_000) await kv.put(KEY, body, { expirationTtl: 60 });
    } catch { /* KV size or rate limits must not fail the request. */ }
  }
  return listing;
}
