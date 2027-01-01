import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { createFakePrisma } from './fakePrisma';
import collegeIdRouter, { DAILY_CHECKS } from '../../src/worker/routes/collegeId';
import userRouter from '../../src/worker/routes/user';
import { inspectImage, judgeIdCard, sameName, type IdCard } from '../../src/worker/lib/collegeId';

const png = (width = 800, height = 500, size = 100) => {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
};
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x01, 0xf4, 0x03, 0x20, 3, 0, 0, 0]);

const card: IdCard = { isStudentId: true, collegeName: 'Techno Main Salt Lake, Kolkata', studentName: 'ASHA ROY', validUntil: '2030-06-30' };
let prisma: any;
let token: string;
let answer: () => unknown;
const aiRun = vi.fn(async () => answer());
const env = { JWT_SECRET: 's', AI: { run: aiRun }, COLLEGE_ID_CHECK: 'true' };

const reply = (c: Partial<IdCard> = {}) => () =>
  ({ choices: [{ message: { content: JSON.stringify({ ...card, ...c }) } }] });

const app = new Hono<any>()
  .use('*', async (c, next) => { c.set('prisma', prisma); await next(); })
  .route('/', collegeIdRouter)
  .route('/', userRouter);

// A fresh address per request keeps the per-minute limiter out of these tests.
let ip = 0;
const upload = (image: Uint8Array = png(), collegeName = 'Techno Main Salt Lake') => {
  const form = new FormData();
  form.set('collegeName', collegeName);
  form.set('image', new Blob([image]), 'id.png');
  return app.request('/verifyCollegeId', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': String(++ip) }, body: form }, env);
};
const setCollege = (collegeName: string) =>
  app.request('/updateCollegeName', {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ collegeName }),
  }, env);
const me = () => prisma.user.findUnique({ where: { id: 'u1' } });

beforeEach(async () => {
  prisma = createFakePrisma();
  await prisma.user.create({ data: { isVerified: true, id: 'u1', email: 'a@x.in', name: 'Asha Roy', collegeName: 'Old College' } });
  token = await sign({ id: 'u1', exp: Math.floor(Date.now() / 1000) + 60 }, 's');
  answer = reply();
  aiRun.mockClear();
});

describe('image checks', () => {
  it('reads type and size from the bytes', () => {
    expect(inspectImage(png(800, 500))).toEqual({ type: 'image/png', width: 800, height: 500 });
    expect(inspectImage(jpeg)).toEqual({ type: 'image/jpeg', width: 800, height: 500 });
    expect(inspectImage(new TextEncoder().encode('<svg xmlns="..."></svg>'))).toBeNull();
  });

  it('refuses large, oversized or non-image uploads without calling the AI', async () => {
    expect((await upload(png(800, 500, 3 * 1024 * 1024))).status).toBe(413);
    expect((await upload(png(9000, 500))).status).toBe(413);
    expect((await upload(new TextEncoder().encode('not an image, just some text here'))).status).toBe(415);
    expect(aiRun).not.toHaveBeenCalled();
    expect(prisma.collegeIdCheck.rows).toHaveLength(0);
  });
});

describe('judging a card', () => {
  const wanted = { collegeName: 'Techno Main Salt Lake', studentName: 'Asha Roy' };
  it('accepts a matching student card and names why others fail', () => {
    expect(judgeIdCard(card, wanted)).toBeNull();
    expect(judgeIdCard({ ...card, collegeName: 'Techno Main Salt Lake (Formerly Techno India)' }, wanted)).toBeNull();
    expect(judgeIdCard({ ...card, isStudentId: false }, wanted)).toBe('not_id_card');
    expect(judgeIdCard({ ...card, collegeName: 'Heritage Institute of Technology' }, wanted)).toBe('college_mismatch');
    expect(judgeIdCard({ ...card, studentName: 'Ravi Kumar' }, wanted)).toBe('name_mismatch');
    expect(judgeIdCard({ ...card, validUntil: '2020-01-01' }, wanted)).toBe('expired');
    expect(judgeIdCard({ ...card, studentName: null }, wanted)).toBe('unreadable');
    expect(judgeIdCard(null, wanted)).toBe('unreadable');
  });

  it('allows middle names and initials but not a different surname', () => {
    expect(sameName('Asha Roy', 'ASHA K. ROY')).toBe(true);
    expect(sameName('Asha Devi Roy', 'Asha Roy')).toBe(true);
    expect(sameName('Asha Sen', 'Asha Roy')).toBe(false);
    expect(sameName('', 'Asha Roy')).toBe(false);
  });
});

describe('POST /verifyCollegeId', () => {
  it('changes the college when the card matches, keeping no card data', async () => {
    const res = await upload();
    expect(res.status).toBe(200);
    expect((await me()).collegeName).toBe('Techno Main Salt Lake');
    expect(Object.keys(prisma.collegeIdCheck.rows[0]).sort()).toEqual(['collegeName', 'createdAt', 'id', 'status', 'userId']);
  });

  it('leaves the college alone when the card does not match', async () => {
    answer = reply({ studentName: 'Someone Else' });
    const res = await upload();
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'name_mismatch', triesLeft: DAILY_CHECKS - 1 });
    expect((await me()).collegeName).toBe('Old College');
  });

  it('stops after the daily tries', async () => {
    answer = reply({ isStudentId: false });
    for (let i = 0; i < DAILY_CHECKS; i++) expect((await upload()).status).toBe(422);
    expect((await upload()).status).toBe(429);
    expect(aiRun).toHaveBeenCalledTimes(DAILY_CHECKS);
  });

  it('allows one check at a time', async () => {
    await prisma.collegeIdCheck.create({ data: { userId: 'u1', collegeName: 'X College', status: 'pending' } });
    expect((await upload()).status).toBe(429);
    expect(aiRun).not.toHaveBeenCalled();
  });

  it('does not use up a try when the AI service fails', async () => {
    answer = () => { throw new Error('model is down'); };
    for (let i = 0; i < DAILY_CHECKS + 1; i++) expect((await upload()).status).toBe(503);
    answer = reply();
    expect((await upload()).status).toBe(200);
  });
});

describe('college lock', () => {
  it('keeps the first choice free', async () => {
    await prisma.user.update({ where: { id: 'u1' }, data: { collegeName: 'not joined' } });
    expect((await setCollege('Heritage Institute of Technology')).status).toBe(200);
  });

  it('needs an ID card to change to another college, including clearing it', async () => {
    for (const next of ['Heritage Institute of Technology', 'not joined']) {
      const res = await setCollege(next);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'COLLEGE_ID_REQUIRED' });
    }
    expect((await setCollege('old college.')).status).toBe(200);
  });

  it('is off until COLLEGE_ID_CHECK is true', async () => {
    const res = await app.request('/updateCollegeName', {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collegeName: 'Another College' }),
    }, { ...env, COLLEGE_ID_CHECK: undefined });
    expect(res.status).toBe(200);
  });
});
