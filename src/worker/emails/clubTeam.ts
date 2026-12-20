import { escapeHtml } from '../mail';

// Emails for club heads and parent/sub-club links. All interpolated values are escaped.

const layout = (heading: string, paragraphs: string[], ctaLabel: string, ctaUrl: string, footer: string): string => `
  <!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="font-family: Arial, sans-serif; padding: 16px; margin: 0; color: #0A0A0A;">
    <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: auto; background-color: #ffffff; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
      <tr>
        <td style="padding: 24px;">
          <p style="font-weight: bold; letter-spacing: 1px;">ZynvoSocial</p>
          <h2 style="color: #333333;">${heading}</h2>
          ${paragraphs.map((text) => `<p style="color: #555555; font-size: 16px; line-height: 1.6;">${text}</p>`).join('')}
          <p style="margin: 24px 0;">
            <a href="${escapeHtml(ctaUrl)}"
               style="background-color: #facc15; color: #000000; text-decoration: none; padding: 12px 24px; border-radius: 6px; font-weight: bold; display: inline-block;">
              ${ctaLabel}
            </a>
          </p>
          <p style="color: #888888; font-size: 13px; line-height: 1.6;">${footer}</p>
        </td>
      </tr>
    </table>
  </body></html>`;

const b = (s: string) => `<strong>${escapeHtml(s)}</strong>`;

export const clubHeadAddedEmail = (o: { clubName: string; title: string; inviterName: string; url: string }) => ({
  subject: `You're now ${o.title} of ${o.clubName}`,
  html: layout(
    `You're a head of ${escapeHtml(o.clubName)}`,
    [
      `${b(o.inviterName)} added you as ${b(o.title)} of ${b(o.clubName)} on ZynvoSocial.`,
      `You can now manage the club: its page, events, announcements, members and core team.`,
    ],
    'Open the club', o.url,
    `If you weren't expecting this, contact the other club heads or ignore this email.`,
  ),
  text: `${o.inviterName} added you as ${o.title} of ${o.clubName} on ZynvoSocial.\n\nYou can now manage the club: its page, events, announcements, members and core team.\n\nOpen the club: ${o.url}`,
});

export const clubHeadRemovedEmail = (o: { clubName: string; url: string }) => ({
  subject: `Your head role in ${o.clubName} changed`,
  html: layout(
    'Your club role changed',
    [`You are no longer a head of ${b(o.clubName)} on ZynvoSocial. You remain a club member unless you leave separately.`],
    'View the club', o.url,
    'If you think this was a mistake, contact the club founder.',
  ),
  text: `You are no longer a head of ${o.clubName} on ZynvoSocial. You remain a club member unless you leave separately.\n\nView the club: ${o.url}`,
});

export const clubLinkRequestEmail = (o: { childName: string; parentName: string; requesterName: string; url: string }) => ({
  subject: `${o.childName} wants to be listed under ${o.parentName}`,
  html: layout(
    'A club wants to join your club family',
    [
      `${b(o.requesterName)} asked to list ${b(o.childName)} as a sub-club of ${b(o.parentName)} on ZynvoSocial.`,
      `This only shows the connection on both club pages. ${b(o.parentName)} gets no control over ${b(o.childName)}, and the other way round.`,
      `Open your club page to approve or decline.`,
    ],
    'Review request', o.url,
    `You received this because you are a head of ${escapeHtml(o.parentName)}.`,
  ),
  text: `${o.requesterName} asked to list ${o.childName} as a sub-club of ${o.parentName} on ZynvoSocial.\n\nThis only shows the connection on both club pages; neither club gets control over the other.\n\nReview the request: ${o.url}`,
});

export const clubLinkDecisionEmail = (o: { childName: string; parentName: string; approved: boolean; url: string }) => ({
  subject: o.approved
    ? `${o.childName} is now listed under ${o.parentName}`
    : `${o.parentName} declined the sub-club request`,
  html: layout(
    o.approved ? 'Request approved' : 'Request declined',
    [o.approved
      ? `${b(o.childName)} now appears as a sub-club of ${b(o.parentName)} on ZynvoSocial.`
      : `The heads of ${b(o.parentName)} declined listing ${b(o.childName)} as a sub-club.`],
    'Open the club', o.url,
    'You received this because you sent the request.',
  ),
  text: o.approved
    ? `${o.childName} now appears as a sub-club of ${o.parentName} on ZynvoSocial.\n\nOpen the club: ${o.url}`
    : `The heads of ${o.parentName} declined listing ${o.childName} as a sub-club.\n\nOpen the club: ${o.url}`,
});
