import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type { HonoEnv } from '../../src/worker/types';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  disconnect: vi.fn(),
  info: vi.fn(),
}));

vi.mock('../../src/worker/db', () => ({ createPrismaClient: mocks.create }));
vi.mock('../../src/worker/logger', () => ({
  logger: { info: mocks.info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  requestLogs: { getStore: () => undefined },
  requestLogMatches: () => false,
}));

import { prismaMiddleware } from '../../src/worker/middleware/prisma';
import {
  newQueryCounts,
  recordQuery,
  runWithQueryCount,
  topQueries,
} from '../../src/worker/query-counter';

function context(path = '/api/v1/user/getUser', pendingWork: Promise<unknown>[] = []) {
  const waitUntil = vi.fn((task: Promise<unknown>) => task);
  const set = vi.fn();
  const c = {
    req: { path, method: 'GET', url: `https://api.test${path}` },
    env: { HYPERDRIVE: { connectionString: 'postgres://hyperdrive/test' } },
    set,
    executionCtx: { waitUntil, pendingWork },
  } as unknown as Context<HonoEnv>;
  return { c, waitUntil, set };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockReturnValue({ $disconnect: mocks.disconnect });
  mocks.disconnect.mockResolvedValue(undefined);
});

describe('query counting', () => {
  it('ignores statements made outside a counted run', () => {
    expect(() => recordQuery('User', 'findUnique')).not.toThrow();
    expect(() => recordQuery(undefined, '$queryRaw')).not.toThrow();
  });

  it('groups statements by model and operation, largest first', () => {
    const counts = newQueryCounts();
    runWithQueryCount(counts, () => {
      recordQuery('User', 'findUnique');
      recordQuery('User', 'findUnique');
      recordQuery('Post', 'findMany');
      recordQuery(undefined, '$queryRaw');
    });

    expect(counts.total).toBe(4);
    expect(topQueries(counts)).toEqual([
      'User.findUnique:2',
      'Post.findMany:1',
      '$queryRaw:1',
    ]);
    expect(topQueries(counts, 1)).toEqual(['User.findUnique:2']);
  });

  it('keeps concurrent runs isolated', async () => {
    const slow = newQueryCounts();
    const fast = newQueryCounts();

    await Promise.all([
      runWithQueryCount(slow, async () => {
        recordQuery('User', 'findUnique');
        await new Promise((resolve) => setTimeout(resolve, 5));
        recordQuery('Post', 'findMany');
      }),
      runWithQueryCount(fast, async () => {
        recordQuery('Event', 'count');
      }),
    ]);

    expect(slow.total).toBe(2);
    expect(fast.total).toBe(1);
    expect(topQueries(fast)).toEqual(['Event.count:1']);
  });
});

describe('prisma middleware query logging', () => {
  it('logs one line per route that touches the database', async () => {
    const { c, set } = context('/api/v1/events/123e4567-e89b-12d3-a456-426614174000/participants');

    await prismaMiddleware(c, async () => {
      const prisma = set.mock.calls[0][1];
      void prisma.user;
      recordQuery('User', 'findUnique');
      recordQuery('Event', 'findUnique');
    });

    expect(mocks.info).toHaveBeenCalledOnce();
    expect(mocks.info).toHaveBeenCalledWith('db.queries', {
      route: '/api/v1/events/:id/participants',
      method: 'GET',
      total: 2,
      top: ['User.findUnique:1', 'Event.findUnique:1'],
    });
    expect(mocks.disconnect).toHaveBeenCalledOnce();
  });

  it('stays quiet when a request runs no statements', async () => {
    const { c } = context();
    await prismaMiddleware(c, async () => {});
    expect(mocks.info).not.toHaveBeenCalled();
  });

  it('counts statements made by background work', async () => {
    const pendingWork: Promise<unknown>[] = [];
    const { c, waitUntil } = context('/api/v1/post/all', pendingWork);

    await prismaMiddleware(c, async () => {
      pendingWork.push(
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          recordQuery('Post', 'findMany');
        })(),
      );
    });

    // Must wait for the background statement before logging the total.
    expect(mocks.info).not.toHaveBeenCalled();
    await waitUntil.mock.calls[0][0];
    expect(mocks.info).toHaveBeenCalledWith(
      'db.queries',
      expect.objectContaining({ route: '/api/v1/post/all', total: 1, top: ['Post.findMany:1'] }),
    );
  });
});
