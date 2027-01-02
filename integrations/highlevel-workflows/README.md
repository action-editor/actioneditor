# HighLevel workflow triggers and actions

Optional building blocks for HighLevel's workflow builder. **Triggers** start a HighLevel workflow
when something happens in Action Editor (a video is ready for review, a post went out, a render
finished…). **Actions** are steps a workflow runs in Action Editor (render a template, generate a
pipeline's videos, post a video…). Nothing happens until someone puts one in a workflow, so a
location that never uses them sees no change.

The 11 triggers and 11 actions, their fields and sample payloads are in `catalog.ts`. Print them
with:

```
pnpm exec tsx scripts/highlevel-workflow-modules.ts https://<your site's address> [--json]
```

## Who runs what (D1, D7, D8)

- A location that installed this site's HighLevel app uses them for the account(s) signed in there.
  An action runs as the location's own account (`ghl_locations.user_id`): the one that connected it,
  or the first one signed in there. Where it has none, it runs as the one of its agency's own install, or
  as the first account that was signed in there and is still linked.
  Triggers fire for that account and for the others that were signed in at the location.
- The clients of one agency do not see each other: which account may use which location is one rule
  (`lib/ghl/location-access.ts`; `docs/highlevel-app.md` says it in words), for workflows, files, posting
  and the settings page alike. The agency's own people may use all of its locations. That alone does
  not make a location's triggers fire for them.
- Disconnecting an account at a location takes it off that location, not off the agency's others; in
  the agency's own view it takes it off all of them (`lib/ghl/disconnect-account.ts`). The locations whose
  workflows ran as that account get the next one at once: the one of the agency's own install, else the
  person who removed it, else another account that was signed in there. Where there is none, the steps
  fail until somebody signs in at the location.
- The site's shared location uses them only with `GHL_WORKFLOWS_ON_SHARED_LOCATION=1`. There an
  action runs as the contact's account (`users.ghl_contact_id`) and triggers fire for every
  account, so its workflows should filter on the contact.
- Every plan may run actions. Their work runs on what the location or its agency connected:
  a Hugging Face account, Clore or SaladCloud machines, an AI key (or the scope's own site). One of
  the machines is enough for every step that works on one; an AI key is optional. A step
  with nothing connected for its work takes the **Limit reached** branch. Only a step that names a
  paid run ("Paid runs", below) uses this site's machines or AI key. No run saves to this site's
  storage or spends credits or trial.
- A machine, theirs or this site's, calls this site at its public https address and signs in with a
  token made with `WORKER_TOKEN_SECRET`. While a site lacks one of the two (`missingForMachines` in
  `lib/fleet/own-cloud.ts`), no Clore or SaladCloud key is saved, the Workflows card says what its owner
  still has to set, and a step that needs a machine takes **Limit reached** at once. A Hugging Face
  account needs only the address: it also keeps files, without a machine ("Where files are saved").
- Captions (write social copy) and clip ideas need a machine; a Hugging Face Space on CPU Basic is
  enough (Hugging Face runs it on PRO or team accounts). With only an AI key such a step takes **Limit
  reached**. Translation needs an AI key **or** a machine. What no key of theirs writes, the open models
  on their machine do ("Who writes it").

### What keeps a run off this site's bill

For every run that is not a paid one:

- A stamped job goes to the stamp's machine only. A page open on another machine (one of this
  site's boxes, the person's own tab) may not claim it (`POST /api/mcp/jobs`), and a stamp that no
  longer verifies is handed to no machine.
- A writing job that carries the scope's AI key but no verified machine stamp is refused where it is
  queued (`WORKFLOW_WRITING_NEEDS_MACHINE`). It is never offered to this site's boxes and never
  held for a person's own cloud machine.
- Their machines download models from Hugging Face itself (`WORKFLOW_MODEL_SOURCE`): our images
  name this site's storage as their mirror, so `HF_MIRROR_BASE` is set on every Clore and SaladCloud
  machine and as a variable of the scope's Space.
- A stamped job waits for its own machines (a pool brings one up for up to three hours), so the
  queue's plain one-hour expiry and its retry-in-a-tab do not apply to it; its retry is not held for
  the person's own machine either.
- A step whose machine is lost while it works, or fails for a reason of the moment, is run once more
  (`mayRunAgain`, `lib/mcp/retry-chain.ts`). Upkeep queues it whether or not a machine is up
  (`wakeQuietMachines`, `lib/fleet/quiet-wake.ts`), and the pool or the Space starts one for it. A paid
  run is charged once for both tries. A step that no machine began, and that its pool or Space ended,
  is not run again.

### A pipeline's run

`generate_pipeline_videos`, and a saved call that makes a pipeline's videos, is one job on one machine,
however many videos it makes. The machine's page opens the pipeline and makes them there, one after the
other: it renders, speaks the slides, and listens to each finished video for its text. Nothing of it is
done anywhere else:

- The jobs that follow a run in the app, for the text and the check of each video, are not made
  (`followUpQueuedRun` in `lib/pipeline/agent/finish-render.ts`). They would carry no stamp, and so wait for
  the person's own machine or go to this site's. The videos stay in To review for the workflow's next steps
  (Write a caption, Approve or reject, Publish or schedule) or for a person. Where the pipeline is on
  Auto, its own next run checks them, under the account's own settings.
- What the page cannot transcribe is sent to no cloud (`siteCloudForMe` in the editor's
  `services/site-gpu-offer.ts`, and `POST /api/transcribe-handoff` refuses such a page).
- A cloned voice is said as for `narrate` ("Paid runs", below).
- A slide whose voice cannot be made, and a picture that cannot be loaded or drawn (an SVG file cannot),
  fail their video, as missing footage does in every run: the next step may post it, and nobody has looked
  at it (`requirePictures` in `lib/media/hydrate-project-blobs.ts`).

The run goes on when a video cannot be made. The step then takes Done, with what went wrong in `problems`;
with no video at all it takes Failed and costs nothing. A run that breaks off is done once more from its
beginning, so some videos can be there twice. Each contact that reaches the step starts a run of the
same rows; a pipeline without rows makes one video, with the template's own texts.

### Their machines are theirs to be billed for, so nothing is written off unconfirmed

- A Clore rental is marked gone only when Clore took the cancel or no longer lists the order. A
  SaladCloud group's machines are marked gone only when the group was told to have no replicas or its
  delete was taken. Otherwise the machine stays, turned off and marked `cancel not confirmed`; upkeep asks
  again every 5 minutes (`CANCEL_RETRY_MS`) and the Workflows card says so (`cancelError`).
- A machine that is marked gone is somebody else's computer: its token, its sign-in links and its page's
  session are refused (`rentalIsOver` in `lib/fleet/worker-auth.ts`). Nothing it sends shows any more
  whether it still runs, so upkeep looks for its order in Clore's list once, ten minutes after the end
  (`findStillListed`), and cancels it again if it is there. A SaladCloud group's link code lies on every
  computer it ever ran on: it links none while the group is to have no replicas or is being closed.
- A machine that runs a job is never cancelled, at the monthly cap neither: waiting jobs fail at once and
  the machine goes when its job has ended. One that reported before and is silent is expected back for 15
  minutes (`QUIET_GRACE_MS`), counted from the first upkeep pass that finds it silent, because after this
  site was away every machine is silent. One that never reported in is given up after 3 hours.
- Clore lists dollars a day. A row keeps the price by the hour (`cloreUsdPerHour`), which the cap counts
  with, and no machine is rented above `POOL_MAX_USD_PER_DAY` unless `FLEET_MAX_OFFER_USD_PER_HOUR` is
  higher (that setting is compared with the price a day too).
- A Clore or SaladCloud machine runs the images of the registry owner that `CLORE_IMAGE` names, or the
  ones the Action Editor project publishes where a site names none (`poolFleet`). The site's own fleet
  still rents nothing without `CLORE_IMAGE`.
- A rental Clore refused is not asked for again for 10 minutes (`RENT_RETRY_MS`); the card keeps the
  reason (`rentError`), and no machine row is left for it.
- One server at a time rents a machine or makes a group for a connection (`claimedAt`, for at most
  2 minutes). What a pass writes is written only while nobody else changed the connection
  (`changePoolDetails`), so an admin's new sizes or cap are never undone by a pass that began before.
- A pool whose key can no longer be opened fails its waiting steps with the reason and shows a note.
- A key that is replaced (`connectPool`) keeps the sizes, the cap and a job's model unless they are typed
  anew. Machines rented in a Clore account that the new key does not reach, and SaladCloud groups in
  another organization or project, are ended with the earlier key first. What could not be ended there is
  named on the settings page for a month (`otherAccountNote`). A SaladCloud group is made before the
  earlier one goes, so a wrong name costs nobody the machines they have.
- A Hugging Face account that is replaced or removed keeps nothing of the scope: its Space is paused with
  its own token, and the machine's control token and the link code it knows are worth nothing from then on
  (`disableWorkflowMachine`). The next Space to link gets a new token. A Space that Hugging Face did not
  confirm as paused is named on the settings page, or in the log when another account took its place.
  A Space works for one scope: a second agency that connects the same account gets one of its own
  (`spaceRepoFor`).
- Hugging Face puts a Space to sleep a while after its last visitor: after 48 hours on CPU Basic, after
  the time its owner set on a paid card. A job that works there is no visitor, so upkeep calls a Space
  every three minutes while one runs (`sweepWorkflowSpaceJobs`), and no longer.
- All of one account's editor work (voice, renders, transcripts) runs on one machine of a pool, one job
  after the other, so another machine is rented only while a second account's step waits.
- A machine that is turned off takes no other job: its page is offered none (`/api/mcp/jobs`), and it is
  cancelled once the job it runs is over.
- Uninstall (`forgetWorkflowInstall`, `uninstall.ts`; a location, or the whole agency when the
  webhook names no location): the scope's pools are closed and its Space paused with its own keys,
  then its connections are removed. A Clore or SaladCloud connection whose close was not confirmed is
  kept, marked `closing` and unusable for new steps; upkeep finishes the close and then removes it.

## Who pays

The agency chooses, in the **Workflows** card of the HighLevel settings page ("Who pays for
workflow runs"), for all its locations and, if it wants, for one location differently:

- `agency` (the default, and how it worked before the setting): a location may run on the
  agency's connections as well as its own. The agency absorbs the cost.
- `location`: a location runs only on connections it made itself. The sub-account pays; the
  agency's are never used for it.

The rules are rows of `ghl_workflow_payers` (one with no location for the agency's default, one per
location set differently), read and written in `policy.ts`. `payerRows` in `backends.ts` applies
the rule: it drops the agency's rows before anything picks a backend. Only an agency admin may
change it (`PUT /api/highlevel-workflows/settings` with `{ scope: "company" | "location", payer:
"agency" | "location" | null }`; null removes the rule). A failed read refuses the run; it never guesses.

This is about connections. A paid run is charged to the wallet HighLevel bills for the location,
whatever is chosen here.

## A step's own choices

Three optional fields on a step in HighLevel's builder say whose connection it uses:

| Field | Key | Options source (`options.ts`) | Values |
|---|---|---|---|
| AI key | `aiKey` | `ai_keys` | `auto`, `location:<provider>`, `company:<provider>`, a named key as `<scope>:<provider>:<key id>`, `own` (no key: the open models on the machine it runs on), or `paid` |
| Where it runs | `runOn` | `run_on` | `auto`, `location:<provider>`, `company:<provider>`, a named key as `<scope>:<provider>:<key id>`, or `paid` |
| Where to save | `saveTo` | `save_to` | `highlevel`, `location:huggingface`, `company:huggingface` |

Left empty (or `auto`), a step uses the location's own connection when it has one, else the
agency's when the agency pays, and is never a paid run. Where neither has an AI key, the machine's
models write (`keyWrites`). The lists offer only what the location may
use, so a location whose agency bills sub-accounts never sees the agency's, `own` is listed only where
there is a machine, and `paid` only at a location that may choose a paid run now. Its label, like every
text a step answers with, calls
this site by its own name (`siteName()`: `/admin` → Site). A step lists `paid` only when it has a price
itself. Run a saved call has none and never lists it. (A step that says `paid` all the same takes Limit
reached when its call needs a machine or an AI.) A connection a step names is used, or the step is
refused; it is never replaced with another.

## Paid runs

A step can also run on this site's own machines, with its own models or AI, at a price for each
finished run, within the limits below. HighLevel charges it to the wallet it bills for the location: the
agency's or the location's, as the agency's rebilling setting in HighLevel says. Off by default. The
step itself has to say `paid` in Where it runs or AI key; Automatic and a missing connection never
become paid. A run on the location's or its agency's connections has no price of its own: the most
this site charges there is what a workflow run itself costs (below).
A paid run needs its payment and nothing else: no plan, and no account at the location. Where nobody
has opened the app yet, the step runs as the agency admin who turned paid runs on
(`paidRunsAccount`).

| Action | This site's machine | An AI account of this site's |
|---|---|---|
| `render_template` | `render` | |
| `generate_pipeline_videos`, all its videos together | `pipeline` | |
| `add_source` with a transcript | `transcribe` | |
| `narrate` | `voice` | |
| `write_social_copy` | `copyMachine` | and `copyAi` |
| `generate_clip_ideas` | `clipsMachine` | and `clipsAi` |
| `translate`, for each language | `translateMachine` | or `translateAi` |

The table names the prices (`lib/site/workflow-paid.ts`); a part without one is not offered. Who writes
captions, clip ideas and translations is "Who writes it", below. Each machine part can have a price by
the minute instead of one for the run: of the time the machine worked on it, from when it took the job to
when the job ended (`seconds` of `JobOutcome`). The wait for a machine and a try before the one that
worked are not counted. Every second counts, up to a whole cent, between a least and a most for the run; a
time that is not known costs the least. By the minute a translation is one piece of work for all its
languages, and an AI account's price, which is one for a run, is not added to a machine's: such a step is
then offered for the machine alone. With an AI key
of the location or its agency on this site's machine, only the machine is paid for. Not as a paid run:
every other action, a call another site sent on, and a location without an agency.

A cloned voice (`narrate` with a `clone:` voice) takes a graphics card. A machine at Clore or SaladCloud
has one and speaks it in its own page. A Hugging Face Space has none, whoever's it is: its page sends the
text and the first 15 seconds of the voice's recording to our studio Space (`workers/zerogpu-studio`),
which speaks them on Hugging Face's cards, with the minutes for those of the account the Space belongs to
(40 a day with PRO). Our server sends each call with that account's token
(`app/api/compute/huggingface/studio`); the page never has it. The recording is deleted when the job ends,
here and on the Space; one that breaks off is stopped there for that. When an agency's or a location's minutes
run out, the step takes Failed and says so. On a paid run the next of this site's Hugging Face accounts
goes on with the same job (`houseCard` in `house.ts`), and the one that ran out makes no cloned voice for
an hour; when none has minutes left, the step takes Failed and nothing is charged.

- **One call is at most one job and one charge** (`paid-run.ts`). The price, or by the minute the most
  the run can cost, is put aside before anything starts (`hold_workflow_run`, which checks the
  agency's switch, its monthly limit and the limits below), and what the run cost is charged once the
  job ended with something useful. A run that failed, was
  cancelled or found nothing (no words, no ideas, no copy, no file) costs nothing. The same call
  again within ten minutes, or while its run goes on, waits for the first one's job. A translation by an
  AI account has no job: the second call waits up to 20 seconds for the first one's answer and gives the
  same, and writes the translation itself only when the first left none. Either way it is charged once at
  most.
- **A paid step that cannot run** takes Limit reached, or Failed when the database or HighLevel did
  not answer, with the reason and "Nothing was run or charged." (`PAID_REFUSALS`, `PAID_FAILURES` in
  `paid.ts`). A reason names no amount: the location reads it.
- **Limits** (`PAID_LIMITS`, `PAID_AI_LIMITS`). One run: a translation of 5,000 characters, a
  narration of 400, 10 clip ideas (5 when the step says no number) and, at one price for a run, a
  transcript of two hours and a job of 8 hours. By the minute a long run costs more instead of being
  stopped (`pastLimit` in `settle.ts`); what ends it is the day its contact is held for. A location: 100 waiting runs (a Drip step before the action spreads a large list), and
  20 runs in 24 hours that used this site's machine or AI and ended with nothing, unless more were
  finished. An agency: its monthly limit, and `workflowPaidUnpaidMicros` for all it started and has
  not paid.
- **Its stamps are the same kind** (`lib/fleet/workflow-stamp.ts`), for this site's own connections:
  rows of `ghl_workflow_backends` under the company id `house` (`WORKFLOW_HOUSE`), never SaladCloud.
  This site's AI answers only for a paid run that was not let go, up to what one run may ask. Files are
  saved where the step says, as in any run.

### Who writes it

Captions, clip ideas and translations are written by an AI key of the location or its agency where there
is one, and else by open models on the machine the step runs on (`keyWrites` and `writtenByMachine` in
`backends.ts`). That is so on their own machine, which nobody pays this site for, and in a paid run on
this site's, for that machine's price alone. A step that says `own` under AI key is written by the machine
although there is a key; where an AI account of this site's writes the step on its machines (below), `own` is
refused, since nothing there writes without a key. One that names a key that is gone is refused; the machine
never stands in for it.

The site's owner can give each of the three to an AI account for paid runs
instead (`workflowPaidAiSteps`: `copy`, `clips`, `translate`); the account's price then applies as the
table above says. Where a step names no key and they have none, this site's models write it, so
"Action Editor's machines" under Where it runs is enough. A translation has no such field: `paid` under AI key chooses it.

- **Captions and clip ideas** are written in the machine's page, by the model its graphics card keeps
  loaded, or else by Qwen 3.5 4B on the processor (`lib/fleet/own-machine-language.ts`); a smaller model
  never writes them. On Hugging Face's CPU Basic a caption for two platforms takes some minutes, and three
  clip ideas from a talk of four minutes about a quarter of an hour. When no model of the machine answers,
  the step fails, and a paid run ends without a charge (`lib/llm/workflow-writer.ts`): no stock text and no
  clips cut at the pauses stand in for it.
- **A translation** is one job of the machine's program (`lib/fleet/machine-translate.ts`,
  `workers/ai-image-video/src/translate-box.mjs`), for all its languages, since in a paid run they are one
  charge: all of them are given, or none. Its models have to be told the language the text is in. Where
  "From" is empty it is found (`lib/translate/text-language.ts`); a text of a few words may not be enough,
  and the step then asks for it. Into its own language a text is not translated and not charged,
  and neither is one without a word, such as an emoji or an address: it is given back as it is.
  `translation.ts` checks all that before a job is made. A paid run takes Limit reached with what it does not
  take, a step on their own machine Failed; there a text may have 8,000 characters
  (`MACHINE_TRANSLATE_CHARACTERS`).
- **No key of a person's** ever answers such a job, whatever account it is in (`ownKeyGrantForJob` in
  `lib/llm/own-keys/job-pass.ts`), and only the machine its stamp names is given it.

### Several accounts of this site's own

The owner can connect any number of Clore, Hugging Face and AI accounts. The first one at a provider has an
empty `key_id`, as before; each further one has a name and a key id of its own, and with that its own pool
or Space (`wf-clore-c-house_<key id>-editor`, `wf-hfspace-c-house-k<key id>`). What the owner says of them is the
`workflowPaidAccounts` setting (`lib/site/paid-accounts.ts`): the order they are used in, for all jobs or for
one alone, and of each whether it is on, for which ways of selling it is used (`lib/site/paid-ways.ts`) and
how many runs a month it takes at most. Clore's cap in dollars stays beside that. Accounts without a place in
the order come last: Clore before Hugging Face, and Claude before OpenAI before Gemini.

`houseOf` (`paid.ts`) is the one place that says what an account may do now. None left that may: Limit reached.

- **A machine** is chosen when the run starts (`chooseHouseMachine` in `house.ts`): the first account in the
  order that has one with nothing to do. An account with none up has to start one. It is taken all the same,
  unless an earlier account is only busy.
- **While its step waits**, upkeep looks again (`moveHouseJobs`). The step goes on to another account when its own
  may not do it any more (removed, switched off, key refused, at its cap), when that brings up no machine (a
  refused rental, a Space not up after 10 minutes, a rented machine not up after an hour, or after 15 minutes
  when another account has a machine with nothing to do), and when another account's machine has nothing to do
  while others are before it there, or while the machine that should take it has not done so for 15 minutes. Only
  the stamp on its job and `paid_runs.machine_on` change: it is the same
  run at the same price, and an account that failed it does not get it again, unless a machine is up there by
  then. For a machine that lets it lie, it goes to each other account once and then stays where it is. A step that
  a machine took is never moved, and one that no other account may do is ended with its reason.
- **"Keep ready"** counts as none while no run can start at the account: it is switched off or at its cap, or every
  job that has a price keeps to others (`startableAccounts` in `paid.ts`). The steps it has are still done there.
- **A question to an AI account** goes to the next one when the service of the one before does not work: no answer,
  a refused key, no credit left (`askHouse` in `backend-store.ts`). That one is asked last for two minutes. An
  answer that was of no use is not asked for again elsewhere. `paid_runs.ai_on` names the account that wrote; from
  the run's start on it is the one that is asked first. An account that takes no new run still writes for the runs
  that began with it. What a call used of the run's limit is counted by the service's own numbers, and when no answer
  came with at most 4,000 (`PAID_AI_LOST_ANSWER`), so that the next account can still write.
- **How many runs an account had this month** is counted from the day it was connected (`paid_account_load`), and
  what the owner had set for an account goes when it is removed. So another one that takes its place begins anew.

**Settling** (`settle.ts`) is a part of upkeep of its own (`lib/fleet/upkeep.ts`, at the same time as
the triggers and resumes). It also runs while paid runs are switched off, so work that was done is
still charged.

1. Each run that is still held is compared with its job (`job-outcome.ts`, which the resume reads
   too, so a run whose contact went on as failed is never charged). Useful: `due`. Failed or empty:
   `released`. So is one whose job no step waits for (none in the list of runs names it): that step had
   answered that nothing was run. Not ended within a day: its job is cancelled, and it is released.
2. The charges that are due are sent one after another (`billing.ts`). HighLevel does not say that it
   refuses a second charge with the same event id, so one that was sent before is looked up first,
   and one whose answer is not known is not sent again within an hour. An answer that says it succeeded
   counts also without the `success` and `chargeId` of its documentation, as the first real one came: such a
   run is `charged` without a `charge_id`, and is looked up when it is to be given back.
3. A charge HighLevel refused is `owed`: tried again after 10 minutes, an hour, 6 hours, then every
   day. So is one that cannot be sent because the app is gone from the location, or that HighLevel
   never answered for: looked at again every 6 hours. No new paid run starts at that location until it
   went through or the site's owner cancelled it; asking for one brings the next try forward.

**Tables**, for the service role only: `ghl_workflow_paid` (the agency's switch with its monthly
limit, and a location's own on or off) and `paid_runs` (one row a run: `held`, `due`,
`sending`, `charged`, `owed`, `released`, `refunded`).

A run that is sold in another way, such as x402, is a row of `paid_runs` too, written by
`lib/site/paid-runs.ts`. Whether one can be sold right now is asked of `sale.ts` (`waySale`), and this
site makes it with `translateOnHouse`: with an AI account, or as a job of its machine while the buyer waits
(`sold-translation.ts`). `docs/developers/selling-runs.md` describes both.

### What a workflow run itself costs

The run of a workflow can have a price too (`workflowPaidRunMicros`; `run-fee.ts`), beside those of its
steps and as a charge of its own in HighLevel ("Workflow run"): once, however many steps of ours are in
it and whatever they run on, so also on somebody's own machines and keys, and at an agency that never
turned paid runs on. It is charged only while the owner's switch is on and a meter takes the amount (its
own, `workflowPaidRunMeter`, or the one of the steps). It is empty by default: a workflow run costs nothing.

