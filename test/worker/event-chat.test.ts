import { expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import type { HonoEnv } from '../../src/worker/types';
import events from '../../src/worker/routes/events';

function fixture(enabled: boolean, attending: boolean) {
  const message = { id: 12, text: 'Meet at the gate', author: { name: 'Sam', id: 'u' } };
  const db = {
    event: { findUnique: vi.fn().mockResolvedValue({
      chatEnabled: enabled, createdById: 'host', clubId: 'c', attendees: attending ? [{ userId: 'u' }] : [], coHosts: [],
    }) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: 'guest@example.test' }) },
    clubs: { findUnique: vi.fn().mockResolvedValue({ founderEmail: 'host@example.test' }) },
    eventChatMessage: { create: vi.fn().mockResolvedValue(message), findMany: vi.fn().mockResolvedValue([message]) },
  };
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => { c.set('prisma', db as any); await next(); });
  app.route('/events', events);
  async function request(body?: unknown) {
    const env = { JWT_SECRET: 'test-secret' };
    const token = await sign({ id: 'u' }, env.JWT_SECRET);
    return app.request('/events/event/e/chat', {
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

it('accepts only text from a confirmed attendee and returns the conversation', async () => {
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
