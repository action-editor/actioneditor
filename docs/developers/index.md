# Extending Action Editor

Action Editor is built so that most of what it offers is one entry in a list: a clip kind, a transition, a caption look, a publisher, a storage provider, a template source. This section explains how those lists work, how you add to them, and which of them you can add to today without changing the app's code.

**You do not need a site, a server or a HighLevel AI Studio install to write a plugin.** A plugin for the desktop app is a folder of web files that runs inside the app on your own computer. Start with [Create a plugin](/developers/create-a-plugin). A site of your own is needed only for the server-side extension points (publishers, storage, template sources) and to host a plugin directory: see [Run your own site](/developers/run-your-own-site).

These pages describe the code as it is. Where an extension point exists in the code but nothing lets a plugin or a site reach it yet, the page says so under "Not pluggable yet".

## What a seam is

A **seam** is one place in the code where a feature's cases are listed, so that adding a case means adding an entry and nothing else. It takes one of three shapes:

- a **registry**: a list with a `register…` function, read by everything that offers or draws the feature (clip kinds, transitions, caption looks);
- a **contract**: an interface that each case implements, with one list of the implementations (publishers, storage providers, account stores, template sources);
- a **descriptor table**: a fixed table with one row per case, where what differs between cases is a column (track types, livestream item kinds, the editor's built-in parts).

Every seam has one **defining file**, and that file starts with a comment headed `PLUGGABLE SEAM: <name>`. The header is the seam's contract with whoever changes it. It says what plugs in, who can add one today, the steps to add one, the other files that must be kept in step, what must not be done (most often: never branch on one case's id at a call site), what is not pluggable yet, and which tests guard it. The reference pages here are written from those headers and the code under them.

The same list, for people reading the repository, is `docs/PLUGGABLE-SEAMS.md`. A test, `test/pluggable-seams.test.ts`, fails when a header, that index and these pages disagree.

## The four ways something plugs in

| Way | What it is | Where it runs | Who can add one |
|---|---|---|---|
| An editor plugin | A folder with a `plugin.json` and web files, handed around as one `.aeplugin` file | In a locked frame inside the editor: the desktop app, and a site's web editor where the owner switched that on | Anyone. The person approves its permissions; a site may narrow which plugins run |
| A data pack | One JSON file of plain data: presets, courses, templates. No code | Wherever the data it sets is already drawn | Depends on the pack: see each reference page |
| A site's `integrations/<id>` folder | Server code for one outside service: a publisher, a storage provider, a payment method | On the site's server | Whoever runs the site, by changing its copy of the code |
| Built-in code registering with a registry | A call to a `register…` function, or a row in a table, in the app's own code | Every bundle that includes it | Whoever changes the app's code |

Two more things are set as data by a site's owner and need no code: remote training and community sites (the `learnRemotes` setting) and which rail sections show (`railSections`).

### An editor plugin

A plugin's page is loaded into a sandboxed frame with no network, disk or cookies of its own. All it has is the app's script, `/sdk/v1.js`, which defines one global, `actionEditor`. Every call on it is a message to the editor, and the editor checks each one against what the person approved.

Today a `plugin.json` can contribute exactly these, and nothing else:

- **commands**, run from Settings → Plugins;
- **one side panel**, which can stand in for a built-in panel (`panel.replaces`);
- **hidden built-in parts** (`hides`): side panels, rail sections and Settings tabs it leaves out;
- **export destinations**: "Send to…" rows shown after an export;
- **tool servers** (`mcpServers`): MCP servers whose tools the AI in the editor can call;
- **clip kinds**: kinds of timeline clip the plugin draws;
- **data for the editor's menus**, behind the one permission `editor.presets`: caption looks, caption animations, text animations, transitions, fonts, presets and livestream destinations. These are JSON that the editor reads and draws with its own code. None of the plugin's code runs for them, and they are taken out again when the plugin is switched off.

A plugin can also register tools for the AI in the editor while it runs, and bring media into the open project. It cannot add a transition or an animation written as code (only one described as data), an on-device AI provider or an LLM backend: those registries exist, and only the app's own code can call them. Each reference page says so.

