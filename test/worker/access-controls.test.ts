import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import type { HonoEnv } from '../../src/worker/types';
import auth from '../../src/worker/routes/auth';
import events from '../../src/worker/routes/events';
import { authMiddleware, optionalUserId, specificClubHeadAuthMiddleware } from '../../src/worker/middleware/auth';
import { createFakePrisma } from './fakePrisma';

const secret = 'test-only-signing-key-for-fixtures';
const expires = () => Math.floor(Date.now() / 1000) + 300;
const token = (id: string, sv?: number) => sign({ id, sv, exp: expires() }, secret);
const headers = (jwt: string) => ({ authorization: 'Bearer ' + jwt, 'content-type': 'application/json' });

async function fixture() {
  const db = createFakePrisma();
  const env = { JWT_SECRET: secret, RL_20: { limit: vi.fn().mockResolvedValue({ success: true }) } };
  await db.user.create({ data: { id: 'host', email: 'host@example.test', isVerified: true } });
  await db.user.create({ data: { id: 'guest', email: 'guest@example.test', isVerified: true } });
  await db.clubs.create({ data: { id: 'club', founderEmail: 'host@example.test' } });
  await db.clubs.create({ data: { id: 'other', founderEmail: 'guest@example.test' } });
  await db.event.create({ data: { id: 'event', createdById: 'host', clubId: 'club', applicationStatus: 'open' } });
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', db as any); await next(); });
  app.route('/auth', auth);
  app.route('/events', events);
  app.get('/personalized', async (c) => c.json({ id: await optionalUserId(c) }));
  app.put('/clubs/:clubId', authMiddleware, specificClubHeadAuthMiddleware, (c) => c.json({ club: c.get('clubId') }));
  const request = (path: string, jwt: string, body?: unknown, method = 'POST') =>
    app.request(path, { method, headers: headers(jwt), body: JSON.stringify(body) }, env);
  return { db, env, request };
}

