import {
  isUnsubscribed,
  unsubscribeMailto,
  unsubscribeUrl,
  type UnsubscribeEnv,
  type UnsubscribePrisma,
} from './unsubscribe';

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

/** Product mail only. Bind Worker configuration once, then reuse sendEmail. */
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
            from: {
              address: env.MAIL_FROM || 'noreply@mail.zynvosocial.com',
              name: env.MAIL_FROM_NAME || 'ZynvoSocial',
            },
            to: [
              { email_address: { address: message.to, name: message.toName } },
            ],
            reply_to: [
              {
                address:
                  message.replyTo ||
                  env.MAIL_REPLY_TO ||
                  'team@zynvosocial.com',
                name: 'ZynvoSocial Team',
              },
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
