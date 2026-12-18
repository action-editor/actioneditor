# AgentCash

A pay-per-call API for AI agents that have no account. Agents call `/api/agent/*` and pay per call
in USDC over [x402](https://x402.org) (or MPP), through
[`@agentcash/router`](https://www.npmjs.com/package/@agentcash/router). It sells two things:

- **ShotStack renders and frame grabs** (`shotstack-routes.ts`, `shotstack-frames.ts`): the only
  paid ShotStack path. Subscriptions don't include render minutes; signed-in people export in the
  browser.
- **Our plans** (`checkout-routes.ts`, `POST /api/agent/checkout`): a payment method beside PayPal.
  The checkout sheet's "Pay with USDC" button (`client.tsx`) has
  the browser wallet sign the x402 payment; an agent can call it too, with `{ productId, email }`.
  A one-time product is an order; a monthly plan is a prepaid month (`auto_renews = false`) that
  does not renew, and paying again adds a month. Nothing is recorded until the payment settles
  (`afterSettle`), and then only through core (`reportOrder`, `reportPrepaidPeriod`).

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
- `jobs.ts`: the `agent_jobs` table: one row
  per paid job by wallet, also used to rate-limit the free staging renders.
- `pricing.ts`, `shotstack-duration.ts`, `error-logging.ts`: prices and limits (the billable length
  of an edit); which failures are worth logging.

- `method.ts`, `config.ts`: the `PaymentMethod` (USDC; sells one-time and prepaid) and whether real
  settings are present.

Tests: `test/payment-methods.test.ts`, `test/agentcash-pricing.test.ts`, `test/agentcash-error-logging.test.ts`,
`test/agentcash-shotstack-frames.test.ts`, `test/agentcash-render-duration.test.ts`,
`test/agentcash-mpp.test.ts`.
