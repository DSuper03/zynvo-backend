import { beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import type { HonoEnv } from '../../src/worker/types';
import events, { forgetLobbyAccess } from '../../src/worker/routes/events';

beforeEach(() => forgetLobbyAccess());

function fixture(enabled: boolean, attending: boolean, verdict: unknown = 'safe') {
  const message = { id: 12, text: 'Meet at the gate', author: { name: 'Sam', id: 'u', email: 'guest@example.test' } };
  const db = {
    event: { findUnique: vi.fn().mockResolvedValue({
      club: { founderEmail: 'host@example.test' }, chatEnabled: enabled, createdById: 'host', clubId: 'c', attendees: attending ? [{ userId: 'u' }] : [], coHosts: [],
    }) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: 'guest@example.test' }) },
    clubs: { findUnique: vi.fn().mockResolvedValue({ founderEmail: 'host@example.test' }) },
    eventChatMessage: { create: vi.fn().mockResolvedValue(message), findMany: vi.fn().mockResolvedValue([message]) },
  };
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', db as any); await next(); });
  app.route('/events', events);
  async function request(body?: unknown, query = '') {
    const env = { JWT_SECRET: 'test-secret', AI: { run: vi.fn().mockResolvedValue(verdict) } };
    const token = await sign({ id: 'u', exp: Math.floor(Date.now() / 1000) + 60 }, env.JWT_SECRET);
    return app.request('/events/event/e/chat' + query, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, env);
  }
  return { db, request };
}

it.each([[false, true], [true, false]])('denies access when enabled=%s and attending=%s', async (enabled, attending) => {
  const { request, db } = fixture(enabled, attending);
  expect((await request()).status).toBe(403);
  expect((await request({ text: 'Hi' })).status).toBe(403);
  expect(db.eventChatMessage.create).not.toHaveBeenCalled();
});

it('accepts only text from a registered attendee and returns the conversation', async () => {
  const { request, db } = fixture(true, true);
  expect((await request({ text: '  ' })).status).toBe(400);
  expect((await request({ text: 'Hi', attachment: 'photo' })).status).toBe(400);
  expect((await request({ text: ' Meet at the gate ' })).status).toBe(201);
  expect(db.eventChatMessage.create).toHaveBeenCalledWith(expect.objectContaining({
    data: { text: 'Meet at the gate', userId: 'u', eventId: 'e' },
  }));
  const response = await request();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ messages: [{ id: 12 }], before: null });
});

it.each([
  ['host@example.test', 'u', 'Club founder'],
  ['guest@example.test', 'host', 'Organiser'],
  ['guest@example.test', 'u', 'Attendee'],
])('labels senders by event role and omits their email', async (email, id, role) => {
  const { request, db } = fixture(true, true);
  db.eventChatMessage.findMany.mockResolvedValue([{ id: 1, author: { id, email, name: 'Sam' } }]);
  const result = await (await request()).json() as { messages: { author: unknown }[] };
  expect(result.messages[0].author).toEqual({ id, name: 'Sam', role });
});

it.each([
  ['safe', 'That fucking queue', 'That \u2588\u2588\u2588\u2588 queue'],
  ['unsafe\nS10', 'A flagged message', '\u2588\u2588\u2588\u2588'],
])('stores only the masked content and warns the sender', async (verdict, text, expected) => {
  const { request, db } = fixture(true, true, verdict);
  const response = await request({ text });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ warning: expect.any(String) });
  expect(db.eventChatMessage.create).toHaveBeenCalledWith(expect.objectContaining({
    data: { eventId: 'e', userId: 'u', text: expected },
  }));
});

it('keeps unchecked text out of history if moderation is unavailable', async () => {
  const { request, db } = fixture(true, true, null);
  expect((await request({ text: 'Hello' })).status).toBe(503);
  expect(db.eventChatMessage.create).not.toHaveBeenCalled();
});

it('returns only messages newer than ?after, oldest first', async () => {
  const { request, db } = fixture(true, true);
  db.eventChatMessage.findMany.mockResolvedValue([
    { id: 13, author: { id: 'u', email: 'guest@example.test', name: 'Sam' } },
    { id: 14, author: { id: 'u', email: 'guest@example.test', name: 'Sam' } },
  ]);
  const response = await request(undefined, '?after=12');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ messages: [{ id: 13 }, { id: 14 }], before: null });
  expect(db.eventChatMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { eventId: 'e', id: { gt: 12 } }, orderBy: { id: 'asc' }, take: 40,
  }));
  expect((await request(undefined, '?after=abc')).status).toBe(400);
});

it('checks Lobby access once for repeated polls', async () => {
  const { request, db } = fixture(true, true);
  for (let i = 0; i < 3; i++) expect((await request(undefined, '?after=1')).status).toBe(200);
  expect(db.event.findUnique).toHaveBeenCalledTimes(1);
  expect(db.eventChatMessage.findMany).toHaveBeenCalledTimes(3);
});

it('lets someone in right after they register (denials are not remembered)', async () => {
  const { request, db } = fixture(true, false);
  db.user.findUnique.mockResolvedValue({ email: 'nobody@example.test' });
  expect((await request()).status).toBe(403);
  db.event.findUnique.mockResolvedValue({
    club: { founderEmail: 'host@example.test' }, chatEnabled: true, createdById: 'host', clubId: 'c', attendees: [{ userId: 'u' }], coHosts: [],
  });
  expect((await request()).status).toBe(200);
});

it('closes the Lobby at once when the organiser turns chat off', async () => {
  const { request, db } = fixture(true, true);
  expect((await request()).status).toBe(200);
  forgetLobbyAccess('e');
  db.event.findUnique.mockResolvedValue({ chatEnabled: false });
  expect((await request()).status).toBe(403);
});
