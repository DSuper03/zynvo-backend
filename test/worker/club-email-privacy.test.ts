import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import type { HonoEnv } from '../../src/worker/types';
import clubsRouter from '../../src/worker/routes/clubs';
import { createFakePrisma, type FakePrisma } from './fakePrisma';

const JWT_SECRET = 'test-secret';
const ENV = { JWT_SECRET, NODE_ENV: 'test', ADMIN_EMAILS: 'admin@zynvo.test' } as any;

let db: FakePrisma;
let app: Hono<HonoEnv>;

beforeEach(() => {
  db = createFakePrisma();
  app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', db as any); await next(); });
  app.route('/api/v1/clubs', clubsRouter);
});

async function get(path: string, as?: { id: string }) {
  const headers: Record<string, string> = {};
  if (as) headers.authorization = `Bearer ${await sign({ id: as.id, exp: Math.floor(Date.now() / 1000) + 3600 }, JWT_SECRET)}`;
  return app.request(path, { headers }, ENV);
}

const EMAIL = /@/;
const user = (email: string, extra: Record<string, unknown> = {}) =>
  db.user.create({ data: { email, name: email.split('@')[0], collegeName: 'TMSL', isVerified: true, ...extra } });

async function setup() {
  const founder = await user('founder@tmsl.test');
  const core = await user('core@tmsl.test');
  const head = await user('head@tmsl.test');
  const member = await user('member@tmsl.test');
  const stranger = await user('stranger@tmsl.test');
  const admin = await user('admin@zynvo.test');
  const club = await db.clubs.create({ data: {
    name: 'Eclectica', collegeName: 'TMSL', description: '', founderEmail: 'Founder@tmsl.test',
    facultyEmail: 'faculty@tmsl.test', coremember1: core.email, collegeStudentsOnly: true,
  } });
  await db.user.update({ where: { id: founder.id }, data: { clubId: club.id } });
  await db.userClubMembership.create({ data: { userId: member.id, clubId: club.id } });
  await db.userClubMembership.create({ data: { userId: core.id, clubId: club.id } });
  await db.clubHead.create({ data: { clubId: club.id, userId: founder.id, title: 'Club Head' } });
  await db.clubHead.create({ data: { clubId: club.id, userId: head.id, title: 'Joint Head' } });
  return { founder, core, head, member, stranger, admin, club };
}

describe('club email privacy', () => {
  it('list routes never return emails, but say who the founder is', async () => {
    const { founder, club } = await setup();
    for (const path of ['/api/v1/clubs/getAll', `/api/v1/clubs/getClubs/TMSL`, `/api/v1/clubs/getClub?id=${club.id}`, '/api/v1/clubs/getClub?collegeName=TMSL']) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      const text = await res.text();
      expect(text, path).not.toMatch(EMAIL);
      const body = JSON.parse(text);
      const row = body.resp?.[0] ?? body.clubs?.[0] ?? (Array.isArray(body.response) ? body.response[0] : body.response);
      expect(row.founderId, path).toBe(founder.id);
      expect(row.founderName, path).toBe('founder');
      expect(row.members.find((m: any) => m.id === founder.id).role).toBe('founder');
      expect(row.members.length).toBe(3);
    }
  });

  it('GET /:id hides emails from the public, members and other users', async () => {
    const { founder, member, stranger, club } = await setup();
    for (const as of [undefined, member, stranger]) {
      const res = await get(`/api/v1/clubs/${club.id}`, as);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toMatch(EMAIL);
      const { club: body } = JSON.parse(text);
      expect(body.founderId).toBe(founder.id);
      expect(body.founderEmail).toBeUndefined();
      expect(body.coremember1).toBeUndefined();
      expect(body.heads.map((h: any) => h.title)).toEqual(['Club Head', 'Joint Head']);
    }
    const signedIn = await get(`/api/v1/clubs/${club.id}`, member);
    expect(signedIn.headers.get('cache-control')).toBe('private, no-store');
  });

  it("GET /:id gives the club's heads, core members and site admins the emails", async () => {
    const { founder, head, core, admin, club } = await setup();
    for (const as of [founder, head, core, admin]) {
      const { club: body } = await (await get(`/api/v1/clubs/${club.id}`, as)).json() as any;
      expect(body.founderEmail).toBe('Founder@tmsl.test');
      expect(body.coremember1).toBe(core.email);
      expect(body.facultyEmail).toBe('faculty@tmsl.test');
      expect(body.founderId).toBe(founder.id);
      expect(body.members.some((m: any) => m.email === 'member@tmsl.test')).toBe(true);
      expect(body.members.find((m: any) => m.id === founder.id).role).toBe('founder');
    }
  });
});

describe('unpublished club events', () => {
  const DAY = 86_400_000;
  const event = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, EventName: id, Venue: 'Hall', posterUrl: null, announcements: [], applicationStatus: 'open', publishAt: null, ...extra });

  async function setupEvents() {
    const people = await setup();
    const events = [
      event('live'),
      event('released', { publishAt: new Date(Date.now() - DAY) }),
      event('cancelled', { applicationStatus: 'cancelled' }),
      event('scheduled', { publishAt: new Date(Date.now() + DAY) }),
      event('draft', { applicationStatus: 'draft' }),
    ];
    const findUnique = db.clubs.findUnique.bind(db.clubs);
    db.clubs.findUnique = (async (args: any) => {
      const club = await findUnique(args);
      return club && args.select?.events ? { ...club, events } : club;
    }) as any;
    return people;
  }
  const listed = async (clubId: string, as?: { id: string }) => {
    const res = await get(`/api/v1/clubs/${clubId}`, as);
    expect(res.status).toBe(200);
    return (await res.json() as any).club.events;
  };

  it('hides scheduled and draft events from the public, members and other users', async () => {
    const { member, stranger, club } = await setupEvents();
    for (const as of [undefined, member, stranger]) {
      expect((await listed(club.id, as)).map((e: any) => e.id)).toEqual(['live', 'released', 'cancelled']);
    }
  });

  it('still shows every event to heads, core members and site admins', async () => {
    const { founder, head, core, admin, club } = await setupEvents();
    for (const as of [founder, head, core, admin]) {
      expect((await listed(club.id, as)).map((e: any) => e.id)).toEqual(['live', 'released', 'cancelled', 'scheduled', 'draft']);
    }
  });

  it('keeps the event fields the same as before', async () => {
    const { club } = await setupEvents();
    expect(Object.keys((await listed(club.id))[0]).sort()).toEqual(['EventName', 'Venue', 'announcements', 'id', 'posterUrl']);
  });
});
