/**
 * sendMail: the single entry point for auth (verification, password reset),
 * contact and feedback mail. It goes through the shared ZeptoMail sender in
 * ./lib/email (From = MAIL_FROM, Reply-To always set). SendGrid over plain
 * fetch remains only as a fallback for deployments without ZEPTOMAIL_TOKEN.
 */
import type { CFEnv } from './types';
import { createEmailSender, DEFAULT_REPLY_TO, parseSender } from './lib/email';

const SENDGRID_URL = 'https://api.sendgrid.com/v3/mail/send';

export const CONTACT_INBOX = 'Dsuper03.dev@gmail.com';

export interface MailOptions {
  to: string;
  toName?: string;
  subject: string;
  html: string;
  /** Plain-text version. Derived from the HTML when omitted. */
  text?: string;
  /** Defaults to MAIL_REPLY_TO (team@zynvosocial.com). */
  replyTo?: string;
}

/** Rough HTML to text, only for callers that do not pass their own text. */
export const htmlToText = (html: string): string =>
  html
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '\n\n')
    .trim();

export async function sendMail(env: CFEnv, opts: MailOptions): Promise<boolean> {
  const text = opts.text ?? htmlToText(opts.html);
  const replyTo = opts.replyTo || env.MAIL_REPLY_TO || DEFAULT_REPLY_TO;

  if (env.ZEPTOMAIL_TOKEN) {
    try {
      await createEmailSender(env)({
        to: opts.to,
        toName: opts.toName || opts.to,
        subject: opts.subject,
        html: opts.html,
        text,
        replyTo: opts.replyTo,
      });
      return true;
    } catch {
      return false;
    }
  }

  if (!env.SENDGRID_API_KEY) return false;
  // SENDGRID_FROM still wins for older deployments whose SendGrid sender is
  // not yet the MAIL_FROM address.
  const sender = env.SENDGRID_FROM
    ? { email: env.SENDGRID_FROM }
    : (({ address, name }) => ({ email: address, name }))(parseSender(env.MAIL_FROM, env.MAIL_FROM_NAME));
  const res = await fetch(SENDGRID_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.SENDGRID_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: opts.to }] }],
      from: sender,
      reply_to: { email: replyTo },
      subject: opts.subject,
      content: [
        { type: 'text/plain', value: text },
        { type: 'text/html', value: opts.html },
      ],
    }),
  });
  return res.ok;
}

/** Escape user input before it is interpolated into an email body. */
export const escapeHtml = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string
  ));
