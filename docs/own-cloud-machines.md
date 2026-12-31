# Own cloud machines: RunPod, Hugging Face Space, Modal

A user rents a machine themselves and it runs **their** editor work: editor sessions, exports, Kokoro narration and captions, from a phone, an MCP client or a slower computer. The machine runs our browser-editor image. Plan: `/Users/john/.claude/plans/scalable-meandering-eagle-of-7989ca39-402c-47ff-99b9-f76c96608144.md` (approved 2026-12-04).

## What it does not touch

AWS (`own_gpu`), Clore and Salad boxes route exactly as before. Every new branch runs only for a user with an `own_cloud_connections` row. The browser-editor image and its workflow are unchanged; the Space/Modal image is `FROM` it. The worker switches in `workers/ai-image-video/src/own-cloud.mjs` are off unless their env is set.

## Pieces

| Piece | Where |
|---|---|
| Providers `runpod`, `hf_space`, `modal` | `lib/fleet/types.ts`, supabase/schema.sql |
| Pure rules (ids, hold, release) | `lib/fleet/own-cloud-hosts.ts` |
| Wake, hold, sweep, worker row, RunPod env | `lib/fleet/own-cloud.ts` |
| RunPod REST v2 client (user's key) | `lib/fleet/providers/runpod.ts` |
| Settings API | `app/api/user/own-cloud/route.ts` |
| Box link (Space/Modal, with the user's `ec_` key) | `app/api/worker/own-cloud-link/route.ts` |
| Box idle stop (RunPod pod stopped with the stored key) | `app/api/worker/own-cloud-idle/route.ts` |
| On traffic, not by a cron: wake it again, release after 5 min | `sweepOwnCloudHolds` in `lib/fleet/own-cloud.ts`, run by `lib/fleet/upkeep.ts` |
| Relay: hold worker jobs, session starts, Free plan not refused | `lib/mcp/relay.ts` (`enqueueJob`, `sessionStartHost`, `cloudEditorRefusesUser`) |
| Settings UI | `packages/actioneditor-editor/editor/settings/OwnCloudPanel.tsx` (under My GPU), strings `lib/i18n/messages/*/ownCloud.json` |
| Worker switches | `WORKER_CPU_EDITOR`, `WORKER_IDLE_EXIT_MS`, `WORKER_IDLE_EXIT_CMD`, `WORKER_PAYLOAD_STAMP` |
| Space/Modal image | `workers/browser-editor-space/` → `ghcr.io/<owner>/action-editor-browser-editor-space`, workflow `build-browser-editor-space.yml` |
| Public HF Space repo contents | `workers/browser-editor-space/hf-space/` |
| Modal app | `workers/browser-editor-modal/app.py` |

## Made by hand, on another site

The published image is built for the project's own site (`AE_APP_URL` in `build-browser-editor-space.yml`). A copy that is not told another address sends its owner's key there, and in direct mode opens the editor there. "Set up my Space" sets the address itself; for a machine made by hand, Settings names it on every site but the project's (`siteToSetByHand` in `lib/node-link/browser-spaces.ts`):

- A Space or Modal app for an account gets `AE_APP_URL` before its key: a copy starts, and sends its key, as soon as it has one. The Space's own page says where the key goes.
- A guest's Space (direct mode, no key) gets `AE_APP_URL` with its other settings: it opens that site's editor (`editorOrigin` in `workers/browser-editor-space/node-direct/editor-tab.ts`).

## The Space's own page

A Space's address opens a control page for its owner only (Hugging Face sign-in, `hf_oauth: true` in
its README): status, narrate / captions / translate / deck → video / GIF forms, recent jobs with
downloads, a live view of its editor tab. Visitors see one line. The page holds port 7860 and passes
every other request to the worker on 7861.

## Routing

The machine's row is a dedicated browser-editor box (`dedicated_user_id` = owner), so it takes only its owner's jobs and the entitlement gate charges nothing (`boxBelongsToUser`). Unlike a Clore dedicated box it does **not** hold its owner (`ownersHeldToDedicated` skips it): instead, a worker job with no box chosen whose lanes the machine's runner kind serves is pinned to it with `__ownCloudSince`, and the machine is woken. A CPU machine (`gemma270m` tier → `box_chrome_light`) takes only render and editor lanes; language and vision go on as before. Except clip ideas and social copy that the owner's own AI key answers (Settings → AI keys): the page sends each prompt through a one-job pass (`lib/llm/own-keys/job-pass.ts`), so the CPU machine needs no model. The fleet gate marks such a job (`ownKeyAnswers`, `app/api/worker/pending/route.ts`), the scheduler lets only a machine the job's own user owns take it (`keyedPageLanguageJob` in `lib/fleet/scheduler.ts`), and `holdForOwnCloud` holds it for the CPU machine. Our boxes still need the 9B for them, and nobody else's jobs ever reach the machine. The CPU machine also transcribes its owner's files: its page loads Whisper as a tab does (`ownLightTakesTranscript` in `lib/fleet/scheduler.ts`, the transcription scan in `lib/fleet/pending-scan.ts`, and `holdForOwnCloud` holds the job for it), and lets them hear a built-in voice (`isBuiltInVoiceJob`). A page saves its words after every chunk and a retry reads them back (`lib/transcript/page-resume.ts`; a split source resumes by part). A stalled job's retry asks `holdForOwnCloud` too (`lib/mcp/job-staleness.ts`), so it goes back to the owner's machine and a transcription resumes from its saved chunks there, up to three times (`TRANSCRIBE_MAX_RETRIES`). After `OWN_CLOUD_WAIT_MS` (5 min) with the machine down, the upkeep pass removes the pin and our cloud takes the job under the usual plan rules. A machine that is up but has worked on no job for `OWN_CLOUD_UNCLAIMED_MS` (10 min) gives a job held that long back the same way (`ownCloudHoldUnclaimed`), unless the job waits behind another live job of its owner; a machine busy on a job keeps its held jobs.

An idle machine does not ask for work every few seconds (`lib/fleet/quiet.ts`; the rules are in `lib/fleet/AGENTS.md`), and counts as up while it is quiet. A job written or held for a Space calls it at the connection's `wake_url`, with a pass from the owner's Hugging Face sign-in and without following a redirect (`controlCallFor` in `lib/fleet/job-offer.ts`), and it asks at once. With no work for it the site calls a Space only once, in the minutes after its start, to see that it can: from then on the Space may be quiet for five minutes at a time, and a free one still falls asleep. One that was found asleep counts as down, so the next upkeep pass has Hugging Face start it, and it is called again while a job waits for it. A RunPod pod and a Modal app have no address the site could call, so they ask every minute. The editor page open on the machine is quiet with it: it keeps the models it has loaded, is not counted as open, and goes on when the machine is given its owner's next job, signed in again first when its day-long sign-in is over (`rest` in `workers/ai-image-video/src/context-pool.mjs`).

A Space shows "Runtime error" and stays down when its worker exits, so the worker's watchdog never exits there (`exitRestartsBox` in `workers/ai-image-video/src/own-cloud.mjs`): a wedged browser is closed and reopened in place (`ContextPool.recoverInPlace`). Every page gets the long ping allowance there, busy or not: a page takes a job and holds its thread before any check has seen it as busy. A page that answers no ping past its allowance is closed by force, its job retried by the stall rule above; a close that was skipped is not counted as a failed check. An editor session that is the first thing the machine opens for a person gets a page of its own beside their ordinary page (`contextAuthorizeUrl` from `/api/worker/pending`): the session's page takes only that session's jobs, so the ordinary page is what takes the person's transcriptions and renders.

A person's translation is not a queued job: the server calls a box's `/control/translate`. A Space sends its own address (`https://$SPACE_HOST`) when it links; it is kept as the connection's `wake_url`, never in `worker_instances.control_url`, so fleet-wide calls (public page renders, the monitor's pings) never reach it. `translateOnFleet` asks the caller's own Space first (`ownCloudControlTargets`, 115 s for a first model load), then our boxes as before. A Modal app or RunPod pod has no public control address, so their owners translate on our boxes.

