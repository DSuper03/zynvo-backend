import { Hono, type Handler } from 'hono';
import { sign } from 'hono/jwt';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import type { HonoEnv } from '../types';
import { authMiddleware } from '../middleware/auth';
import { rateLimiter } from '../middleware/ratelimit';
import { turnstileGuard } from '../turnstile';
import { generateRequestId, jsonError } from '../utils/response';
import { logger } from '../logger';
import { sendMail } from '../mail';
import { signupVerificationEmail, resendVerificationEmail } from '../emails/verification';
import { resetPasswordEmail } from '../emails/password';
import { verifyClerkSession, isClerkConfigured, setClerkPassword, ensureClerkUserForEmail } from '../clerk';
import { convertPendingCoreInvites } from '../coreInvites';
import { cleanCollegeName, isPlaceholderCollege } from '../utils/college';

const router = new Hono<HonoEnv>();

router.use('*', async (c, next) => {
  await next();
  // This router shares its mount path with public user reads.
  if (c.req.method === 'POST' || c.req.method === 'PUT') c.header('Cache-Control', 'private, no-store');
});

// Backend JWTs expire after 30 days; clients sign in again (or re-sync from
// their Clerk session) after that.
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;

type SessionUser = {
  id: string;
  sessionVersion: number;
  email: string;
  profileAvatar: string | null;
  name: string | null;
};

// Only copy claims used by clients, even when Prisma returned the whole row.
const issueToken = (user: SessionUser, secret: string) =>
  sign({
    id: user.id, email: user.email, pfp: user.profileAvatar, name: user.name,
    sv: user.sessionVersion, isVerified: true,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  }, secret);

const MIN_PASSWORD_LENGTH = 8;

// ── Schemas ───────────────────────────────────────────────────

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(MIN_PASSWORD_LENGTH),
  name: z.string().min(1),
  phone: z.string().optional(),
});


// ── POST /signup ──────────────────────────────────────────────

