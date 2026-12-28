# lib/browser-ai/

The repo map and the import rules are in `docs/ARCHITECTURE.md`.

AI that runs in the user's own browser tab. This folder decides whether a model may load here, keeps one ledger of what is resident, lends models out through leases, runs one heavy job at a time, shares one copy of a model between tabs, and asks before a large download. It also holds the isolated AI window (a pop-out that gives wllama threads and exact memory figures) and the pure "where work runs" preference. It does not hold the models' runtimes. Those live elsewhere: the LLM engine and its backends in `lib/llm/` (`engine.ts`, `backends/`), the model workers and clients in `packages/actioneditor-editor/services/browser-*` (for example `browser-clip/`, `browser-translate/`, `browser-vision-index/`), the vendored runtimes and model files in `public/` (`public/wllama/`, `public/cfs-web/`, `public/lib/sherpa-speakers/`, `public/models/`), the server-side vision index in `lib/source/vision/`, and the cloud GPU boxes in `lib/fleet/`.

## Entry points

- `packages/actioneditor-editor/components/browser-ai/BrowserAiBoot.tsx` starts the manager and lazily calls `registerDefaultFamilies()` (`families/index.ts`). It is mounted by `app/(workspace)/workspace/layout.tsx`, `components/guest-editor/guest-editor-page.tsx`, `app/(embeds)/host/editor/[[...templateId]]/page.tsx` and `app/(embeds)/ext/settings/tour-provider.tsx`.
- `src/routes/ai-window.tsx` renders `AiWindowHost.tsx`, which runs `ai-window-host.ts`. `src/site-rules.ts` serves `/ai-window` only with COOP/COEP.
- The other UI is in `packages/actioneditor-editor/components/browser-ai/`: `BrowserAiStatus.tsx`, `BrowserAiModelPicker.tsx`, `ModelDownloadConsent.tsx` and `useBrowserAi.ts`.
- Services and editor code call `acquire()` (`model-manager.ts`), `acquireLlm()`, `withLlm()` or `holdLlm()` (`llm-session.ts`), and `runExclusive()` (`work-gate.ts`).
- Server code imports only the pure modules. For example, `lib/mcp/where-work-runs.ts` imports `browser-ai-preference.ts` and `lib/mcp/tools/ai-models.ts` imports `translate-models.ts`.
- Three API routes receive data from the browser: `app/api/browser-ai/telemetry/`, `crash-report/` and `device-prior/`.

## Layout

- `model-manager.ts`: the ledger, leases, budget enforcement, eviction, the enforce mode (`observe` / `soft` / `enforce`) and `registerFamily`. The biggest file here.
- `types.ts`: shared types (`ModelFamily`, `DevicePolicy`, `MB`/`GB`). Pure.
- `budget.ts`, `model-sizes.ts`, `ram-estimate.ts`, `pressure.ts`: the pure planners. They work out what fits, what each family costs, how much RAM the machine has, and the pressure level.
- `device-probe.ts`, `pressure-monitor.ts`, `staircase.ts`, `crash-guard.ts`: browser-side sampling. They probe WebGPU, sample heap and long tasks, step memory up while the tab is idle, and spot renderer crashes through `sessionStorage` breadcrumbs.
- `work-gate.ts`: one heavy job at a time (`llm-generate`, `stt`, `chatterbox`, `diffusion`, `render`, `index`). It uses a priority queue inside the realm and the Web Lock `ec-browser-ai-work` across realms.
- `heavy-job-order.ts`: sets the order of plan → images → narration → captions → export for a topic video.
- `llm-session.ts`: the only way to get the browser LLM. `preload.ts` warms that model up.
- `download-consent.ts`, `model-downloads.ts`, `speech-download.ts`, `model-storage.ts`, `cache-tools.ts`: ask before downloading, track sizes, check whether files are already present, and clear caches.
- `own-model-check.ts`, `own-model-file.ts`, `own-model-run.ts`, `own-model-test.ts`, `own-model-test-texts.ts`: "Your own models" (Settings → AI Models). They look at a pasted link or a chosen GGUF file before a download, copy a file into the engine's storage, load the model and put the quality test to it. The list itself, and which jobs a model is offered for, is `lib/llm/backends/own-models.ts`; the card is `OwnModels.tsx` beside the other UI.
- `browser-ai-preference.ts`, `account-route-fields.ts`, `local-prefs.ts`, `run-on.ts`, `local-media-gate.ts`, `device-refused.ts`: the preference, the account-wide route fields, the "Run on" choice, and what happens when this device cannot run a model.
- `ai-window.ts` (the tab's side), `ai-window-host.ts` (the window's side), `ai-window-protocol.ts` (the wire format).
- `realm-sync.ts` (ledger totals between realms) and `work-share.ts` (the work list shared by every tab). Both use BroadcastChannel.
- `families/`: one `FamilySpec` adapter per family (`llm`, `vlm`, `speech` for Kokoro and Whisper, `chatterbox`, `clip`, `text-embed`, `translate`, `nudenet`, `speakers`, `vision-index`). Each one imports its library only inside `load`.
- `shared-models/`: one copy of a model per browser. It covers Web Locks (`locks.ts`), the RPC (`rpc.ts`), the fair queue (`fair-queue.ts`), the holder (`host.ts`), the client wrapper (`run.ts`) and the bridge to the manager (`bridge.ts`). Stage 2 is the SharedWorker in `packages/actioneditor-editor/services/browser-ai/shared-ai.worker.ts`.
- `telemetry.ts`: batches events and posts them with `sendBeacon`.
- `translate-models.ts`: which translation model handles each language pair. Pure.

