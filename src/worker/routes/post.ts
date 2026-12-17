import { Hono } from 'hono';
import { z } from 'zod';
import type { HonoEnv } from '../types';
import { authMiddleware, optionalUserId, isAdminEmail } from '../middleware/auth';
import { generateRequestId, jsonError } from '../utils/response';
import { logger } from '../logger';
import { createNotification, sendToMany, notifyFollowersOfNewPost } from '../utils/notification';
import type { FcmConfig } from '../fcm';
import { moderateInBackground } from '../moderation';

const router = new Hono<HonoEnv>();

const postSchema = z.object({ title: z.string().min(1), description: z.string().min(1) });

const postSelectBase = {
  id: true, title: true, description: true, collegeId: true, collegeName: true,
  clubName: true, authorId: true, image: true, published: true, mentionedUserIds: true,
  createdAt: true, updatedAt: true,
} as const;

const getFcmCfg = (c: any): FcmConfig => ({
  projectId: c.env.FIREBASE_PROJECT_ID,
  clientEmail: c.env.FIREBASE_CLIENT_EMAIL,
  privateKey: c.env.FIREBASE_PRIVATE_KEY,
});

// ── POST /create ──────────────────────────────────────────────

router.post('/create', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const userId = c.get('userId');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const parsed = postSchema.safeParse(body);
  if (!parsed.success) return jsonError(c, requestId, 'wrong format for your posts', 500);

  const { collegeName, clubName, image, mentionedUserIds, clubId } = body;
  const prisma = c.get('prisma') as any;

  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
    if (!user) return jsonError(c, requestId, 'no such user found', 404);

    let club: { collegeId: string; name: string } | null = null;
    if (clubId && typeof clubId === 'string') {
      const membership = await prisma.userClubMembership.findUnique({ where: { userId_clubId: { userId, clubId } } });
      if (!membership) return jsonError(c, requestId, 'you are not a member of this club', 403);
      club = await prisma.clubs.findUnique({ where: { id: clubId }, select: { collegeId: true, name: true } });
      if (!club) return jsonError(c, requestId, 'no club found', 404);
    }

    const post = await prisma.createPost.create({
      data: {
        title: parsed.data.title, description: parsed.data.description,
        collegeId: club?.collegeId, collegeName,
        clubName: club?.name || clubName, authorId: userId, image,
        published: true,
        mentionedUserIds: Array.isArray(mentionedUserIds) ? mentionedUserIds : [],
      },
      select: { id: true },
    });

    const fcmCfg = getFcmCfg(c);

    const validMentions: string[] = Array.isArray(mentionedUserIds)
      ? mentionedUserIds.filter((id: any) => typeof id === 'string' && id !== userId)
      : [];

    if (validMentions.length > 0) {
      c.executionCtx.waitUntil(sendToMany(prisma, fcmCfg, {
        userIds: validMentions, type: 'mention',
        message: {
          title: 'You were mentioned in a post',
          body: `${user.name ?? 'Someone'} mentioned you: "${parsed.data.title}"`,
          data: { postId: post.id, route: `/post/${post.id}` },
        },
        push: true,
      }));
    }

    c.executionCtx.waitUntil(notifyFollowersOfNewPost(prisma, fcmCfg, {
      authorId: userId, postId: post.id,
      title: parsed.data.title, description: parsed.data.description,
      authorName: user.name, image: image ?? null,
    }));

    moderateInBackground(c, {
      kind: 'post', id: post.id, authorId: userId,
      text: `${parsed.data.title}\n${parsed.data.description}`,
    });

    return c.json({ msg: 'post created', id: post.id }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] createPost error`, { error: err.message });
    return jsonError(c, requestId, 'error creating post', 500);
  }
});

// ── PUT /edit/:id ─────────────────────────────────────────────

router.put('/edit/:id', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const postId = c.req.param('id');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) return jsonError(c, requestId, 'incorrect format', 400);
  const prisma = c.get('prisma') as any;
  const userId = c.get('userId');
  // Only the author may edit a post.
  const existing = await prisma.createPost.findUnique({ where: { id: postId }, select: { authorId: true } });
  if (!existing) return jsonError(c, requestId, 'no such post found', 404);
  if (existing.authorId !== userId) return jsonError(c, requestId, 'you can only edit your own posts', 403);
  await prisma.createPost.update({
    where: { id: postId },
    data: {
      title: parsed.data.title, description: parsed.data.description,
      ...(Array.isArray(body.mentionedUserIds) ? { mentionedUserIds: body.mentionedUserIds } : {}),
    },
    select: { id: true },
  });
  moderateInBackground(c, {
    kind: 'post', id: postId, authorId: userId,
    text: `${parsed.data.title}\n${parsed.data.description}`,
  });
  return c.json({ msg: 'post updated, changes will reflect shortly' }, 200);
});

// ── GET /all ──────────────────────────────────────────────────

router.get('/all', async (c) => {
  const requestId = generateRequestId();
  const page = parseInt(c.req.query('page') ?? '1') || 1;
  const limit = 30;
  const skip = (page - 1) * limit;
  const prisma = c.get('prisma') as any;
  try {
    // Signed-in callers don't see posts from users they blocked or who blocked them.
    const viewerId = await optionalUserId(c);
    let where: Record<string, unknown> = {};
    if (viewerId) {
      const blocks = await prisma.userBlock.findMany({
        where: { OR: [{ blockerId: viewerId }, { blockedId: viewerId }] },
        select: { blockerId: true, blockedId: true },
      });
      const hidden = blocks.map((b: any) => (b.blockerId === viewerId ? b.blockedId : b.blockerId));
      if (hidden.length > 0) where = { authorId: { notIn: hidden } };
    }
    const view = c.req.query('view');
    const author = { select: { profileAvatar: true, name: true } };
    // Homepage cards only need totals. Keep the same viewer filtering and page offsets.
    if (view === 'preview') {
      const take = Math.min(limit, Math.max(1, parseInt(c.req.query('limit') ?? '') || limit));
      const posts = await prisma.createPost.findMany({
        where, skip, take, orderBy: { createdAt: 'desc' },
        select: {
          id: true, title: true, description: true, image: true, clubName: true,
          collegeName: true, createdAt: true, author,
          _count: { select: { upvotes: true, comments: { where: { isDeleted: false } } } },
        },
      });
      return c.json({ msg: 'fetched', posts }, 200);
    }
    const [posts, totalData] = await Promise.all([
      prisma.createPost.findMany({
        where, skip, take: limit, orderBy: { createdAt: 'desc' },
        select: {
          ...postSelectBase, author, upvotes: true, downvotes: true,
          ...(view === 'discover' ? { _count: { select: { comments: { where: { isDeleted: false } } } } } : {}),
        },
      }),
      prisma.createPost.count({ where }),
    ]);
    if (!posts || posts.length === 0) return c.json({ msg: 'not enough posts to show' }, 200);
    return c.json({ msg: 'fetched', posts, totalPages: Math.ceil(totalData / limit) }, 200);
  } catch (err: any) {
    return jsonError(c, requestId, 'error getting posts', 500, err);
  }
});

// ── GET /get/:id ──────────────────────────────────────────────

// Batch replacement for /get/:id on profile timelines: same rows, plus visible comment counts.
router.get('/profile-cards', async (c) => {
  const ids = (c.req.query('ids') ?? '').split(',');
  if (ids.length > 20 || ids.some(id => !/^[a-zA-Z0-9_-]{1,120}$/.test(id))) {
    return c.json({ msg: 'Expected 1 to 20 post IDs' }, 400);
  }
  const posts = await c.get('prisma').createPost.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, title: true, description: true, image: true, authorId: true,
      collegeName: true, clubName: true, createdAt: true,
      _count: { select: { comments: { where: { isDeleted: false } } } },
    },
  });
  return c.json({ posts });
});

router.get('/get/:id', async (c) => {
  const requestId = generateRequestId();
  const postId = c.req.param('id');
  const prisma = c.get('prisma') as any;
  const post = await prisma.createPost.findUnique({ where: { id: postId }, select: postSelectBase });
  if (!post) return c.json({ msg: 'no such post found' }, 200);
  return c.json({ msg: 'post fetched', response: post }, 200);
});

// ── DELETE /delete/:id ────────────────────────────────────────

router.delete('/delete/:id', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const postId = c.req.param('id');
  const prisma = c.get('prisma') as any;
  const userId = c.get('userId');
  try {
    // The author, or an admin, may delete a post.
    const existing = await prisma.createPost.findUnique({ where: { id: postId }, select: { authorId: true } });
    if (!existing) return jsonError(c, requestId, 'no such post found', 404);
    if (existing.authorId !== userId) {
      const me = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      if (!isAdminEmail(c.env, me?.email)) return jsonError(c, requestId, 'you can only delete your own posts', 403);
    }
    await prisma.createPost.delete({ where: { id: postId }, select: { id: true } });
    return c.json({ msg: 'post deleted' }, 200);
  } catch (err: any) {
    if (err.code === 'P2025') return jsonError(c, requestId, 'no such post found', 404);
    return jsonError(c, requestId, 'error deleting post', 500, err);
  }
});

// ── POST /upvote/:id ──────────────────────────────────────────

for (const direction of ['upvote', 'downvote'] as const) {
  router.post('/' + direction + '/:id', authMiddleware, async (c) => {
    const postId = c.req.param('id');
    const userId = c.get('userId');
    if (!postId || !userId) return c.json({ msg: 'Missing post or user' }, 400);
    const where = { postId, userId };
    try {
      const result = await c.get('prisma').$transaction(async tx => {
        // Serialize both directions for this voter/post. Reads outside the transaction
        // can be cached and can race another tap. The lock expires at transaction end.
        const key = JSON.stringify(['vote', postId, userId]);
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
        const up = direction === 'upvote';
        const removed = up
          ? await tx.postUpvote.deleteMany({ where })
          : await tx.postDownvote.deleteMany({ where });
        if (!removed.count) {
          if (up) {
            await tx.postDownvote.deleteMany({ where });
            await tx.postUpvote.create({ data: where });
          } else {
            await tx.postUpvote.deleteMany({ where });
            await tx.postDownvote.create({ data: where });
          }
        }
        const post = await tx.createPost.findUniqueOrThrow({
          where: { id: postId },
          select: { _count: { select: { upvotes: true, downvotes: true } } },
        });
        return {
          msg: direction + (removed.count ? ' removed' : ' added'),
          userVote: removed.count ? null : direction,
          upvoteCount: post._count.upvotes,
          downvoteCount: post._count.downvotes,
        };
      });
      return c.json(result, 200);
    } catch (err: any) {
      if (err?.code === 'P2003' || err?.code === 'P2025') return c.json({ msg: 'Post or user no longer exists' }, 404);
      if (err?.code === 'P2034' || err?.code === 'P2002') return c.json({ msg: 'Vote changed, refresh the post' }, 409);
      return jsonError(c, generateRequestId(), 'internal server error', 500, err);
    }
  });
}

// ── GET /getUpvotes/:id / getDownvotes/:id ────────────────────

router.get('/getUpvotes/:id', authMiddleware, async (c) => {
  const postId = c.req.param('id');
  const prisma = c.get('prisma');
  const upvotes = await prisma.postUpvote.findMany({ where: { postId }, select: { userId: true } });
  return c.json({ msg: 'upvotes fetched', upvotes: upvotes.map((u) => u.userId) }, 200);
});

router.get('/getDownvotes/:id', authMiddleware, async (c) => {
  const postId = c.req.param('id');
  const prisma = c.get('prisma');
  const downvotes = await prisma.postDownvote.findMany({ where: { postId }, select: { userId: true } });
  return c.json({ msg: 'downvotes fetched', downvotes: downvotes.map((d) => d.userId) }, 200);
});

// ── Comments ──────────────────────────────────────────────────

const createCommentSchema = z.object({
  content: z.string().trim().min(1).max(1000),
  parentId: z.string().optional(),
});

const commentSelect = {
  id: true, content: true, isDeleted: true, parentId: true, createdAt: true, updatedAt: true,
  author: { select: { id: true, name: true, profileAvatar: true } },
};

router.get('/:postId/comments/count', async (c) => {
  const postId = c.req.param('postId');
  const prisma = c.get('prisma') as any;
  const count = await prisma.postComment.count({ where: { postId, isDeleted: false } });
  return c.json({ msg: 'count fetched', count }, 200);
});

router.get('/:postId/comments', async (c) => {
  const postId = c.req.param('postId');
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1') || 1);
  const limit = 20;
  const skip = (page - 1) * limit;
  const prisma = c.get('prisma') as any;
  const [comments, total] = await Promise.all([
    prisma.postComment.findMany({
      where: { postId, parentId: null, isDeleted: false },
      orderBy: { createdAt: 'asc' }, skip, take: limit,
      select: { ...commentSelect, replies: { where: { isDeleted: false }, orderBy: { createdAt: 'asc' }, select: commentSelect } },
    }),
    prisma.postComment.count({ where: { postId, parentId: null, isDeleted: false } }),
  ]);
  return c.json({ msg: 'comments fetched', comments, total, totalPages: Math.ceil(total / limit), page }, 200);
});

router.post('/:postId/comments', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const postId = c.req.param('postId');
  const userId = c.get('userId');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }
  const parsed = createCommentSchema.safeParse(body);
  if (!parsed.success) return jsonError(c, requestId, parsed.error.errors[0]?.message ?? 'invalid input', 400);
  const { content, parentId } = parsed.data;
  const prisma = c.get('prisma') as any;
  const fcmCfg = getFcmCfg(c);
  try {
    const post = await prisma.createPost.findUnique({ where: { id: postId }, select: { id: true, authorId: true, title: true } });
    if (!post) return jsonError(c, requestId, 'post not found', 404);
    const parent = parentId ? await prisma.postComment.findUnique({
      where: { id: parentId },
      select: { postId: true, authorId: true },
    }) : null;
    if (parentId && parent?.postId !== postId) return jsonError(c, requestId, 'parent comment not found', 404);
    const comment = await prisma.postComment.create({
      data: { postId, authorId: userId, content, parentId: parentId ?? null },
      select: commentSelect,
    });
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
    const snippet = content.length > 120 ? `${content.slice(0, 117)}...` : content;
    const commenterName = user?.name?.trim() || 'Someone';
    const data = { postId, commentId: comment.id, route: `/post/${postId}` };
    if (parent && parent.authorId !== userId) {
      c.executionCtx.waitUntil(createNotification(prisma, fcmCfg, {
        userId: parent.authorId, type: 'comment_reply',
        title: 'New reply to your comment',
        body: `${commenterName} replied: "${snippet}"`,
        data, push: true,
      }));
    }
    if (post.authorId !== userId && post.authorId !== parent?.authorId) {
      c.executionCtx.waitUntil(createNotification(prisma, fcmCfg, {
        userId: post.authorId, type: 'comment',
        title: 'New comment on your post',
        body: `${commenterName} commented on "${post.title}": "${snippet}"`,
        data, push: true,
      }));
    }
    moderateInBackground(c, { kind: 'comment', id: comment.id, authorId: userId, text: content });
    return c.json({ msg: 'comment added', comment }, 201);
  } catch (err: any) {
    return jsonError(c, requestId, 'error adding comment', 500, err);
  }
});

router.delete('/comments/:commentId', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const commentId = c.req.param('commentId');
  const userId = c.get('userId');
  const prisma = c.get('prisma') as any;
  const comment = await prisma.postComment.findUnique({ where: { id: commentId }, select: { id: true, authorId: true } });
  if (!comment) return jsonError(c, requestId, 'comment not found', 404);
  if (comment.authorId !== userId) return jsonError(c, requestId, 'not authorised', 403);
  await prisma.postComment.updateMany({ where: { OR: [{ id: commentId }, { parentId: commentId }] }, data: { isDeleted: true } });
  return c.json({ msg: 'comment deleted' }, 200);
});

router.post('/comments/:commentId/report', authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const commentId = c.req.param('commentId');
  const userId = c.get('userId');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }
  const reason = body?.reason;
  if (!reason) return jsonError(c, requestId, 'reason is required', 400);
  const prisma = c.get('prisma') as any;
  try {
    const comment = await prisma.postComment.findUnique({ where: { id: commentId }, select: { id: true } });
    if (!comment) return jsonError(c, requestId, 'comment not found', 404);
    await prisma.commentReport.create({ data: { commentId, reporterId: userId, reason } });
    return c.json({ msg: 'comment reported' }, 200);
  } catch (err: any) {
    if (err.code === 'P2002') return c.json({ msg: 'you already reported this comment' }, 409);
    return jsonError(c, requestId, 'error reporting comment', 500, err);
  }
});

export default router;
