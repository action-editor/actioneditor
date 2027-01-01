# Selling runs

- **Seam:** ways to sell a run
- **Defining file:** `lib/site/paid-ways.ts`
- **What plugs in:** An entry of `PAID_WAYS`: one way to be paid for a run on the site's own machines and AI, with the runs it can sell
- **Who can add one today:** The app's own code only: an entry in the list, and the code that takes the payment in a folder under `integrations/`. A site's settings, a data pack or an editor plugin cannot add one

A **run** is one piece of work that a site does on its own machines, with its own models or an AI account of its own, for somebody who pays for it: a render, a transcript, a narration, captions, clip ideas or a translation. There are two ways to sell one:

| Way | Who buys | How they pay | What is sold | Code |
|---|---|---|---|---|
| `highlevel` | A step of a HighLevel workflow | HighLevel charges the wallet it bills for the location | Every run in `lib/site/workflow-price-table.ts` | `integrations/highlevel-workflows` |
| `x402` | An AI agent or another program, without an account | USDC, with the request itself ([x402](https://x402.org)) | Translations | `integrations/agentcash` |

A site sells nothing until its owner sets prices in `/admin` → Paid workflow runs. A run in the other ways costs what it costs in HighLevel, or a price of its own.

The owner can also give the run of a workflow itself a price (`workflowPaidRunMicros`), however many steps are in it. In HighLevel that is a second charge beside those of the steps, also for steps on somebody's own machines and keys (`integrations/highlevel-workflows/run-fee.ts`). An order in another way is one run, and pays that price once within its one amount.

## Functions and types

```ts
export interface PaidWay {
	id: string;                      // kept in paid_runs.way and in the workflowPaidWays setting
	label: string;
	integration: string;             // integrations/<id>, which takes the payments
	runs: readonly PricedStep[];     // what it can sell
	shop?: {                         // for a way that is paid within its request
		about: string;               // what /admin says of it: who buys there, and how
		orders: string;              // the page on this site where buyers read what they can order
		paidTo: string;              // where the money goes
		limits: PaidRunLimits;       // how much it may lose
	};
}
export interface PaidRunLimits { open: number; lost: number; lostAll: number }

export const PAID_WAYS: readonly PaidWay[]
export const OTHER_WAYS: readonly PaidWay[]     // all but HighLevel, in the order /admin shows them
export function wayPrice(way: string, run: PricedStep, site: { ways: WayPrices | null; prices: WorkflowPrices | null; aiSteps: AiSteps }): number | null
```

`wayPrice` answers what a run costs in a way, in millionths of a US dollar (a translation: for each language), or null when it has no price there. The prices are two site settings: `workflowPaidPrices` has HighLevel's, one for the machine and one for the AI account of a run, and `workflowPaidWays` has the runs the other ways sell, each with its price, or null for "the same as HighLevel's".

HighLevel's price for a render, a transcript or a narration can also be one by the minute (`MinutePrice` in `lib/site/workflow-paid.ts`): of the video or audio that was made, or of the recording. What such a run costs is known only when it has ended. HighLevel is told the price then, but a way that is paid before the run cannot use one, so `wayPrice` answers null for "the same as HighLevel's" there, and the run needs a price of its own.

`RUN_ACTION` and `runFee` in `lib/site/workflow-price-table.ts` are for the price of a workflow run itself: the name its charge has in `paid_runs`, and what HighLevel charges for it, on which meter, or null.

### Whose machine and whose AI

Captions, clip ideas and translations are written by the site's own open models on its machine, and cost what that machine costs. The site's owner can give each of them to an AI account instead: `workflowPaidAiSteps`, the `aiSteps` above. `stepParts` in `lib/site/workflow-price-table.ts` says what a run is made of then.

The site's owner can connect several accounts that rent or run machines, and several AI keys. In which order they are used, for which jobs, at most how often, and for the runs of which ways is one more setting, `workflowPaidAccounts` (`lib/site/paid-accounts.ts`). `waysOf` tells which ways can use an account of a kind, out of the runs in `PAID_WAYS`, so a new way is in `/admin` at each account it can use without anything more. What the code of a way has to do is to say which one it is: `way` in `WorkflowKeyRef` for the AI, as `translateOnHouse` does with the `way` of its run.

### Whether a run can be sold right now

A price is not enough: a payment has to be possible, this site's AI or machine for the run has to work, and the way must not have reached its limit. One function says so for the ways other than HighLevel's, and everything that quotes, offers or shows a run asks it, so that none of them offers what another refuses:

```ts
// integrations/highlevel-workflows
export function waySale(way: string, database: () => SupabaseClient, fresh?: boolean): Promise<{
	ready: boolean;                                                       // a payment can be taken
	runs: Partial<Record<PricedStep, { micros: number | null; not: NotSold | null }>>;
	feeMicros: number;                                                    // what each order costs once beside its units, or 0
	state: PaidWayState | null;                                           // the way's runs of the last 24 hours
}>
```

`not` is null for a run that can be sold, and else says why not. The answer is kept for 15 seconds on each server, so that a request without a payment does not cost a read of the database each time; `fresh` reads it anew. The sale does not go by it: `holdPaidRun` looks again.

## The record of a run

Every paid run of every way is a row of one table, `paid_runs`: the way, who pays, the run, what was paid, what it asked the site's AI, and how its payment ended. What the AI may be asked for one run is counted there, so it has the same limit whoever pays, and `/admin` lists them all together.

HighLevel's rows have rules of their own (an agency's switch and monthly limit, charges that are sent again): `integrations/highlevel-workflows/paid-store.ts` and `integrations/highlevel-workflows/settle.ts`. The charge for a workflow run itself is a row there too, with neither a machine nor an AI. In the other ways it is a part of the run's own row: `PaidRunHold.feeMicros`, kept in `fee_micros`. Every other way uses `lib/site/paid-runs.ts`:

```ts
export function paidRunOf(supabase, way: string, payment: string): Promise<{ id: string; standing: "going" | "paid" | "unknown" | "over"; error: string | null } | null>
export function holdPaidRun(supabase, run: PaidRunHold): Promise<HoldRefusal | null>
export function notePaymentSent(supabase, id: string): Promise<void>
export function notePaid(supabase, id: string, reference: string | null): Promise<void>
export function notePaymentUnknown(supabase, id: string, why: string): Promise<void>
export function dropPaidRun(supabase, id: string, why: string, countsFor?: "all" | "nobody"): Promise<void>
```

A payment is checked before the run and collected after it. So a run that gives nothing costs its buyer nothing, and one that is not paid for has cost the site its AI or its machine's time: it is **lost**. A run is lost when a machine began it or an AI account wrote for it and no payment came, whether the run gave nothing, its buyer went away or the payment was refused. One that failed because the AI account's service did not work, or because the machine began too late, is dropped for `"nobody"` and is not counted. One whose payment is not known counts as lost until the site's owner says in `/admin` what came of it.

The way's `limits` say how many runs of one payer may go on at once (`open`), how many of one payer may be lost in 24 hours (`lost`), and how many of all payers together (`lostAll`, where the runs going on count too: each may still be lost). No more runs start above that, unless more were paid for. `/admin` says when a way is closed for everybody, and its owner can open it again there.

## Sell one more run in a way that is here

1. Check that its request can bring everything the run needs. A HighLevel step works on the templates, files and keys of its location. A buyer without an account has none of them.
2. Check that it ends within the time a payment stays open. Over x402 that is 5 minutes, and the buyer waits for the answer in the same request.
3. Write what makes it: a function that gets the id of the run's row, the order, and a signal that tells when the buyer's connection ended. It gives the whole answer, or `{ refusal }`, a text for the buyer that ends with "Nothing was charged." It adds `countsFor: "nobody"` when the site alone is to blame. `translateOnHouse` in `integrations/highlevel-workflows/index.ts` is one. With an AI account it asks that with the row's id as the `charge` of `WorkflowKeyRef`, so that each question is counted on the run, and with its `way`, so that only the accounts are used that the owner lets it use. With the site's own models it queues a job for the site's machine and waits for it, 4 minutes at most (`sold-translation.ts`). The buyer has no account, so the job's id and its user are the run's own, and the job is deleted when the wait is over.
4. Add its entry to the way's list of runs. For x402 that is `RUN_ROUTES` in `integrations/agentcash/runs.ts`: its address, how it is ordered, how many times its price an order costs, what the documents say of it, and what makes it. The quote, the limits, the payment and the documents that agents read all go by the entry.
5. Add its name to the way's `runs` in `lib/site/paid-ways.ts`. `/admin` then offers a price for it. When an order can cost several times that price, say for what one price is, in `unit` of its line in `RUNS` (`src/screens/admin-paid-prices.tsx`): “For each language.” for a translation.
6. Say how it is ordered in `docs/AGENTCASH_API.md`, the page for people. The table above and the `summary` of `integrations/agentcash/manifest.ts`, with its eight languages under `agentcash` in `lib/i18n/messages/en/setup.json` and beside it, name what is sold too.

## Add a kind of run

A run that is not in the table of `lib/site/workflow-price-table.ts` has to be a step of HighLevel's workflows first. That table is also the page where HighLevel's customers read the prices.

1. Its step, in `integrations/highlevel-workflows`: its fields and texts (`ACTIONS` in `catalog.ts`), what it needs to run on (`actionNeeds` in `backends.ts`), what it does (`actions.ts`), and the most that one paid run may take (`paidInput` in `paid.ts`).
2. The names of its prices in `WORKFLOW_PRICE_KEYS` (`lib/site/workflow-paid.ts`): one for the machine and, for a text that a model writes, one for an AI account. One that may be by the minute stands in `MINUTE_PRICE_KEYS` too, and its finished job has to say how long the result is (`worthCharging` in `job-outcome.ts` of the integration).
3. Its line in `STEPS` (`lib/site/workflow-price-table.ts`), with its action and the same names. `aiAlone` is for one that needs no machine when an AI account writes it.
4. In `/admin`: a field for each price in `PRICE_FIELDS`, and the run's name in `RUNS` (`src/screens/admin-paid-prices.tsx`).
5. For the people who read the prices, in all eight languages: its name as `paidPrice_…` in `lib/i18n/messages/en/highLevelWorkflows.json`, and the most that one run may take under `upTo` in `lib/i18n/messages/en/workflowPrices.json`.

After that it can be sold in another way too, as above.

## Add a way

1. Its integration: a folder with a manifest that is in the list of `integrations/index.ts` (`integrations/AGENTS.md` has the steps). `enabledWhen` in the manifest names the settings without which no payment can be taken, and `/admin` lists them.
2. The integration's payment method in `ALL_PAYMENT_METHODS` of `lib/payments/methods.ts`. `configured` tells whether a payment can be taken. `sells` answers null when no plan of the site can be bought with it. Every method has a button in `components/checkout-methods.tsx`, which is not shown when it sells no plan.
3. Its entry in `PAID_WAYS`, with `shop`.
4. The code that takes the payment, in the integration's folder. In this order:
   - `waySale` says whether the run can be sold right now and for how much: the price of a unit times its units, and `feeMicros` once. Tell the buyer when it cannot, before a payment is asked for.
   - Name the payment by something that stays the same when it is sent again, and ask `paidRunOf` whether it was used. If it was, say what became of it, and run nothing.
   - Check the payment.
   - `holdPaidRun` writes the run down with that name and what is paid. Start the run only when it answers null.
   - Make the run, `translateOnHouse` for example. When it gives nothing, or the buyer has gone, call `dropPaidRun` with its `countsFor` and collect nothing. Do both inside `endInOrder` (`lib/util/wait-until.ts`): some hosts drop a request's work when its caller hangs up, and the run would stay open until upkeep finds it.
   - `notePaymentSent`, and only when that was written, collect the payment.
   - `notePaid` when it was made, `dropPaidRun` when it was refused for certain, and `notePaymentUnknown` in every other case.
   - Give the answer only when the payment was made.
5. The page where its buyers read what they can order, and the integration's README.
6. Its tests, with a payment service that is played.

`integrations/agentcash/run-routes.ts` does all of this for x402.

## Keep in step

- `lib/site/workflow-price-table.ts` (the runs) and `lib/site/workflow-paid.ts` (HighLevel's prices).
- The limits in SQL (`hold_paid_run`, `hold_paid_order`, `paid_way_state` in `supabase/migrations/`) and what the tests play in their place (`test/helpers/paid-runs-db.ts`).
- `integrations/agentcash/README.md` and `docs/AGENTCASH_API.md`.
- The names of the runs in `src/screens/admin-paid-prices.tsx`.
- The accounts that make the runs: `lib/site/paid-accounts.ts` and `src/screens/admin-paid-accounts.tsx`.

Do not write a price, or a way's id, at a place that sells or shows runs. Read them from the seam.

## Not pluggable yet

- A way cannot be added at run time, by a setting, a pack or an editor plugin.
- The runs are a fixed table, and each is a step of HighLevel's workflows.
- Renders, transcripts, narrations, captions and clip ideas are sold as HighLevel steps only. They can take longer than an x402 payment stays open, and they need an account to work in and a place for their files.

## Tests

`test/agentcash-runs.test.ts` (x402, with the real payment library and a played payment service; it also adds a made-up run to the list), `test/admin-paid-workflows.test.ts` (the prices and the list in `/admin`), `test/highlevel-workflow-paid.test.ts` (HighLevel's charges), `test/highlevel-workflow-run-fee.test.ts` (what a workflow run itself costs), `test/sold-translation.test.ts` (a sold translation on the site's own machine), `test/sql/run.sh` (the limits, on a real Postgres).

Some tests hold a whole list, and fail until the new entry is in it: `test/payment-methods.test.ts` (the payment methods), `test/highlevel-workflows.test.ts` and `test/highlevel-workflow-texts.test.ts` (the steps of HighLevel's workflows). In `test/admin-paid-workflows.test.ts` add the step to `STEP_ACTIONS`, so that its prices are checked too.
