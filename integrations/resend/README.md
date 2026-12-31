# Resend

A transport for the email the app sends itself: sign-in codes (`lib/auth/email-code.ts`), telling
someone that a team's owner gave their address a seat, and reminding the buyer of a prepaid month
before it ends (`lib/payments/prepaid-reminder.ts`). When a seat email bounces, Resend's webhook
tells us, and the seat can open again.

**Optional.** Without `RESEND_API_KEY`, nothing is sent: the screens that add a seat say so (seats
are still given), and the reminder run does nothing. Supabase Auth then sends the sign-in codes
itself, from its own SMTP settings and with its own template, as it does when one could not be sent
from here. That template starts out with a link and no code, while the sign-in page asks for the
code: put `{{ .Token }}` into it. The link leads to this site only when its address is named (below)
and is among the Redirect URLs in Supabase Auth's settings.

A sign-in email also has a link, on the domain the person is signing in on. A server of your own has
to know that the domain is yours: name it in `PUBLIC_APP_URL` or in /admin → Site → Address
(`linkOrigin` in `lib/site/app-origin.ts`). Until then the email carries the code alone.

## Who owns what

- **The core** (`lib/email/send.ts`) decides who an email is from (`AUTH_EMAIL_FROM` and the site's
  name), what it says, its idempotency key and its tags. `sendEmail()` and `emailSendingOn()` are
  what features call. `lib/email/delivery.ts` decides what a delivery problem means: only a seat
  email's means anything (`lib/team/seat-bounce.ts`).
- **This integration** sends a message through Resend's API (`send.ts`), checks a webhook's Svix
  signature and turns Resend's events into the core's `EmailDeliveryReport` (`webhook.ts`).

## Adding another transport

Core picks the transport from a list (`lib/email/transports.ts`), so nothing that sends email
names Resend.

1. Make `integrations/<id>/` (kind `email`) with a `send.ts` that exports an `EmailTransport`
   (`lib/email/types.ts`): `id`, `label`, `configured(env)` and `send(message)`, which returns true
   when the message was taken or its idempotency key was already used, and never throws.
2. Export it from the folder's `index.ts` and add it to `ALL_EMAIL_TRANSPORTS`.
3. If the provider reports bounces, give it a webhook route that turns them into the core's
   `EmailDeliveryReport` and calls `handleEmailDeliveryReport` (`lib/email/delivery.ts`), as
   `routes/webhook.ts` does here.

The first transport that is set up is used. `EMAIL_TRANSPORT` names one when several are, or is
`none` to send nothing.

## Setup

1. Verify the sending domain in Resend and set `AUTH_EMAIL_FROM` to an address on it.
2. Set `RESEND_API_KEY`.
3. Add a webhook in Resend for `email.bounced`, `email.suppressed`, `email.complained` and
   `email.failed`, pointing at `<origin>/api/resend/webhook`, and put its signing secret in
   `RESEND_WEBHOOK_SECRET`. Unset, the route refuses every request.

## Files

- `send.ts`: `resendEmailTransport` (what core lists), `sendWithResend` (one request; a 409 for a
  repeated idempotency key counts as sent; never throws), `resendConfigured`.
- `webhook.ts`: `verifyResendWebhook` (Svix signature, 5-minute window),
  `deliveryReportFromResendEvent`.
- `routes/webhook.ts`: the handler mounted at `/api/resend/webhook`.
- `index.ts`: what core imports.

Tests: `test/team-seats.test.ts`, `test/email-transports.test.ts`.
