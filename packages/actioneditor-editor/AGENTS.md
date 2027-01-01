# packages/actioneditor-editor

The repo map and the import rules are in `docs/ARCHITECTURE.md`.

Pluggable seams (lists that code, a data pack or an editor plugin can add a case to) are indexed in `docs/PLUGGABLE-SEAMS.md`. Each seam's defining file starts with a `PLUGGABLE SEAM:` header that lists what to keep in step with it. Add a case to the registry, never an id branch at a call site. `test/pluggable-seams.test.ts` checks the index against the headers.

This folder is the in-browser video editor's React UI: the editor shell, the timeline, the preview, the inspector, the panels and dialogs, the zustand stores that hold the open project, the bridges that connect those stores to the engines, and browser-side services (autosave, editor sessions, local IndexedDB storage for guests, browser AI work). It has no package name and is imported by path (`@/packages/actioneditor-editor/...`). It is not the media engine (decode, render, export, storage types live in `packages/actioneditor-core`, `@actioneditor/core`), not the shared UI kit (`packages/actioneditor-ui`, `@actioneditor/ui`), and not the app glue that loads and saves templates (`lib/editor/`, `lib/template/`). The routes that mount it live under `app/`. The code is MIT, forked from `github.com/Augani/openreel-video` (see `LICENSE`).

## Entry points

- The host is `OpenReelEditorHost` in `app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx`. It loads the template, converts it, wires autosave and Save, and lazy-loads `editor/EditorInterface.tsx` inside a `.openreel-editor` div.
- The host is mounted by `app/(workspace)/workspace/media/editor/[templateId]/page.tsx` (signed-in editor), `app/(embeds)/ext/media/editor/[templateId]/page.tsx` (HighLevel), `components/guest-editor/guest-editor.tsx` (the guest editor at `/guest`, via `app/(workspace)/guest/[[...templateId]]/page.tsx`) and `integrations/wordpress/components/wp-editor-page.tsx` (WordPress, `app/(embeds)/host/editor/[[...templateId]]/page.tsx`).
- Hidden per-session iframes boot through `app/(workspace)/workspace/media/editor-session/editor-session-boot.tsx`; `editor/EditorSessionFrames.tsx` and `services/editor-session-*.ts` manage them.
- Top-level modules: `editor/EditorInterface.tsx` (shell), `editor/Timeline.tsx`, `editor/Preview.tsx` (the preview; its playback, frame render and canvas pointer hooks are in `editor/preview/use-*.ts`), `editor/InspectorPanel.tsx`, `editor/Toolbar.tsx`, `stores/project-store.ts` (the project and its undo history: `ProjectState` and one slice of actions per area in `stores/project-store/`), `stores/timeline-store.ts`, `stores/ui-store.ts`, `stores/engine-store.ts`.
- App-side glue the host calls: `lib/template/converter.ts` (`shotstackToOpenReel` / `openReelToShotstack`), `lib/editor/automation.ts` (`saveProjectAsTemplate`, used by agent and pipeline saves), `lib/editor/export-bridge.ts`, `lib/editor/session.ts`, `lib/editor/extensions.ts`, `lib/editor/sideband/`.

## Layout

- `editor/` — every screen part. Subfolders: `timeline/` (lanes, clips, keyframes, ruler), `inspector/` (one section per clip property), `preview/`, `generate/` (merge rows, bulk generate), `ai-director/` (chat panel), `motion/`, `settings/`, `tour/`, `product-lab/`, `dialogs/`, `browser-i2v/`.
- `stores/` — zustand stores. `project-store/` holds the project store's state and its slices, and `project/` its types and helpers; `history-*.ts` and `engine-history.ts` are undo (one call of an editor tool is one step: `services/undo-step.ts`); `engine-clip-sideband.ts` and `graphics-sideband.ts` keep side-band records in step with deletes.
- `bridges/` — store-to-engine adapters (playback, media, render, effects, transitions, text, graphics, audio).
- `services/` — autosave (`auto-save.ts`), what is not saved yet (`unsaved-copy.ts`), editor sessions (`editor-session-*.ts`), guest storage (`local-*.ts`), browser AI jobs (`browser-*`), export prep.
- `hooks/` — React hooks (keyboard shortcuts, responsive layout, project recovery).
- `components/` — `RunOnChoice.tsx` and `browser-ai/` (model boot, picker, download consent).
- `audio-mixer/`, `tour/`, `utils/`, `config/api-endpoints.ts`, `Toast.tsx`, `ErrorBoundary.tsx`.

## Making a change safely

Persisted names that still say "openreel". They are stored in saved templates, in users' browsers or in scripts outside this folder. Do not rename them; a rename needs a data migration and a reader for both names.