router.post('/signup', rateLimiter(20), turnstileGuard, async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const parsed = signupSchema.safeParse(body);
  if (!parsed.success) return jsonError(c, requestId, 'incorrect inputs', 411);

  const { email, password, name, phone } = parsed.data;
  const { collegeName, avatarUrl } = body;
  const prisma = c.get('prisma');

  try {
    const existing = await prisma.user.findUnique({
      where: { email },
      select: { id: true, isVerified: true },
    });

    if (existing) {
      if (!existing.isVerified) return jsonError(c, requestId, 'please verify yourself', 400);
      return jsonError(c, requestId, 'User already exists, please login', 409);
    }

    const hashedPassword = bcrypt.hashSync(password, 10);
    const vToken = randomHex(20);

    const newUser = await prisma.user.create({
      data: {
        email,
        name,
        password: hashedPassword,
        collegeName: cleanCollegeName(collegeName) || 'not joined',
        profileAvatar: avatarUrl,
        phone: phone ?? '',
        // Unverified until the emailed link is opened (POST /verify).
        isVerified: false,
        vToken,
        expiryToken: Math.floor(Date.now() / 1000),
        ValidFor: 86400000,
      },
      select: { id: true, profileAvatar: true, name: true },
    });

    const url = `${appOrigin(c)}/verification-mail?token=${vToken}&email=${encodeURIComponent(email)}`;
    const sent = await sendMail(c.env, {
      to: email,
      toName: newUser.name ?? name,
      ...signupVerificationEmail(newUser.name ?? name, url),
    });
    if (!sent) logger.error(`[${requestId}] signup verification email failed`, { email });

    return c.json({ msg: 'account created', userId: newUser.id }, 200);
  } catch (err: any) {
    if (err?.code === 'P2002') return jsonError(c, requestId, 'an account with this email already exists', 409);
    logger.error(`[${requestId}] signup error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

// ── POST /login (password fallback) ──────────────────────────

const loginLimit = rateLimiter(30, { bucket: 'sign-in' });

router.post('/password-login', loginLimit, async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { email, password } = body ?? {};
  if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) return jsonError(c, requestId, 'Email and password are required', 400);

  const prisma = c.get('prisma');
  try {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, password: true, isVerified: true, profileAvatar: true, name: true, sessionVersion: true },
    });

    if (!user) return jsonError(c, requestId, 'Invalid email or password', 404);
    if (!user.isVerified) return jsonError(c, requestId, 'please verify yourself', 403);

    if (!bcrypt.compareSync(password, user.password)) return jsonError(c, requestId, 'Invalid email or password', 403);

    // Verified account proved its email → accept pending core-team invites.
    await convertPendingCoreInvites(prisma, c.env, user, c);

    const token = await issueToken(user, c.env.JWT_SECRET);
    return c.json({ msg: 'login success', token }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] login error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

// ── POST /login (Clerk-aware — primary login route) ───────────

const loginHandler: Handler<HonoEnv> = async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { email, name, clerkId, collegeName, avatarUrl, imgUrl, password } = body ?? {};
  if (typeof email !== 'string' || !email) return jsonError(c, requestId, 'Email is required', 400);
  const prisma = c.get('prisma');

  // No clerkId → fall back to password login
  if (!clerkId) {
    if (typeof password !== 'string' || !password) return jsonError(c, requestId, 'Email and password are required', 400);
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, password: true, isVerified: true, profileAvatar: true, name: true, sessionVersion: true },
    });
    if (!user) return jsonError(c, requestId, 'Invalid email or password', 404);
    if (!user.isVerified) return jsonError(c, requestId, 'please verify yourself', 403);
    if (!bcrypt.compareSync(password, user.password)) return jsonError(c, requestId, 'Invalid email or password', 403);
    await convertPendingCoreInvites(prisma, c.env, user, c);
    const token = await issueToken(user, c.env.JWT_SECRET);
    return c.json({ msg: 'login success', token }, 200);
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) return jsonError(c, requestId, 'Invalid email format', 400);

  // The body's email/clerkId are only trusted once the caller proves the Clerk
  // session behind them. Clients send `clerkToken` (Clerk getToken()); it must
  // be valid and the email must be one of that Clerk user's verified emails.
  if (typeof body.clerkToken !== 'string' || !body.clerkToken) {
    return jsonError(c, requestId, 'Please update the app and sign in again.', 401);
  }
  if (!isClerkConfigured(c.env)) {
    return jsonError(c, requestId, 'Sign-in is temporarily unavailable. Please try again.', 503);
  }
  const result = await verifyClerkSession(c.env, body.clerkToken);
  if (!result.ok) {
    logger.warn(`[${requestId}] clerk session rejected`, {
      reason: result.reason,
      notify: result.reason === 'unavailable',
    });
    if (result.reason === 'unavailable') {
      return jsonError(c, requestId, 'Sign-in is temporarily unavailable. Please try again.', 503);
    }
    return jsonError(c, requestId, 'Your session has expired. Please sign in again.', 401);
  }
  if (!result.session.emails.includes(String(email).toLowerCase()) || result.session.clerkId !== clerkId) {
    return jsonError(c, requestId, 'This email does not belong to your account.', 403);
  }
  const verifiedClerkId = result.session.clerkId;

  try {
    let user: Awaited<ReturnType<typeof prisma.user.findUnique>> = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        user = await prisma.user.findUnique({ where: { email } });

        if (!user && !collegeName) {
          return jsonError(c, requestId, 'No account found with this email. Please sign up first.', 404);
        }

        if (user) {
          const updateData: Record<string, unknown> = {};
          if (user.clerkId !== verifiedClerkId) updateData.clerkId = verifiedClerkId;
          // A verified Clerk session proves this email; older rows stayed false.
          if (!user.isVerified) updateData.isVerified = true;
          // Signing in may set a first college, but not replace one while ID checks are on.
          const collegeLocked = c.env.COLLEGE_ID_CHECK === 'true' && !isPlaceholderCollege(user.collegeName);
          if (collegeName && !collegeLocked && !isPlaceholderCollege(collegeName)) updateData.collegeName = cleanCollegeName(collegeName);
          if (name && name !== user.name) updateData.name = name;
          const pfp = avatarUrl || imgUrl;
          if (pfp && pfp !== user.profileAvatar) updateData.profileAvatar = pfp;
          if (Object.keys(updateData).length > 0) {
            user = await prisma.user.update({ where: { email }, data: updateData });
          }
        } else {
          user = await prisma.user.create({
            data: {
              email, clerkId: verifiedClerkId, name: name || 'New User', collegeName,
              profileAvatar: avatarUrl || imgUrl,
              password: password ? bcrypt.hashSync(password, 10) : '',
              isVerified: true, ValidFor: 86400000,
            },
          });
        }

        break;
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
        // A parallel login or Clerk webhook may have created the same user.
        // Re-read once and run the same session/ownership checks before login.
        if (attempt === 0) continue;
        return jsonError(c, requestId, 'An account with these details already exists. Please sign in with your original account or contact support.', 409);
      }
    }
    if (!user) return jsonError(c, requestId, 'Sign-in is temporarily unavailable. Please try again.', 503);

    await convertPendingCoreInvites(prisma, c.env, user, c);

    const token = await issueToken(user, c.env.JWT_SECRET);
    return c.json({ msg: 'login success', token }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] clerkLogin error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
};

router.post('/login', loginLimit, loginHandler);

// ── POST /clerkLogin ──────────────────────────────────────────
// Alias kept for frontend compatibility. Shares the /login handler: a redirect
// breaks behind the Next.js proxy, which cannot replay a streamed POST body.

router.post('/clerkLogin', loginLimit, loginHandler);

// ── POST /checkUserExists ─────────────────────────────────────

router.post('/checkUserExists', rateLimiter(30), async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { email } = body ?? {};
  if (typeof email !== 'string' || !email.trim()) return jsonError(c, requestId, 'Email is required', 400);

  const prisma = c.get('prisma');
  const user = await prisma.user.findUnique({
    where: { email: email.trim().toLowerCase() },
    select: { id: true, collegeName: true },
  });

  if (!user) return c.json({ exists: false, hasCollege: false }, 200);

  const placeholders = ['not joined', 'not_joined', 'zync college', 'n/a', 'na', 'none', '', 'null', 'undefined'];
  const hasCollege = !!user.collegeName && !placeholders.includes(user.collegeName.trim().toLowerCase());
  return c.json({ exists: true, hasCollege }, 200);
});

// ── POST /syncWithClerk ───────────────────────────────────────

router.post('/syncWithClerk', loginLimit, rateLimiter(20), async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const { email, password } = body ?? {};
  if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) return jsonError(c, requestId, 'Email and password are required', 400);

  const prisma = c.get('prisma');
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, password: true, name: true, clerkId: true, isVerified: true, profileAvatar: true, sessionVersion: true },
  });

  if (!user) return jsonError(c, requestId, 'No account found with this email.', 404);
  if (!user.isVerified) return jsonError(c, requestId, 'Please verify your email first', 403);

  if (!bcrypt.compareSync(password, user.password)) return jsonError(c, requestId, 'Invalid email or password', 403);

  await convertPendingCoreInvites(prisma, c.env, user, c);

  const token = await issueToken(user, c.env.JWT_SECRET);
  return c.json({ msg: 'login success', token }, 200);
});

const randomHex = (bytes: number): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

const appOrigin = (c: { env: { FE_URL: string } }) =>
  (c.env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '');

// ── POST /forgot ──────────────────────────────────────────────
// Emails a one-time reset link valid for 30 minutes.

const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
};

router.post('/forgot', rateLimiter(5), turnstileGuard, async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  if (!email) return jsonError(c, requestId, 'Email is required', 400);

  const prisma = c.get('prisma');
  try {
    // Same answer whether or not the account exists, so this can't be used to
    // probe for registered emails. The password only changes once the owner
    // opens the link (POST /reset-password/confirm).
    const generic = c.json({ msg: 'If an account exists for this email, we sent a reset link.' }, 200);
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true, name: true } });
    if (!user) return generic;

    const resetToken = randomHex(32);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        resetTokenHash: await sha256Hex(resetToken),
        resetTokenExpiry: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      },
    });

    const url = `${appOrigin(c)}/auth/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}`;
    const sent = await sendMail(c.env, {
      to: email,
      toName: user.name ?? email,
      ...resetPasswordEmail(user.name ?? '', url),
    });
    if (!sent) return jsonError(c, requestId, 'error in sending mail', 400);
    return generic;
  } catch (err: any) {
    logger.error(`[${requestId}] forgot password error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

// ── POST /reset-password/confirm ──────────────────────────────

router.post('/reset-password/confirm', rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  const token = typeof body?.token === 'string' ? body.token : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!email || !token) return jsonError(c, requestId, 'This reset link is invalid.', 400);
  if (password.length < MIN_PASSWORD_LENGTH) {
    return jsonError(c, requestId, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, 400);
  }

  const prisma = c.get('prisma');
  try {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, clerkId: true, resetTokenHash: true, resetTokenExpiry: true },
    });
    const valid = user?.resetTokenHash
      && user.resetTokenExpiry
      && user.resetTokenExpiry.getTime() > Date.now()
      && user.resetTokenHash === await sha256Hex(token);
    if (!user || !valid) return jsonError(c, requestId, 'This reset link is invalid or has expired.', 400);

    const passwordHash = bcrypt.hashSync(password, 10);
    const changed = await prisma.user.updateMany({
      where: { id: user.id, resetTokenHash: user.resetTokenHash, resetTokenExpiry: { gt: new Date() } },
      data: { password: passwordHash, ...revokeSessions },
    });
    if (!changed.count) return jsonError(c, requestId, 'This reset link is invalid or has expired.', 400);
    if (user.clerkId && !(await setClerkPassword(c.env, user.clerkId, password))) {
      logger.warn(`[${requestId}] could not sync reset password to Clerk`, { userId: user.id });
    }
    return c.json({ msg: 'Password updated. You can sign in now.' }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] reset confirm error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