See [Editor plugins](/developers/editor-plugins) for the manifest and [Create a plugin](/developers/create-a-plugin) to write one.

### A data pack

A pack is a JSON file that a strict parser checks field by field. Nothing in it runs. There are three kinds:

- **preset packs** (filter looks, motion, particles, PiP layouts, LUTs, stickers, sounds, export presets). A person adds a pack file in the editor's Settings → Preset packs, and a plugin can bring one in its `plugin.json`: see [Presets](/developers/presets);
- **course content packs**, which a site's owner imports at `/admin` → Training: see [Training and community](/developers/training-and-community);
- **template packs**, sent to a site and approved by its owner: see [Templates](/developers/templates).

### A site's integrations folder

Publishers, storage providers, account stores and template sources are added in the codebase: a folder under `integrations/`, exporting an object that implements the seam's contract, and one line in the seam's list. They are not added at runtime, by a setting, a pack or an editor plugin. You need your own copy of the code and your own site to add one. `integrations/AGENTS.md` describes the folder's layout.

### Built-in code

Every registry is also how the app adds its own cases: the built-in transitions, caption looks and clip kinds are registered the same way a new one would be. If you are changing the app's code, add to the registry. Do not add an `if (id === "…")` where the feature is used.

## Render anywhere

A clip that a plugin draws exists only where that plugin is running. This is the one rule to understand before you make a clip kind.

- **In the editor**, with the plugin switched on, the clip is drawn in the preview and in the editor's own export.
- **Without the plugin** (the plugin is off, or the project is opened on another computer or in an editor that does not have it), the clip stays in the project unchanged, shows as a locked, labelled box, and export refuses the project.
- **A ShotStack render never runs plugins.** Before a ShotStack render the server checks the edit, and an edit with a plugin's clip is refused with HTTP 422 and the code `TEMPLATE_NEEDS_PLUGIN`. A cloud editor (our editor on a site's own render machine) draws a plugin's clip only when the site's owner switched cloud plugin render on and approved that plugin at that version; there the plugin gets its drawing permissions and no others ([Players and rendering](/developers/players-and-rendering)). Clip kinds built into the editor (`builtin/…`) are not affected.
- **A site's owner can require that every clip renders anywhere** (the site setting `pluginRenderAnywhere`, published in the site's manifest as `plugins.renderAnywhere`). While that site holds the open work, no plugin draws clips, except one the owner approved for cloud render: `clips.onRender` is refused with a sentence that says so, and the kinds are not offered.
- **Livestream players can draw plugin clips.** The OBS Browser Source page and the guest live player run plugins narrowed to drawing, so an overlay a plugin draws can appear on a stream.

[Players and rendering](/developers/players-and-rendering) has the details. The same limit applies to anything registered in one page: a transition, caption animation or text animation that a plugin adds draws only where that plugin is on. Elsewhere the project still opens: the cut draws as a crossfade and the text or caption draws with no animation. A cloud render does not refuse such a project.

## Every seam, by feature