- **One run** is the same contact in the same workflow for 24 hours, counted from its charge. A workflow
  that waits longer between two steps of ours is charged a second time, and one that the contact goes
  through twice in a day only once. HighLevel may also send a number of the run (`extras.statusId`); steps
  with the same one are the same run after a day too. Without a contact, a workflow is one run a day.
- **It counts when a step has worked.** For a step that waits for a job that is when the job has ended
  well, whether or not HighLevel then takes the contact on (`resume.ts`). A step does not count that failed, took Limit reached, found nothing or had
  nothing to do, or that only tells how things stand (`free` in `catalog.ts`: Get account status). A
  source that was added counts, whatever its transcript came to. Nor does a step count whose end this
  server is not told: a long step at an agency's own Action Editor site, or on a site that resumes no
  contacts (`GHL_WORKFLOW_RESUME_URL=off`). A location without an agency and this site's shared one are
  not charged.
- **It never stops a step**, and no step waits for the wallet because of it. The wallet is asked when the
  charge is sent, at most once a minute for a location. That also fetches the permission to charge for a
  location whose agency has allowed it since (`fundsAt` in `paid-run.ts`). It counts toward no agency's
  monthly limit, and one that is owed stops no paid step.
- **What does not go through** (an empty wallet, no permission, a refusal) is `owed`, with all that wait at
  that location, and no other is written down there until it went through. Only the oldest of them is
  tried: after the waits above, or once a new run comes and the last try was ten minutes ago. When it went
  through, the others are sent next. After a week they are let go. While HighLevel is busy or does not
  answer, those of a location wait together too, so they never keep the charges of others from being sent.
