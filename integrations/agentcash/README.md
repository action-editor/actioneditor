# AgentCash

A pay-per-call API for AI agents that have no account. Agents call `/api/agent/*` and pay per call
in USDC over [x402](https://x402.org) (or MPP), through
[`@agentcash/router`](https://www.npmjs.com/package/@agentcash/router). It sells three things:

- **ShotStack renders and frame grabs** (`shotstack-routes.ts`, `shotstack-frames.ts`): the only
  paid ShotStack path. Subscriptions don't include render minutes; signed-in people export in the
  browser.
- **Our plans** (`checkout-routes.ts`, `POST /api/agent/checkout`): a payment method beside PayPal.
  The checkout sheet's "Pay with USDC" button (`client.tsx`) has
  the browser wallet sign the x402 payment; an agent can call it too, with `{ productId, email }`.
  A one-time product is an order; a monthly plan is a prepaid month (`auto_renews = false`) that
  does not renew, and paying again adds a month. Nothing is recorded until the payment settles
  (`afterSettle`), and then only through core (`reportOrder`, `reportPrepaidPeriod`).
- **Runs of this site's own models and AI** (`runs.ts`, `run-routes.ts`): today a translation, `POST
  /api/agent/runs/translate`, paid for each language. The site's owner sells it in `/admin` → Paid
  workflow runs, for the price the same run has in HighLevel workflows or for another one. When a workflow
  run itself has a price there, an order costs that once more, within the same payment.
  `docs/developers/selling-runs.md` says how to add a run.

The public API reference is `docs/AGENTCASH_API.md`.

**Optional.** Nothing in core depends on it; without it the checkout sheet offers PayPal only. Discovery (`openapi.json`, `llms.txt`, `health`,
`.well-known/x402`) always answers so agents can probe; every paid route answers 503 until
`EVM_PAYEE_ADDRESS`, `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` are set.

## Setup

1. Create CDP keys at https://portal.cdp.coinbase.com/projects/api-keys (the free tier is enough)
   and set the payee wallet. The env vars are listed in `.env.example` and `manifest.ts`.
2. ShotStack (`SHOTSTACK_API_KEY`) must be set for its routes to work.
3. Before real traffic, set the KV store (`KV_REST_API_URL`, `KV_REST_API_TOKEN`) so replay and
   sign-in-with-wallet checks survive across instances.
4. MPP (Tempo) is off until `MPP_SECRET_KEY` is set to a random secret of 32+ characters
   (`openssl rand -hex 32`, kept across deploys), and in production also the KV store. x402 works
   without either.
5. Optional: `AGENTCASH_CONTACT_EMAIL` (else `SUPPORT_EMAIL`) is published as the contact in
   discovery; unset, there is none.

## Runs of this site's models and AI

A translation is made by this site's own models on one of its machines, unless its owner gave it to an AI
account (`docs/developers/selling-runs.md`). The buyer waits for the machine, 4 minutes at most, inside the 5
minutes a payment stays open. So one order takes 5,000 characters in all, those of the text times the languages
to make, and an unpaid question for the price wakes no machine.

A payment over x402 is checked before the run and collected after it, when the answer is ready to be
sent. So:

- A run that gives nothing costs its buyer nothing. Nor does one whose buyer has gone: when the
  connection ended before the payment is collected, the run is let go and nothing is collected. The
  host tells when a connection has ended, which can take some seconds. Cloudflare's runtime stops the
  whole request then, except for what it is given at that moment, so the run is given to it
  (`endInOrder` in `lib/util/wait-until.ts`): the machine is told to stop, and the run counts as lost
  at once. Where the runtime stops a request without a word, the run counts as going on until upkeep
  finds it (6 minutes after its start when a machine of this site makes it, and half an hour after
  its start otherwise), and as lost from then on.
- Such a run, and one whose payment then fails, has cost this site its machine's time or its AI and brought
  nothing in: it is lost. One that no machine began and no AI wrote for is not, and one that failed because the
  AI's service did not work, or because the machine began too late, counts for nobody. The limits are the
  `limits` of x402's entry in `lib/site/paid-ways.ts`: a wallet with 5 lost runs in 24 hours gets no
  more until some are a day old, unless it paid for more, and may have 5 going on at once. When all
  wallets together have 20 that are lost or going on, unless more were paid for, no run starts for
  anybody. `/admin` says since when that is so, until when at the latest and why, and has a button that
  starts the runs again.
- Whether a run can be sold right now is one answer (`waySale` in
  `integrations/highlevel-workflows/sale.ts`): it has a price, a payment can be taken, this site has a machine
  that can begin soon or an AI account that works, and no limit is reached. While it cannot, an unpaid request is answered 503 instead of a
  quote, and the documents leave the run out. The answer is kept for 15 seconds; the sale itself looks
  again. A reader of the documents may keep them for up to 65 minutes (`Cache-Control` in
  `routes/agent.ts`), so a run that cannot be sold only at this moment, because many are going on,
  stays in them.
- Each run is a row of `paid_runs` from before it starts (`lib/site/paid-runs.ts`), with what was paid,
  and `/admin` lists it with its wallet and its transaction. One that says "Whether it was paid is not
  known" stays in the list until somebody has looked for the payment in the wallet and pressed "It was
  paid" or "It was not paid" there. That moves no money: it is what the buyer is told, and what the
  limits count.
- A payment pays for one run. Sent again, it is answered 409 with what became of it, before the
  payment service is asked (`beforePayment`). The run's answer is sent once and is not kept. It is told
  by what the chain takes once (`payment.ts`): who pays, and the number signed with it. One in which
  another reader could find another payment is refused, so that it cannot count as two: it names two ways
  of signing, or a name twice in other capitals, or its wallet or its number is too long.
- USDC goes straight into `EVM_PAYEE_ADDRESS`. This site cannot give it back: that is done from the
  wallet.

The payment library asks the payment service again by itself, and passes on the last answer alone.
`payment.ts` notes every answer, so that a no after "the payment is on its way" is written down as not
known. Some of the service's reasons can also be given for a payment that was made
(`invalid_exact_evm_transaction_failed` and `…_failed_to_execute_transfer`, for example): those are
not known either.

## Render pricing

`POST /api/agent/shotstack/render` bills the edit's own timeline (`shotstack-duration.ts`): the
latest `start + length` over every clip, `start: "auto"` placed after the previous clip on its
track, `length: "end"` running to that end. `length: "auto"` (a source file's own length) cannot
be known before the render and is refused, as is anything over 1 hour or past 1080p / 60 fps.
`duration_seconds` is optional and refused when shorter than the timeline.

## Files

- `router.ts`: builds the router from env. Placeholder credentials keep the build working with
  nothing set; `isAgentCashConfigured()` says whether real payments can settle.
- `register-routes.ts`: importing it registers every paid route on the router.
- `routes/agent.ts`: the handler mounted at `/api/agent/[[...route]]`: the 503 gate and the
  discovery cache. The root aliases (`/openapi.json`, `/.well-known/x402`, `/llms.txt`) are rewrites
  in `src/site-rules.ts`.
- `runs.ts`: the runs of this site's own models and AI, an entry for each: how one is ordered, what the
  documents say of it, and what makes it.
- `run-routes.ts`: sells them: their price, their limits and their payment.
- `payment.ts`: which payment a request brings, and how its collection ended. `router.ts` loads it
  before the payment library takes hold of what it wraps.
- `published.ts`: the discovery documents as this site publishes them: at its own address, with the
  runs that can be sold now and what they cost.
- `jobs.ts`: the `agent_jobs` table: one row
  per paid job by wallet, also used to rate-limit the free staging renders.
- `pricing.ts`, `shotstack-duration.ts`, `error-logging.ts`: prices and limits (the billable length
  of an edit); which failures are worth logging.

- `method.ts`, `config.ts`: the `PaymentMethod` (USDC; sells one-time and prepaid) and whether real
  settings are present.

Tests: `test/payment-methods.test.ts`, `test/agentcash-pricing.test.ts`, `test/agentcash-error-logging.test.ts`,
`test/agentcash-shotstack-frames.test.ts`, `test/agentcash-render-duration.test.ts`,
`test/agentcash-mpp.test.ts`, `test/agentcash-runs.test.ts` (the runs, with the real payment library
and a played payment service).
