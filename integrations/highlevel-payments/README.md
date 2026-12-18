# HighLevel payments

A payment method: the buyer pays
a HighLevel invoice in the **operator's own** HighLevel sub-account, through whatever payment
provider that sub-account has connected (Stripe, PayPal, NMI, Authorize.net, …). The money and the
receipt land in the operator's HighLevel, on the buyer's contact.

**Independent of us.** Every install uses its own Private Integration token and location. Nothing
here uses our HighLevel marketplace app, its OAuth tokens or our shared location, and nothing about
a payment reaches actioneditor.com. With no token set the method is simply off.

**Optional.** Without `HIGHLEVEL_PAYMENTS_TOKEN` and a location (`HIGHLEVEL_PAYMENTS_LOCATION_ID`, else the
site's shared HighLevel location: `GHL_SHARED_LOCATION_ID` or Admin → Site) the checkout sheet does not offer it. Stage 1 sells **one-time purchases** only (an access product sold once,
any one-time catalog entry); monthly plans come with stage 3, as HighLevel invoice schedules.

## Who owns what

- **Core** (`lib/payments`) owns the catalog and prices, the record (`payment_orders`,
  `payment_events`) and what a payment does to the account.
- **This integration** makes the invoice and reads it back, and reports what it says with
  `reportOrder`. HighLevel's invoice statuses are mapped to core's words in `events.ts`
  (`invoiceOutcome`).

## How a purchase runs

1. The button (`client.tsx`) opens a tab and asks `POST /api/highlevel-payments/checkout/create`.
   The route writes a pending order (`hlp_<uuid>`) first, then finds or makes the buyer's contact
   (by the account's email), makes a draft invoice with Text2Pay at the catalog's price, named
   `<product> · order <order id>`, and marks it sent without emailing anyone (`send_manually`), since
   a draft cannot be paid. The tab goes to the invoice page.
2. The buyer pays there. The button asks `POST /api/highlevel-payments/checkout/status` every 4
   seconds, which reads the invoice from HighLevel and reports it: paid → the order is paid and
   unlocked at once.
3. A buyer who closed the sheet is caught by the sweep (the upkeep pass, `lib/fleet/scheduled-upkeep.ts`, every
   10 minutes while the site has traffic; pending orders of the last 30 days), and sooner if the operator adds the optional
   workflow nudge below.

Ids: the order's row id is ours (`hlp_…`); its `payment_ref` is the invoice's `_id`. Invoices carry
no metadata, so that saved id is the only match. An invoice only counts when it is in the
configured location, for the order's amount and currency, and in the same mode (test or live) the
order was made in; anything else grants nothing and is logged.

Text2Pay is slow (9–24 s in testing) and sometimes answers with a timeout having made nothing, or
having made the invoice anyway. On no answer the order stays pending and the status route looks
for the invoice by name; an order whose invoice never appears within an hour is voided. A buyer who
opens checkout again within a day for the same product gets the same invoice.

A refund in HighLevel (invoice status `refunded`) reverses the order on the next read; a voided or
deleted unpaid invoice voids it.

## Setup (the operator)

1. In your own sub-account, connect a payment provider under **Payments → Integrations**. Its test
   mode is what test-mode invoices use.
2. **Settings → Private Integrations → Create new integration**, with these scopes:
   `invoices.readonly`, `invoices.write`, `contacts.readonly`, `contacts.write`, `users.readonly`.
   Copy the token.
3. On this install's setup page (or as environment variables), set:
   - `HIGHLEVEL_PAYMENTS_TOKEN`: the token.
   - `HIGHLEVEL_PAYMENTS_LOCATION_ID`: the sub-account's id. Leave it unset when it is the site's
     shared HighLevel location (`GHL_SHARED_LOCATION_ID`, or the one in Admin → Site): that one is used.
   - `HIGHLEVEL_PAYMENTS_LIVE_MODE`: leave unset (test mode) until a test-card payment went
     through, then `true`.
   - `HIGHLEVEL_PAYMENTS_USER_ID` (optional): the HighLevel user invoices are made as. Unset: on the
     site's shared HighLevel location, the user posts are made as (`HIGHLEVEL_POSTING_USER_ID`);
     elsewhere the first admin of the sub-account.
   Press **Test** on the setup page: it reads one invoice and finds the user.
4. Optional, for faster unlocks after the sheet is closed: a HighLevel workflow with the trigger
   **Invoice → Paid** (or Payment Received) and a **Webhook** action that POSTs to
   `https://<your site>/api/highlevel-payments/notify`. It carries nothing we trust: it only makes
   the install read its pending invoices back from HighLevel.
5. The sweep needs the `upkeep_runs` table (migration `20261215210000`); without it, payments are still
   seen while the buyer's checkout is open, and by the notify nudge.

## Not yet

- Monthly plans (stage 3: invoice schedules with Customer Card auto-payment; the first invoice comes
  out twice and stays draft, so the app marks it sent and deletes the duplicate).
- A declined card on a renewal, and whether HighLevel's own invoice-paid event fires for an
  automatic renewal (untested; read-back does not depend on it).
- A live test on a second sub-account that is not ours (stage 2).
