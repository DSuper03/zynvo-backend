import { expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { HonoEnv } from '../../src/worker/types';
import posts from '../../src/worker/routes/post';

function setup() {
  const findMany = vi.fn(async (_args: any) => [{ id: 'p' }]);
  const count = vi.fn(async () => 31);
  const app = new Hono<HonoEnv>();
  app.use('*', async (c, next) => {
    c.set('prisma', { createPost: { findMany, count } } as any);
    await next();
  });
  app.route('/post', posts);
  return { findMany, count, read: (query: string) => app.request('/post/all?' + query, {}, {} as any) };
}

it('only opts Discover into visible comment counts while preserving votes and pagination', async () => {
  const { read, findMany } = setup();
  expect((await read('page=1')).status).toBe(200);
  expect(findMany.mock.calls[0][0].select).not.toHaveProperty('_count');
  expect(await (await read('view=discover&page=2')).json()).toMatchObject({ totalPages: 2 });
  expect(findMany.mock.calls[1][0]).toMatchObject({
    skip: 30, take: 30, select: { upvotes: true, downvotes: true,
      _count: { select: { comments: { where: { isDeleted: false } } } } },
  });
});

it('uses one list call and no voter lists or page count for homepage previews', async () => {
  const { read, findMany, count } = setup();
  expect((await read('view=preview&limit=6')).status).toBe(200);
  expect(count).not.toHaveBeenCalled();
  const args = findMany.mock.calls[0][0];
  expect(args.take).toBe(6);
  expect(args.select._count.select.upvotes).toBe(true);
  expect(args.select).not.toHaveProperty('upvotes');
  expect(args.select).not.toHaveProperty('downvotes');
});
