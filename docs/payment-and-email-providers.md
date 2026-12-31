# Your own payment and email providers

For someone running their own install of this app. Payment methods and email are integrations
(`integrations/<id>/`, the rules in `integrations/AGENTS.md`): each is off until its keys are set,
and you only need the ones you use. The general setup is elsewhere: for an install on HighLevel AI
Studio, `docs/self-host-ai-studio.md`; for running this repository yourself (Supabase, `pnpm dev`),
`README.md` and `AGENTS.md`.

On AI Studio, "environment variables" below means the project's Cloud secrets, either one secret
per variable or one JSON secret per integration (`docs/self-host-ai-studio.md`, "One secret per
integration"). The `integration_settings` table is already in `supabase/schema.sql`, so the
migration step below is only for installs that run `pnpm db:migrate`.

## The setup page

Sign in with an address listed in `ADMIN_EMAILS` and open **Settings → Install setup**
(`/app/settings/setup`; on AI Studio installs, the **Payments & email** tab of `/admin`). For each payment and email provider it shows:

- the settings it needs, and whether each is set, missing or optional
- the webhook address to register with the provider
- **Test connection**, which asks the provider whether the keys are accepted (it creates nothing)

It never shows a secret. Nobody else can open it.

## Where keys are kept: choose one

| | Environment variables (default) | Entered on the setup page |
|---|---|---|
| Turn it on | Nothing to do | Set `SETTINGS_ENCRYPTION_KEY` (32+ random characters; `openssl rand -base64 48`) and redeploy |
| Where a key lives | `.env.local`, or your host's environment settings | The `integration_settings` table, encrypted with AES-256-GCM under `SETTINGS_ENCRYPTION_KEY` |
| Changing a key | Edit the variable and redeploy | Save it on the page; every server uses it within about 30 seconds |
| The setup page | Shows status, webhooks and tests | Also takes keys |
| Secrets in the database | None | Encrypted; the encryption key is only in the environment |

Either way no key is in the repository: `.env*` files are ignored by git, and `.env.example` holds
names only.

With keys entered on the page:

- An environment variable of the same name still wins, and the page says so. Remove the variable
  to use the stored value.
- Only the settings of payment and email providers and of the search store
  (`TURBOPUFFER_API_KEY`, `TURBOPUFFER_REGION`: `integrations/turbopuffer/README.md`) can be
  stored, plus `PAYMENT_METHODS`, `EMAIL_TRANSPORT` and `AUTH_EMAIL_FROM`. Database keys, session secrets and everything else stay
  environment variables.
- Keep `SETTINGS_ENCRYPTION_KEY` safe. Without it the stored keys cannot be read; after changing
  it, enter them again.
- USDC (AgentCash) reads its keys when the server starts, so its keys are environment variables
  in both modes.
- The `integration_settings` table is part of `supabase/schema.sql`. On AI Studio, the **Database** tab
  of `/admin` has already created it.

## The providers

| Provider | Kind | Needs | Setup |
|---|---|---|---|
| PayPal | Payment | Client id and secret, a webhook, a plan id per monthly plan of the fixed catalog (products made in /admin → Access need none) | `integrations/paypal/README.md` |
| Stripe | Payment (cards) | Publishable and secret keys, a webhook signing secret | `integrations/stripe/README.md` |
| USDC (AgentCash) | Payment | A payee wallet, Coinbase Developer Platform keys | `integrations/agentcash/README.md` |
| Resend | Email | An API key, a verified sending domain | `integrations/resend/README.md` |

- `PAYMENT_METHODS` (a comma list of ids, or `none`) narrows which payment methods are offered.
  Unset offers every one that is set up.
- `EMAIL_TRANSPORT` names the email provider, or `none` to send no email. Unset uses the first
  one that is set up. With no provider, the app sends no email and says so nowhere else.
- Name your site's public address before you take payments, in `PUBLIC_APP_URL` or in `/admin` →
  **Site** → **Address**: the reminder email before a prepaid month ends links to its `/upgrade`
  page. A server of your own that names none does not send that reminder (the cron counts it as
  failed). There is no built-in address.
- Plans are enforced unless `ENTITLEMENTS_ENFORCE=0`, which only logs what would be refused: use
  it to try an install out, not on a site that charges.
- Each webhook secret (`STRIPE_WEBHOOK_SECRET`, `RESEND_WEBHOOK_SECRET`, `BEEHIIV_WEBHOOK_TOKEN`) is
  a long random value of its own, never one used elsewhere. A route whose secret is unset refuses
  every request.

## A provider that is not here

Both kinds are plugins with a small contract:

- **Payment:** a folder with a `PaymentMethod` (`lib/payments/types.ts`), its routes and a checkout
  button, registered in `lib/payments/methods.ts` and `components/checkout-methods.tsx`. It
  reports payments to core (`lib/payments`), which owns prices, plans, refunds and reminders.
  Stripe is the newest example.
- **Email:** an `EmailTransport` (`lib/email/types.ts`: `id`, `label`, `configured`, `send`) added
  to `ALL_EMAIL_TRANSPORTS` in `lib/email/transports.ts`. `integrations/resend/README.md` has the
  steps.

List the new provider's settings in its `manifest.ts` and the setup page shows them, with no
change to the page. Add a test for the **Test connection** button in `lib/settings/checks.ts`.