describe('account sessions', () => {
  it('backfills existing accounts and sets the same default on new accounts', async () => {
    const db = new PGlite();
    try {
      await db.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY); INSERT INTO "User" VALUES ('existing');`);
      await db.exec(readFileSync('prisma/migrations/20270101000000_session_version/migration.sql', 'utf8'));
      await db.exec(`INSERT INTO "User" (id) VALUES ('new')`);
      expect((await db.query('SELECT "sessionVersion" FROM "User"')).rows).toEqual([{ sessionVersion: 0 }, { sessionVersion: 0 }]);
    } finally { await db.close(); }
  }, 30000);

  it('checks verified account state, expiry and session version for private and optional reads', async () => {
    const { db, request } = await fixture();
    await db.user.update({ where: { id: 'guest' }, data: { isVerified: false } });
    await db.user.update({ where: { id: 'host' }, data: { sessionVersion: 1 } });
    for (const jwt of [
      await token('guest'), await token('absent'), await token('host'),
      await sign({ id: 'host', sv: 1 }, secret),
      await sign({ id: 'host', sv: 1, exp: 1 }, secret),
    ]) {
      expect((await request('/auth/upload-access', jwt)).status).toBe(401);
      expect(await (await request('/personalized', jwt, undefined, 'GET')).json()).toEqual({ id: null });
    }
    const res = await request('/auth/upload-access', await token('host', 1));
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toContain('no-store');
  });

  it('revokes previous tokens after password changes and after sign-out everywhere', async () => {
    const { db, request } = await fixture();
    const session = await token('host');
    await db.user.update({ where: { id: 'host' }, data: { password: bcrypt.hashSync('first-password', 4) } });
    const password = 'second-password';
    const changed = await request('/auth/reset-password', session, { oldPassword: 'first-password', newPassword: password }, 'PUT');
    expect(changed.status).toBe(200);
    expect((await request('/auth/upload-access', session)).status).toBe(401);
    const login = await request('/auth/password-login', '', { email: 'host@example.test', password });
    const jwt = (await login.json()).token;
    expect((await request('/auth/upload-access', jwt)).status).toBe(204);
    expect((await request('/auth/logout-all', jwt)).status).toBe(204);
    expect((await request('/auth/upload-access', jwt)).status).toBe(401);
  });

  it('requires Clerk session proof and consumes each email verification once', async () => {
    const { db, request } = await fixture();
    expect((await request('/auth/clerkLogin', '', { email: 'guest@example.test', clerkId: 'fixture' })).status).toBe(401);
    await db.user.update({ where: { id: 'guest' }, data: {
      isVerified: false, vToken: 'test-link', expiryToken: Math.floor(Date.now() / 1000), ValidFor: 60000,
    } });
    const verify = () => request('/auth/verify?vToken=test-link', '');
    const responses = await Promise.all([verify(), verify()]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
  });

  it('consumes one reset and revokes the previous session', async () => {
    const { db, request } = await fixture();
    const oldSession = await token('guest');
    const reset = { email: 'guest@example.test', token: 'fixture-reset', password: 'new-password' };
    await db.user.update({ where: { id: 'guest' }, data: {
      resetTokenHash: createHash('sha256').update(reset.token).digest('hex'),
      resetTokenExpiry: new Date(Date.now() + 60_000),
    } });
    const confirm = () => request('/auth/reset-password/confirm', '', reset);
    expect((await Promise.all([confirm(), confirm()])).map(r => r.status).sort()).toEqual([200, 400]);
    expect((await request('/auth/upload-access', oldSession)).status).toBe(401);
  });

  it('shares one quota across login aliases', async () => {
    const { request, env } = await fixture();
    const limit = vi.fn().mockResolvedValue({ success: false });
    Object.assign(env, { RL_30: { limit } });
    for (const path of ['login', 'password-login', 'clerkLogin', 'syncWithClerk']) {
      expect((await request('/auth/' + path, '', {})).status).toBe(429);
    }
    expect(new Set(limit.mock.calls.map(([input]) => input.key)).size).toBe(1);
  });

  it('applies upload quotas to the signed-in user and reports when to retry', async () => {
    const { request, env } = await fixture();
    env.RL_20.limit.mockResolvedValue({ success: false });
    const result = await request('/auth/upload-access', await token('host'));
    expect(env.RL_20.limit).toHaveBeenCalledWith({ key: 'uploads:user:host' });
    expect(result.status).toBe(429);
    expect(result.headers.get('retry-after')).toBe('60');
  });
});

describe('organizer access and admission', () => {
  it('uses the route club for authorization and restricts the roster to organizers', async () => {
    const { request } = await fixture();
    const host = await token('host');
    expect((await request('/clubs/club', host, {}, 'PUT')).status).toBe(200);
    expect((await request('/clubs/other', host, { eventId: 'event' }, 'PUT')).status).toBe(403);
    expect((await request('/events/event/check-in/roster', await token('guest'), undefined, 'GET')).status).toBe(403);
  });

  it('records one admission across simultaneous online and offline scans', async () => {
    const { db, request } = await fixture();
    const jwt = await token('host');
    const reg = {
      userId: 'guest', eventId: 'event', uniquePassId: 'pass', checkedInAt: null,
      event: { applicationStatus: 'open' }, approvalStatus: 'approved', paymentStatus: 'CONFIRMED',
    };
    // Both requests read the same pre-admission state before either write.
    const read = vi.spyOn(db.userEvents, 'findFirst')
      .mockResolvedValueOnce({ ...reg }).mockResolvedValueOnce({ ...reg });
    const write = vi.spyOn(db.userEvents, 'updateMany');
    await db.userEvents.create({ data: reg });
    const [live, offline] = await Promise.all([
      request('/events/event/check-in', jwt, { passId: 'pass' }),
      request('/events/event/check-in/batch', jwt, { items: [{ passId: 'pass' }] }),
    ]);
    const a = await live.json(), b = (await offline.json()).results[0];
    expect([a.status, b.status].sort()).toEqual(['already', 'checked_in']);
    expect(a.checkedInAt).toEqual(b.checkedInAt);
    expect(read).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenCalledTimes(2);
    expect(db.userEvents.rows[0].checkedInById).toBe('host');
  });

  it('keeps admissions unchanged when eligibility changes during a scan', async () => {
    const { db, request } = await fixture();
    const reg = {
      userId: 'guest', eventId: 'event', uniquePassId: 'pass', checkedInAt: null,
      event: { applicationStatus: 'open' }, approvalStatus: 'approved', paymentStatus: 'CONFIRMED',
    };
    vi.spyOn(db.userEvents, 'findFirst').mockResolvedValueOnce(reg);
    await db.userEvents.create({ data: { ...reg, approvalStatus: 'rejected' } });
    const result = await request('/events/event/check-in', await token('host'), { passId: 'pass' });
    expect(result.status).toBe(409);
    expect(db.userEvents.rows[0].checkedInAt).toBeNull();
  });
});
