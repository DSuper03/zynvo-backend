import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { PGlite } from '@electric-sql/pglite';
import type { HonoEnv } from '../../src/worker/types';
import posts from '../../src/worker/routes/post';

const env = { JWT_SECRET: 'vote-test-secret', NODE_ENV: 'test' } as any;
function setup(transaction: any) {
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => {
    c.set('prisma', { user: { findUnique: async () => ({ email: 'viewer@example.test' }) }, $transaction: transaction } as any);
    await next();
  });
  app.route('/post', posts);
  return async (direction: string, user = 'alice') => {
    const token = await sign({ id: user, exp: Math.floor(Date.now() / 1000) + 300 }, env.JWT_SECRET);
    return app.request('/post/' + direction + '/p', {
      method: 'POST', headers: user ? { authorization: 'Bearer ' + token } : {},
    }, env);
  };
}

describe('vote toggles', () => {
  it('locks the same pair for either direction, keeps other votes and reports fresh counts', async () => {
    const db = new PGlite();
    const keys: string[] = [];
    const up = new Set<string>();
    const down = new Set<string>();
    const model = (votes: Set<string>) => ({
      deleteMany: ({ where }: any) => ({ count: Number(votes.delete(where.userId)) }),
      create: ({ data }: any) => votes.add(data.userId),
    });
    try {
      const vote = setup((run: any) => db.transaction(async tx => {
        let locked = false;
        const client = {
          async $queryRaw(parts: TemplateStringsArray, key: string) {
            await tx.query(parts.join('$1'), [key]);
            keys.push(key);
            locked = true;
          },
          get postUpvote() { expect(locked).toBe(true); return model(up); },
          get postDownvote() { expect(locked).toBe(true); return model(down); },
          createPost: { findUniqueOrThrow: () => ({ _count: { upvotes: up.size, downvotes: down.size } }) },
        };
        return run(client);
      }));
      const cast = async (direction: string, user?: string) => (await vote(direction, user)).json();
      expect(await cast('upvote')).toEqual({ msg: 'upvote added', userVote: 'upvote', upvoteCount: 1, downvoteCount: 0 });
      expect(await cast('downvote')).toMatchObject({ userVote: 'downvote', upvoteCount: 0, downvoteCount: 1 });
      expect(await cast('upvote', 'bob')).toMatchObject({ upvoteCount: 1, downvoteCount: 1 });
      expect(await cast('downvote')).toMatchObject({ msg: 'downvote removed', userVote: null, upvoteCount: 1, downvoteCount: 0 });
      expect(await cast('upvote', 'bob')).toMatchObject({ msg: 'upvote removed', userVote: null, upvoteCount: 0 });
      await cast('downvote');
      expect(await cast('upvote')).toMatchObject({ upvoteCount: 1, downvoteCount: 0 });
      expect(keys[0]).toBe(keys[1]);
      expect(keys[0]).not.toBe(keys[2]);
    } finally { await db.close(); }
  }, 30000);

  it.each([['P2003', 404], ['P2025', 404], ['P2034', 409], ['P2002', 409], ['P1001', 500]] as const)(
    'handles %s without replaying a toggle', async (code, status) => {
      const transaction = vi.fn().mockRejectedValue(Object.assign(new Error('db unavailable'), { code }));
      const vote = setup(transaction);
      expect((await vote('upvote', '')).status).toBe(401);
      const res = await vote('downvote');
      expect(res.status).toBe(status);
      expect(transaction).toHaveBeenCalledOnce();
      if (status === 500) expect(await res.json()).toMatchObject({ requestId: expect.any(String) });
    },
  );
});
