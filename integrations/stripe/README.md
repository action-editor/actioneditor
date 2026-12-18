# Stripe

A payment method: card payments through Stripe Checkout, embedded
in the checkout sheet. A monthly plan is a Stripe subscription; a one-time purchase (none on sale
now) is a single payment.

**Optional.** Without `PUBLIC_STRIPE_PUBLISHABLE_KEY` and `STRIPE_SECRET_KEY` the checkout
sheet does not offer it. With them it sells every catalog entry: the price is the catalog's, sent
with each checkout, so nothing is set up per plan in Stripe.

## Who owns what

- **Core** (`lib/payments`) owns the catalog and prices, the record (`payment_subscriptions`,
  `payment_orders`, `payment_events`), the status words, and what a payment does to the plan
  (entitlements, lifetime licences, the `paid` marketing event).
- **This integration** talks to Stripe and reports what happened: `reportSubscription`,
  `reportSubscriptionPayment`, `reportOrder`. Stripe's statuses are mapped to core's words in
  `events.ts` (`stripeSubscriptionStatus`).

## How a purchase runs

1. The button (`client.tsx`) loads Stripe.js and asks `POST /api/stripe/checkout/create` for a
   Checkout Session: `ui_mode: embedded`, the catalog's price inline, the signed-in account and
   product in the session's metadata and on the subscription or payment it makes.
2. Stripe's form takes the card inside the sheet. When it says the buyer finished, the button
   calls `POST /api/stripe/checkout/confirm`, which reads the session from Stripe, reports it to
   core and answers the account's features.
3. The webhook reports the same things again (harmless) and everything later: renewals, failed
   payments, cancellations, refunds and disputes.

Ids: a subscription's row id is Stripe's (`sub_…`). An order's row id is the Checkout Session
(`cs_…`) and its `payment_ref` the PaymentIntent (`pi_…`), which is how a refund finds it.

## Setup

1. Set `PUBLIC_STRIPE_PUBLISHABLE_KEY` and `STRIPE_SECRET_KEY` (test keys first).
2. In Stripe, add a webhook endpoint for `<origin>/api/stripe/webhook` with these events, and put
   its signing secret in `STRIPE_WEBHOOK_SECRET`. Unset, the route refuses every request.
   - `checkout.session.completed`, `checkout.session.async_payment_succeeded`
   - `customer.subscription.created`, `customer.subscription.updated`,
     `customer.subscription.deleted`
   - `invoice.paid`, `invoice.payment_failed`
   - `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`
3. Optional: turn on the customer portal's login link and put it in `STRIPE_PORTAL_URL`; the plan
   screen then links to it as where a buyer manages their card.

Any API version works on the account and the endpoint: every request names
`STRIPE_API_VERSION` (`api.ts`), and an event's object is read again through the API before it is
used, so a payload in another version's shape is never read.

## What to know

- **Cancelling** from the app sets the subscription to end with the paid period
  (`cancel_at_period_end`); the buyer keeps access until then.
- **A full refund** of the month that is running ends access at once and cancels the subscription
  in Stripe, so it is not billed again. A full refund of a month already over changes nothing.
- **A partial refund** changes nothing.
- **A dispute** ends access and cancels the subscription in Stripe when the buyer's bank opens it.
  - **Lost:** it stays that way.
  - **Won:** the buyer was billed and we kept the money, so they get back the days they had paid
    for and lost, plus 14 more (`DISPUTE_WON_BONUS_DAYS`), counted from the day it is won. Billing
    stays off: the row becomes a prepaid period (`auto_renews` false) that simply ends, core's
    reminders (`lib/payments/prepaid-reminder.ts`) tell them 7 days before, 3 days before and on
    the last day, and they subscribe again to go on.
  - A disputed one-time purchase is taken back when it opens and given back when it is won.
- Each checkout makes a product in Stripe named after the plan (an inline price needs one).

## Files

- `api.ts`: the REST client (plain `fetch`, form encoding, one pinned API version), the Checkout
  Session's parameters, the webhook signature check.
- `events.ts`: checkout sessions and webhook events → core reports.
- `method.ts`: the `PaymentMethod` core's checkout and billing use (what it sells, cancel, manage).
- `client.tsx`: the checkout button (Stripe.js, embedded Checkout); drawn by
  `components/checkout-methods.tsx`.
- `routes/`: re-exported from `app/api/stripe/**` (checkout create and confirm, webhook).

Tests: `test/stripe-payments.test.ts`, `test/payment-methods.test.ts`.
