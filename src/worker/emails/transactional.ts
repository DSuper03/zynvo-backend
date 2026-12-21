// Plain layout for transactional mail (verification, password reset, welcome,
// registration confirmations). Gmail files heavy, image-led, multi-button HTML
// under Promotions, so these stay short: a few sentences, at most one link, no
// banner, no unsubscribe footer, and always a plain-text twin.

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!
  );

export interface PlainEmailInput {
  subject: string;
  /** First line, e.g. "Hi Ada,". Plain text; it is escaped. */
  greeting: string;
  /** Short paragraphs. Plain text; each is escaped. */
  lines: string[];
  /** The single call to action. Rendered as an ordinary link, not a button. */
  link?: { label: string; url: string };
  /** Optional small print after the sign-off, e.g. an expiry note. */
  note?: string;
}

export interface PlainEmail {
  subject: string;
  html: string;
  text: string;
}

const SIGN_OFF = 'Team Zynvo';

export function plainEmail(input: PlainEmailInput): PlainEmail {
  if (input.link && !/^https:\/\//i.test(input.link.url)) {
    throw new Error('Email links must use HTTPS');
  }
  const p = (value: string) =>
    `<p style="margin:0 0 16px">${value}</p>`;

  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1"></head>',
    '<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222222">',
    '<div style="max-width:560px">',
    p(escape(input.greeting)),
    ...input.lines.map((line) => p(escape(line))),
    input.link
      ? p(
          `${escape(input.link.label)}: <a href="${escape(input.link.url)}">${escape(
            input.link.url
          )}</a>`
        )
      : '',
    p(SIGN_OFF),
    input.note
      ? `<p style="margin:0;color:#777777;font-size:13px">${escape(input.note)}</p>`
      : '',
    '</div></body></html>',
  ].join('');

  const text = [
    input.greeting,
    ...input.lines,
    input.link ? `${input.link.label}: ${input.link.url}` : '',
    SIGN_OFF,
    input.note ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return { subject: input.subject, html, text };
}

/** First name for greetings; falls back to "there". */
export const firstNameOf = (name?: string | null) =>
  name?.trim().split(/\s+/)[0] || 'there';
