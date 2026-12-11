import { Prisma } from '@prisma/client';

const codePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function recordEventReferral(
  tx: Prisma.TransactionClient,
  eventId: string,
  userId: string,
  input: unknown,
) {
  if (!Array.isArray(input)) return;
  const codes = input.slice(0, 5).filter(
    (value): value is string => typeof value === 'string' && codePattern.test(value),
  );
  if (!codes.length) return;

  const links = await tx.eventReferralLink.findMany({
    where: { eventId, code: { in: codes }, referrerId: { not: userId }, campaign: { enabled: true } },
    select: { code: true, referrerId: true },
  });
  const byCode = new Map(links.map(({ code, referrerId }) => [code, referrerId]));
  const referrerId = codes.map(code => byCode.get(code)).find(Boolean);
  if (referrerId) await tx.eventReferralAttribution.create({ data: { eventId, userId, referrerId } });
}

type Counts = { submitted: number; pending: number; approved: number; checkedIn: number };
type Leader = Counts & { referrerId: string; name: string | null; avatarUrl: string | null };
export const emptyReferralCounts: Counts = { submitted: 0, pending: 0, approved: 0, checkedIn: 0 };

const totals = Prisma.sql`
  COUNT(*)::int AS submitted,
  (COUNT(*) FILTER (WHERE r."approvalStatus" IN ('pending', 'waitlisted')
    OR (r."approvalStatus" = 'approved' AND r."paymentStatus" = 'PENDING')))::int AS pending,
  (COUNT(*) FILTER (WHERE r."approvalStatus" = 'approved' AND r."paymentStatus" = 'CONFIRMED'))::int AS approved,
  (COUNT(*) FILTER (WHERE r."approvalStatus" = 'approved' AND r."paymentStatus" = 'CONFIRMED'
    AND r."checkedInAt" IS NOT NULL))::int AS "checkedIn"
`;

export async function referralCounts(db: Prisma.TransactionClient, eventId: string, referrerId?: string) {
  const filter = referrerId === undefined ? Prisma.empty : Prisma.sql`AND a."referrerId" = ${referrerId}`;
  const [counts] = await db.$queryRaw<Counts[]>`
    SELECT ${totals}
    FROM "EventReferralAttribution" a
    JOIN "userEvents" r USING ("eventId", "userId")
    WHERE a."eventId" = ${eventId} ${filter}
  `;
  return counts ?? emptyReferralCounts;
}

export function referralLeaderboard(db: Prisma.TransactionClient, eventId: string) {
  return db.$queryRaw<Leader[]>`
    SELECT a."referrerId", u."name", u."profileAvatar" AS "avatarUrl", ${totals}
    FROM "EventReferralAttribution" a
    JOIN "userEvents" r USING ("eventId", "userId")
    JOIN "User" u ON u."id" = a."referrerId"
    WHERE a."eventId" = ${eventId}
    GROUP BY a."referrerId", u."name", u."profileAvatar"
    ORDER BY approved DESC, "checkedIn" DESC, submitted DESC, a."referrerId"
    LIMIT 25
  `;
}

/** The public list includes only confirmed referrals and public profile fields. */
export async function publicReferralLeaderboard(db: Prisma.TransactionClient, eventId: string) {
  const rows = await referralLeaderboard(db, eventId);
  return rows.filter(row => row.approved > 0).map(({ name, avatarUrl, approved }) => ({
    name, avatarUrl, confirmed: approved,
  }));
}