- Template clip markers: `openreelTrack` (`TRACK_META_KEY`, `lib/editor/sideband/track-meta.ts`), `openreelTiming` (`TIMING_CLIP_META_KEY`, `lib/clip/timing.ts`), `openreelClip` (`CLIP_STATE_META_KEY`, `lib/clip/state-sideband.ts`), `openreelMerge` (`MERGE_CLIP_META_KEY`, `lib/clip/merge.ts`), `openreelZone` and `openreelMotion` (read and written in `lib/template/converter.ts`).
- The extension merge blob `__OPENREEL_EXT__` (`OPENREEL_EXT_MERGE_KEY`, `lib/editor/extensions.ts`).
- IndexedDB names: `openreel-db` (`DB_NAME` in `packages/actioneditor-core/src/storage/types.ts`), `openreel-autosave` (`services/auto-save.ts`), `openreel-unsaved` (`services/unsaved-copy.ts`), and the guest stores in `services/local-*.ts`: `openreel-local-projects`, `openreel-local-sources`, `openreel-local-pipelines`, `openreel-local-livestreams`, `openreel-local-voices`, `openreel-local-web-sources`, and the `openreel-local-vision:` lock prefix. Renaming one loses guests' local work. A new browser database goes in `services/account-data/catalog.ts` (Export → Account Data… and the toolbar's Import carry it), or in its `NOT_EXPORTED` list with the reason; `test/account-data.test.ts` fails otherwise.
- `window.__openreelDev` (`editor/dev-hooks.ts`), driven by `scripts/render-graphic-previews.ts`.
- The `.openreel-editor` CSS scope (`app/globals.css`, set by `editor-host.tsx`; `integrations/wordpress/components/wp-project-bar.tsx` uses it too).

Imports. This package must not import from `app/`. `scripts/import-boundaries.json` has the rule "the editor package does not import app" with an `existing` list of files that already do; `test/import-boundaries.test.ts` fails when a file is added to it, and also when a listed file stops importing `app/` (delete it from the list then). Put shared code in `lib/editor/` instead. The reverse is fine: `@actioneditor/core` and `@actioneditor/ui` must never import this package, `app/`, `lib/` or `components/`.

Saving. There are two saves, and both must stay in step:

