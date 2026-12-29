# PayPal

A payment method. Monthly plans are PayPal subscriptions; one-time
purchases (none on sale now) are PayPal orders.

**Optional.** Without `PUBLIC_PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET` the checkout sheet
does not offer PayPal. A monthly plan of the fixed catalog is offered only when its
`PUBLIC_PAYPAL_PLAN_<key>` is set. A monthly product made in /admin → Access needs nothing more:
its PayPal plan is made at its first sale and kept on the product (`access-plans.ts`).

## Who owns what

- **Core** (`lib/payments`) owns the catalog and prices, the record (`payment_subscriptions`,
  `payment_orders`, `payment_events`), the status words, and what a payment does to the plan
  (entitlements, lifetime licences, the `paid` marketing event).
- **This integration** talks to PayPal and reports what happened: `reportSubscription`,
  `reportSubscriptionPayment`, `reportOrder`. PayPal's upper-case statuses are mapped to core's
  words in `events.ts` (`paypalSubscriptionStatus`).

## What grants

The client id is public, and PayPal's browser SDK can make, change and capture an order (or start
and revise a subscription) with nothing else. So nothing is granted on PayPal's word that an order
or subscription names our product and a buyer (`checks.ts`):

- **Only what the server started.** The create routes store a pending row (`payment_orders`,
  `payment_subscriptions`) with the buyer, the product and the price asked for. The capture route,
  the confirm route and the webhook refuse anything without one. The buyer, product and plan are
  the row's, never PayPal's copy: a subscription revised onto another plan keeps its product.
- **Only for the money asked for.** An order is captured only while PayPal still shows the stored
  product, buyer, amount, currency and receiving account (kept when the order was made), and is
  paid only when the capture is that amount, compared in cents. A price the owner changes after
  the order started does not matter: the price asked for then is the one compared. A subscription
  leaves `pending` only when PayPal shows it bills the stored price: its billing cycles
  (`?fields=plan`), its last payment, or its first sale event.
- **A refusal grants nothing and refunds nothing.** It is written to the server log and to
  `payment_events` as `order.refused` / `subscription.refused` (provider `paypal`, once per id and
  reason, the reason and PayPal's object in `payload`), for the owner to look at and refund or
  grant by hand.

A subscription made from PayPal's own plan link, or matched to an account only by the
subscriber's email, is no longer taken: start it from the app.

## Setup

1. Create a REST app (sandbox or live) and set the env vars in `.env.example` / `manifest.ts`.
2. Run `ensurePayPalCatalog()` and `ensurePayPalWebhook()` (`setup.ts`) once; put the plan ids in
   `PUBLIC_PAYPAL_PLAN_*` and the webhook id in `PAYPAL_WEBHOOK_ID`.
3. A webhook made before the dispute events were added does not have them (`ensurePayPalWebhook`
   leaves an existing webhook as it is): add `CUSTOMER.DISPUTE.CREATED` and
   `CUSTOMER.DISPUTE.RESOLVED` to it in the PayPal dashboard. The full list is
   `PAYPAL_WEBHOOK_EVENTS` (`setup.ts`).

## Money taken back

Core's rules (`lib/payments`), the same as Stripe's:

- **A full refund** of the month that is running ends access at once and cancels the PayPal
  subscription, so it is not billed again. A full refund of a month already over changes nothing.
- **A partial refund** changes nothing, for a subscription or a one-time purchase.
- **A dispute** (`CUSTOMER.DISPUTE.CREATED`, or PayPal reversing the payment) ends access and
  cancels the PayPal subscription when it opens.
  - **Resolved for the buyer, or with a payout to them:** it stays that way.
  - **Resolved for us, or withdrawn by the buyer:** they get back the days they had paid for and
    lost, plus 14 more (`DISPUTE_WON_BONUS_DAYS`), counted from the day it closes. Billing stays
    off: the row becomes a prepaid period (`auto_renews` false) that simply ends, core's reminders
    (`lib/payments/prepaid-reminder.ts`) tell them 7 days before, 3 days before and on the last
    day, and they subscribe again to go on.
  - A disputed one-time purchase is taken back when it opens and given back when it is won.
- The dispute is read from PayPal (`GET /v1/customer/disputes/{id}`) when the REST app has the
  Disputes permission, and from the webhook's own copy when it does not.

## Files

- `api.ts`: the REST client (token, orders, subscriptions, refunds, webhook signature check).
- `plans.ts`: PayPal plan ids per product, sandbox or live, the autopay page.
- `access-plans.ts`: the plan behind a site owner's own monthly product, made when it first sells.
- `checks.ts`: what a payment must match before it grants (pure).
- `orders.ts`: a one-time purchase: start (the pending row) and capture (the checks).
- `events.ts`: webhook events → core reports.
- `method.ts`: the `PaymentMethod` core's checkout and billing use (what it sells, cancel, manage).
- `client.tsx`: the checkout button (PayPal JS SDK); drawn by `components/checkout-methods.tsx`.
- `routes/`: re-exported from `app/api/paypal/**` (orders, subscriptions, webhook).

Tests: `test/paypal-plans.test.ts`, `test/paypal-webhook.test.ts`, `test/paypal-reversals.test.ts`,
`test/paypal-paid-checks.test.ts`,
`test/payment-methods.test.ts`.