// ── Clerk-based password reset (no SendGrid) ──────────────────
// 1. POST /reset-password/prepare { email }: makes sure a Clerk user exists for
//    a registered email, so the web can start Clerk's reset_password_email_code
//    flow (Clerk sends the code).
// 2. The user enters Clerk's code + new password; Clerk updates its copy and
//    signs them in.
// 3. POST /reset-password/clerk { clerkToken, password }: the email comes only
//    from the verified Clerk session; the backend hash is set to match, since
//    web email sign-in checks the backend hash.

router.post('/reset-password/prepare', rateLimiter(5), async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  if (!email) return jsonError(c, requestId, 'Email is required', 400);

  // Same answer whether or not the account exists, so this can't be used to
  // probe for registered emails.
  const generic = { msg: 'If an account exists for this email, you will get a reset code.' };
  const prisma = c.get('prisma');
  try {
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true, email: true, name: true, clerkId: true },
    });
    if (!user) return c.json(generic, 200);
    if (!isClerkConfigured(c.env)) {
      logger.error(`[${requestId}] password reset: CLERK_SECRET_KEY not set`, { notify: true });
      return jsonError(c, requestId, 'Password reset is temporarily unavailable. Please try again later.', 503);
    }
    const clerkId = await ensureClerkUserForEmail(c.env, user.email, user.name);
    if (!clerkId) {
      logger.error(`[${requestId}] password reset: could not find/create Clerk user`, { userId: user.id, notify: true });
      return jsonError(c, requestId, 'Password reset is temporarily unavailable. Please try again later.', 503);
    }
    if (!user.clerkId) await prisma.user.update({ where: { id: user.id }, data: { clerkId } });
    return c.json(generic, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] reset prepare error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