| Feature | Seam | Defining file | Who can add one today | Reference |
|---|---|---|---|---|
| Plugins | editor plugins, the manifest | `lib/desktop/plugin-manifest.ts` | Anyone, with a `plugin.json` | [Editor plugins](/developers/editor-plugins) |
| Editor interface | side panels of the editor | `packages/actioneditor-editor/editor/panel-registry.ts` | Built-in code. A plugin has one panel of its own | [Editor interface](/developers/editor-interface) |
| Editor interface | built-in parts of the editor | `packages/actioneditor-editor/editor/builtin-parts.ts` | Built-in code. A plugin can hide or replace parts | [Editor interface](/developers/editor-interface) |
| Editor interface | rail sections | `lib/rail/sections.ts` | Built-in code. An owner orders them; a plugin can hide one | [Editor interface](/developers/editor-interface) |
| Timeline | clip kinds | `packages/actioneditor-core/src/plugins/registry.ts` | Built-in code, and an editor plugin | [Clips and tracks](/developers/clips-and-tracks) |
| Timeline | track types | `packages/actioneditor-core/src/types/track-types.ts` | Built-in code (a closed table) | [Clips and tracks](/developers/clips-and-tracks) |
| Timeline | cross-clip transitions | `packages/actioneditor-core/src/video/transition-registry.ts` | Built-in code, and an editor plugin as data | [Transitions](/developers/transitions) |
| Text | caption looks | `packages/actioneditor-core/src/text/caption-style-registry.ts` | Built-in code, and an editor plugin as data | [Captions](/developers/captions) |
| Text | caption animations | `packages/actioneditor-core/src/text/caption-animation-renderer.ts` | Built-in code, and an editor plugin as data | [Captions](/developers/captions) |
| Text | text animations | `packages/actioneditor-core/src/text/text-animation-registry.ts` | Built-in code, and an editor plugin as data | [Text animations](/developers/text-animations) |
| Looks and assets | preset packs | `packages/actioneditor-core/src/presets/preset-registry.ts` | Built-in code, a preset pack a person adds in Settings, and an editor plugin | [Presets](/developers/presets) |
| Looks and assets | font packs | `lib/fonts/font-packs.ts` | Built-in code, and an editor plugin (https font files) | [Fonts](/developers/fonts) |
| AI | on-device AI providers | `packages/actioneditor-core/src/ai/provider-registry.ts` | Built-in code | [AI](/developers/ai) |
| AI | LLM backends | `lib/llm/backends/registry.ts` | Built-in code | [AI](/developers/ai) |
| Rendering | what a template requires, render anywhere | `lib/template/requires.ts` | Built-in code (a new renderer calls the check) | [Players and rendering](/developers/players-and-rendering) |
| Rendering | players that draw plugin clips | `packages/actioneditor-editor/services/plugins/player.ts` | Built-in code (a new player page) | [Players and rendering](/developers/players-and-rendering) |
| Livestream | livestream destinations | `lib/livestream/destinations.ts` | Built-in code, and an editor plugin as data | [Livestream](/developers/livestream) |
| Livestream | livestream playlist item kinds | `lib/livestream/item-kinds.ts` | Built-in code (a closed table) | [Livestream](/developers/livestream) |
| Learning | training and community sources | `lib/learn/sources.ts` | A site's owner, as a setting (remote sites); built-in code | [Training and community](/developers/training-and-community) |
| Learning | course content packs | `lib/training/pack.ts` | A site's owner, by importing a pack | [Training and community](/developers/training-and-community) |
| Posting | social publishers | `lib/posting/publishers.ts` | A site's code: an `integrations/<id>` folder | [Publishing](/developers/publishing) |
| Files | storage providers | `lib/storage/registry.ts` | A site's code: an `integrations/<id>` folder | [Storage](/developers/storage) |
| Files | account stores | `lib/storage/account/index.ts` | A site's code: an `integrations/<id>` folder | [Storage](/developers/storage) |
| Templates | template sources | `lib/template/sources/index.ts` | A site's code (not yet wired to a gallery) | [Templates](/developers/templates) |
| Templates | template packs | `lib/template/packs.ts` | Anyone the site allows, as data; the owner approves | [Templates](/developers/templates) |
| Paid runs | ways to sell a run | `lib/site/paid-ways.ts` | A site's code: an entry, and an `integrations/<id>` folder | [Selling runs](/developers/selling-runs) |

## The three rules

If you change the app's code, these hold for every seam:

1. **Add to the registry, never an id branch at a call site.** What differs between cases is a field of the descriptor or a method of the contract. Code that uses the feature reads it from there.
2. **Keep the header's "keep in step" list true.** When a seam changes, the files its header lists change with it, and the header changes when that list does.
3. **Update the `/developers` page when a seam changes.** The pages are `docs/developers/*.md`, and the list of pages and their seams is `lib/developers/docs.ts`.

## Related documentation

- [Writing a plugin](/plugins/docs): the full plugin guide, with every call and limit.
- [Plugins](/plugins): this site's plugin directory.
- [MCP documentation](/mcp/docs): driving the app from an AI client.
