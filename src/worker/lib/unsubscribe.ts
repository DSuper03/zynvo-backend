/**
 * Signed unsubscribe links and the opt-out list.
 *
 * The token is `base64url(email).base64url(HMAC-SHA256(payload))`, signed with
 * UNSUBSCRIBE_SECRET (falling back to JWT_SECRET so existing deployments work
 * before the new secret is set). Nothing secret ever leaves the Worker: the
 * link only carries the address and its signature, so the page can verify it
 * without a lookup.
 */

export interface UnsubscribeEnv {
  UNSUBSCRIBE_SECRET?: string;
  JWT_SECRET?: string;
  FE_URL?: string;
  MAIL_REPLY_TO?: string;
}

export interface UnsubscribePrisma {
  emailUnsubscribe: {
    findUnique: (args: any) => Promise<any>;
    upsert: (args: any) => Promise<any>;
  };
}

const encoder = new TextEncoder();

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function secretOf(env: UnsubscribeEnv) {
  const secret = env.UNSUBSCRIBE_SECRET || env.JWT_SECRET;
  if (!secret) throw new Error('UNSUBSCRIBE_SECRET is missing');
  return secret;
}

function bytesToBase64Url(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlToBytes(value: string) {
  const padded =
    value.replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sign(payload: string, secret: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return bytesToBase64Url(new Uint8Array(signature));
}

/** Constant-time comparison so the signature cannot be guessed byte by byte. */
function sameSignature(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signUnsubscribeToken(
  email: string,
  env: UnsubscribeEnv
): Promise<string> {
  const payload = bytesToBase64Url(encoder.encode(normalizeEmail(email)));
  return `${payload}.${await sign(payload, secretOf(env))}`;
}

/** Returns the address the token was issued for, or null if it was tampered with. */
export async function verifyUnsubscribeToken(
  token: string | null | undefined,
  env: UnsubscribeEnv
): Promise<string | null> {
  if (!token) return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  let expected: string;
  try {
    expected = await sign(payload, secretOf(env));
  } catch {
    return null;
  }
  if (!sameSignature(expected, signature)) return null;
  try {
    const email = new TextDecoder().decode(base64UrlToBytes(payload));
    return email.includes('@') ? email : null;
  } catch {
    return null;
  }
}

export async function unsubscribeUrl(email: string, env: UnsubscribeEnv) {
  const base = (env.FE_URL || 'https://www.zynvosocial.com').replace(/\/$/, '');
  const token = await signUnsubscribeToken(email, env);
  return `${base}/unsubscribe?t=${encodeURIComponent(token)}`;
}

export async function isUnsubscribed(
  prisma: UnsubscribePrisma,
  email: string
) {
  const row = await prisma.emailUnsubscribe.findUnique({
    where: { email: normalizeEmail(email) },
    select: { email: true },
  });
  return Boolean(row);
}

export async function markUnsubscribed(
  prisma: UnsubscribePrisma,
  email: string
) {
  await prisma.emailUnsubscribe.upsert({
    where: { email: normalizeEmail(email) },
    update: {},
    create: { email: normalizeEmail(email) },
  });
}

export function unsubscribeMailto(env: UnsubscribeEnv) {
  return `mailto:${env.MAIL_REPLY_TO || 'team@zynvosocial.com'}?subject=unsubscribe`;
}
