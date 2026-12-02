import { Hono } from 'hono';
import { Webhook } from 'svix';
import type { HonoEnv } from '../types';
import { createEmailSender } from '../lib/email';
import { welcomeEmail } from '../emails/welcome';

type CreatedUser = {
  type: string;
  data: {
    id: string;
    first_name?: string | null;
    primary_email_address_id: string;
    email_addresses: { id: string; email_address: string }[];
  };
};
const router = new Hono<HonoEnv>();
router.post('/clerk', async (c) => {
  let event: CreatedUser;
  if (!c.env.CLERK_WEBHOOK_SECRET)
    return c.json({ error: 'Webhook not configured' }, 503);
  try {
    const body = await c.req.text();
    new Webhook(c.env.CLERK_WEBHOOK_SECRET).verify(body, {
      'svix-id': c.req.header('svix-id') || '',
      'svix-timestamp': c.req.header('svix-timestamp') || '',
      'svix-signature': c.req.header('svix-signature') || '',
    });
    event = JSON.parse(body) as CreatedUser;
  } catch {
    return c.json({ error: 'Invalid webhook signature' }, 400);
  }
  if (event.type !== 'user.created' || c.env.WELCOME_EMAIL_ENABLED !== 'true')
    return c.json({ ok: true });
  const data = event.data;
  const email = data?.email_addresses?.find(
    (e) => e.id === data.primary_email_address_id
  )?.email_address;
  if (!data?.id || !email)
    return c.json({ error: 'Missing user or primary email' }, 400);
  const db = c.get('prisma');
  const env = c.env;
  c.executionCtx.waitUntil(
    (async () => {
      try {
        const firstName = data.first_name?.trim() || 'there';
        const template = welcomeEmail(firstName, env.PLAY_STORE_URL || '');
        // Claim before contacting the provider: concurrent deliveries cannot both send.
        const claimed =
          await db.$executeRaw`INSERT INTO "WelcomeEmailDelivery" ("clerkId", "welcome_sent") VALUES (${data.id}, false) ON CONFLICT ("clerkId") DO NOTHING`;
        if (!claimed) return;
        await createEmailSender(env)({
          to: email,
          toName: firstName,
          ...template,
        });
        await db.$executeRaw`UPDATE "WelcomeEmailDelivery" SET "welcome_sent" = true WHERE "clerkId" = ${data.id}`;
      } catch {
        console.error('Welcome email failed; manual follow-up required', {
          clerkId: data.id,
        });
      }
    })()
  );
  return c.json({ ok: true });
});
export default router;
