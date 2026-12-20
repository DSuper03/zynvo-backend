import { escapeHtml } from '../mail';

// Emails for core-team "add by email". All interpolated values are escaped.

const layout = (heading: string, body: string, ctaLabel: string, ctaUrl: string, footer: string): string => `
  <!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="font-family: Arial, sans-serif; padding: 16px; margin: 0; color: #0A0A0A;">
    <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: auto; background-color: #ffffff; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
      <tr>
        <td style="padding: 24px;">
          <p style="font-weight: bold; letter-spacing: 1px;">ZYNVO</p>
          <h2 style="color: #333333;">${heading}</h2>
          ${body}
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

const p = (text: string) => `<p style="color: #555555; font-size: 16px; line-height: 1.6;">${text}</p>`;

/** Sent to an existing user who was just added to a club's core team. */
export const coreTeamAddedEmail = (opts: { clubName: string; inviterName: string; url: string }) => ({
  subject: `You're now on the ${opts.clubName} core team`,
  html: layout(
    `Welcome to the core team 🎉`,
    p(`<strong>${escapeHtml(opts.inviterName)}</strong> added you to the core team of <strong>${escapeHtml(opts.clubName)}</strong> on Zynvo.`) +
      p(`You can now help manage the club's events and download participant CSVs.`),
    'Open the club',
    opts.url,
    `If you weren't expecting this, you can ignore this email or ask the club head to remove you.`,
  ),
  text: `${opts.inviterName} added you to the core team of ${opts.clubName} on ZYNVO.\n\nYou can now help manage the club's events and participant lists.\n\nOpen the club: ${opts.url}\n\nIf you weren't expecting this, contact the club head.`,
});

/** Sent to an email with no verified Zynvo account. */
export const coreTeamInviteEmail = (opts: { clubName: string; inviterName: string; url: string; expiresAt: Date }) => ({
  subject: `You're invited to the ${opts.clubName} core team on Zynvo`,
  html: layout(
    `You've been invited 👋`,
    p(`<strong>${escapeHtml(opts.inviterName)}</strong> invited you to join the core team of <strong>${escapeHtml(opts.clubName)}</strong> on Zynvo.`) +
      p(`Sign up (or sign in) with <strong>this email address</strong> and verify it, and you'll be added automatically.`),
    'Accept invite',
    opts.url,
    `This invite expires on ${escapeHtml(opts.expiresAt.toUTCString())}. If you weren't expecting it, you can ignore this email.`,
  ),
  text: `${opts.inviterName} invited you to join the core team of ${opts.clubName} on ZYNVO.\n\nSign up or sign in with this email address and verify it to accept the invite.\n\nAccept the invite: ${opts.url}\n\nThis invite expires on ${opts.expiresAt.toUTCString()}. If you weren't expecting it, ignore this email.`,
});

export const coreTeamRemovedEmail = (opts: { clubName: string; url: string }) => ({
  subject: `Your core-team access to ${opts.clubName} changed`,
  html: layout(
    'Your club role changed',
    p(`Your core-team access to <strong>${escapeHtml(opts.clubName)}</strong> on ZYNVO was removed. You remain a club member unless you leave separately.`),
    'View the club',
    opts.url,
    'If you think this change was unexpected, contact the club head.',
  ),
  text: `Your core-team access to ${opts.clubName} on ZYNVO was removed. You remain a club member unless you leave separately.\n\nView the club: ${opts.url}\n\nIf you think this change was unexpected, contact the club head.`,
});

export const clubMemberRemovedEmail = (opts: { clubName: string; url: string }) => ({
  subject: `Your membership in ${opts.clubName} changed`,
  html: layout(
    'Club membership updated',
    p(`Your membership in <strong>${escapeHtml(opts.clubName)}</strong> on ZYNVO was removed by a club head.`),
    'View the club',
    opts.url,
    'If you think this change was unexpected, contact the club head.',
  ),
  text: `Your membership in ${opts.clubName} on ZYNVO was removed by a club head.\n\nView the club: ${opts.url}\n\nIf you think this change was unexpected, contact the club head.`,
});

export const ownershipTransferredEmail = (opts: {
  clubName: string;
  counterpartName: string;
  url: string;
  role: 'new_owner' | 'previous_owner';
}) => {
  const isNewOwner = opts.role === 'new_owner';
  const subject = isNewOwner
    ? `You're now the club head of ${opts.clubName}`
    : `Club ownership changed for ${opts.clubName}`;
  const message = isNewOwner
    ? `<strong>${escapeHtml(opts.counterpartName)}</strong> transferred club-head authority for <strong>${escapeHtml(opts.clubName)}</strong> to you. You can now manage club settings and its core team.`
    : `You transferred club-head authority for <strong>${escapeHtml(opts.clubName)}</strong> to <strong>${escapeHtml(opts.counterpartName)}</strong>.`;
  const plain = isNewOwner
    ? `${opts.counterpartName} transferred club-head authority for ${opts.clubName} to you. You can now manage club settings and its core team.`
    : `You transferred club-head authority for ${opts.clubName} to ${opts.counterpartName}.`;
  return {
    subject,
    html: layout(
      isNewOwner ? 'You are the new club head' : 'Club authority transferred',
      p(message),
      'Open the club',
      opts.url,
      isNewOwner
        ? 'If you did not expect this change, contact the previous club head.'
        : 'If you did not make this change, contact ZYNVO support.',
    ),
    text: `${plain}\n\nOpen the club: ${opts.url}\n\n${isNewOwner ? 'If you did not expect this change, contact the previous club head.' : 'If you did not make this change, contact ZYNVO support.'}`,
  };
};

export const coreInviteAcceptedEmail = (opts: { clubName: string; memberName: string; url: string }) => ({
  subject: `${opts.memberName} joined the ${opts.clubName} core team`,
  html: layout(
    'Core-team invite accepted',
    p(`<strong>${escapeHtml(opts.memberName)}</strong> signed in and joined the core team of <strong>${escapeHtml(opts.clubName)}</strong> on ZYNVO.`),
    'Open the club',
    opts.url,
    'You received this because you invited this person to your club core team.',
  ),
  text: `${opts.memberName} signed in and joined the core team of ${opts.clubName} on ZYNVO.\n\nOpen the club: ${opts.url}\n\nYou received this because you invited this person to your club core team.`,
});

export const coreInviteRevokedEmail = (opts: { clubName: string; url: string }) => ({
  subject: `The core-team invite for ${opts.clubName} was cancelled`,
  html: layout(
    'Core-team invite cancelled',
    p(`The pending invitation to join <strong>${escapeHtml(opts.clubName)}</strong> on ZYNVO was cancelled by the club head.`),
    'View the club',
    opts.url,
    'If you think this was unexpected, contact the club head.',
  ),
  text: `The pending invitation to join ${opts.clubName} on ZYNVO was cancelled by the club head.\n\nView the club: ${opts.url}\n\nIf you think this was unexpected, contact the club head.`,
});
