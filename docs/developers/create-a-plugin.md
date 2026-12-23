# Create a plugin

This guide takes you from an empty folder to a plugin that is listed in a site's directory. The example is a clip kind: a text overlay that the editor places on the timeline like any graphic, and that a livestream player can draw over a stream.

**You do not need an AI Studio install or any server to write a plugin. Plugins for the desktop app run in the app.** Everything on this page up to "Submit it to a directory" happens on your own computer, with the Action Editor desktop app and a text editor. A site is needed only to list the plugin for other people, and it does not have to be yours.

This page is the short path. The full guide, with every call, every error sentence and every limit, is [Writing a plugin](/plugins/docs). The types of the whole API are in `public/sdk/v1.d.ts`, published as the npm package `@actioneditor/plugin-sdk`.

## What you are making

A plugin is a folder with a `plugin.json` and web files (HTML, JavaScript, styles, images). It is handed around as one file, `<name>.aeplugin`, which is that folder zipped.

The editor loads the plugin's page into a locked frame. The frame has no network of its own, no disk, no cookies, no saved browser storage and no way to reach the editor's page or another plugin. All it has is the app's script, loaded with `<script src="/sdk/v1.js"></script>`, which defines one global, `actionEditor`. Every call on it is a message to the editor, checked against what the person approved.

A plugin runs only while the editor is open, in the desktop app (View → Editor on This Computer) and in a site's web editor where the site's owner has switched plugins on. It never runs on a server.

## The folder

```
text-overlay/
  plugin.json     what the plugin is, asks for and adds
  index.html      the page the editor loads; it loads /sdk/v1.js and your script
  main.js         your code
```

There is no build step: plain files work. If you use a bundler, put its output in the folder. Two rules catch people out:

- **The page must load `/sdk/v1.js`.** A page that has not loaded it within 15 seconds is marked Failed.
- **Scripts must be files.** The frame's policy allows scripts from the plugin's own files only: a `<script>` written inside the HTML does not run, and neither does `eval`.

