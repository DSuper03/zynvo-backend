import { firstNameOf, plainEmail } from './transactional';

// Account verification. Short and plain so Gmail treats it as a personal,
// transactional message (see ./transactional.ts).

export const signupVerificationEmail = (name: string, verificationUrl: string) =>
  plainEmail({
    subject: 'Verify your Zynvo account',
    greeting: `Hi ${firstNameOf(name)},`,
    lines: ['Thanks for signing up for Zynvo. Please confirm your email address to finish creating your account.'],
    link: { label: 'Verify your email', url: verificationUrl },
    note: "This link expires in 24 hours. If you didn't sign up, you can ignore this email.",
  });

export const resendVerificationEmail = (name: string, verificationUrl: string) =>
  plainEmail({
    subject: 'Verify your Zynvo account',
    greeting: `Hi ${firstNameOf(name)},`,
    lines: ['Here is a new link to confirm your email address for Zynvo.'],
    link: { label: 'Verify your email', url: verificationUrl },
    note: "This link expires in 24 hours. If you didn't ask for it, you can ignore this email.",
  });