### Work that has nowhere else to run

Each of these is sent to the machine only when the person has no tab open that could run it, and is held and the machine woken like any other of its jobs. None reaches a box of ours.

| Work | When | Where it is decided |
|---|---|---|
| An edit, a render, a new editor session | no editor is up for it | `lib/mcp/relay.ts` `enqueueOnBrowserEditor`, `sessionStartWithoutPage`; a parked session there wakes it (`wakeOwnCloudOf`) |
| A search of sentence windows, a compare, a describe, a layout check (the one written after a render is the quick one on a machine with no graphics card, below) | the site has no cloud worker | `lib/fleet/own-machine-index.ts` `OWN_MACHINE_ASK_TOOLS`; `relay.ts` `ownMachineAsk`; `lib/mcp/vision-tab-route.ts` `ownMachineRowArgs` |
| Card meaning vectors | always (never a box of ours) | `relay.ts` `ownMachineCards` |
| A room, bake, product model, picture, picture edit, clip, talking scene or interview for the person's Hugging Face GPU studio | the account holds a Hugging Face sign-in; the page only sends the requests | `lib/fleet/own-machine-studio.ts`; `relay.ts` `studioOnOwnMachine` |
| Clip ideas and social copy with no AI key | the site has no cloud worker; the machine writes them with the 4B on its processor | `lib/fleet/own-machine-language.ts`; `app/(embeds)/worker/worker-bridge.ts` `runJob`; `lib/mcp/own-machine-writing.ts` for the ones an Auto run or a finished render queues itself |