To start from files that already work, press **Use this template** on the [plugin template](https://github.com/action-editor/action-editor-plugin-template). It gives you a repository of your own holding the hello sample: one command that counts the clips in the open project.

## plugin.json

The manifest is read when the plugin is added and again on every start. It is checked by `parsePluginManifest` in `lib/desktop/plugin-manifest.ts`. **A field the app does not know is refused**, at every level, so a plugin written for a newer app fails with one sentence and never runs half-working.

| Field | Needed | What it is |
|---|---|---|
| `id` | yes | Reverse-DNS in lower case, such as `com.example.text-overlay`; 100 characters at most. Ids starting with `com.actioneditor.`, `com.contentrewardsai.` or `toolserver.` are kept for the app. |
| `name` | yes | 1 to 80 characters, one line. |
| `version` | yes | `1.2.3` or `1.2.3-beta.1`. |
| `apiVersion` | yes | The whole number `1`. |
| `author` | yes | 1 to 80 characters. Shown in the permission prompt. |
| `description` | no | Up to 500 characters. |
| `icon` | no | A PNG, JPEG, WebP or SVG file inside the plugin. |
| `main` | yes, for a plugin with code | The page to load, such as `index.html`. |
| `permissions` | no | What the plugin asks to do: up to 32. |
| `secrets` | no | Keys the person types into the app: up to 8. The plugin never reads them back. |
| `contributes` | no | What the plugin adds, and what it hides. |

### Permissions

A plugin is added switched off. Switching it on shows a prompt, drawn by the app, that lists what the plugin asks to do. A call the person did not approve is refused. Ask for the fewest permissions that do the job: a plugin that asks for less is easier to approve, and a livestream player runs a plugin with `clips.kinds` and `editor.presets` alone (see below).

| Permission | What it opens |
|---|---|
| `project.read` | `project.state`, `project.selection`, `project.onChange` |
| `project.write` | `editor.call`: run one of the editor's tools on the open project |
| `media.read` | `media.list`, `media.open` |
| `media.import` | `media.add` |
| `export.receive` | `exports.onSend` |
| `director.tools` | `tools.register`, `tools.unregister`: tools for the AI in the editor |
| `ui.panel` | `ui.showPanel`, `ui.hidePanel` |
| `ui.builtins` | No call. It lets the manifest use `contributes.hides` and `contributes.panel.replaces` |
| `secrets` | `secrets.has`, `secrets.ask`, `secrets.delete` |
| `llm.local` | `llm.chat`: the AI model that runs on this computer |
| `clips.kinds` | `clips.onRender` |
| `editor.presets` | No call. It lets the manifest add looks, animations, transitions, fonts, presets and stream destinations to the editor's menus |
| `ai.backend` | `ai.onComplete`: answer the editor's AI requests for the models the manifest lists under `contributes.llmBackends`. What the person asks goes to the plugin |
| `account.files.read`, `account.files.write`, `account.credits`, `account.post` | Calls on the signed-in account, in a site's editor only |
| `network:<host>`, `network:local:<port>`, `network:lan:<address>:<port>` | `fetch` and `media.add({ url })` to that one place |

Some calls need no permission: `info`, `log`, `ui.toast`, `commands.register`, and `storage.get` / `set` / `delete` for the plugin's own saved values.

In a site's web editor a plugin is kept by the browser, and what needs the desktop app is refused when the plugin is added: `network:` permissions, `secrets`, `llm.local`, `ai.backend` and tool servers.

### contributes

Fourteen keys are accepted under `contributes`. Any other key is refused.

| Key | Shape | Needs | What it adds |
|---|---|---|---|
| `commands` | A list of `{ "id", "label" }`, 32 at most | Nothing | Commands, listed in Settings → Plugins with a Run button. The page gives each one a function with `commands.register`. |
| `panel` | `{ "label", "replaces"? }` | `ui.panel` | The plugin's one side panel. |
| `panel.replaces` | One `panel.` part id, such as `panel.history` | `ui.panel` and `ui.builtins` | The plugin's panel stands in for one built-in side panel, only while the plugin's panel is open. |
| `hides` | A list of part ids, 16 at most | `ui.builtins` | Built-in parts left out while the plugin is on: `panel.<id>`, `rail.<id>`, `settings.<id>`. |
| `exportDestinations` | A list of `{ "id", "label" }`, 8 at most | `export.receive` | "Send to…" rows in the dialog shown after an export. |
| `mcpServers` | A list of `{ "url", "secret"? }`, 1 to 4 | The `network:` permission of each address | Makes the manifest a tool server: an MCP server whose tools the AI in the editor can call. A tool server has no page and no code. |
| `clipKinds` | A list of `{ "id", "label", "version"?, "fields", "defaultDuration"?, "defaultScale"? }`, 8 at most | `clips.kinds` | Kinds of timeline clip the plugin draws. |
| `captionStyles` | A list of `{ "name", "label", "style" }`, 16 at most | `editor.presets` | Caption looks. See [Captions](/developers/captions). |
| `captionAnimations` | A list of `{ "name", "label", "spec" }`, 16 at most | `editor.presets` | Caption animations, described as keyframes. |
| `textAnimations` | A list of `{ "name", "label", "spec" }`, 16 at most | `editor.presets` | Text animations, described as keyframes. See [Text animations](/developers/text-animations). |
| `transitions` | A list of `{ "name", "label", "spec" }`, 16 at most | `editor.presets` | Transitions, described as keyframes. See [Transitions](/developers/transitions). |
| `fonts` | A list of `{ "family", "src" }`, 16 at most, each `src` an https address | `editor.presets` | Fonts in the font menus. See [Fonts](/developers/fonts). |
| `presets` | One object of preset lists by family, as in a preset pack without its `id`, `name` and `author` | `editor.presets` | Presets in the editor's preset lists. See [Presets](/developers/presets). |
| `streamDestinations` | A list of `{ "name", "label", "ingest", … }`, 8 at most | `editor.presets` | Places a livestream can be sent. See [Livestream](/developers/livestream). |
| `llmBackends` | A list of `{ "name", "label", "models" }`, 2 at most, each with 1 to 8 models `{ "id", "label", "contextTokens"? }` | `ai.backend` | AI models in the editor's model picker, answered by the plugin's page with `ai.onComplete`. Used only when the person picks one. See [AI](/developers/ai). |

Switching the plugin off puts every hidden or replaced part back. `settings.plugins`, the tab where a plugin is switched off, can never be hidden. The part ids are listed in [Editor interface](/developers/editor-interface).

The seven keys from `captionStyles` to `streamDestinations` are data: no code of the plugin runs for them. Each entry's id in a project is `plugin-<plugin id, dots as dashes>/<name>`, where `name` is a lower-case letter followed by letters, digits or `-`, 32 characters at most. `plugin.json` is checked for shape, count and size when the plugin is added (one entry is 8,192 characters at most, all seven keys together 49,152); each entry is checked in full by its registry when the plugin is switched on, and one that is refused is left out with a line in the plugin's log while the rest are added. Switching the plugin off takes them out of the menus; a project that uses one keeps its id. A cloud render does not have them: it draws a described animation or transition as none, and it does not refuse the template. The shapes and an example of each are in `docs/PLUGINS.md`, section 4.

Tools for the AI are registered by the page while it runs (`tools.register`). They are not listed in `plugin.json`.

## A worked example: a text overlay

The plugin adds one kind of clip, "Text overlay": a rounded box with a line of text, with the text and two colours as settings.

`plugin.json`:

```json
{
	"id": "com.example.text-overlay",
	"name": "Text overlay",
	"version": "1.0.0",
	"apiVersion": 1,
	"author": "Example Co",
	"description": "A box with a line of text, to lay over a video or a stream.",
	"main": "index.html",
	"permissions": ["clips.kinds"],
	"contributes": {
		"clipKinds": [
			{
				"id": "overlay",
				"label": "Text overlay",
				"fields": [
					{ "key": "text", "type": "text", "label": "Text", "default": "Live now", "maxLength": 120 },
					{ "key": "color", "type": "color", "label": "Text colour", "default": "#ffffff" },
					{ "key": "background", "type": "color", "label": "Background", "default": "#000000b3", "allowNone": true }
				],
				"defaultDuration": 8,
				"defaultScale": { "x": 0.6, "y": 0.12 }
			}
		]
	}
}
```

Each entry of `fields` is one setting. Its `type` is `number`, `text`, `boolean`, `color` or `choice`, and the editor builds the clip's settings panel from the list. `defaultScale` is a new clip's box as a share of the frame.

`index.html`:

```html
<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>Text overlay</title>
	</head>
	<body>
		<script src="/sdk/v1.js"></script>
		<script src="main.js"></script>
	</body>
</html>
```

`main.js`:

```js
(async () => {
	const canvas = new OffscreenCanvas(1, 1);

	await actionEditor.clips.onRender("overlay", ({ data, width, height }) => {
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext("2d");
		ctx.clearRect(0, 0, width, height);

		ctx.fillStyle = data.background;
		ctx.beginPath();
		ctx.roundRect(0, 0, width, height, height * 0.2);
		ctx.fill();

		ctx.fillStyle = data.color;
		ctx.font = `600 ${Math.round(height * 0.5)}px sans-serif`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillText(data.text, width / 2, height / 2, width * 0.92);

		return canvas;
	});
})().catch((err) => actionEditor.log.error("could not start:", err));
```

What the editor does with it:

- From the moment `clips.onRender` resolves, "Text overlay" is in the Graphics panel. The editor places, moves, trims, keyframes, saves and undoes its clips like any other graphic.
- For each frame it needs, the editor calls your function with `{ id, clipId, data, time, localTime, duration, width, height, frameWidth, frameHeight, mode }`. `data` holds the settings by their `key`, already checked against `fields`. `mode` is `"preview"` or `"export"`.
- Your function returns, or resolves with, an `OffscreenCanvas`, a canvas, `ImageData` or an `ImageBitmap` of `width` × `height` pixels (8,192 a side at most), or `null` to draw nothing.
- **Draw the same picture for the same `data` and `localTime`.** The preview and the export must match.
- A frame has 3 seconds in the editor and 20 seconds in an export. A frame that fails or times out in an export stops the export; it never leaves a gap.
- In a project, the clip's kind is `plugin-com-example-text-overlay/overlay`: the plugin's id with dots as dashes, then the kind's id. That whole name may be 80 characters at most.

**A picture instead of text.** The same function can draw an image. In the desktop app the frame may load pictures from the plugin's own files, so put the picture in the folder (PNG, JPEG, GIF, WebP and SVG are allowed file types), load it once, and call `drawImage` in the render function. A picture from another site has to come through `actionEditor.fetch`, which needs a `network:` permission.

### Where the clip is drawn

A clip a plugin draws exists only where that plugin is running. Without the plugin the clip stays in the project unchanged, shows as a locked, labelled box, and export refuses the project. A cloud render never runs plugins and refuses such a template with HTTP 422 and the code `TEMPLATE_NEEDS_PLUGIN`. A site whose owner requires that every clip renders anywhere does not let plugins draw clips at all. See [Players and rendering](/developers/players-and-rendering).

### On a livestream

The OBS Browser Source page and the guest live player draw templates with the editor's engine, and they run plugins narrowed to drawing: a plugin there is given a clip's settings, a time and a size, answers with a picture, and every other call is refused. So this overlay can be drawn over a stream.

- In the desktop app's player window, the plugins are the ones the person switched on in the app.
- In an OBS Browser Source there is nobody to switch anything on. Where the site's owner has switched plugins on for the site's pages, the plugins a template's clips need are added from **that site's own directory**, and given the `clips.kinds` grant, and `editor.presets` when it asks for it, and nothing else. A plugin whose look, font, animation or transition a template uses is added the same way. A plugin is added this way only if every permission it asks for is one a browser page may hold.
- A clip whose plugin is not there is left out of the picture; the rest of the template plays.

Two things follow for a plugin meant for a stream: list it in the directory of the site that plays it, and do not make drawing depend on any other call, because in a player every other call is refused.

## Test it in the desktop app

1. Open the Action Editor desktop app and the editor on this computer (View → Editor on This Computer).
2. In **Settings → Plugins**, turn on the **Developer** switch.
3. Press **Load a folder…** and pick the plugin's folder. It is used where it is, with no packing, and marked "Developer". The same checks apply as for a package, except that hidden files and `node_modules` are skipped.
4. Switch the plugin on. The prompt lists what it asks to do; press Allow.
5. Open the Graphics panel, add a "Text overlay", change its settings, and export.
6. After you edit a file, press **Reload** on the plugin. Editing code does not ask for approval again; changing what `plugin.json` asks for does.

The Developer switch also shows each plugin's log: what you passed to `actionEditor.log`, errors the page did not catch, and every refused call. Switch the plugin off to see the project without it: the clip stays, as a locked box.

Working samples are in `desktop/examples/`: `desktop/examples/hello` (a command), `desktop/examples/clip-list` (a side panel that edits the project), `desktop/examples/webhook-export` (an export destination with a key), `desktop/examples/comfy-image` (a tool for the AI) and `desktop/examples/progress-bar` (a clip kind).

## Pack it

An `.aeplugin` file is the plugin's folder as a zip. `plugin.json` may sit at the top of the zip, or the zip may hold the one folder that has it.

```
cd text-overlay
zip -r ../text-overlay.aeplugin . -x ".*" -x "*/.*"
```

From the app's repository, `node scripts/desktop/pack-example.mjs path/to/text-overlay` does the same and names the file `<id>-<version>.aeplugin`. The app refuses hidden files, links, file types that are not web files, and packages over 50 MB (200 MB unpacked, 2,000 files).

To add the file yourself: **Settings → Plugins → Add plugin…**, or double-click it, or drop it on the app's window. It is added switched off. An update is the same id with a higher version; it also arrives switched off, and the permissions already approved carry over when the new manifest still asks for them.

## Submit it to a directory

Every site has a plugin directory at `/plugins`. Which plugins it lists is up to the site's owner.

1. Open `/plugins/submit` on the site. Whether you may send a plugin is the site's `pluginSubmissions` setting: nobody but the owner, accounts of that site, or anyone.
2. Choose the `.aeplugin` file and send it. The server checks the file exactly as the desktop app does.
3. The site's owner reviews it. What the owner sends is listed at once; everyone else's waits for the owner's approval.

A listed version is **fixed by the sha256 of its file**. The directory shows that fingerprint. "Install" on the directory page opens the desktop app, which downloads the file, checks it against the fingerprint and adds the plugin switched off. A changed file is a different fingerprint, so an update is a new version that is reviewed again; the reviewer is shown what changed since the last approved version, including any permission the new version adds.

A site can also narrow which installed plugins may run while it holds the open work (the `pluginAllow` setting): only plugins from its own directory, those and actioneditor.com's, or any. A developer folder always runs.

You do not need a site of your own for any of this. To run a directory of your own, see [Run your own site](/developers/run-your-own-site).

## What a plugin cannot do yet

A plugin's manifest contributes commands, one panel, hidden or replaced parts, export destinations, tool servers, clip kinds, and as data: caption looks, described caption animations, text animations and transitions, fonts, presets and livestream destinations; and AI models its page answers. Nothing else. It cannot add a transition or an animation written as code or an on-device AI provider, and it cannot add a rail section, a Settings tab, a toolbar button or a second panel. The registries for several of those exist in the code; the reference pages say which, and what is missing.
