# Express-app

Get started with express

## For production
1. Run `npm run build`
2. Run `npm run start`

## For Testing
`npm run dev`

## Deploying on Render

- **Start Command must be** `npm run start` (runs compiled `dist/index.js`). Do **not** use `npm run dev` in production — it uses ts-node/nodemon and will run out of memory.
- Health check path: `/health`. Do not hardcode port 8000 in the health check URL; Render assigns `PORT` (e.g. 10000) and the app binds to `process.env.PORT`.
- You can use the included `render.yaml` (Blueprint) so the service uses the correct build and start commands.


## Welcome product email (Cloudflare Worker)

Authentication and Clerk OTP, verification, and password emails are unchanged.
Product emails use fetch to the Zoho India CPaaS endpoint, one recipient per
request, with a 10 second timeout. The account currently permits 100 emails/day.

Deployment:
1. Apply the database migration before deploying: `npx prisma migrate deploy`.
2. Set secrets: `npx wrangler secret put ZEPTOMAIL_TOKEN` and
   `npx wrangler secret put CLERK_WEBHOOK_SECRET` (use `--env production`
   or `--env staging` when deploying that named environment).
3. Review `wrangler.toml` vars for the target environment and deploy the Worker.
   `ZEPTOMAIL_API_URL` defaults to `https://cpaas.zoho.in/v1.1/email`;
   `MAIL_FROM="Zynvo <team@zynvosocial.com>"` (the display name is part of
   the value; a bare address also works),
   `MAIL_REPLY_TO=team@zynvosocial.com`. Set `PLAY_STORE_URL` to your Play Store
   listing (the checked-in value matches the existing app link). Set
   `WELCOME_EMAIL_ENABLED=true`; set it to `false` to stop welcome sends.
   `.env.example` documents placeholders; local Wrangler development uses
   `.dev.vars` with these values. Never commit secrets.
4. In Clerk Dashboard, select the application and correct instance (development
   or production), open **Webhooks**, click **Add Endpoint**, and enter
   `https://<your-worker-host>/webhooks/clerk`. Subscribe only to **user.created**
   and create the endpoint. Open it, reveal its **Signing Secret**, and set that
   value as `CLERK_WEBHOOK_SECRET` for the matching Worker environment.
5. Create a new test user through Clerk and inspect the endpoint delivery logs,
   Worker logs and recipient inbox. Replaying its event must not send again.

## Unsubscribe

Product and event email carry `List-Unsubscribe` and
`List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Gmail and Apple Mail show
the built-in Unsubscribe action; the footer link points to
`https://www.zynvosocial.com/unsubscribe?t=<signed token>`.

- The Worker serves `GET /unsubscribe` (confirmation page) and
  `POST /unsubscribe` (one-click, form or empty body). The Next.js app on
  `www.zynvosocial.com` proxies `/unsubscribe` to the Worker so the printed
  link resolves on the public domain.
- Tokens are `base64url(email).base64url(HMAC-SHA256)` signed with
  `UNSUBSCRIBE_SECRET`, falling back to `JWT_SECRET` when it is unset:
  `npx wrangler secret put UNSUBSCRIBE_SECRET`.
- Opt-outs are stored in `EmailUnsubscribe`. Every `marketing` send checks the
  table first and stays silent for addresses on it (security email is
  unaffected). Mark a send `marketing: true` to get the headers and the check.

Delivery policy: verified events are acknowledged with 200 immediately; sending
runs in Workers `waitUntil`. Invalid/unsigned signatures return 400. Missing
signing configuration returns 503. A separate PostgreSQL `WelcomeEmailDelivery`
row keyed by Clerk user ID handles events arriving before the app creates a User.
An atomic INSERT claims the user before sending; duplicates, including concurrent
requests, skip the send. `welcome_sent` becomes true only after HTTP 201/EM_104.
Failures log provider status/body (credentials redacted) and a Clerk user ID,
retain the claim, and do not ask Clerk to retry. This favors at-most-once attempts:
a crash or ambiguous provider timeout may lose a welcome email. Inspect false
rows and provider delivery history before manually removing a claim and replaying
an event, to avoid duplicate mail. Database failures before claiming are logged
and require manual replay too. This is not a durable queue or automatic retry system.

The reusable factory `createEmailSender(env)` returns
`sendEmail({ to, toName, subject, html, text, replyTo? })`; templates live under
`src/worker/emails`. No SMTP is used by this product-email path.
