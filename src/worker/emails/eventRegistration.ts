const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!
  );

// Keep the HTML body ASCII: typographic punctuation goes out as entities.
const toHtml = (value: string) =>
  escape(value).replace(/\u2019/g, '&rsquo;');

const LOGO = 'https://www.zynvosocial.com/zynvo-new-logo.png';

export interface EventRegistrationEmailInput {
  firstName: string;
  eventName: string;
  clubName?: string;
  eventDate?: string;
  eventVenue?: string;
  eventUrl?: string;
  playStoreUrl: string;
  unsubscribeUrl?: string;
}

const nextSteps = [
  [
    'Watch for updates',
    'Any change to the time, venue or schedule lands in the app first.',
  ],
  [
    'Show your pass at the door',
    'Open the app, pull up your QR pass and get scanned in.',
  ],
  [
    'Bring your people',
    'Team events and invite links live on the event page.',
  ],
];

export function eventRegistrationEmail(input: EventRegistrationEmailInput) {
  const appUrl = new URL(input.playStoreUrl);
  if (appUrl.protocol !== 'https:')
    throw new Error('PLAY_STORE_URL must use HTTPS');
  if (input.eventUrl && new URL(input.eventUrl).protocol !== 'https:')
    throw new Error('eventUrl must use HTTPS');

  const firstName = input.firstName.trim() || 'there';
  const heading = `You&rsquo;re in, ${toHtml(firstName)}.`;
  const plainHeading = `You're in, ${firstName}.`;
  const intro = input.clubName
    ? `Your spot for ${input.eventName} with ${input.clubName} is confirmed.`
    : `Your spot for ${input.eventName} is confirmed.`;

  const details: Array<[string, string]> = [];
  if (input.eventDate) details.push(['When', input.eventDate]);
  if (input.eventVenue) details.push(['Where', input.eventVenue]);


  const text = [
    plainHeading,
    intro,
    details.map(([label, value]) => `${label}: ${value}`).join('\n'),
    `Unlock more with the app: download for your QR pass, live updates and check-in, plus more features and a way to connect with other people: ${input.playStoreUrl}`,
    [
      'What happens next',
      ...nextSteps.map(
        ([title, detail], i) => `${i + 1}. ${title}: ${detail}`
      ),
    ].join('\n'),
    'See you there,\nTeam ZynvoSocial\nJust hit reply if you have questions.',
    input.unsubscribeUrl
      ? `Don't want these emails? Unsubscribe: ${input.unsubscribeUrl}`
      : '',
    'ZynvoSocial \u00b7 zynvosocial.com',
  ]
    .filter(Boolean)
    .join('\n\n');

  const detailRows = details
    .map(
      ([label, value]) =>
        `<tr><td valign="top" width="92" style="padding:0 12px 10px 0;font-size:13px;line-height:1.5;color:#777777;text-transform:uppercase;letter-spacing:.04em">${toHtml(
          label
        )}</td><td valign="top" style="padding:0 0 10px;font-size:15px;line-height:1.5;font-weight:bold">${toHtml(
          value
        )}</td></tr>`
    )
    .join('');

  const stepRows = nextSteps
    .map(
      ([title, detail], i) =>
        `<tr><td valign="top" width="34" style="padding:0 0 14px"><div style="width:24px;height:24px;line-height:24px;border-radius:12px;background:#FFD23F;color:#0A0A0A;text-align:center;font-weight:bold;font-size:13px">${
          i + 1
        }</div></td><td valign="top" style="padding:0 0 14px;font-size:15px;line-height:1.5"><strong>${toHtml(
          title
        )}</strong><br><span style="color:#555555">${toHtml(
          detail
        )}</span></td></tr>`
    )
    .join('');

  const detailsBlock = detailRows
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#fafafa;border-left:4px solid #FFD23F;border-radius:6px;padding:16px 18px;margin:0 0 24px">${detailRows}</table>`
    : '';

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif;color:#0A0A0A"><div style="max-width:560px;margin:0 auto;padding:24px 16px"><div style="background:#ffffff;border:1px solid #eeeeee;border-radius:8px;overflow:hidden"><div style="background:#0A0A0A;color:#FFD23F;padding:16px 20px;font-size:22px;font-weight:bold;line-height:34px"><img src="${LOGO}" width="44" height="37" alt="" style="vertical-align:middle;border:0;border-radius:8px;margin-right:10px"><span style="vertical-align:middle">ZynvoSocial</span></div><div style="padding:28px 24px"><h1 style="font-size:24px;line-height:1.35;margin:0 0 14px">${heading}</h1><p style="font-size:16px;line-height:1.6;margin:0 0 22px">${toHtml(
    intro
  )}</p>${detailsBlock}<div style="background:#0A0A0A;color:#ffffff;border-radius:8px;padding:20px;margin:0 0 24px"><div style="color:#FFD23F;font-weight:bold;font-size:17px;line-height:1.4">Unlock more with the app</div><div style="font-size:15px;line-height:1.6;padding:6px 0 16px;color:#dddddd">Download for your QR pass, live updates and check-in, plus more features and a way to connect with other people.</div><a href="${escape(
    input.playStoreUrl
  )}" style="display:inline-block;background:#FFD23F;color:#0A0A0A;padding:13px 22px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:15px">Download for Android</a></div><h2 style="font-size:18px;line-height:1.4;margin:0 0 14px">What happens next</h2><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${stepRows}</table><p style="font-size:15px;line-height:1.6;margin:24px 0 0">See you there,<br><strong>Team ZynvoSocial</strong><br><span style="color:#555555">Just hit reply if you have questions.</span></p></div><div style="background:#fafafa;border-top:1px solid #eeeeee;padding:16px 24px;color:#777777;font-size:12px;line-height:1.6">ZynvoSocial &middot; zynvosocial.com<br>You&rsquo;re receiving this because you registered for an event.${
      input.unsubscribeUrl
        ? ` <a href="${escape(input.unsubscribeUrl)}" style="color:#777777">Unsubscribe</a>`
        : ''
    }</div></div></div></body></html>`;

  return {
    subject: `You're registered: ${input.eventName}`,
    text,
    html,
  };
}