router.post('/reset-password/clerk', rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }
  const clerkToken = typeof body?.clerkToken === 'string' ? body.clerkToken : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!clerkToken) return jsonError(c, requestId, 'Your reset session expired. Please start again.', 401);
  if (password.length < MIN_PASSWORD_LENGTH) {
    return jsonError(c, requestId, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, 400);
  }

  const result = await verifyClerkSession(c.env, clerkToken);
  if (!result.ok) {
    logger.warn(`[${requestId}] reset: clerk session rejected`, { reason: result.reason, detail: result.detail });
    if (result.reason === 'unavailable') {
      return jsonError(c, requestId, 'Password reset is temporarily unavailable. Please try again.', 503);
    }
    return jsonError(c, requestId, 'Your reset session expired. Please start again.', 401);
  }
  const { clerkId, emails } = result.session;
  if (emails.length === 0) return jsonError(c, requestId, 'No verified email on this account.', 403);

  const prisma = c.get('prisma');
  try {
    const user = await prisma.user.findFirst({
      where: { OR: emails.map((e) => ({ email: { equals: e, mode: 'insensitive' as const } })) },
      select: { id: true, clerkId: true },
    });
    if (!user) return jsonError(c, requestId, 'No Zynvo account found for this email. Please sign up.', 404);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: bcrypt.hashSync(password, 10),
        ...revokeSessions,
        ...(user.clerkId ? {} : { clerkId }),
      },
    });
    return c.json({ msg: 'Password updated. You can sign in now.' }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] reset via clerk error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

// ── POST /ResendEmail?email= ──────────────────────────────────

