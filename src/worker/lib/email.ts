import {
  isUnsubscribed,
  unsubscribeMailto,
  unsubscribeUrl,
  type UnsubscribeEnv,
  type UnsubscribePrisma,
} from './unsubscribe';

/** Sender for every outgoing email. Override with MAIL_FROM. */
export const DEFAULT_MAIL_FROM = 'Zynvo <team@zynvosocial.com>';
/** Replies land here unless a send sets its own Reply-To. */
export const DEFAULT_REPLY_TO = 'team@zynvosocial.com';

/**
 * Parse MAIL_FROM: either "Display Name <address>" or a bare address. A bare
 * address takes its name from MAIL_FROM_NAME (older configs) or "Zynvo".
 */
export function parseSender(value?: string, fallbackName?: string): { address: string; name: string } {
  const raw = (value || DEFAULT_MAIL_FROM).trim();
  const match = raw.match(/^"?([^"<]*?)"?\s*<\s*([^<>\s]+@[^<>\s]+)\s*>$/);
  if (match) return { address: match[2], name: match[1].trim() || fallbackName || 'Zynvo' };
  return { address: raw, name: fallbackName || 'Zynvo' };
}

export interface EmailEnv extends UnsubscribeEnv {
  ZEPTOMAIL_TOKEN?: string;
  ZEPTOMAIL_API_URL?: string;
  MAIL_FROM?: string;
  MAIL_FROM_NAME?: string;
  MAIL_REPLY_TO?: string;
}
export interface EmailMessage {
  to: string;
  toName: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  /** Product/event mail: adds List-Unsubscribe headers and skips opt-outs. */
  marketing?: boolean;
  /** Extra MIME headers, e.g. forwarded custom headers. */
  headers?: Record<string, string>;
}

/**
 * The one ZeptoMail sender. Every email gets the From address from MAIL_FROM
 * and a Reply-To (MAIL_REPLY_TO, or the message's own replyTo). Bind Worker
 * configuration once, then reuse sendEmail.
 */
export function createEmailSender(
  env: EmailEnv,
  prisma?: UnsubscribePrisma
) {
  return async function sendEmail(message: EmailMessage): Promise<void> {
    if (!env.ZEPTOMAIL_TOKEN) throw new Error('ZEPTOMAIL_TOKEN is missing');

    let headers = message.headers;
    if (message.marketing) {
      // Opt-outs win over every send, including retries and webhook replays.
      if (prisma && (await isUnsubscribed(prisma, message.to))) return;
      const link = await unsubscribeUrl(message.to, env);
      headers = {
        'List-Unsubscribe': `<${link}>, <${unsubscribeMailto(env)}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        ...headers,
      };
    }

    const sender = parseSender(env.MAIL_FROM, env.MAIL_FROM_NAME);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(
        env.ZEPTOMAIL_API_URL || 'https://cpaas.zoho.in/v1.1/email',
        {
          method: 'POST',
          signal: controller.signal,
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json; charset=utf-8',
            Authorization: `Zoho-enczapikey ${env.ZEPTOMAIL_TOKEN}`,
          },
          body: JSON.stringify({
            from: sender,
            to: [
              { email_address: { address: message.to, name: message.toName } },
            ],
            // A send-specific Reply-To (e.g. the person who sent feedback) has
            // no display name; the default team inbox uses the sender's name.
            reply_to: [
              message.replyTo
                ? { address: message.replyTo }
                : { address: env.MAIL_REPLY_TO || DEFAULT_REPLY_TO, name: sender.name },
            ],
            subject: message.subject,
            htmlbody: message.html,
            textbody: message.text,
            ...(headers ? { mime_headers: headers } : {}),
          }),
        }
      );
      const body = await response.text();
      let code: unknown;
      try {
        code = JSON.parse(body)?.data?.[0]?.code;
      } catch {
        /* invalid response */
      }
      if (response.status !== 201 || code !== 'EM_104') {
        // Redact even if an upstream error unexpectedly echoes credentials.
        console.error('ZeptoMail rejected email', {
          status: response.status,
          body: body.split(env.ZEPTOMAIL_TOKEN).join('[REDACTED]'),
        });
        throw new Error('ZeptoMail rejected email');
      }
    } finally {
      clearTimeout(timeout);
    }
  };
}