- The database decides whether a step begins a new run (`charge_workflow_run`). The charge is a row of
  `paid_runs` with neither a machine nor an AI, and from there it is sent, tried again and given back like
  that of a paid step.

An order over x402 is one run too and pays this price once, inside its one payment (`fee_micros`),
whatever the switch says: that one is for HighLevel.

**The site's owner** sets them up in `/admin` → Paid workflow runs (`paid-admin.ts`; the
`workflowPaid…` site settings), in this order:

1. The prices, of the steps and of a workflow run itself, who writes captions, clip ideas and
   translations, and the switch. The public page `/ext/workflow-prices` shows the prices only while the
   switch is on, and HighLevel asks for that page when the meter is made. Without a meter nothing can
   run or be charged yet.
2. In the HighLevel developer portal: the scopes `charges.readonly` and `charges.write` on the app,
   and one usage meter for custom events with a dynamic price, that page as its price page and no
   daily limit, or the highest that HighLevel takes. A live version's scopes cannot be changed: make a
   new version with both, and when it is live put its id in `GHL_APP_VERSION_ID` (Keys tab) before you
   save a meter.
3. The meter's id with its lowest and highest price. A run priced outside them is refused, and HighLevel
   does not let a live meter's prices be changed (a new range is a new meter with a new id), so leave
   room for later prices. One meter is enough. A step can also have one of its own
   (`workflowPaidMeters`): an agency adds its profit to a meter as a whole, so it can then set one for
   that step alone. A step with neither is not offered. Give the workflow run itself one too
   (`workflowPaidRunMeter`) when it has a price: it is charged far more often than the steps, so a daily
   limit on their meter would be used up by it, and an agency could not set a profit for the steps
   alone. From then on the install link asks for the two scopes, and HighLevel refuses a link that names
   a scope the app does not have: step 2 comes first. A location that was installed before must
   uninstall and install again, which removes its workflow keys and triggers. Uninstalling for the whole
   agency also turns paid runs off and removes the agency's own keys and machines; the monthly limit is
   kept.
