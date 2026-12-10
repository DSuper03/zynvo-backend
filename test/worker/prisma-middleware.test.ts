import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type { HonoEnv } from '../../src/worker/types';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  disconnect: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../src/worker/db', () => ({ createPrismaClient: mocks.create }));
vi.mock('../../src/worker/logger', () => ({ logger: { warn: mocks.warn } }));

import { prismaMiddleware } from '../../src/worker/middleware/prisma';

const connectionString = 'postgres://hyperdrive/test';

function context(pendingWork: Promise<unknown>[] = []) {
  const waitUntil = vi.fn();
  const set = vi.fn();
  const c = {
    req: { path: '/api/v1/events/all' },
    env: { HYPERDRIVE: { connectionString } },
    set,
    executionCtx: { waitUntil, pendingWork },
    error: undefined,
  } as unknown as Context<HonoEnv>;
  return { c, waitUntil, set };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.create.mockReturnValue({ $disconnect: mocks.disconnect });
  mocks.disconnect.mockResolvedValue(undefined);
});

describe('prisma middleware', () => {
  it('creates a Hyperdrive client and disconnects before responding', async () => {
    const { c, set } = context();
    const next = vi.fn(async () => { void set.mock.calls[0][1].user; });

    await prismaMiddleware(c, next);

    expect(mocks.create).toHaveBeenCalledWith(connectionString);
    expect(set).toHaveBeenCalledWith('prisma', expect.any(Object));
    expect(next).toHaveBeenCalledOnce();
    expect(mocks.disconnect).toHaveBeenCalledOnce();
  });

  it('waits for background work before disconnecting', async () => {
    let finish!: () => void;
    const background = new Promise<void>((resolve) => { finish = resolve; });
    const { c, waitUntil } = context([background]);
    waitUntil.mockImplementation((task: Promise<unknown>) => task);

    await prismaMiddleware(c, vi.fn(async () => { void (c as any).set.mock.calls[0][1].user; }));
    expect(mocks.disconnect).not.toHaveBeenCalled();

    finish();
    await waitUntil.mock.calls[0][0];
    expect(mocks.disconnect).toHaveBeenCalledOnce();
  });

  it('never opens the database for health checks', async () => {
    const { c, set } = context();
    const next = vi.fn(async () => {});
    (c.req as any).path = '/health';

    await prismaMiddleware(c, next);

    expect(next).toHaveBeenCalledOnce();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('does not construct a client for a cached response or a rejected token', async () => {
    const { c } = context();
    await prismaMiddleware(c, async () => {});
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it('disconnects clients first used in background work', async () => {
    let start!: () => void;
    const ready = new Promise<void>((resolve) => { start = resolve; });
    const { c, set, waitUntil } = context();
    const background = ready.then(() => { void set.mock.calls[0][1].user; });
    (c.executionCtx as any).pendingWork.push(background);
    await prismaMiddleware(c, async () => {});
    expect(mocks.create).not.toHaveBeenCalled();
    start();
    await waitUntil.mock.calls[0][0];
    expect(mocks.disconnect).toHaveBeenCalledOnce();
  });

  it('preserves errors before the first database access', async () => {
    const { c } = context();
    await expect(prismaMiddleware(c, async () => { throw new Error('handler failed'); })).rejects.toThrow('handler failed');
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