router.post('/ResendEmail', rateLimiter(5), turnstileGuard, async (c) => {
  const requestId = generateRequestId();
  const email = c.req.query('email');
  if (!email) return jsonError(c, requestId, 'Email is required', 400);

  const prisma = c.get('prisma');
  try {
    const user = await prisma.user.findUnique({ where: { email }, select: { name: true } });
    if (!user?.name) return jsonError(c, requestId, 'No user found', 404);

    const vToken = randomHex(20);
    await prisma.user.update({
      where: { email },
      data: { vToken, expiryToken: Math.floor(Date.now() / 1000), ValidFor: 86400000 },
    });

    const url = `${appOrigin(c)}/verification-mail?token=${vToken}&email=${encodeURIComponent(email)}`;
    const sent = await sendMail(c.env, {
      to: email,
      toName: user.name,
      ...resendVerificationEmail(user.name, url),
    });
    if (!sent) return jsonError(c, requestId, 'Error in sending mail', 400);
    return c.json({ msg: 'Email sent successfully' }, 200);
  } catch (err: any) {
    logger.error(`[${requestId}] resend email error`, { error: err.message });
    return jsonError(c, requestId, 'internal server error', 500);
  }
});

// ── POST /verify ──────────────────────────────────────────────

router.post('/verify', rateLimiter(10), async (c) => {
  const requestId = generateRequestId();
  const vToken = c.req.query('vToken');
  if (!vToken) return jsonError(c, requestId, 'bad response, invalid token', 404);

  const prisma = c.get('prisma');
  const user = await prisma.user.findFirst({
    where: { vToken },
    select: { id: true, email: true, name: true, profileAvatar: true, sessionVersion: true, expiryToken: true, ValidFor: true },
  });

  if (!user) return jsonError(c, requestId, 'no user found, Invalid token', 400);

  const expTime = user.expiryToken as number;
  const currentTime = Math.floor(Date.now() / 1000);
  const validFor = user.ValidFor as number;

  if (!expTime || !validFor || currentTime - expTime >= validFor / 1000) return jsonError(c, requestId, 'expired', 400);

  const consumed = await prisma.user.updateMany({
    where: { id: user.id, vToken, sessionVersion: user.sessionVersion },
    data: { isVerified: true, vToken: null, expiryToken: null, ValidFor: null },
  });
  if (!consumed.count) return jsonError(c, requestId, 'Invalid verification link', 400);
  const verified = { id: user.id, email: user.email, isVerified: true };

  // Email just verified → accept pending core-team invites for it.
  await convertPendingCoreInvites(prisma, c.env, verified, c);

  const token = await issueToken(user, c.env.JWT_SECRET);
  return c.json({ msg: 'Verified successfully', token }, 200);
});

// ── PUT /reset-password ───────────────────────────────────────

router.put('/reset-password', rateLimiter(5), authMiddleware, async (c) => {
  const requestId = generateRequestId();
  const userId = c.get('userId');
  let body: any;
  try { body = await c.req.json(); } catch { return jsonError(c, requestId, 'Invalid JSON', 400); }

  // The website sends `oldPassword`; Express read `password`. Accept both.
  const password = body?.password ?? body?.oldPassword;
  const newPassword = body?.newPassword;
  if (typeof password !== 'string' || !password || typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
    return jsonError(c, requestId, 'Invalid password format', 400);
  }

  const prisma = c.get('prisma');
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, password: true } });
  if (!user) return jsonError(c, requestId, 'invalid user', 404);

  if (!bcrypt.compareSync(password, user.password)) return jsonError(c, requestId, 'Current password is incorrect', 403);

  const changed = await prisma.user.updateMany({
    where: { id: user.id, sessionVersion: c.get('sessionVersion') },
    data: { password: bcrypt.hashSync(newPassword, 10), ...revokeSessions },
  });
  if (!changed.count) return jsonError(c, requestId, 'Please sign in again', 401);
  return c.json({ msg: 'password updated successfully' }, 200);
});

const revokeSessions = {
  sessionVersion: { increment: 1 },
  resetTokenHash: null, resetTokenExpiry: null, vToken: null, expiryToken: null,
};

router.post('/logout-all', rateLimiter(5), authMiddleware, async (c) => {
  await c.get('prisma').user.updateMany({
    where: { id: c.get('userId'), sessionVersion: c.get('sessionVersion') },
    data: revokeSessions,
  });
  return c.body(null, 204);
});

// The web upload handler checks the same account state and shared per-user
// allowance before parsing multipart data or contacting the image service.
router.post('/upload-access', authMiddleware, rateLimiter(20, { scope: 'user', bucket: 'uploads' }), (c) => c.body(null, 204));

export default router;
