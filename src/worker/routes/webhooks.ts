import { Hono } from 'hono';
import { Webhook } from 'svix';
import type { HonoEnv } from '../types';
import { createEmailSender } from '../lib/email';
import { unsubscribeUrl } from '../lib/unsubscribe';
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
      let stage = 'template';
      try {
        const firstName = data.first_name?.trim() || 'there';
        const template = welcomeEmail(
          firstName,
          env.PLAY_STORE_URL || '',
          await unsubscribeUrl(email, env)
        );
        // Claim before contacting the provider: concurrent deliveries cannot both send.
        stage = 'claim';
        const claimed =
          await db.$executeRaw`INSERT INTO "WelcomeEmailDelivery" ("clerkId", "welcome_sent") VALUES (${data.id}, false) ON CONFLICT ("clerkId") DO NOTHING`;
        if (!claimed) return;
        stage = 'send';
        await createEmailSender(env, db)({
          to: email,
          toName: firstName,
          marketing: true,
          ...template,
        });
        stage = 'mark_sent';
        await db.$executeRaw`UPDATE "WelcomeEmailDelivery" SET "welcome_sent" = true WHERE "clerkId" = ${data.id}`;
      } catch (error) {
        // A fetch rejection/timeout has no HTTP response. Keep its reason visible
        // without ever exposing credentials, even if an error echoes them.
        let detail =
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : 'Unknown error';
        for (const secret of [
          env.ZEPTOMAIL_TOKEN,
          env.CLERK_WEBHOOK_SECRET,
          env.HYPERDRIVE?.connectionString,
        ]) {
          if (secret) detail = detail.split(secret).join('[REDACTED]');
        }
        console.error('Welcome email failed; manual follow-up required', {
          clerkId: data.id,
          stage,
          error: detail.slice(0, 2000),
        });
      }
    })()
  );
  return c.json({ ok: true });
});
export default router;