4. This site's machines (Clore keys or Hugging Face tokens). They do every paid step. AI keys only for a
   step that was given to an AI account, each with the model it writes
   with: until one is picked, a key is not used. More than one account of a kind can be put in an order
   ("Several accounts of this site's own"). Machines need two settings first: the
   site's public https address (Site tab, Address, or `PUBLIC_APP_URL`) and `WORKER_TOKEN_SECRET`, any
   long random string. Until both are set the tab lists them as missing, a machine's key is not saved,
   and no step offers this site's machines. `CLORE_IMAGE` can stay empty.
5. A test at a location of the owner's own: turn paid runs on there (below), run one step, and cancel
   its charge in the tab's list. A charge HighLevel refused can be sent again there too.

**An agency's admins** then see a card for paid runs under Workflows in the HighLevel settings page:
the switch, with a monthly limit in dollars that paid runs need (a calendar month in UTC, all its
locations together; a run counts in the month it started), a switch for this location alone, the
prices, this month's amount and the charges that have not gone through. Everyone else sees whether
paid runs are on, and no amounts.

## Where files are saved

A file a workflow makes goes to the media library of the workflow's own location in HighLevel
(`highlevel`, the default) or to a Hugging Face bucket of the location's or the agency's. It never
goes to this site's storage or its shared HighLevel location. The choice travels with the job as a
signed `__workflowSave` stamp (`lib/fleet/workflow-stamp.ts`), made by this server
with the workflow secret; one that does not verify counts as no stamp.

