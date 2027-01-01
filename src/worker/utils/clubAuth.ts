/**
 * Club team helpers: who heads a club and who may manage it.
 *
 * Heads are the founder (clubs.founderEmail, the owner) plus up to two more
 * people in ClubHead, three in total. Heads have every founder power except
 * transferring ownership. Core members (clubs.coremember1..3) can manage events
 * but not the club itself. Titles ("Joint Head", "Tech Head") never affect
 * permissions.
 */

export const MAX_CLUB_HEADS = 3;
export const DEFAULT_HEAD_TITLE = 'Club Head';

/** Select this on a club to use the helpers below without extra queries. */
export const clubTeamSelect = {
  founderEmail: true, coremember1: true, coremember2: true, coremember3: true,
  heads: { select: { userId: true, user: { select: { email: true } } } },
} as const;

type TeamClub = {
  founderEmail?: string | null;
  coremember1?: string | null;
  coremember2?: string | null;
  coremember3?: string | null;
  heads?: { userId: string; user?: { email?: string | null } | null }[] | null;
};

const realEmail = (value: unknown): string | null => {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return s && s !== 'none' ? s : null;
};

/** Lowercased emails of the founder and every head. */
export function headEmails(club: TeamClub | null | undefined): string[] {
  if (!club) return [];
  const emails = [realEmail(club.founderEmail), ...(club.heads ?? []).map((h) => realEmail(h.user?.email))];
  return [...new Set(emails.filter((e): e is string => !!e))];
}

/** Lowercased emails of heads and core members: everyone who manages the club's events. */
export function managerEmails(club: TeamClub | null | undefined): string[] {
  if (!club) return [];
  const core = [club.coremember1, club.coremember2, club.coremember3].map(realEmail);
  return [...new Set([...headEmails(club), ...core.filter((e): e is string => !!e)])];
}

export function isClubHead(club: TeamClub | null | undefined, userId: string | null | undefined, email: string | null | undefined): boolean {
  if (!club) return false;
  const mine = realEmail(email);
  if (mine && realEmail(club.founderEmail) === mine) return true;
  return !!userId && (club.heads ?? []).some((h) => h.userId === userId);
}

export function isClubManager(club: TeamClub | null | undefined, userId: string | null | undefined, email: string | null | undefined): boolean {
  if (isClubHead(club, userId, email)) return true;
  const mine = realEmail(email);
  return !!mine && !!club && [club.coremember1, club.coremember2, club.coremember3].some((e) => realEmail(e) === mine);
}

/** Prisma filter for clubs the user heads. */
export const headedByWhere = (userId: string, email: string) => ({
  OR: [
    { founderEmail: { equals: email, mode: 'insensitive' as const } },
    { heads: { some: { userId } } },
  ],
});

/** Prisma filter for clubs the user heads or is core in. */
export const managedByWhere = (userId: string, email: string) => ({
  OR: [
    ...headedByWhere(userId, email).OR,
    { coremember1: { equals: email, mode: 'insensitive' as const } },
    { coremember2: { equals: email, mode: 'insensitive' as const } },
    { coremember3: { equals: email, mode: 'insensitive' as const } },
  ],
});

/** Returns the club if the caller is one of its heads (founder included), else null. */
export const founderClub = async (prisma: any, userId: string, clubId: string | undefined) => {
  if (!clubId) return null;
  const [user, club] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    prisma.clubs.findUnique({ where: { id: clubId }, include: { heads: { select: { userId: true } } } }),
  ]);
  if (!user || !club) return null;
  return isClubHead(club, userId, user.email) ? club : null;
};

/** Returns the club only if the caller is its owner (founderEmail). Used for ownership transfer. */
export const ownedClub = async (prisma: any, userId: string, clubId: string | undefined) => {
  if (!clubId) return null;
  const [user, club] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    prisma.clubs.findUnique({ where: { id: clubId } }),
  ]);
  if (!user || !club) return null;
  const owner = realEmail(club.founderEmail);
  return owner && owner === realEmail(user.email) ? club : null;
};

/** Normalise a head title: collapse whitespace, strip control characters, 1-40 characters. */
export function cleanHeadTitle(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return DEFAULT_HEAD_TITLE;
  if (typeof value !== 'string') return null;
  const title = value.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  return title.length >= 1 && title.length <= 40 ? title : null;
}

export const ensureMembership = (prisma: any, userId: string, clubId: string) =>
  prisma.userClubMembership.upsert({
    where: { userId_clubId: { userId, clubId } },
    create: { userId, clubId },
    update: {},
  });
