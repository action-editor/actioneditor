# Resend

A transport for the email the app sends itself: telling someone that a team's owner gave their
address a seat, and reminding the buyer of a prepaid month before it ends
(`lib/payments/prepaid-reminder.ts`). When a seat email bounces, Resend's webhook tells us, and the
seat can open again.

**Optional.** Without `RESEND_API_KEY`, nothing is sent: the screens that add a seat say so (seats
are still given), and the reminder run does nothing.

Sign-in codes are separate: Supabase Auth sends them through Resend's SMTP, set in Supabase Auth's
SMTP settings. That uses the same Resend account and sender, but none of this
folder's code.

## Who owns what

- **The core** (`lib/email/send.ts`) decides who an email is from (`AUTH_EMAIL_FROM` and the app's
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
