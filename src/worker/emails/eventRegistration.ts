import { plainEmail } from './transactional';

// Registration confirmation: transactional, so short and plain with one link
// (see ./transactional.ts).

export interface EventRegistrationEmailInput {
  firstName: string;
  eventName: string;
  clubName?: string;
  eventDate?: string;
  eventVenue?: string;
  eventUrl?: string;
  playStoreUrl: string;
}

export function eventRegistrationEmail(input: EventRegistrationEmailInput) {
  const appUrl = new URL(input.playStoreUrl);
  if (appUrl.protocol !== 'https:')
    throw new Error('PLAY_STORE_URL must use HTTPS');
  if (input.eventUrl && new URL(input.eventUrl).protocol !== 'https:')
    throw new Error('eventUrl must use HTTPS');

  const firstName = input.firstName.trim() || 'there';
  const lines = [
    input.clubName
      ? `You're registered for ${input.eventName} with ${input.clubName}.`
      : `You're registered for ${input.eventName}.`,
  ];
  const details = [
    input.eventDate && `When: ${input.eventDate}`,
    input.eventVenue && `Where: ${input.eventVenue}`,
  ].filter(Boolean) as string[];
  if (details.length) lines.push(details.join('. ') + '.');
  lines.push(
    input.eventUrl
      ? 'Any change to the time or venue will show on the event page.'
      : 'Your QR pass and any change to the time or venue will show in the Zynvo app.'
  );

  return plainEmail({
    subject: `You're registered: ${input.eventName}`,
    greeting: `Hi ${firstName},`,
    lines,
    link: input.eventUrl
      ? { label: 'Event page', url: input.eventUrl }
      : { label: 'Get the Zynvo app', url: input.playStoreUrl },
    note: 'See you there. Reply to this email if you have any questions.',
  });
}
