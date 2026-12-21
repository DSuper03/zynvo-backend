import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { convertPendingHeadInvites } from '../../src/worker/headInvites';
import { convertPendingCoreInvites } from '../../src/worker/coreInvites';
import { createFakePrisma, type FakePrisma } from './fakePrisma';

const ENV = { FE_URL: 'https://app.test', ZEPTOMAIL_TOKEN: 'zt-test', MAIL_FROM: 'Zynvo <team@zynvo.test>' } as any;
const LATER = new Date(Date.now() + 7 * 86400_000);

let db: FakePrisma;
let sent: string[];

beforeEach(() => {
  db = createFakePrisma();
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    if (String(url).includes('zoho')) {
      sent.push(JSON.parse(init.body).subject);
      return new Response(JSON.stringify({ data: [{ code: 'EM_104' }] }), { status: 201 });
    }
    return new Response('{}', { status: 200 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const user = (email: string) => db.user.create({ data: { email, name: email.split('@')[0], collegeName: 'TMSL', isVerified: true } });

async function setup() {
  const admin = await user('admin@x.test');
  const placeholder = await user('debarghya@x.test');
  const joint = await user('satya@x.test');
  const club = await db.clubs.create({ data: { name: 'Opinionists', collegeName: 'TMSL', description: '', founderEmail: placeholder.email, collegeStudentsOnly: true } });
  await db.clubHead.create({ data: { clubId: club.id, userId: placeholder.id, title: 'Club Head' } });
  await db.clubHead.create({ data: { clubId: club.id, userId: joint.id, title: 'Joint Head' } });
  const invite = (email: string, title: string, extra: Record<string, unknown> = {}) =>
    db.clubHeadInvite.create({ data: { clubId: club.id, email, title, invitedById: admin.id, expiresAt: LATER, status: 'PENDING', ...extra } });
  return { admin, placeholder, joint, club, invite };
}

const headsOf = async (clubId: string) =>
  (await db.clubHead.findMany({ where: { clubId } })).map((h: any) => [db.user.rows.find((u) => u.id === h.userId)!.email, h.title]).sort();

describe('club head invites', () => {
  it('co-head first, then the new head takes over the placeholder founder seat', async () => {
    const { placeholder, club, invite } = await setup();
    await invite('asmita@x.test', 'Head', { makeFounder: true, replacesUserId: placeholder.id });
    await invite('mriganka@x.test', 'Co Head');

    const mriganka = await user('mriganka@x.test');
    expect(await convertPendingHeadInvites(db, ENV, mriganka)).toEqual([club.id]);
    expect(await headsOf(club.id)).toEqual([['debarghya@x.test', 'Club Head'], ['mriganka@x.test', 'Co Head'], ['satya@x.test', 'Joint Head']]);

    const asmita = await user('Asmita@x.test');
    expect(await convertPendingHeadInvites(db, ENV, asmita)).toEqual([club.id]);
    expect(await headsOf(club.id)).toEqual([['Asmita@x.test', 'Head'], ['mriganka@x.test', 'Co Head'], ['satya@x.test', 'Joint Head']]);
    expect((await db.clubs.findUnique({ where: { id: club.id } }))!.founderEmail).toBe('Asmita@x.test');
    expect(db.userClubMembership.rows.some((m: any) => m.userId === asmita.id && m.clubId === club.id)).toBe(true);
    expect(sent).toEqual(["You're now Co Head of Opinionists", "You're now Head of Opinionists"]);
  });

  it('keeps the invite pending when the club has no free seat', async () => {
    const { club, invite } = await setup();
    const third = await user('third@x.test');
    await db.clubHead.create({ data: { clubId: club.id, userId: third.id, title: 'Co Head' } });
    const inv = await invite('late@x.test', 'Member Head');

    expect(await convertPendingHeadInvites(db, ENV, await user('late@x.test'))).toEqual([]);
    expect((await db.clubHeadInvite.findUnique({ where: { id: inv.id } }))!.status).toBe('PENDING');
    expect(await db.clubHead.count({ where: { clubId: club.id } })).toBe(3);
    expect(sent).toEqual([]);
  });

  it('never removes the founder for an invite that does not take over as founder', async () => {
    const { placeholder, club, invite } = await setup();
    const third = await user('third@x.test');
    await db.clubHead.create({ data: { clubId: club.id, userId: third.id, title: 'Co Head' } });
    await invite('x@x.test', 'Head', { replacesUserId: placeholder.id });

    expect(await convertPendingHeadInvites(db, ENV, await user('x@x.test'))).toEqual([]);
    expect((await db.clubs.findUnique({ where: { id: club.id } }))!.founderEmail).toBe('debarghya@x.test');
  });

  it('applies once, and runs from the shared verified sign-in hook', async () => {
    const { club, invite } = await setup();
    await invite('new@x.test', 'Co Head');
    const u = await user('new@x.test');
    await convertPendingCoreInvites(db, ENV, u);
    expect(await convertPendingHeadInvites(db, ENV, u)).toEqual([]);
    expect(await db.clubHead.count({ where: { clubId: club.id, userId: u.id } })).toBe(1);
  });

  it('ignores expired invites', async () => {
    const { club, invite } = await setup();
    await invite('old@x.test', 'Co Head', { expiresAt: new Date(Date.now() - 1000) });
    expect(await convertPendingHeadInvites(db, ENV, await user('old@x.test'))).toEqual([]);
    expect(await db.clubHead.count({ where: { clubId: club.id } })).toBe(2);
  });
});
