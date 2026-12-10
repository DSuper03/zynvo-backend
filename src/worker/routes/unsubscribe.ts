import { Hono } from 'hono';
import type { Context } from 'hono';
import type { HonoEnv } from '../types';
import {
  isUnsubscribed,
  markUnsubscribed,
  unsubscribeMailto,
  verifyUnsubscribeToken,
} from '../lib/unsubscribe';

const router = new Hono<HonoEnv>();

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char]!
  );

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex, nofollow"><title>${escapeHtml(
    title
  )} &middot; ZynvoSocial</title></head><body style="margin:0;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif;color:#0A0A0A"><div style="max-width:520px;margin:0 auto;padding:48px 16px"><div style="background:#ffffff;border:1px solid #eeeeee;border-radius:8px;overflow:hidden"><div style="background:#0A0A0A;color:#FFD23F;padding:16px 20px;font-size:20px;font-weight:bold">ZynvoSocial</div><div style="padding:28px 24px"><h1 style="font-size:22px;line-height:1.35;margin:0 0 14px">${escapeHtml(
    title
  )}</h1>${body}</div></div><p style="text-align:center;color:#777777;font-size:12px;margin:20px 0 0">ZynvoSocial &middot; zynvosocial.com</p></div></body></html>`;
}

const para = (html: string, color = '#444444') =>
  `<p style="font-size:15px;line-height:1.6;color:${color};margin:0 0 18px">${html}</p>`;

function confirmPage(email: string, token: string) {
  return page(
    'Unsubscribe from ZynvoSocial email?',
    para(
      `You are about to stop product and event email at <strong>${escapeHtml(
        email
      )}</strong>.`
    ) +
      para(
        'Account security email such as password resets still reaches you.',
        '#777777'
      ) +
      `<form method="post" action="/unsubscribe?t=${encodeURIComponent(
        token
      )}" style="margin:0 0 18px"><button type="submit" style="display:inline-block;background:#FFD23F;color:#0A0A0A;border:0;border-radius:8px;padding:14px 24px;font-size:15px;font-weight:bold;cursor:pointer">Unsubscribe</button></form>` +
      para(
        `Changed your mind? <a href="https://www.zynvosocial.com" style="color:#0A0A0A">Back to ZynvoSocial</a>.`,
        '#777777'
      )
  );
}

function successPage(email: string) {
  return page(
    'You are unsubscribed',
    para(
      `<strong>${escapeHtml(
        email
      )}</strong> will no longer receive product or event email from ZynvoSocial.`
    ) +
      para(
        'Account security email such as password resets will still reach you.',
        '#777777'
      )
  );
}

function alreadyPage(email: string) {
  return page(
    'Already unsubscribed',
    para(
      `<strong>${escapeHtml(
        email
      )}</strong> is already off our product and event email list.`
    ) +
      para(
        'No further action is needed. Account security email still reaches you.',
        '#777777'
      )
  );
}

function invalidPage() {
  return page(
    'This link is not valid',
    para(
      'The unsubscribe link is incomplete or was changed in transit. Open the link from the email again, or write to us and we will remove you by hand.'
    ) +
      para(
        `Contact: <a href="${escapeHtml(
          unsubscribeMailto({})
        )}" style="color:#0A0A0A">team@zynvosocial.com</a>`,
        '#777777'
      )
  );
}

async function handleUnsubscribe(c: Context<HonoEnv>) {
  const token = c.req.query('t');
  let email: string | null = null;
  try {
    email = await verifyUnsubscribeToken(token, c.env);
  } catch {
    email = null;
  }
  if (!email) return c.html(invalidPage(), 400);

  const prisma = c.get('prisma');
  try {
    // Gmail's one-click POST carries `List-Unsubscribe=One-Click`; the body is
    // irrelevant because the signed token alone proves who is opting out.
    if (c.req.method === 'POST') {
      await markUnsubscribed(prisma as any, email);
      return c.html(successPage(email), 200);
    }
    const already = await isUnsubscribed(prisma as any, email);
    return c.html(
      already ? alreadyPage(email) : confirmPage(email, token!),
      200
    );
  } catch {
    return c.html(
      page(
        'Something went wrong',
        para(
          'We could not update your preferences just now. Please try again in a minute.'
        )
      ),
      500
    );
  }
}

router.get('/unsubscribe', handleUnsubscribe);
router.post('/unsubscribe', handleUnsubscribe);
router.get('/api/v1/unsubscribe', handleUnsubscribe);
router.post('/api/v1/unsubscribe', handleUnsubscribe);

export default router;