On a machine with no graphics card the picture model and the 4B are run by llama.cpp's own server beside the page, not by the page (`workers/ai-image-video/src/machine-llm.mjs`; the page's half is `lib/llm/backends/machine-llama-backend.ts`). The first time one is asked for, the machine downloads the program (23 MB, from llama.cpp's release on GitHub) and the model's file (1.6 GB for pictures, 2.7 GB for writing), checks each against a fixed checksum and keeps it until the machine is started again. A model nobody has asked anything for five minutes is stopped and its memory is free. Whatever fails there, the page loads the model itself, as every other browser does. On a free Space (two processors, 2026-12-25) a picture is read in half a minute to a minute, where the page needed seven; social copy for two platforms takes about four minutes; three clip ideas from a talk of four minutes take about fourteen, and five from a talk of eleven minutes about eighteen.

The page does its describes, checks and edits one after another. So the layout check written after a render is the quick one there (`QC_QUICK_ARG` in `lib/render/qc.ts`): the file (black, silent, short) and nudity, about 12 seconds. Its verdict carries `quick: true`, the review queue says "QC passed (layout not checked)", and it never releases a post by itself (`queueQcPassed` and `qcResultPassed` with `inFull`). `queue_qc_render` called by name looks at the pictures. So does the check after a render where the pipeline posts by itself (`autoPostSettings` in `lib/pipeline/agent/harvest.ts`), since nobody else will: that is about a minute a picture there, a minute and a half for a short clip (2026-12-26), and the post waits for it.

A search, or a look through a connected folder, does not wait in that line: it takes a moment and uses no project, so the page runs one beside its other jobs (`besideKind` in `packages/actioneditor-editor/services/mcp-relay-client.ts`). A transcription holds the line up for one stretch of the file at a time: between two stretches the work waiting in the machine's other pages goes first (`giveWay` in `lib/browser-ai/work-gate.ts`). With no graphics card Whisper runs in a worker of the page, so the page itself goes on answering meanwhile (`sttRunsOnPage` in `public/cfs-web/cfs-web-ai.js`).

A studio request does not wait in that line, nor hold it up: the page runs one beside its other jobs (`studioJobRunsBeside` in `lib/fleet/own-machine-studio.ts`; `startBeside` in `packages/actioneditor-editor/services/mcp-relay-client.ts`). Such a job has no open project, since a render or an edit in the line may have the page's one loaded: its pictures come by address, and what it makes is saved in the person's files, with `url` in the result and no `mediaId` of a project. A request that names an editor session is an edit of that session's project and takes its turn in that session's own page.

Clip ideas are scored on the words alone there: the stills that only sharpen the score are left out (`stillsTakeMinutesHere` in `packages/actioneditor-editor/services/browser-understand.ts`): a run waits six minutes for them at most, and at a minute each most would not be read. A file with no speech is still read whole, as its ideas come from its scenes. Where the machine's own model writes them (no key), the run also reads the talk once instead of twice, asks for no more picks than the count needs, and ends when the ideas are saved (`slowModel` in `lib/clip/ideas-run.ts`): the file's topics are sorted when something asks for them.

Without a key the 4B writes them, for that job alone (`runJob` in `app/(embeds)/worker/worker-bridge.ts`). While it works, the job's row carries a count that grows, so a slow answer is not taken for a stuck one. The page never takes such a job by itself (`BOX_LOOP_LANGUAGE_TOOLS` in `mcp-relay-client.ts`): it would write it with the 0.6B it keeps loaded. No smaller model stands in for the 4B either: when it will not load, social copy fails with the reason, and clip ideas are cut at the pauses and say so. The writing takes many minutes, so the machine goes on polling meanwhile, one such job at a time (`createWritingLine` in `workers/ai-image-video/src/page-language-job.mjs`): an edit or a render still gets its page, and a cancel stops the model.

A pipeline's own render (`generate_run`, videos from clips or a CSV) runs only in a page with that pipeline open. The machine's ordinary page is not counted as able to take it (`needsPipelinePage` in `lib/mcp/page-runner.ts`), nor the start of an edit, which gets a page of its own (`machineOpensAnotherPage`). A page already on that pipeline has 15 seconds to take the job, then the machine reopens its page on it, unless that page is running a job or writing clip ideas or social copy.

A kind of work that failed three times in a row on a machine is held back from it (`lib/fleet/lane-holds.ts`). On our boxes the hold stays until Admin → Machines lifts it; on a person's own machine and on a HighLevel workflow machine it ends after 30 minutes (`OWN_MACHINE_HOLD_MS`), since no other machine may do that work. A failure that is the job's own doing is not counted (`failureCountsAgainstMachine`): a file without speech, or a text that no translation model has an answer for.

`director_ask` is not sent: a box's controller steps it against a 9B, and no page runs it. A picture, edit, clip or talking scene that nothing at all can run is refused at once (`relay.ts` `nothingCanGenerate`).

An agency's or a location's Space for HighLevel workflows has no owner (`dedicated_user_id` is empty). It takes what its own workflows queued for it, by the job's signed stamp (`workflowHereFor`): renders, transcripts and speech (`isCardlessVoiceJob`), also while one of our full editors is up, since that box may not run the job. Where the agency or the location has no AI key, or the step says so, it also writes captions and clip ideas with the Qwen 3.5 4B on its processor (`lib/fleet/own-machine-language.ts`) and makes translations; their Clore and SaladCloud machines write with the model their graphics card has. A cloned voice needs a graphics card, so the Space's page has it spoken on our studio Space, with the graphics-card minutes of the account the Space belongs to (`packages/actioneditor-editor/services/studio-voice.ts`). A person's own cloud machine is given built-in voices only. This site's own Space for paid workflow runs (`integrations/highlevel-workflows/README.md`) works the same way. A translation is on all of these a queued job of the machine's loop (`lib/fleet/machine-translate.ts`). On a machine that has just started, it waits until the translation program is installed (`scripts/load-after-boot.sh`), for ten minutes at most, and then fetches the models it needs itself: 113 to 137 MB for a pair with an opus-mt model, 640 MB for M2M100. Its progress moves with every sentence, and only one that stays on the same step for 15 minutes is taken for stuck (`TRANSLATE_STALE_AFTER_MS` in `lib/mcp/job-staleness.ts`). A machine on program code from before that is not given one: it asks for work without `translate=1`, gets the new code in the answer, and asks again.

The database's copy of the lane table (`mcp_job_runner_kinds_for`) lists none of this: a box's page and a CPU machine's loop claim by the job's stamps while their family is on the first claim path (`JOB_CLAIM_V2_FAMILIES`).

## Hugging Face needs PRO

Since late 2026 Hugging Face creates Docker and Gradio Spaces only for PRO ($9/month) or team accounts; free accounts get static Spaces only (seen on huggingface.co/new-space, 2026-12-04). CPU Basic (2 vCPU, 16 GB) stays free hardware for a PRO account. The Settings card says so.

## Env (the app)

- `RUNPOD_REFERRAL_URL`: our RunPod referral link (affiliate).
- `OWN_CLOUD_HF_SPACE_URL`: the public Space to duplicate, e.g. `https://huggingface.co/spaces/<org>/action-editor-worker`.
- `OWN_CLOUD_MODAL_APP_URL`: the page with the Modal steps and `app.py`.
- `RUNPOD_BROWSER_EDITOR_IMAGE`: optional image override for pods.

## Not proven yet (Stage 0)

Nothing here has run on a real RunPod, Hugging Face or Modal account. Before telling users:

1. RunPod: the existing image on a 3090/4090 pod: does `stage-nvidia-gl.sh` work unprivileged, does the GPU gate pass, does an export + Kokoro finish? Check the v2 API field names in `providers/runpod.ts` against a live key.
2. CPU (Space, needs PRO): does Playwright Chromium encode H.264 in software, and how long does a 30 s 1080×1920 export take?
3. Modal: is Vulkan/WebGPU visible with `gpu=L4`? If not, Modal stays CPU.
4. HF: any write that fails as uid 1000.