- `handleSave` in `editor-host.tsx` (`saveProject`; the Save button and autosave's project saver, set with `autoSaveManager.setProjectSaver`). It sends what `buildProjectEdit` (`lib/editor/project-edit.ts`) makes of the stores and the engines in one step, one save at a time (`lib/template/save-turn.ts`). It `PATCH`es `${templatesApiBase}/:id` with `expected_updated_at` and `history_base`; the route refuses a save over a newer row, and `template-conflict-banner.tsx` shows the conflict.
- `saveProjectAsTemplate` in `lib/editor/automation.ts` (agent `editor_save_template`, park saves, generation runs).

Titles, SVGs and shapes live in the Title and Graphics engines, not on the timeline. The template writer emits them only from their `_shotstack` side-band records (`textClipData`, `svgClipData`, `shapeClipData`), so any new way to add, move or delete one must update its record. Both saves build those records through `lib/editor/sideband/text-clip.ts`, `shape-clip.ts` and `svg-clip.ts`; keyframes go through `sideband/keyframes.ts`. A new clip property that should survive a reopen needs a writer in `openReelToShotstack`, a reader in `shotstackToOpenReel`, and a case in a round-trip test.

The host saves to the template it has open, whoever put it there. What replaces the project in the store under it says so through `editorOnScreen()` (`editor/host-open-template.ts`; a guest's hooks are in `services/guest-local-template.ts`): `saveBeforeLeaving()` first, and `follow(meta)` in the same step as the load, so that no save can come in between. `loadTemplateIntoStore` does the second for every template it loads, except under a generation run, which puts the open project back; an agent's `editor_begin`, `editor_open`, `editor_save_template` and `template_author` do the rest. A project that came from no template (an agent has just started it) gets one of its own with its first change, and is never written over the one that was open (`services/project-template-binding.ts`). The site's router reads the template again whenever it hears of an address, a language or a cookie, and hands it to the host: the host opens what its page gives it once, goes by what is open after that, and writes the address past the router (`showInAddress`).

`services/auto-save.ts` decides when the host saves by itself: a few seconds after the last change (`saveAfterChange`; not when Settings → General has a longer interval), at each interval, and when the page is hidden or left (`saveOnLeaving`). Two such saves of an account's template are at least ten seconds apart (`setProjectSaveGap`), and what need not follow each one (the thumbnail, a WordPress site's copy) goes out once a minute (`lib/editor/at-most-every.ts`).

What no save has yet is kept in this browser by `services/unsaved-copy.ts`, through the hook `use-unsaved-copy.ts` beside the host: the edit a save would write, one copy per opening of a project (an agent that opens the same template again starts another one), deleted once a save has it all. `unsaved-copy-banner.tsx` offers what is left when the project is opened again. The copy is made while the page closes, so nothing in `buildProjectEdit` may wait for anything.

The project hash in `auto-save.ts` decides whether there are unsaved changes at all. Something that is not an edit (a file's address arriving after the open) goes through `carryProjectSaved`, or `noteInEngine` (`stores/project-store.ts`) when an engine with undo steps has it (a 3D model's size, read as it is first drawn), and a save says what it wrote with `markProjectSaved`; otherwise the editor saves, keeps and later offers a change nobody made. The same file also writes crash-recovery snapshots to IndexedDB, scoped per editor session (`setAutoSaveScope`).

Before pushing: `pnpm exec tsc --noEmit`, `pnpm lint`, `pnpm check:client` (catches a `"use client"` file that reaches `fs`, `child_process` or `sharp`), and the unit tests you touched. Run `biome lint <paths>`, not `biome check --write`: many files here (for example `stores/project-store.ts`) are not formatted to the repo's Biome style, and the formatter would rewrite them whole.

## Tests

Unit tests are `tsx test/<name>.test.ts` steps in the `test:unit` script of the root `package.json`. The list is written by hand, so a new test file runs only once you add it there. Files most relevant to this folder:

- Save and reopen: `test/save-reload-roundtrip.test.ts`, `test/engine-state-template-roundtrip.test.ts`, `test/engine-clips-reopen.test.ts`, `test/clip-state-sideband.test.ts`, `test/text-clip-sideband.test.ts`, `test/shape-size-save.test.ts`, `test/mask-template-roundtrip.test.ts`, `test/particle-template-roundtrip.test.ts`.
- Saving by itself, and what is not saved yet: `test/unsaved-copy.test.ts`, `test/project-edit.test.ts`, `test/local-projects-kept.test.ts`, in Chromium `test/browser/unsaved-copy.spec.ts`, and for a guest on the built site `test/start/guest-saves.spec.ts`. Which template a save goes to, with the site's router and an agent at work: `test/browser/editor-goes-along.spec.ts`.
- Save conflicts and history: `test/template-save-conflict.test.ts`, `test/edit-history-merge.test.ts`, `test/history-order.test.ts`, `test/undo-routing.test.ts`, `test/undo-inverses.test.ts`.
- Sessions: `test/editor-session-wake.test.ts`, `test/editor-session-park-overwrite.test.ts`, `test/editor-session-pinning.test.ts`, `test/editor-session-routing.test.ts`.
- Timeline and UI: `test/timeline-keyframe-rows.test.ts`, `test/editor-interaction-fixes.test.ts`, `test/media-drop.test.ts`, `test/editor-toasts.test.ts`, `test/phone-editor.test.ts`.
- Guest editor: `test/guest-editor.test.ts`, `test/guest-library-keep.test.ts`, `test/local-source-timeline.test.ts`.
- Guards: `test/import-boundaries.test.ts`, `test/ssr-safety.test.ts`, `test/white-screen-guard.test.ts`.

`bridges/media-bridge.test.ts` and `stores/project-store.test.ts` in this folder are vitest files; nothing in the root scripts runs them.

Browser tests run with `pnpm test:browser` (Playwright, the `cpu` project in `playwright.config.ts`, which lists the spec names it runs). Most specs bundle an `*-entry.ts` file from `test/browser/` with esbuild and load it on the harness origin from `test/browser/harness.ts`. Editor ones include `guest-editor.spec.ts`, `export-dialog.spec.ts`, `inspector-graphic.spec.ts`, `ripple-range.spec.ts`, `ai-scene-timeline.spec.ts`, `motion-graphics.spec.ts` and `all-tracks-export.spec.ts`. A new spec must be added to the `cpu` project's `testMatch`.

## Traps

- The init effect in `useEngineInitialization` (`editor/EditorInterface.tsx`) must not depend on `initialized` / `initializing`: re-running disposes the bridges mid-init and the next pass can wait forever on a stale EffectsBridge promise.
- Deleting a title, SVG or shape from its engine but leaving its side-band record (and its `__OPENREEL_EXT__` entries) brings it back on the next save; `stores/engine-clip-sideband.ts` takes them out and puts them back on undo.
- A session iframe realm must not load a different session's template (`services/editor-session-realm.ts`); only the primary realm may wake a session in place.
- A second realm sharing IndexedDB must not offer or overwrite another realm's autosave snapshot; that is why autosave is scoped.
- Nothing reachable from the `@actioneditor/core` barrel may touch `self`, `window` or `document` at import time: pages render on the server first (`test/ssr-safety.test.ts`).
- `window.__openreelDev` is installed by the guest and WordPress editor pages only, never when `NODE_ENV` is production.
- The editor needs a signed-in account except at `/guest`, and Save returns 401 when `GHL_SHARED_SECRET` is missing even though the editor reports success (see the root `AGENTS.md`).
