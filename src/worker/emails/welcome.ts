import { plainEmail } from './transactional';

// Welcome email, sent once after sign-up. Kept short with a single link so
// Gmail treats it as a personal message rather than a promotion.
export function welcomeEmail(firstName: string, playStoreUrl: string) {
  const url = new URL(playStoreUrl);
  if (url.protocol !== 'https:')
    throw new Error('PLAY_STORE_URL must use HTTPS');

  return plainEmail({
    subject: 'Welcome to Zynvo',
    greeting: `Hi ${firstName.trim() || 'there'},`,
    lines: [
      "Thanks for joining Zynvo. You can now find club events from your college and others, and register in one tap.",
      'The app also gives you your event QR pass and live updates.',
      'If you have any questions, just reply to this email.',
    ],
    link: { label: 'Get the Zynvo app', url: playStoreUrl },
  });
}
