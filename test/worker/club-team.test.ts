import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import type { HonoEnv } from '../../src/worker/types';
import clubsRouter from '../../src/worker/routes/clubs';
import clubTeamRouter from '../../src/worker/routes/clubTeam';
import adminRouter from '../../src/worker/routes/admin';
import userRouter from '../../src/worker/routes/user';
import { createFakePrisma, type FakePrisma } from './fakePrisma';

const JWT_SECRET = 'test-secret';
const ENV = { JWT_SECRET, FE_URL: 'https://app.test', NODE_ENV: 'test', ZEPTOMAIL_TOKEN: 'zt-test', MAIL_FROM: 'noreply@zynvo.test', ADMIN_EMAILS: 'admin@zynvo.test' } as any;

let db: FakePrisma;
let app: Hono<HonoEnv>;
let sentMail: { to: string; subject: string }[];
let ip = 0;

beforeEach(() => {
  db = createFakePrisma();
  app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', db as any); await next(); });
  app.route('/api/v1/user', userRouter);
  app.route('/api/v1/clubs', clubTeamRouter);
  app.route('/api/v1/clubs', clubsRouter);
  app.route('/api/v2/admin', adminRouter);
  sentMail = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    if (String(url).includes('zoho')) {
      const body = JSON.parse(init.body);
      sentMail.push({ to: body.to[0].email_address.address, subject: body.subject });
      return new Response(JSON.stringify({ data: [{ code: 'EM_104' }] }), { status: 201 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function call(method: string, path: string, opts: { as?: { id: string }; body?: unknown } = {}) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any;
  const headers: Record<string, string> = { 'cf-connecting-ip': `10.1.${Math.floor(++ip / 250)}.${ip % 250}` };
  if (opts.as) headers.authorization = `Bearer ${await sign({ id: opts.as.id, exp: Math.floor(Date.now() / 1000) + 3600 }, JWT_SECRET)}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }, ENV, ctx);
  await Promise.all(pending);
  return res;
}

const user = (email: string, college = 'Techno Main Salt Lake') =>
  db.user.create({ data: { email, name: email.split('@')[0], collegeName: college, isVerified: true } });

async function club(name: string, founder: { id: string; email: string }, college = 'Techno Main Salt Lake') {
  const row = await db.clubs.create({ data: { name, collegeName: college, description: '', founderEmail: founder.email, collegeStudentsOnly: true, parentClubId: null } });
  await db.clubHead.create({ data: { clubId: row.id, userId: founder.id, title: 'Club Head' } });
  return row;
}

const addHead = (clubId: string, as: { id: string }, email: string, title?: string) =>
  call('POST', `/api/v1/clubs/${clubId}/heads`, { as, body: { email, title } });

describe('club heads', () => {
  it('only lists managed clubs and distinguishes editing from core access', async () => {
    const owner = await user('owner@tmsl.test');
    const other = await user('other@tmsl.test');
    const headClub = await club('Photography', owner);
    const coreClub = await club('Music', other);
    await db.clubs.update({where:{id:coreClub.id},data:{coremember1:owner.email}});
    await club('Unrelated', await user('third@tmsl.test'));
    const path = '/api/v1/clubs/managed/leadership';
    expect((await call('GET',path)).status).toBe(401);
    const response = await call('GET',path,{as:owner});
    expect(response.headers.get('cache-control')).toContain('no-store');
    const data=await response.json();
    expect(data.clubs).toHaveLength(2);
    expect(data.clubs).toContainEqual({id:headClub.id,name:headClub.name,canEdit:true});
    expect(data.clubs).toContainEqual({id:coreClub.id,name:coreClub.name,canEdit:false});
  });

  it('allows up to three heads with custom titles, and only heads can add', async () => {
    const founder = await user('pramit@tmsl.test');
    const a = await user('joint@tmsl.test');
    const b = await user('tech@tmsl.test');
    const c = await user('fourth@tmsl.test');
    const outsider = await user('outsider@tmsl.test');
    const eclectica = await club('Eclectica', founder);

    expect((await addHead(eclectica.id, outsider, a.email)).status).toBe(403);
    expect((await addHead(eclectica.id, founder, 'nobody@tmsl.test')).status).toBe(404);
    expect((await addHead(eclectica.id, founder, a.email, 'Joint Head')).status).toBe(201);
    // the new head can add the next one
    expect((await addHead(eclectica.id, a, b.email.toUpperCase(), '  Tech   Head ')).status).toBe(201);
    const full = await addHead(eclectica.id, founder, c.email);
    expect(full.status).toBe(409);
    expect((await full.json()).msg ?? (await full.text())).toBeTruthy();
    expect((await addHead(eclectica.id, founder, a.email)).status).toBe(409);

    const team = await (await call('GET', `/api/v1/clubs/${eclectica.id}/team`)).json();
    expect(team.heads.map((h: any) => [h.name, h.title, h.isFounder])).toEqual([
      ['pramit', 'Club Head', true], ['joint', 'Joint Head', false], ['tech', 'Tech Head', false],
    ]);
    expect(JSON.stringify(team)).not.toContain('@');
    expect(sentMail.map((m) => m.to).sort()).toEqual([a.email, b.email]);
    const alerts = await db.notification.findMany({where:{type:'club_head_added'}});
    expect(alerts.map((n:any)=>n.userId).sort()).toEqual([a.id,b.id].sort());
    const managed = await (await call('GET','/api/v1/clubs/managed/leadership',{as:founder})).json();
    expect(managed.clubs).toEqual([{id:eclectica.id,name:eclectica.name,canEdit:true}]);
    expect(JSON.stringify(managed)).not.toContain('@');
    expect(await db.userClubMembership.count({ where: { clubId: eclectica.id } })).toBe(2);
  });

  it('counts a founder with no head row as one of the three seats', async () => {
    const founder = await user('old@tmsl.test');
    const legacy = await db.clubs.create({ data: { name: 'Legacy', collegeName: 'Techno Main Salt Lake', description: '', founderEmail: founder.email, collegeStudentsOnly: false } });
    for (const e of ['h1@tmsl.test', 'h2@tmsl.test']) { await user(e); expect((await addHead(legacy.id, founder, e)).status).toBe(201); }
    await user('h3@tmsl.test');
    expect((await addHead(legacy.id, founder, 'h3@tmsl.test')).status).toBe(409);
  });

  it('rejects heads from another college for college-only clubs and bad titles', async () => {
    const founder = await user('f@tmsl.test');
    const other = await user('x@other.test', 'Jadavpur University');
    const q = await club('Qzone-Eclectica', founder);
    expect((await addHead(q.id, founder, other.email)).status).toBe(400);
    await user('ok@tmsl.test');
    expect((await addHead(q.id, founder, 'ok@tmsl.test', 'x'.repeat(41))).status).toBe(400);
  });

  it('gives added heads founder powers except ownership transfer', async () => {
    const founder = await user('f@tmsl.test');
    const head = await user('h@tmsl.test');
    const core = await user('core@tmsl.test');
    const target = await user('t@tmsl.test');
    const m = await club('Moksha-Eclectica', founder);
    await addHead(m.id, founder, head.email, 'Joint Head');

    expect((await call('PUT', `/api/v2/admin/updateClubLinks/${m.id}`, { as: head, body: { instagram: 'moksha' } })).status).toBe(200);
    expect((await call('POST', `/api/v2/admin/addCoreMembers/${m.id}`, { as: head, body: { coremember1: core.email } })).status).toBe(200);
    expect((await call('PUT', `/api/v2/admin/transferOwnership/${m.id}`, { as: head, body: { newOwnerEmail: target.email } })).status).toBe(403);
    // deleting the club stays with the founder
    expect((await call('POST', `/api/v1/clubs/${m.id}/delete`, { as: head, body: { confirmName: m.name } })).status).toBe(403);
    expect(await db.clubs.findUnique({ where: { id: m.id } })).not.toBeNull();
    // renaming the club is open to every head
    expect((await call('PUT', `/api/v1/clubs/${m.id}/name`, { as: head, body: { name: 'Moksha' } })).status).toBe(200);
    // core members still cannot add heads
    expect((await addHead(m.id, core, target.email)).status).toBe(403);

    const role = await (await call('GET', '/api/v1/user/isClubAdmin', { as: head })).json();
    expect(role).toMatchObject({ founder: 'true', role: 'head', clubId: m.id });
    expect(await (await call('GET', `/api/v1/user/isClubAdmin/${m.id}`, { as: head })).json()).toMatchObject({ founder: 'true', head: true, role: 'head' });
  });

  it('retitles, removes and steps down, but never removes the founder', async () => {
    const founder = await user('f@tmsl.test');
    const a = await user('a@tmsl.test');
    const b = await user('b@tmsl.test');
    const om = await club('Open Mic -Eclectica', founder);
    await addHead(om.id, founder, a.email);
    await addHead(om.id, founder, b.email);
    const rows = await db.clubHead.findMany({ where: { clubId: om.id } });
    const seat = (uid: string) => rows.find((r: any) => r.userId === uid)!.id;

    expect((await call('PATCH', `/api/v1/clubs/${om.id}/heads/${seat(a.id)}`, { as: b, body: { title: 'Proof Head' } })).status).toBe(200);
    expect((await db.clubHead.findUnique({ where: { id: seat(a.id) } }))!.title).toBe('Proof Head');
    expect((await call('DELETE', `/api/v1/clubs/${om.id}/heads/${seat(founder.id)}`, { as: a })).status).toBe(400);
    expect((await call('DELETE', `/api/v1/clubs/${om.id}/heads/${seat(b.id)}`, { as: b })).status).toBe(200); // step down
    sentMail = [];
    expect((await call('DELETE', `/api/v1/clubs/${om.id}/heads/${seat(a.id)}`, { as: founder })).status).toBe(200);
    expect(sentMail.map((m) => m.to)).toEqual([a.email]);
    expect(await db.clubHead.count({ where: { clubId: om.id } })).toBe(1);
  });

  it('moves the founder seat and its title on ownership transfer', async () => {
    const founder = await user('f@tmsl.test');
    const a = await user('a@tmsl.test');
    const b = await user('b@tmsl.test');
    const next = await user('next@tmsl.test');
    const op = await club('Opinionists-Eclectica', founder);
    await db.clubHead.updateMany({ where: { clubId: op.id, userId: founder.id }, data: { title: 'President' } });
    await addHead(op.id, founder, a.email);
    await addHead(op.id, founder, b.email);

    expect((await call('PUT', `/api/v2/admin/transferOwnership/${op.id}`, { as: founder, body: { newOwnerEmail: next.email } })).status).toBe(201);
    const heads = await db.clubHead.findMany({ where: { clubId: op.id } });
    expect(heads).toHaveLength(3);
    expect(heads.find((h: any) => h.userId === next.id)?.title).toBe('President');
    expect(heads.some((h: any) => h.userId === founder.id)).toBe(false);
    expect((await db.clubs.findUnique({ where: { id: op.id } }))!.founderEmail).toBe(next.email);

    // transferring to an existing head keeps their seat and frees the founder's
    expect((await call('PUT', `/api/v2/admin/transferOwnership/${op.id}`, { as: next, body: { newOwnerEmail: a.email } })).status).toBe(201);
    expect(await db.clubHead.count({ where: { clubId: op.id } })).toBe(2);
  });

  it('makes the founder the first head when a club is created', async () => {
    const founder = await user('new@tmsl.test');
    const res = await call('POST', '/api/v1/clubs/club', { as: founder, body: {
      name: 'Taste Buds', description: 'Food', FounderEmail: founder.email, facultyEmail: 'fac@tmsl.test', collegeStudentsOnly: true,
    } });
    expect(res.status).toBe(201);
    const { clubId } = await res.json();
    expect(await db.clubHead.findMany({ where: { clubId } })).toMatchObject([{ userId: founder.id, title: 'Club Head' }]);
  });
});

describe('parent and sub-clubs', () => {
  async function family() {
    const pf = await user('pramit@tmsl.test');
    const cf = await user('kaniska@tmsl.test');
    const parent = await club('Eclectica', pf);
    const child = await club('Qzone-Eclectica', cf);
    return { pf, cf, parent, child };
  }
  const request = (childId: string, as: { id: string }, parentClubId: string) =>
    call('POST', `/api/v1/clubs/${childId}/parent`, { as, body: { parentClubId } });

  it('links only after a head of the parent approves, and gives no rights across clubs', async () => {
    const { pf, cf, parent, child } = await family();
    const res = await request(child.id, cf, parent.id);
    expect(res.status).toBe(201);
    const { requestId, status } = await res.json();
    expect(status).toBe('PENDING');
    expect(sentMail.map((m) => m.to)).toEqual([pf.email]);
    expect(await db.notification.findMany({where:{type:'club_link_request'}})).toMatchObject([{userId:pf.id}]);
    expect((await db.clubs.findUnique({ where: { id: child.id } }))!.parentClubId).toBeNull();

    const pending = await (await call('GET', `/api/v1/clubs/${parent.id}/link-requests`, { as: pf })).json();
    expect(pending.incoming).toHaveLength(1);
    // the sub-club cannot approve its own request
    expect((await call('POST', `/api/v1/clubs/link-requests/${requestId}/approve`, { as: cf })).status).toBe(403);
    expect((await call('POST', `/api/v1/clubs/link-requests/${requestId}/approve`, { as: pf })).status).toBe(200);
    expect((await db.clubs.findUnique({ where: { id: child.id } }))!.parentClubId).toBe(parent.id);
    expect((await call('POST', `/api/v1/clubs/link-requests/${requestId}/approve`, { as: pf })).status).toBe(404);

    expect(await db.notification.findMany({where:{type:'club_link_decision'}})).toMatchObject([{userId:cf.id}]);
    const parentTeam = await (await call('GET', `/api/v1/clubs/${parent.id}/team`)).json();
    expect(parentTeam.subClubs.map((s: any) => s.name)).toEqual(['Qzone-Eclectica']);
    const childTeam = await (await call('GET', `/api/v1/clubs/${child.id}/team`)).json();
    expect(childTeam.parentClub).toMatchObject({ id: parent.id, name: 'Eclectica' });

    // display only: the parent's head cannot manage the sub-club
    const someone = await user('s@tmsl.test');
    expect((await addHead(child.id, pf, someone.email)).status).toBe(403);
    expect((await call('PUT', `/api/v2/admin/updateClubLinks/${child.id}`, { as: pf, body: { instagram: 'x' } })).status).toBe(403);
  });

  it('enforces same college, one level, and no self links', async () => {
    const { pf, cf, parent, child } = await family();
    expect((await request(child.id, cf, child.id)).status).toBe(400);
    const far = await club('IEEE JU', await user('ju@ju.test', 'Jadavpur University'), 'Jadavpur University');
    expect((await request(child.id, cf, far.id)).status).toBe(400);
    expect((await request(child.id, cf, 'missing')).status).toBe(404);

    await db.clubs.update({ where: { id: child.id }, data: { parentClubId: parent.id } });
    const grandchild = await club('Quiz Juniors', await user('g@tmsl.test'));
    const gHead = (await db.user.findFirst({ where: { email: 'g@tmsl.test' } }))!;
    expect((await request(grandchild.id, gHead, child.id)).status).toBe(400); // parent is a sub-club
    expect((await request(parent.id, pf, grandchild.id)).status).toBe(400);   // Eclectica has sub-clubs
  });

  it('lets a site admin or a head of both clubs link at once, and either side unlink', async () => {
    const { pf, cf, parent, child } = await family();
    const admin = await user('admin@zynvo.test');
    const res = await request(child.id, admin, parent.id);
    expect((await res.json()).status).toBe('APPROVED');
    expect((await db.clubs.findUnique({ where: { id: child.id } }))!.parentClubId).toBe(parent.id);

    const stranger = await user('nope@tmsl.test');
    expect((await call('DELETE', `/api/v1/clubs/${child.id}/parent`, { as: stranger })).status).toBe(403);
    expect((await call('DELETE', `/api/v1/clubs/${child.id}/parent`, { as: pf })).status).toBe(200);
    expect((await db.clubs.findUnique({ where: { id: child.id } }))!.parentClubId).toBeNull();

    // a head of both clubs links directly
    await db.clubHead.create({ data: { clubId: parent.id, userId: cf.id, title: 'Joint Head' } });
    expect((await (await request(child.id, cf, parent.id)).json()).status).toBe('APPROVED');
  });

  it('replaces an open request and lets the sub-club cancel or the parent reject', async () => {
    const { pf, cf, parent, child } = await family();
    const other = await club('Literary Circle', await user('lc@tmsl.test'));
    const first = (await (await request(child.id, cf, other.id)).json()).requestId;
    const second = (await (await request(child.id, cf, parent.id)).json()).requestId;
    expect((await db.clubLinkRequest.findUnique({ where: { id: first } }))!.status).toBe('CANCELLED');
    expect((await call('POST', `/api/v1/clubs/link-requests/${second}/reject`, { as: pf })).status).toBe(200);
    const third = (await (await request(child.id, cf, parent.id)).json()).requestId;
    expect((await call('POST', `/api/v1/clubs/link-requests/${third}/cancel`, { as: pf })).status).toBe(403);
    expect((await call('POST', `/api/v1/clubs/link-requests/${third}/cancel`, { as: cf })).status).toBe(200);
    expect((await db.clubs.findUnique({ where: { id: child.id } }))!.parentClubId).toBeNull();
  });
});
