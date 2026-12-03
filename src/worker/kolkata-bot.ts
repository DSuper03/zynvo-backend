import { logger } from './logger';
import type { CFEnv } from './types';

/**
 * Which Telegram bot and chat review Kolkata listings. The dedicated
 * KOLKATA_* secrets win; without them the error-alert bot
 * (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID) is used, so the feature works with
 * the secrets the worker already has.
 */
export const KOLKATA_WEBHOOK_URL =
  'https://zynvo-backend-worker.anirbanghosh060.workers.dev/api/v1/kolkata-events/telegram';

export const kolkataBotToken = (env: CFEnv) => env.KOLKATA_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || undefined;

export const kolkataReviewChat = (env: CFEnv) => env.KOLKATA_REVIEWER_ID || env.TELEGRAM_CHAT_ID || undefined;

/** KOLKATA_WEBHOOK_SECRET, or one derived from the bot token (nothing extra to store). */
export async function kolkataWebhookSecret(env: CFEnv): Promise<string | undefined> {
  if (env.KOLKATA_WEBHOOK_SECRET) return env.KOLKATA_WEBHOOK_SECRET;
  const token = kolkataBotToken(env);
  if (!token) return undefined;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('zynvo-kolkata-webhook:' + token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Updates count only from the review chat. In a private chat that chat is the
 * reviewer, so the sender must match too; in a group (negative id) any member
 * of that group may review.
 */
export function isKolkataReviewer(env: CFEnv, chatId: unknown, fromId: unknown) {
  const chat = kolkataReviewChat(env);
  if (!chat || String(chatId) !== chat) return false;
  return chat.startsWith('-') || String(fromId) === chat;
}

/**
 * Points the bot's webhook at this worker so the Approve / Skip buttons and
 * /spot reach it. Never takes over a webhook that points somewhere else.
 */
export async function ensureKolkataWebhook(env: CFEnv) {
  const token = kolkataBotToken(env);
  const secret = await kolkataWebhookSecret(env);
  if (!token || !secret) return;
  const call = async (method: string, payload?: object) => {
    const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(7_000),
    });
    const body = await response.json<{ ok: boolean; result?: { url?: string } }>().catch(() => null);
    if (!response.ok || !body?.ok) throw new Error('Telegram ' + method + ' failed: HTTP ' + response.status);
    return body.result;
  };
  const info = await call('getWebhookInfo');
  if (info?.url && info.url !== KOLKATA_WEBHOOK_URL) {
    logger.error('Kolkata review bot already has another webhook; buttons will not reach the worker');
    return;
  }
  // Re-set every run: cheap, and keeps the secret in step if it changes.
  await call('setWebhook', {
    url: KOLKATA_WEBHOOK_URL,
    secret_token: secret,
    allowed_updates: ['message', 'callback_query'],
  });
}
