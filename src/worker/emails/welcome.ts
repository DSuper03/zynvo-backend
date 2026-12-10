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

const intro =
  'Discover college club events and register in one tap. Follow clubs from your campus and others to see what\u2019s happening next.';

const steps = [
  ['Add your college', 'So you can find the clubs and events around you.'],
  ['Follow a few clubs', 'Pick the ones you like, on your campus or beyond.'],
  ['Register for your first event', 'One tap and you\u2019re on the list.'],
];

const features = [
  ['Team events', 'Create a team or join one and take part together.'],
  ['Event pass', 'Show your QR code at the entry to check in.'],
  ['Campus feed', 'Post, comment and see what others are up to.'],
];

const clubPitch =
  'Bring your club to ZynvoSocial to publish events and check people in with a QR scan.';

export function welcomeEmail(
  firstName: string,
  playStoreUrl: string,
  unsubscribeUrl?: string
) {
  const url = new URL(playStoreUrl);
  if (url.protocol !== 'https:')
    throw new Error('PLAY_STORE_URL must use HTTPS');
  const greeting = `Hey ${firstName}, great to have you on ZynvoSocial!`;

  const text = [
    greeting,
    intro,
    `Get the ZynvoSocial app: ${playStoreUrl}`,
    [
      'Start in three steps',
      ...steps.map(([title, detail], i) => `${i + 1}. ${title}: ${detail}`),
    ].join('\n'),
    [
      'Also on ZynvoSocial',
      ...features.map(([title, detail]) => `- ${title}: ${detail}`),
    ].join('\n'),
    `Running a club?\n${clubPitch}`,
    'Explore events on the web: https://www.zynvosocial.com',
    '\u2014 Team ZynvoSocial\nJust hit reply if you have questions.',
    unsubscribeUrl
      ? `Don\u2019t want these emails? Unsubscribe: ${unsubscribeUrl}`
      : '',
    'ZynvoSocial \u00b7 zynvosocial.com',
  ]
    .filter(Boolean)
    .join('\n\n');

  const heading = (value: string) =>
    `<h2 style="font-size:18px;line-height:1.4;margin:28px 0 12px">${value}</h2>`;
  const stepRows = steps
    .map(
      ([title, detail], i) =>
        `<tr><td valign="top" width="44" style="padding:0 0 16px"><div style="width:30px;height:30px;line-height:30px;border-radius:15px;background:#FFD23F;color:#0A0A0A;text-align:center;font-weight:bold;font-size:14px">${i + 1}</div></td><td valign="top" style="padding:0 0 16px;font-size:15px;line-height:1.5"><strong>${toHtml(title)}</strong><br><span style="color:#555555">${toHtml(detail)}</span></td></tr>`
    )
    .join('');
  const featureBlocks = features
    .map(
      ([title, detail]) =>
        `<div style="border-left:4px solid #FFD23F;padding:2px 0 2px 12px;margin:0 0 14px;font-size:15px;line-height:1.5"><strong>${toHtml(title)}</strong><br><span style="color:#555555">${toHtml(detail)}</span></div>`
    )
    .join('');

  return {
    subject: 'Find your people. Make some plans. Welcome to ZynvoSocial',
    text,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#f5f5f5;font-family:Arial,sans-serif;color:#0A0A0A"><div style="max-width:560px;margin:0 auto;padding:28px 20px;background:#ffffff"><div style="font-weight:bold;font-size:24px;line-height:40px;background:#0A0A0A;color:#FFD23F;padding:16px"><img src="https://www.zynvosocial.com/zynvo-new-logo.png" width="48" height="40" alt="" style="vertical-align:middle;border:0;border-radius:8px;margin-right:12px"><span style="vertical-align:middle">ZynvoSocial</span></div><h1 style="font-size:24px;line-height:1.4">${escape(greeting)}</h1><p style="font-size:16px;line-height:1.6">${toHtml(intro)}</p><p style="padding:16px 0"><a href="${escape(playStoreUrl)}" style="display:inline-block;background:#FFD23F;color:#0A0A0A;padding:16px 24px;border-radius:8px;text-decoration:none;font-weight:bold">Get the ZynvoSocial app</a></p>${heading('Start in three steps')}<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${stepRows}</table>${heading('Also on ZynvoSocial')}${featureBlocks}<div style="background:#0A0A0A;color:#ffffff;border-radius:8px;padding:18px;margin:28px 0"><div style="color:#FFD23F;font-weight:bold;font-size:17px">Running a club?</div><div style="font-size:15px;line-height:1.6;padding-top:6px">${toHtml(clubPitch)}</div></div><p><a href="https://www.zynvosocial.com" style="color:#0A0A0A">Explore events on the web</a></p><p style="line-height:1.6">&mdash; Team ZynvoSocial<br>Just hit reply if you have questions.</p><p style="font-size:12px;color:#666;padding-top:24px">ZynvoSocial &middot; zynvosocial.com${
      unsubscribeUrl
        ? ` &middot; <a href="${escape(
            unsubscribeUrl
          )}" style="color:#666">Unsubscribe</a>`
        : ''
    }</p></div></body></html>`,
  };
}
