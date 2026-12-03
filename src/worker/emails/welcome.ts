const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!
  );

export function welcomeEmail(firstName: string, playStoreUrl: string) {
  const url = new URL(playStoreUrl);
  if (url.protocol !== 'https:')
    throw new Error('PLAY_STORE_URL must use HTTPS');
  const greeting = `Hey ${firstName}, great to have you on ZYNVO!`;
  const content =
    'Discover college club events and register in one tap. Follow clubs from your campus and others to see what\u2019s happening next.';
  return {
    subject: 'Find your people. Make some plans. Welcome to ZYNVO',
    text: `${greeting}\n\n${content}\n\nGet the ZYNVO app: ${playStoreUrl}\nExplore events on the web: https://www.zynvosocial.com\n\n\u2014 Team ZYNVO\nJust hit reply if you have questions.\n\nZYNVO \u00b7 zynvosocial.com`,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#f5f5f5;font-family:Arial,sans-serif;color:#0A0A0A"><div style="max-width:560px;margin:0 auto;padding:28px 20px;background:#ffffff"><div style="font-weight:bold;font-size:24px;background:#0A0A0A;color:#FFD23F;padding:16px">ZYNVO</div><h1 style="font-size:24px;line-height:1.4">${escape(greeting)}</h1><p style="font-size:16px;line-height:1.6">${content.replace(/\u2019/g, '&rsquo;')}</p><p style="padding:16px 0"><a href="${escape(playStoreUrl)}" style="display:inline-block;background:#FFD23F;color:#0A0A0A;padding:16px 24px;border-radius:8px;text-decoration:none;font-weight:bold">Get the ZYNVO app</a></p><p><a href="https://www.zynvosocial.com" style="color:#0A0A0A">Explore events on the web</a></p><p style="line-height:1.6">&mdash; Team ZYNVO<br>Just hit reply if you have questions.</p><p style="font-size:12px;color:#666;padding-top:24px">ZYNVO &middot; zynvosocial.com</p></div></body></html>`,
  };
}
