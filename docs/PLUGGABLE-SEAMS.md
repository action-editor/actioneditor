# Pluggable seams

An index for people reading the repository. A **seam** is one place in the code where a feature's cases are listed (a registry, a contract with a list of its implementations, or a descriptor table), so that adding a case means adding an entry and nothing else.

Each seam has one **defining file**, and that file starts with a comment headed `PLUGGABLE SEAM: <name>`. The header says what plugs in, who can add one today, the steps to add one, what must be kept in step, what must not be done, what is not pluggable yet, and which tests guard it. Find them all with:

```
grep -rn "PLUGGABLE SEAM:" --include=*.ts --include=*.tsx . --exclude-dir=node_modules
```

The public version of this index, with a reference page per feature, is the developer documentation at `/developers` (https://www.actioneditor.com/developers). Its pages are `docs/developers/*.md`; the list of pages, and of the seams each documents, is `lib/developers/docs.ts`.

## The seams

| Seam | Defining file | Reference page |
|---|---|---|
| editor plugins, the manifest | `lib/desktop/plugin-manifest.ts` | `docs/developers/editor-plugins.md`, shown at /developers/editor-plugins |
| side panels of the editor | `packages/actioneditor-editor/editor/panel-registry.ts` | `docs/developers/editor-interface.md`, shown at /developers/editor-interface |
| built-in parts of the editor | `packages/actioneditor-editor/editor/builtin-parts.ts` | `docs/developers/editor-interface.md`, shown at /developers/editor-interface |
| rail sections | `lib/rail/sections.ts` | `docs/developers/editor-interface.md`, shown at /developers/editor-interface |
| clip kinds | `packages/actioneditor-core/src/plugins/registry.ts` | `docs/developers/clips-and-tracks.md`, shown at /developers/clips-and-tracks |
| track types | `packages/actioneditor-core/src/types/track-types.ts` | `docs/developers/clips-and-tracks.md`, shown at /developers/clips-and-tracks |
| cross-clip transitions | `packages/actioneditor-core/src/video/transition-registry.ts` | `docs/developers/transitions.md`, shown at /developers/transitions |
| caption looks | `packages/actioneditor-core/src/text/caption-style-registry.ts` | `docs/developers/captions.md`, shown at /developers/captions |
| caption animations | `packages/actioneditor-core/src/text/caption-animation-renderer.ts` | `docs/developers/captions.md`, shown at /developers/captions |
| text animations | `packages/actioneditor-core/src/text/text-animation-registry.ts` | `docs/developers/text-animations.md`, shown at /developers/text-animations |
| preset packs | `packages/actioneditor-core/src/presets/preset-registry.ts` | `docs/developers/presets.md`, shown at /developers/presets |
| font packs | `lib/fonts/font-packs.ts` | `docs/developers/fonts.md`, shown at /developers/fonts |
| on-device AI providers | `packages/actioneditor-core/src/ai/provider-registry.ts` | `docs/developers/ai.md`, shown at /developers/ai |
| LLM backends | `lib/llm/backends/registry.ts` | `docs/developers/ai.md`, shown at /developers/ai |
| what a template requires, render anywhere | `lib/template/requires.ts` | `docs/developers/players-and-rendering.md`, shown at /developers/players-and-rendering |
| players that draw plugin clips | `packages/actioneditor-editor/services/plugins/player.ts` | `docs/developers/players-and-rendering.md`, shown at /developers/players-and-rendering |
| livestream destinations | `lib/livestream/destinations.ts` | `docs/developers/livestream.md`, shown at /developers/livestream |
| livestream playlist item kinds | `lib/livestream/item-kinds.ts` | `docs/developers/livestream.md`, shown at /developers/livestream |
| training and community sources | `lib/learn/sources.ts` | `docs/developers/training-and-community.md`, shown at /developers/training-and-community |
| course content packs | `lib/training/pack.ts` | `docs/developers/training-and-community.md`, shown at /developers/training-and-community |
| social publishers | `lib/posting/publishers.ts` | `docs/developers/publishing.md`, shown at /developers/publishing |
| storage providers | `lib/storage/registry.ts` | `docs/developers/storage.md`, shown at /developers/storage |
| account stores | `lib/storage/account/index.ts` | `docs/developers/storage.md`, shown at /developers/storage |
| template sources | `lib/template/sources/index.ts` | `docs/developers/templates.md`, shown at /developers/templates |
| template packs | `lib/template/packs.ts` | `docs/developers/templates.md`, shown at /developers/templates |
| ways to sell a run | `lib/site/paid-ways.ts` | `docs/developers/selling-runs.md`, shown at /developers/selling-runs |

## The three rules

1. **Add to the registry, never an id branch at a call site.** A new case is an entry in the seam's list. What differs between cases is a field of the descriptor or a method of the contract, and the code that uses the feature reads it from there. Do not write `if (id === "…")` where the feature is drawn, listed, saved or sent.
2. **Keep the header's "keep in step" list true.** When you change a seam, change the files its header lists with it; when that list changes, change the header.
3. **Update the `/developers` page when a seam changes.** The seam's section is in the reference page named above. A new seam needs its header, an entry in `lib/developers/docs.ts`, a section in a reference page and a row in the table here.

## What checks this

`test/pluggable-seams.test.ts` fails when:

- a file has a `PLUGGABLE SEAM:` header that `lib/developers/docs.ts` does not list under that name, or the list names a seam whose file has no such header;
- a listed file does not exist;
- a reference page does not mention the defining file of each of its seams;
- this table and the list disagree;
- a repository path written in backticks in `docs/developers/*.md` or in this file does not exist;
- a page in the list has no Markdown file, or a Markdown file has no page.