## Where the keys are added

The keys workflows run on (an AI key, Hugging Face, Clore, SaladCloud, or the scope's own site) are added, shared
and removed in the **Keys** card at the top of the HighLevel settings page (`KeysPanel`). An admin can run the location's or the agency's workflows on their own key on
the account there (`keys.ts`, `linkKeyToWorkflow`): a link, not a copy, read at each run (`openRowSecret`). It ends when that person is disconnected there, or the location goes over to an agency that they are not linked to (`unlinkLostKeys`). When a scope forwards to its own site, that site's
`POST /api/highlevel-workflows/keys` (`routes/keys.ts`, workflow secret only) reports the keys it keeps, which the
card lists read-only. The **Workflows** card shows what each kind of work runs on and sizes Clore and SaladCloud pools.

An AI key picks its model per job (clip ideas, writing, translation: `model:<job>` in the row's details, chosen in
the Keys card; `saveWorkflowKeyModel` in `settings.ts`), and every answered call is recorded in `provider_usage`
with `billed_to` `workflow:<scope>:<id>` (`completeWithWorkflowKey`), which the Keys card sums over 30 days. A key with no choice for a job runs on Claude's newest Opus, or another provider's first
listed model (`lib/llm/own-keys/default-model.ts`); any model the key lists can be picked.

## Billing and limits (D3–D6)

HighLevel charges each run to the sub-account through **LC Premium Triggers & Actions**, which the
location must turn on. Agencies can rebill it with HighLevel's own rebilling. The price of a paid run,
and that of a workflow run itself, are separate and come on top of it. The HighLevel settings page's
**Workflows** card also sets monthly limits on action runs:

- for the location in total, or for one account (by email) at the location: an admin of the location;
- for the whole agency, which wins over the location's total: an agency admin.

A refused run answers on the **Limit reached** branch and is recorded with status `limit`.

## Setup

1. Set `GHL_WORKFLOW_ACTION_SECRET` (any long random string). It is also the on switch: unset,
   every call is refused (401) and the sweep does nothing.
2. The database needs its eight tables (`ghl_workflow_subscriptions`, `ghl_workflow_runs`,
   `ghl_workflow_limits`, `ghl_workflow_sweeps`, `ghl_workflow_backends`, `ghl_workflow_payers`,
   `ghl_workflow_paid`, `paid_runs`): part of `supabase/schema.sql`, or a change in
   `supabase/migrations/` when made since. Without the last two, paid runs are not offered.
3. In the HighLevel developer portal, open the app → Modules → Workflows and add each trigger and
   action. **Admin → Webhooks** (`/admin?tab=webhooks`, `src/screens/admin-webhooks.tsx`) lists
   every entry for this site's own address with copy buttons, makes a secret value in the browser,
   and shows refused calls; `scripts/highlevel-workflow-modules.ts` prints the same list
   (`integrations/highlevel-workflows/modules.ts`). The texts of the entries call the site by its name
   in **Admin → Site** (in the script `PUBLIC_APP_NAME`), so set that first. HighLevel's portal refuses
   a description with "HighLevel" or "GHL" in it: a site whose name has one of them is called Action
   Editor there. Each entry carries the header
   `X-AE-Workflow-Secret` with the secret as its value: the subscription URL, every action URL
   and the URL of every `DYNAMIC` field. The header is the only proof the routes take
   (`auth.ts`). HighLevel does not sign workflow module calls (its docs describe only the headers
   you add; its test calls arrive unsigned, checked 2026-12-10), and a valid `X-GHL-Signature`
   (`lib/ghl/webhook-signature.ts`) is **not** accepted in its place: HighLevel signs for every
   marketplace app and every location with the same key, and a workflow body names no app, no
   time and no delivery id, so a signature cannot say the call was meant for this site. A refused
   call that names a connected location anywhere in its body is recorded with the reason, the
   header names it carried (never their values) and the body's shape; a signed call without the
   header says so there.
   - After the header, a trigger is kept only when its key is in the catalog and its location is
     one this site is connected to (the shared location only with
     `GHL_WORKFLOWS_ON_SHARED_LOCATION=1`); a removal only takes a trigger of the location the
     call names. Actions and options check the location the same way.
   - Trigger subscription URL: `<site>/api/highlevel-workflows/subscriptions`.
   - Action URL: `<site>/api/highlevel-workflows/actions?action=<key>`, branches `done`,
     `limit_reached`, `failed`.
   - Lists (templates, pipelines, accounts, and "A step's own choices"): one field per entry, of
     HighLevel's type **Dynamic**, whose key is `DYNAMIC`, with the URL
     `<site>/api/highlevel-workflows/options?action=<key>` (a trigger's filter: `?trigger=<key>`) and the
     secret header. HighLevel takes one such field per entry, and only for it says which location asks
     (`extras.locationId`); a field of the type Select with "External API" has no location in HighLevel's
     [docs](https://marketplace.gohighlevel.com/docs/marketplace-modules/CustomActions), so its list would
     stay empty. The answer holds all of the entry's lists (`handleDynamicRequest` in `options.ts`): of a
     step as `inputs` in sections, of a trigger as `filters`. What is chosen comes with the step's other
     fields, under each list's own key, so a list that is added in `catalog.ts` shows without a change in
     the portal.
   - Custom variables: what the later steps of a workflow can use of an entry. Each names a field of its
     sample, which has to hold a value of the variable's type (`variables` in `catalog.ts`).
   - Every action needs at least one field, or the portal does not take it for review.
   - Submit each for review: HighLevel shows modules to sub-accounts, the developer's own
     included, only once approved. An entry cannot be changed while it is reviewed, and each change after
     that is a new version with a review of its own. The portal's "Test your request" sends no location, so
     it is refused.
   - This is once per site, not per user: each sub-account installs the app and turns on
     HighLevel's "Workflow LC Premium Triggers & Actions". A separate install (its own AI Studio
     project) has its own marketplace app and registers its own entries for its own address.
4. The install scopes include `workflows.readonly` and `workflows.write` (`app/api/ghl/auth/start`), and
   `charges.readonly` and `charges.write` once a meter for paid runs is saved. HighLevel cannot
   add scopes to an existing install: a location must uninstall the app and install it again.
5. Long actions (`long` in `catalog.ts`: renders, videos in a pipeline, transcripts, voice, captions,
   clip ideas, translations, saved calls; not posting) have **Pause execution** on: the workflow waits at the
   step until the job ends, and the site then calls HighLevel's resume address
   (`https://services.leadconnectorhq.com/workflows-marketplace/actions/resume-action`, shown in the
   portal under Pause execution → Show API details) with `success`, `executionResponse` and the call's
   `extras` plus the `branchId` to take. `GHL_WORKFLOW_RESUME_URL` overrides the address; `off` turns
   pausing off, and long actions then answer `done` at once with `status: "running"` and a `jobId`.
   The portal shows the call with no sign-in, but the address asks for one and HighLevel documents
   neither the token nor a scope. The location's token is sent first and, when refused, the agency's
   (`sendResume`). A call HighLevel did not take is sent again up to 8 times over about an hour
   (`attempts`); the run's `error` keeps both answers, and `result.resumedAs` says whose token worked.
   - HighLevel holds the contact at such a step until that address is called
     ([its docs](https://marketplace.gohighlevel.com/docs/marketplace-modules/CustomActions), "Pause
     Execution"), also when the step has its answer at once: refused, failed, or a translation through an AI
     key. So the row of such a call gets a time, `resume_at`, five seconds after the answer
     (`ANSWERED_WAIT_MS`). The server that answered then sends the contact on (`resumeSoon`), or the next
     upkeep pass does (`resumeAnsweredRuns`), with the same tries.
   - The contact of a step that a scope's own site does is sent on by that site: when the step's job has ended, or
     after an answer given at once, which it then says (`x-ae-sends-on` on its answer). This site does it when
     that one does not say so (older code) or never got the call. A site that took the call and has not answered
     after 25 seconds may be at work on it, so its contact is left to it, and stays at the step if that site
     lost the call (`forwardToSite`).
   - "Translate text" has to have it on too: without it a translation by a machine's models answers `running`,
     the contact goes on without the text, and a paid run is charged all the same. Code without `resume_at`
     held the contact of a step answered at once for good.

## How triggers fire

There is no hook in each code path. `runWorkflowUpkeep` (called from `lib/fleet/upkeep.ts`, which
runs on traffic at most every 15 s) sweeps what changed since the last sweep, per source
(`ghl_workflow_sweeps`): review queue rows, finished jobs, new feed items, plan changes, upcoming
posts and storage (every 30 min). Only the accounts that a location with a subscription fires for
("Who runs what") are read.
Each event goes to the matching subscriptions once (`ghl_workflow_runs` unique on subscription and
event), with up to 3 tries. Fires only go to HighLevel's own https addresses.

"Video approved or rejected" is the one that fires from where it happens, because a queue row does not
say who decided, and a rejected one is deleted (`noteQueueItemApproved` and `noteQueueItemRemoved` in
`index.ts`):

- approved: the app's Approve and Schedule (`app/api/pipeline-queue` PATCH), and `queue_approve` and
  `queue_schedule` with the person's yes (`userApproved`), once per video and after it has its time;
- rejected: the two delete paths (`app/api/pipeline-queue` DELETE and the `queue_reject`/`queue_delete` tools).

Auto post asks nobody, so it fires none. Neither does "Publish or schedule a post" for a video it adds from
a link: a workflow that starts on approvals and posts a link would start itself again each time.

Uninstalling the app forgets the location's subscriptions.

## Not checked live yet (stage 0)

How HighLevel authenticates a trigger fire (we send the location's OAuth token), the resume
address, timeouts and the per-run price. The lists go by HighLevel's docs and the types of its public
command-line tool; no workflow builder has shown them yet, since a draft is not offered there.

Also not checked:

- that a contact at a step with Pause execution on goes on when the answer came in the call itself (point 5
  above goes by HighLevel's docs; a draft action cannot be tried in a workflow);
- that HighLevel takes the resume call of a scope's own site, which has its own app's tokens and not this one's;
- for paid runs, HighLevel's four calls (has funds, charge, the list of charges, giving a charge back).