## Making a change safely

- None of these files has `"use client"`, but client components import them, and server code imports the pure ones. Never import Node-only modules (`fs`, `child_process`, `sharp`) here. `pnpm check:client` (`scripts/check-client-bundle.mjs`) bundles every client entry and fails with the import chain. `tsc` will not catch this.
- Keep the pure files free of DOM access at module scope. `types.ts` explains that they are imported by the app and by `packages/actioneditor-editor`, and run under `tsx` on Node.
- Load heavy libraries inside the family's `load` (dynamic `import()`) so they stay out of the first bundle. `families/index.ts` itself is imported lazily.
- Any file you add under `public/` (a model, a wasm build or a worker) needs an entry in `third-party/assets.json` with its source and license. A model the product loads must not match `third-party/restricted-models.json` (`test/restricted-models.test.ts` checks this). After changing either file, run `pnpm licenses:check`, then `pnpm licenses:generate`.
- A new model of 50 MB or more needs a download target in `model-downloads.ts` and must go through `download-consent.ts` (`checkDownload` where the person acted, `guardDownload` inside the family's load).
- Run `pnpm exec tsc --noEmit`, `pnpm lint` and `pnpm test:unit` before pushing.

## Tests

All of these files are in the `test:unit` chain in `package.json`. The chain is enumerated by hand, so a new `test/*.test.ts` file runs only after you add it there.

- Manager and planners: `browser-ai-manager`, `browser-ai-budget`, `browser-ai-ram-estimate`, `browser-ai-pressure`, `browser-ai-crash-guard`, `browser-ai-preload`.
- Gate and sharing: `browser-ai-work-gate`, `browser-ai-shared-models`, `fair-queue`, `graphics-job-order`.
- AI window: `browser-ai-ai-window`.
- Preference and routing: `browser-ai-preference`, `run-on-choice`, `where-work-runs`, `device-capability-routing`, `local-ai-fit`.
- Downloads: `download-consent`, `declined-download-retry`.
- A person's own models: `own-models`.
- Wiring: `browser-ai-surface` is a source-level check that the pieces are mounted where expected.

Every name above is `test/<name>.test.ts`. Tests reset state with `_resetManagerForTests()` and the other `_…ForTests` helpers in `model-manager.ts`.

## Traps (stated in the code)

- A family with an open lease is never evicted. Nothing is evicted on an `observe`-mode device (`budget.ts`, `types.ts`). Release every lease from `acquire()` in a `finally` block (`model-manager.ts`).
- The work gate is not re-entrant. Tools in `SELF_GATED_TOOLS` take the render slot themselves, so the relay and the Director must not hold `render` around them. If they do, the export waits forever (`work-gate.ts`).
- Idle work asks with `ifAvailable`. It never queues behind the user and never starts under critical memory pressure (`work-gate.ts`).
- A `registerSharedTask` handler must call the client's local function, never the routing wrapper, and must never take the work gate (`shared-models/host.ts`). The `local` function in `runShared` must lease with `sharedLocalOnly: true`, and payloads must survive structured clone (`shared-models/run.ts`).
- Shared-model deadlines come from timestamps, never from timer ticks, because hidden tabs throttle timers (`shared-models/rpc.ts`).
- `work-share.ts` never echoes a peer. It replies only to a hello or a ping, which avoids the report storm `realm-sync.ts` once had.
- BroadcastChannel, Web Locks and storage are partitioned by top-level site. The AI window therefore never appears in `realm-sync.ts`, and its figures arrive over postMessage instead (`ai-window-protocol.ts`, `realm-sync.ts`). `openAiWindow` must run inside a user gesture (`ai-window.ts`).
- Background and hidden-page loads use download mode `"never"`. A model that is not downloaded yet is never fetched without the person saying yes (`llm-session.ts`, `download-consent.ts`, `preload.ts`).
- A person's own model (`own-…` id) is known in one browser only. `getModelById` returns nothing for it on our server and on another computer, so keep the id there and never replace it (`browser-ai-preference.ts`). Nothing falls back from it or to it, and only its test or the person says which jobs it does, not its size (`own-models.ts`).
- The site of a pasted model link is asked from the browser, never from our server, and without the person's cookies (`own-model-check.ts`).
- No own model is refused for its license: the file goes from its site to the person's browser and we neither host nor suggest it, so `third-party/restricted-models.json` is not asked. The card shows the license or that there is none, warns when it looks non-commercial, and says that following it is the person's part. Keep that true: never load an own model on one of our machines or through `/api/model-proxy`, and add none to the catalog without the checks in `docs/third-party-licenses.md`.
- The quality test (`own-model-test.ts`) asks the app's own questions: the Director's come from `lib/ai-director/step-questions.ts` and `intent.ts`, the clip question from `lib/ai-director/clip-board.ts`. After changing one, run `scripts/model-compare/` again (suite `own`): Qwen 3.5 4B and 9B and Gemma 4 E4B passed all of it in all eight languages, and have to again. A changed clip question also needs the suites `clips` and `hindi`, the whole search in a whole talk. Models take the example in it for a first clip and go on after it, so one that did better in the test's short talk lost good moments there.
- `device-probe.ts` holds the WebGPU adapter, never a device. The libraries own their devices.
- Pictures are never made in the tab. SD-Turbo was removed on 2026-11-21 (`local-media-gate.ts`, `cache-tools.ts`).
