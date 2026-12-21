/**
 * Club-head invites for people without an account.
 *
 * A ClubHeadInvite reserves a head seat for an email. When that email signs in
 * verified, convertPendingHeadInvites (called from convertPendingCoreInvites, so
 * every verified sign-in path runs it) turns it into a ClubHead:
 *   - replacesUserId frees a placeholder head's seat first (never the founder's,
 *     unless the invite also takes over as founder);
 *   - makeFounder moves the club's founderEmail to the invitee.
 * If the club still has no free seat the invite stays pending.
 */
import type { Context } from 'hono';
import type { CFEnv, HonoEnv } from './types';
import type { FcmConfig } from './fcm';
import { createNotification } from './utils/notification';
import { MAX_CLUB_HEADS, ensureMembership } from './utils/clubAuth';
import { clubHeadAddedEmail } from './emails/clubTeam';
import { queueClubEmail, sendClubEmail } from './clubEmail';
import { logger } from './logger';

const lower = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const hasFounder = (email: string | null | undefined) => !!lower(email) && lower(email) !== 'none';

type Invite = { id: string; clubId: string; title: string; makeFounder: boolean; replacesUserId: string | null; invitedById: string };
type Outcome = { status: 'added'; clubName: string } | { status: 'skip' } | { status: 'full' };

const fcmCfg = (env: CFEnv): FcmConfig => ({
  projectId: env.FIREBASE_PROJECT_ID,
  clientEmail: env.FIREBASE_CLIENT_EMAIL,
  privateKey: env.FIREBASE_PRIVATE_KEY,
});

const appOrigin = (env: CFEnv) => (env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '');

async function applyInvite(prisma: any, inv: Invite, user: { id: string; email: string }): Promise<Outcome> {
  const email = lower(user.email);
  const club = await prisma.clubs.findUnique({
    where: { id: inv.clubId },
    select: { id: true, name: true, founderEmail: true, heads: { select: { id: true, userId: true, user: { select: { email: true } } } } },
  });
  if (!club) return { status: 'skip' };

  const founder = lower(club.founderEmail);
  const heads: { id: string; userId: string; user: { email: string } | null }[] = club.heads ?? [];
  const existing = heads.find((h) => h.userId === user.id);

  // Founder can move only if the invitee doesn't already found another club (founderEmail is unique).
  let takeFounder = inv.makeFounder && founder !== email;
  if (takeFounder) {
    const elsewhere = await prisma.clubs.findFirst({
      where: { founderEmail: { equals: user.email, mode: 'insensitive' }, NOT: { id: club.id } },
      select: { id: true },
    });
    if (elsewhere) takeFounder = false;
  }

  // The placeholder can go if the founder seat won't be left without its owner.
  const replaced = inv.replacesUserId && inv.replacesUserId !== user.id
    ? heads.find((h) => h.userId === inv.replacesUserId)
    : undefined;
  const replacedIsFounder = !!replaced && lower(replaced.user?.email) === founder;
  const dropReplaced = !!replaced && (!replacedIsFounder || takeFounder);

  // Seats after the change: remaining rows, plus the invitee's new row, plus a founder with no row.
  const rows = heads.filter((h) => !(dropReplaced && h.id === replaced!.id));
  const finalFounder = takeFounder ? email : founder;
  const founderRowless = hasFounder(finalFounder) && finalFounder !== email &&
    !rows.some((h) => lower(h.user?.email) === finalFounder);
  const seats = rows.length + (existing ? 0 : 1) + (founderRowless ? 1 : 0);
  if (seats > MAX_CLUB_HEADS) return { status: 'full' };

  if (dropReplaced) await prisma.clubHead.deleteMany({ where: { id: replaced!.id } });
  if (takeFounder) await prisma.clubs.update({ where: { id: club.id }, data: { founderEmail: user.email } });
  if (existing) await prisma.clubHead.update({ where: { id: existing.id }, data: { title: inv.title } });
  else await prisma.clubHead.create({ data: { clubId: club.id, userId: user.id, title: inv.title, addedById: inv.invitedById } });
  await ensureMembership(prisma, user.id, club.id);
  return { status: 'added', clubName: club.name };
}

/** Turns the user's live head invites into head seats. Never throws. Returns club ids. */
export async function convertPendingHeadInvites(
  prisma: any,
  env: CFEnv,
  user: { id: string; email: string; name?: string | null },
  context?: Context<HonoEnv>,
): Promise<string[]> {
  const joined: string[] = [];
  if (!prisma?.clubHeadInvite) return joined;
  try {
    const invites: Invite[] = await prisma.clubHeadInvite.findMany({
      where: { email: lower(user.email), status: 'PENDING', expiresAt: { gt: new Date() } },
      select: { id: true, clubId: true, title: true, makeFounder: true, replacesUserId: true, invitedById: true },
    });

    for (const inv of invites) {
      // Claim first so a second sign-in can't apply it twice.
      const claimed = await prisma.clubHeadInvite.updateMany({
        where: { id: inv.id, status: 'PENDING', expiresAt: { gt: new Date() } },
        data: { status: 'ACCEPTED' },
      });
      if (claimed.count !== 1) continue;

      let outcome: Outcome;
      try {
        outcome = await prisma.$transaction(async (tx: any) => {
          if (typeof tx.$queryRaw === 'function') {
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`club-team:${inv.clubId}`}::text, 0))`;
          }
          return applyInvite(tx, inv, user);
        });
      } catch (err: any) {
        outcome = { status: 'full' };
        logger.error('head invite apply failed', { error: err?.message, inviteId: inv.id });
      }
      if (outcome.status !== 'added') {
        if (outcome.status === 'full') {
          await prisma.clubHeadInvite.updateMany({ where: { id: inv.id, status: 'ACCEPTED' }, data: { status: 'PENDING' } });
          logger.warn('head invite not converted: club has no free head seat', { clubId: inv.clubId, inviteId: inv.id });
        }
        continue;
      }
      joined.push(inv.clubId);

      const url = `${appOrigin(env)}/clubs/${inv.clubId}`;
      await createNotification(prisma, fcmCfg(env), {
        userId: user.id,
        type: 'club_head_added',
        title: `You're now ${inv.title} of ${outcome.clubName}`,
        body: 'Your head invite was accepted automatically.',
        data: { clubId: inv.clubId, route: `/clubs/${inv.clubId}` },
        push: true,
      });
      const inviter = await prisma.user.findUnique({ where: { id: inv.invitedById }, select: { name: true } });
      const mail = clubHeadAddedEmail({
        clubName: outcome.clubName, title: inv.title, inviterName: inviter?.name || 'The ZynvoSocial team', url,
      });
      if (context) queueClubEmail(context, user.email, user.name || user.email, mail);
      else await sendClubEmail(env, user.email, user.name || user.email, mail);
    }
  } catch (err: any) {
    logger.error('convertPendingHeadInvites failed', { error: err?.message, userId: user.id });
  }
  return joined;
}
