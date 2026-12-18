import type { Context } from 'hono';
import { createEmailSender } from './lib/email';
import type { HonoEnv, CFEnv } from './types';
import { logger } from './logger';

export type ClubEmail = { subject: string; html: string; text: string };

/** Transactional club-access mail. Provider failures must not undo a DB change. */
export async function sendClubEmail(
  env: CFEnv,
  to: string,
  toName: string,
  email: ClubEmail,
): Promise<void> {
  try {
    await createEmailSender(env)({
      to,
      toName,
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
  } catch (error: any) {
    logger.error('club access email failed', {
      error: error?.message ?? String(error),
    });
  }
}

/** Queue mail after the response so a provider delay cannot slow a club action. */
export function queueClubEmail(
  c: Context<HonoEnv>,
  to: string,
  toName: string,
  email: ClubEmail,
): void {
  const task = sendClubEmail(c.env, to, toName, email);
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // Local tests and non-Worker callers do not provide an ExecutionContext.
    void task;
  }
}
