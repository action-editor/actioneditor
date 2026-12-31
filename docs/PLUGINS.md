# Writing a plugin for Action Editor

This guide is for someone who writes HTML and JavaScript and wants to add something to the Action Editor editor: in the desktop app, and in a site's web editor where the site's owner has switched plugins on. It covers plugin API version 1.

Every name and number here is checked against the code by `test/plugin-docs.test.ts`. If you change the code, the test tells you which line of this guide to change.

A shorter start-to-finish guide, and how plugins sit beside the app's other extension points, is in the [developer documentation](/developers) ([Create a plugin](/developers/create-a-plugin)).

Contents:

1. [What a plugin is](#1-what-a-plugin-is)
2. [A complete small plugin](#2-a-complete-small-plugin)
3. [The manifest: plugin.json](#3-the-manifest-pluginjson)
4. [The calls](#4-the-calls)
5. [Editing the project: editor.call](#5-editing-the-project-editorcall)
6. [The limits](#6-the-limits)
7. [Keys](#7-keys)
8. [Tool servers](#8-tool-servers)
9. [Packing and loading](#9-packing-and-loading)
10. [The samples](#10-the-samples)
11. [The block list](#11-the-block-list)
12. [Types](#12-types)
13. [What a plugin cannot do](#13-what-a-plugin-cannot-do)

## 1. What a plugin is

A plugin is a folder with a `plugin.json` and web files: HTML, JavaScript, styles, images. It is handed around as one file, `<name>.aeplugin`, which is that folder zipped.

**Where it runs.** In the Action Editor desktop app, in the editor on this computer (View → Editor on This Computer). It also runs in a site's web editor, in the browser, when the site's owner has switched that on (the site setting `pluginsInBrowser`, off unless the owner sets it); there the browser keeps the plugin's files and saved values for that site, and what needs the app is refused when the plugin is added: `network:` permissions, `secrets`, `llm.local`, `ai.backend` and tool servers. It never runs on our servers, and it runs only while the editor is open.

**How it runs.** The editor loads the plugin's page into a locked frame. The frame has:

- no network of its own: the page cannot make a request, open a socket or load a file from another site;
- no disk, no cookies, no saved browser storage, no Node;
- no way to reach the editor's page or another plugin.

All it has is the app's script, which the page loads with `<script src="/sdk/v1.js"></script>`. That script defines one global, `actionEditor`. Every call on it is a message to the editor, and the editor checks each one against what the person approved.

**What it can add.** Commands, one side panel, tools the AI in the editor can call, "Send to…" rows shown after an export, its own kinds of timeline clip, and media brought into the open project.

**What it can take away.** With the `ui.builtins` permission, and only with it, a plugin can hide built-in parts of the editor (a side panel, a section of the rail, a tab of Settings) or put its own panel in the place of a built-in one. The prompt says so as a warning, Settings → Plugins lists the parts by name, and switching the plugin off puts every one of them back. See [`contributes`](#contributes).

**Who decides.** The person. A plugin is added switched off. Switching it on shows a prompt, drawn by the app and not by any page, that lists what the plugin asks to do. The approval is tied to the plugin's exact files: if a file changes, the plugin is switched off at the next start and the person is asked again. A person can also take back one permission at a time while the plugin stays on.

**The second kind: a tool server.** A tool server has no code at all. It is the address of an MCP server (a program that offers tools to an AI over HTTP). The person pastes the address, and the server's tools become available to the AI in the editor. See [section 8](#8-tool-servers).

## 2. A complete small plugin

Three files in one folder.

`plugin.json`:

```json
{
	"id": "com.example.clip-counter",
	"name": "Clip counter",
	"version": "1.0.0",
	"apiVersion": 1,
	"author": "Example Co",
	"main": "index.html",
	"permissions": ["project.read"],
	"contributes": {
		"commands": [{ "id": "count-clips", "label": "Count the clips" }]
	}
}
```

`index.html`:

```html
<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>Clip counter</title>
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
	await actionEditor.commands.register("count-clips", "Count the clips", async () => {
		const state = await actionEditor.project.state();
		const clips = state.tracks.reduce((count, track) => count + track.clips.length, 0);
		await actionEditor.ui.toast(`${clips} clips in this project.`);
	});
})().catch((err) => actionEditor.log.error("could not start:", err));
```

Three things to know before you write more:

- **The page must load `/sdk/v1.js`.** The app serves it. A page that has not loaded it within 15 seconds is marked Failed, with "Its page did not start. A plugin's page must load /sdk/v1.js."
- **Scripts must be files.** The frame's policy allows scripts from the plugin's own files only, so `<script>…</script>` written inside the HTML does not run, and neither does `eval`. Styles written inside the HTML are allowed.
- **There is no build step.** Plain files work. If you use a bundler, put its output in the folder.

To try it, see [Packing and loading](#9-packing-and-loading). The command appears in Settings → Plugins under "What it adds", with a Run button: the editor has no command palette yet, so that is where commands are run.

## 3. The manifest: plugin.json

`plugin.json` sits at the top of the folder. The app reads it when the plugin is added and again on every start. It must be valid JSON, an object, and no larger than 64 KB.

**Unknown fields are refused**, at every level. A field the app does not know stops the plugin with "… has "x", which this version of Action Editor does not know. It may need a newer Action Editor." This is on purpose: a plugin written for a newer app fails with one sentence and never runs half-working.

### Top-level fields

| Field | Needed | Rules | A mistake gives |
|---|---|---|---|
| `id` | yes | Reverse-DNS in lower case: two or more parts joined by dots, each part lower-case letters, digits and `-` (not at either end), 100 characters at most. It is also the plugin's folder name. | "The plugin's id "…" is not usable: write it like com.example.my-plugin…" |
| `name` | yes | Text, 1 to 80 characters, one line. | "The plugin's name is empty." / "… is longer than 80 characters." / "… has a line break or a hidden character in it." |
| `version` | yes | `1.2.3` or `1.2.3-beta.1`. Lower case, no build part (`+…`). | "The plugin's version "…" is not usable: write it like 1.0.0 or 1.0.0-beta.1." |
| `apiVersion` | yes | The whole number `1`. Checked before anything else. | Missing or not a whole number: "plugin.json must say which plugin interface it was written for ("apiVersion": 1)." Higher than the app knows: "This plugin needs a newer Action Editor." |
| `author` | yes | Text, 1 to 80 characters, one line. Shown in the prompt. | As for `name`. |
| `description` | no | Text, up to 500 characters, one line. | As for `name`, with 500. |
| `icon` | no | A path inside the plugin to a PNG, JPEG, WebP or SVG file (`png`, `jpg`, `jpeg`, `webp`, `svg`). The Plugins tab shows it when it is 256 KB or smaller. | "The plugin's icon "…" must be a PNG, JPEG, WebP or SVG file inside the plugin." Named and not in the package: "The plugin's icon "…" is not in the plugin." |
| `main` | yes for a plugin with code; must be absent for a tool server | A path inside the plugin that ends in `.html`, such as `index.html`. | Missing: "plugin.json must name the page the plugin loads ("main": "index.html")." Wrong: "The plugin's page "…" must be an .html file inside the plugin…" Not in the package: "The plugin's page "…" is not in the plugin." |
| `permissions` | no (none when left out) | A list of up to 32 permission strings, none twice. See below. | See below. |
| `secrets` | no | A list of up to 8 keys the person can enter. See below. | See below. |
| `contributes` | no | An object: what the plugin adds. See below. | ""contributes" must be an object." |

**Reserved ids.** An id that starts with `com.actioneditor.` or `com.contentrewardsai.` is kept for the app's own plugins: "The plugin's id "…" starts with a name kept for Action Editor's own plugins." Ids that start with `toolserver.` are the ones the app makes for tool servers added by address, and a plugin that uses one is refused: "The plugin's id "…" starts with toolserver., which is kept for tool servers added by their address."

**Paths** (`main`, `icon`, and every file in the package) use forward slashes, at most eight steps deep and 200 characters long. Each step is letters, digits, `.`, `-`, `_` and `@`; it cannot start or end with a dot, and cannot be a Windows device name such as `con` or `nul`.

### `permissions`

Each entry is one of the strings below. Anything else gives "This plugin asks for "x", which this version of Action Editor does not know." A permission listed twice gives "The permission "x" is listed twice."

| Permission | What the prompt says | What it opens |
|---|---|---|
| `project.read` | Read the project that is open in the editor | `project.state`, `project.selection`, `project.onChange` |
| `project.write` | Change the project that is open in the editor | `editor.call` |
| `media.read` | Read the media files in the open project | `media.list`, `media.open` |
| `media.import` | Add media files to the open project | `media.add` |
| `export.receive` | Receive the videos you export, to send them on | `exports.onSend` |
| `director.tools` | Add tools that the AI in the editor can use | `tools.register`, `tools.unregister` |
| `ui.panel` | Show a side panel in the editor | `ui.showPanel`, `ui.hidePanel` |
| `ui.builtins` | Hide or replace built-in parts of the editor, such as its panels and sections. Switching the plugin off puts them back. | No call. It lets the manifest use `contributes.hides` and `contributes.panel.replaces`. |
| `secrets` | Use keys you type into Action Editor for it (it cannot read them back) | `secrets.has`, `secrets.ask`, `secrets.delete` |
| `llm.local` | Use the AI model that runs on this computer | `llm.chat` |
| `clips.kinds` | Add its own kinds of clip to the timeline, and draw them | `clips.onRender` |
| `editor.presets` | Add looks, animations, transitions, fonts, presets and livestream destinations to the editor’s menus. Its fonts are loaded from the web addresses it names. Switching the plugin off removes them. | No call. It lets the manifest use `contributes.captionStyles`, `contributes.presets`, `contributes.fonts`, `contributes.streamDestinations`, `contributes.textAnimations`, `contributes.captionAnimations` and `contributes.transitions`. |
| `ai.backend` | Answer AI requests in the editor when you choose one of its models. What you ask, and the text sent with it, goes to this plugin. | `ai.onComplete`. It lets the manifest use `contributes.llmBackends`. Only in the desktop app: a plugin kept by a browser page cannot hold it. |
| `account.files.read` | Read the files in your account | `account.files.list`, `account.files.open`, and `account.call` of `folder_browse` or `media_search` |
| `account.files.write` | Save files to your account (they count toward its storage) | `account.files.save`, and `account.call` of `folder_create` |
| `account.credits` | Run paid cloud jobs that use your account’s credits | `account.call` of a paid cloud tool, and `mcp_job_status` |
| `account.post` | Post, or queue posts, to your account’s social accounts | `account.call` of a posting tool |
| `network:<host>` | Send data to and receive data from that host | `fetch` and `media.add({ url })` to `https://<host>/…` |
| `network:local:<port>` | Talk to a program on this computer (that port) | `fetch` and `media.add({ url })` to `http://127.0.0.1:<port>/…` |
| `network:lan:<address>:<port>` | Talk to a device on your home network (that address and port) | `fetch` and `media.add({ url })` to `http://<address>:<port>/…` |

The three `network:` forms, exactly:

- **`network:<host>`**, for example `network:hooks.example.com`. One exact host name in lower case, with at least one dot. No wildcard, no scheme, no port, no path, no IP address, no `localhost`. Requests to it are `https` on the usual port only. A name in another script is written the way the network sees it (`xn--…`).
- **`network:local:<port>`**, for example `network:local:8188`. A program on this computer. Requests are plain `http` to `127.0.0.1`, `localhost` or `[::1]` on that port. The port is 1 to 65535.
- **`network:lan:<address>:<port>`**, for example `network:lan:192.168.1.20:8188`. One device on the home network. The address is four numbers and must start with `10.`, `172.16.` to `172.31.`, or `192.168.`. No names, no IPv6, no `169.254.x.x`. Requests are plain `http`.

Neither `local:` nor `lan:` may name a port the app itself listens on: 47615, 47631 and 47632, plus one more the app picks at each start (that one is refused when a request is made). The mistake gives ""…" names port 47615, which Action Editor itself uses, so a plugin cannot ask for it."

A `network:` entry that is none of the three gives ""…" does not name one site: write the exact host in lower case (network:hooks.example.com), network:local:<port> for this computer, or network:lan:<address>:<port> for a device on your home network."

### `secrets`

A secret is a key (a token, a password) that the person types into the app's own window. The plugin never reads it. See [Keys](#7-keys).

Each entry is an object with exactly these fields:

| Field | Rules | A mistake gives |
|---|---|---|
| `secrets[].name` | What the plugin calls it. Letters, digits and `_`, starting with a letter or `_`, 32 characters at most. No two names may differ only by case. | ""x" is not a usable name for a secret…" / "Two secrets have the same name." |
| `secrets[].label` | What the app's window calls it, for the person. Text, 1 to 80 characters. | "The label of the secret "x" is empty." |
| `secrets[].sendTo` | Where the key may be sent: a list of 1 to 8 places, none twice. Each is a `network:` permission without `network:` in front: `hooks.example.com`, `local:8188` or `lan:192.168.1.20:8188`. Each must also be in `permissions`. | "The secret "x" would be sent to hooks.example.com, which the plugin has not asked to contact (network:hooks.example.com)." / "The secret "x" does not say where it is sent." |

A manifest that lists secrets must also ask for the `secrets` permission: "This plugin lists secrets and has not asked for the "secrets" permission."

### `contributes`

What the plugin adds to the editor, and what it hides. Fourteen kinds are accepted; any other key is refused. Seven of them (from `captionStyles` to `streamDestinations` in the table) are data for the editor's menus and are described [further down](#adding-looks-animations-transitions-fonts-presets-and-stream-destinations).

| Kind | Shape | Rules |
|---|---|---|
| `contributes.commands` | A list of `{ "id", "label" }`, 32 at most | Listed in Settings → Plugins before the plugin runs. The plugin gives each one a function with `commands.register`. |
| `contributes.panel` | One object, `{ "label", "replaces"? }` | The plugin's one side panel. Needs the `ui.panel` permission: "This plugin adds a panel and has not asked for the "ui.panel" permission." With `replaces` it stands in for one built-in side panel, and also needs `ui.builtins`. |
| `contributes.hides` | A list of part ids, 16 at most | Built-in parts of the editor that are left out while the plugin is on. Needs `ui.builtins`: "This plugin hides built-in parts of the editor and has not asked for the "ui.builtins" permission." See [below](#hiding-and-replacing-built-in-parts). |
| `contributes.exportDestinations` | A list of `{ "id", "label" }`, 8 at most | "Send to…" rows in the dialog shown after an export. Needs `export.receive`: "This plugin adds an export destination and has not asked for the "export.receive" permission." |
| `contributes.mcpServers` | A list of `{ "url", "secret"? }`, 1 to 4 | Makes the manifest a tool server. See [section 8](#8-tool-servers). |
| `contributes.clipKinds` | A list of `{ "id", "label", "version"?, "fields", "defaultDuration"?, "defaultScale"? }`, 8 at most | Kinds of timeline clip the plugin draws: offered in the Graphics panel, with a settings panel built from `fields`. Needs `clips.kinds`: "This plugin adds a clip kind and has not asked for the "clips.kinds" permission." Drawn by `clips.onRender` ([section 4](#4-the-calls)). |
| `contributes.captionStyles` | A list of `{ "name", "label", "style" }`, 16 at most | Caption looks, offered where a caption's look is picked. Needs `editor.presets`. |
| `contributes.textAnimations` | A list of `{ "name", "label", "spec" }`, 16 at most | Text animations, written as data. Needs `editor.presets`. |
| `contributes.captionAnimations` | A list of `{ "name", "label", "spec" }`, 16 at most | Caption animations, written as data. Needs `editor.presets`. |
| `contributes.transitions` | A list of `{ "name", "label", "spec" }`, 16 at most | Transitions between two clips, written as data. Needs `editor.presets`. |
| `contributes.fonts` | A list of `{ "family", "src" }`, 16 at most | Font families, each loaded from an https address. Needs `editor.presets`. |
| `contributes.presets` | One object: a list of presets for each family | A preset pack that comes with the plugin. Needs `editor.presets`. |
| `contributes.streamDestinations` | A list of `{ "name", "label", "ingest", "keyHelp", "limits"? }`, 8 at most | Places a livestream can be sent. Needs `editor.presets`. |
| `contributes.llmBackends` | A list of `{ "name", "label", "models" }`, 2 at most | AI models the plugin's page answers, listed in the model picker. Needs `ai.backend`: "This plugin adds an AI backend and has not asked for the "ai.backend" permission." See [below](#answering-ai-requests-with-the-plugins-own-models). |

The fields inside them:

| Field | Rules |
|---|---|
| `contributes.commands[].id` | A lower-case letter, then lower-case letters, digits, `-` and `_`; 32 characters at most; not twice in the list. |
| `contributes.commands[].label` | Text, 1 to 80 characters. |
| `contributes.panel.label` | Text, 1 to 80 characters. Shown at the top of the panel. |
| `contributes.panel.replaces` | Optional. One part id of the `panel.` family, such as `panel.history`. A mistake gives "The panel cannot replace "x": name one of the editor's side panels, written like panel.history." Without the permission: "This plugin's panel replaces a built-in panel and it has not asked for the "ui.builtins" permission." |
| `contributes.exportDestinations[].id` | As a command's id. `exports.onSend` is called with it. |
| `contributes.exportDestinations[].label` | Text, 1 to 80 characters. The row's words. |
| `contributes.mcpServers[].url` | The server's address, 2,048 characters at most, with no spaces and nothing after `#`. Its place must be in `permissions`. |
| `contributes.mcpServers[].secret` | Optional. The `name` of one of `secrets`, sent to this server as its key. That secret's `sendTo` must cover the address. |
| `contributes.clipKinds[].id` | A lower-case letter, then lower-case letters, digits and `-`; 32 characters at most; not twice in the list. `clips.onRender` is called with it. In a project the clip's kind is `plugin-<the plugin's id, dots as dashes>/<id>`, and that may be 80 characters at most. |
| `contributes.clipKinds[].label` | Text, 1 to 80 characters. The kind's name in the Graphics panel, on the timeline and in the settings. |
| `contributes.clipKinds[].version` | Optional. A whole number, 1 if left out. Raise it when the settings change shape; a clip keeps the version it was made with. |
| `contributes.clipKinds[].fields` | The settings, 24 at most, in the order the settings panel shows them. Each is one object, below. |
| `contributes.clipKinds[].defaultDuration` | Optional. A new clip's length, 0.1 to 3,600 seconds. |
| `contributes.clipKinds[].defaultScale` | Optional. `{ "x", "y" }`: a new clip's box as a share of the frame, each above 0 and at most 1. The whole frame if left out. |
| `contributes.clipKinds[].fields[].key` | A letter, then letters, digits and `_`; 32 characters at most; not twice in one kind. The setting's name in `frame.data`. |
| `contributes.clipKinds[].fields[].type` | `number`, `text`, `boolean`, `color` or `choice`. |
| `contributes.clipKinds[].fields[].label` | Text, 1 to 80 characters. |
| `contributes.clipKinds[].fields[].default` | The value of a new clip: a number within `min` and `max`, text, `true` or `false`, a colour such as `"#ff8800"` (`#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`), or one of the choices' `value`. |
| `contributes.clipKinds[].fields[].min` | Optional, for a `number`. Values below it are raised to it. |
| `contributes.clipKinds[].fields[].max` | Optional, for a `number`. Values above it are lowered to it. |
| `contributes.clipKinds[].fields[].step` | Optional, for a `number`: above 0. |
| `contributes.clipKinds[].fields[].unit` | Optional, for a `number`: up to 8 characters shown after it, such as `"s"`. |
| `contributes.clipKinds[].fields[].maxLength` | Optional, for `text`: 1 to 2,000. Longer text is cut. |
| `contributes.clipKinds[].fields[].allowNone` | Optional, for a `color`: offers "none" (stored as `#00000000`). Every colour has an opacity slider. |
| `contributes.clipKinds[].fields[].options` | For a `choice`: a list of `{ "value", "label" }`, 1 to 32. |
| `contributes.clipKinds[].fields[].options[].value` | Text, 1 to 80 characters; not twice in one setting. |
| `contributes.clipKinds[].fields[].options[].label` | Text, 1 to 80 characters. |
| `contributes.clipKinds[].defaultScale.x` | See `defaultScale`. |
| `contributes.clipKinds[].defaultScale.y` | See `defaultScale`. |
| `contributes.captionStyles[].name` | A lower-case letter, then lower-case letters, digits and `-`; 32 characters at most; not twice in the list. The look's id is `plugin-<the plugin's id, dots as dashes>/<name>`, 80 characters at most. |
| `contributes.captionStyles[].label` | Text, 1 to 80 characters. The look's name in the menu. |
| `contributes.captionStyles[].style` | An object: a caption style. 8,192 characters at most as JSON. |
| `contributes.textAnimations[].name` | As a caption look's name. |
| `contributes.textAnimations[].label` | Text, 1 to 80 characters. |
| `contributes.textAnimations[].spec` | An object: the animation, as data. 8,192 characters at most as JSON. |
| `contributes.captionAnimations[].name` | As a caption look's name. |
| `contributes.captionAnimations[].label` | Text, 1 to 80 characters. |
| `contributes.captionAnimations[].spec` | An object: the animation, as data. 8,192 characters at most as JSON. |
| `contributes.transitions[].name` | As a caption look's name. |
| `contributes.transitions[].label` | Text, 1 to 80 characters. |
| `contributes.transitions[].spec` | An object: the transition, as data. 8,192 characters at most as JSON. |
| `contributes.fonts[].family` | Text, 1 to 64 characters; not twice in the list, whatever the case. |
| `contributes.fonts[].src` | The https address of the font's file, 2,048 characters at most. No other scheme, no name and password in it. |
| `contributes.streamDestinations[].name` | As a caption look's name. |
| `contributes.streamDestinations[].label` | Text, 1 to 80 characters. The platform's name in the picker. |
| `contributes.streamDestinations[].ingest` | An object, below. |
| `contributes.streamDestinations[].keyHelp` | An object, below. |
| `contributes.streamDestinations[].limits` | Optional. An object, below: what the platform asks of a stream. Told to the person; the app does not change its encoding by it. |
| `contributes.streamDestinations[].ingest.url` | Text: the server address the stream key goes after. Empty when the person pastes the address the platform shows them. |
| `contributes.streamDestinations[].ingest.protocol` | `"rtmp"` or `"rtmps"`. |
| `contributes.streamDestinations[].ingest.requiresTls` | `true` or `false`. Must be `true` for `rtmps`. |
| `contributes.streamDestinations[].keyHelp.label` | Text, 1 to 80 characters: what the platform calls the key. |
| `contributes.streamDestinations[].keyHelp.whereToFindUrl` | Text: the https page where the platform shows the key, or empty. |
| `contributes.streamDestinations[].keyHelp.placeholder` | Text, up to 80 characters, or empty. |
| `contributes.streamDestinations[].limits.maxBitrateKbps` | Optional. A number above 0. |
| `contributes.streamDestinations[].limits.maxResolution` | Optional. Written like `"1920x1080"`. |
| `contributes.streamDestinations[].limits.keyframeSeconds` | Optional. A number above 0 and at most 60. |
| `contributes.llmBackends[].name` | As a caption look's name. The backend's id is `plugin-<the plugin's id, dots as dashes>/<name>`, 80 characters at most. `ai.onComplete` is handed it as `backend`. |
| `contributes.llmBackends[].label` | Text, 1 to 60 characters on one line. The heading its models are listed under in the model picker, and the name in the notice shown while one is in use. |
| `contributes.llmBackends[].models` | A list of `{ "id", "label", "contextTokens"? }`, 1 to 8. |
| `contributes.llmBackends[].models[].id` | A lower-case letter or digit, then lower-case letters, digits, `.`, `-` and `_`; 40 characters at most; not twice in one backend. `ai.onComplete` is handed it as `model`. |
| `contributes.llmBackends[].models[].label` | Text, 1 to 60 characters on one line. The model's name in the picker. |
| `contributes.llmBackends[].models[].contextTokens` | Optional. The model's context window in tokens, a whole number from 256 to 4,000,000. |

A setting with a field its type does not take (a `min` on `text`, say) is refused with "The setting … has "min", which a text setting does not take."

#### Hiding and replacing built-in parts

This is the one way a plugin changes the editor's own interface, and it is behind its own permission, `ui.builtins`, whose line in the prompt is a warning: "Hide or replace built-in parts of the editor, such as its panels and sections. Switching the plugin off puts them back."

A part is named `<family>.<id>`. There are three families:

| Family | What it names | Example |
|---|---|---|
| `panel.` | One of the editor's side panels | `panel.history` |
| `rail.` | A section of the rail | `rail.training` |
| `settings.` | A tab of the Settings dialog | `settings.shortcuts` |

After the dot comes a letter, then letters, digits and `-`, 32 characters at most. A part id of any other shape gives ""x" is not a part of the editor a plugin can hide: write it like panel.history, rail.training or settings.shortcuts." One listed twice gives "A part of the editor is listed twice in the list of hidden parts." **An id of the right shape that this editor has no part for is accepted and does nothing**: an older or a newer editor may simply not have that part.

The parts this editor has (the list is `HIDEABLE_BUILTIN_PART_IDS` in `packages/actioneditor-editor/editor/builtin-parts.ts`):

| Family | Ids |
|---|---|
| `panel.` | `training`, `community`, `livestream`, `pipeline`, `inspector`, `keyframes`, `history`, `audioMixer`, `review` |
| `rail.` | `training`, `community`, `pipelines`, `livestream` |
| `settings.` | `general`, `storage`, `connections`, `plan`, `earnings`, `my-page`, `ai-models`, `api-keys`, `ai-apps`, `gpu-machine`, `local-ai`, `preset-packs` |

Hiding a rail section also hides that section's panel and pages. A hidden panel's toolbar button goes with it, and on a phone its row in the menu and its sheet. `settings.plugins` and the plugin's own panel can never be hidden.

- **`contributes.hides`** leaves the listed parts out for as long as the plugin is switched on and holds the `ui.builtins` grant. Switching the plugin off, removing it, or revoking that one permission in Settings → Plugins puts them back at once. A blocked plugin hides nothing.
- **`contributes.panel.replaces`** leaves one built-in side panel out **only while the plugin's own panel is open**. The editor opens the plugin's panel by itself when the plugin's page is ready; when the person closes it (or the plugin calls `ui.hidePanel`), the built-in panel is back. So a person is never left without, say, an inspector. It needs both `ui.panel` and `ui.builtins`, and is shown again with `ui.showPanel`.

Settings → Plugins lists what each plugin hides or replaces by part id, whether it is on or off. One part can never be hidden: `settings.plugins`, the tab where a plugin is switched off. Naming it gives "A plugin cannot hide settings.plugins: it is where a person switches the plugin off." A tool server cannot hide anything: "A tool server has no code of its own, so it cannot hide parts of the editor."

A plugin whose panel takes the place of the History panel and which hides one section of the rail:

```json
{
	"id": "com.example.my-history",
	"name": "My history",
	"version": "1.0.0",
	"apiVersion": 1,
	"author": "Example Co",
	"main": "index.html",
	"permissions": ["project.read", "ui.panel", "ui.builtins"],
	"contributes": {
		"panel": { "label": "History", "replaces": "panel.history" },
		"hides": ["rail.training"]
	}
}
```

#### Adding looks, animations, transitions, fonts, presets and stream destinations

Seven kinds under `contributes` are **data**. The plugin's page does not have to do anything for them, and none of its code runs when one is used: the editor reads the JSON and draws with its own code. They are behind one permission, `editor.presets`, which opens no call. Without it: "This plugin adds to the editor's menus ("transitions") and has not asked for the "editor.presets" permission."

The rules they share:

- **Ids.** Every entry has a `name`: a lower-case letter, then lower-case letters, digits and `-`, 32 characters at most, not twice in its list. In a project its id is `plugin-<the plugin's id, dots as dashes>/<name>` (the same rule as a clip kind), for example `plugin-com-example-looks/neon`, and that may be 80 characters at most: "The plugin's id and the name "x" in the transitions are too long together…" So a plugin can never take a built-in's id or another plugin's.
- **When they are there.** They are in the editor's menus while the plugin is switched on, is not blocked and holds the `editor.presets` grant. They are there before the plugin's page has started. Switching the plugin off, removing it, or revoking that one permission in Settings → Plugins takes all of them out at once. Settings → Plugins lists how many of each kind a plugin adds, with their names.
- **A project that used one still opens.** With the plugin off, a transition of the plugin's is a plain cut and an animation is no animation, in the preview and in an export; the project keeps the id and draws it again when the plugin is back. A caption look, a font and a preset are copied into the project when they are applied, so those stay as they were (a font's file is listed in the project and fetched from its address). A render in the cloud does not refuse such a project; it draws what it has. A livestream destination that was saved keeps its address and key and plays without the plugin.
- **Two checks.** When the plugin is added the app checks shape, count and size: the fields in the table above, the limits below. What is inside a `style`, a `spec` or `presets` is checked by the editor when the plugin is switched on. One entry that is refused then is left out, with a line in the plugin's log (Settings → Plugins) such as `The transition "swipe" was not added: …`; the plugin's other entries are still added.
- **Limits.** 16 caption looks, 16 text animations, 16 caption animations, 16 transitions, 16 fonts, 8 stream destinations; 16 families of presets with 100 presets in each. One `style` or `spec` is 8,192 characters at most as JSON. All seven kinds together are 49,152 characters at most ("What this plugin adds to the editor's menus is larger than 49152 characters in plugin.json."), inside the 64 KB the whole file may be.
- **A tool server cannot add any of them**: "A tool server only brings tools: looks, animations, transitions, fonts, presets and stream destinations belong in a plugin."
- **In a livestream player** (the OBS Browser Source and the player window) the caption looks, animations, transitions and fonts of a plugin that holds `editor.presets` are registered too, so a playlist item that uses one draws as it does in the editor. Presets and stream destinations are menus of the editor and are not added there.

**`contributes.captionStyles`**: caption looks. `style` is the caption style a look applies (font, colours, stroke, background, the animation it names); the caption-look registry checks that it is plain data. Applying a look copies its `style` into the caption.

```json
"captionStyles": [
	{ "name": "neon", "label": "Neon", "style": { "fontFamily": "Inter", "fontSize": 48, "color": "#39ff14", "animation": { "style": "karaoke" } } }
]
```

**`contributes.textAnimations`**: text animations. `spec` says how one unit of the text (a letter, a word, a line, or all of it) arrives and leaves, as keyframes for `opacity`, `offsetX`, `offsetY`, `scale`, `scaleX`, `scaleY`, `rotation`, `blur`, `skewX` and `skewY`. Up to 32 keyframes a track; a number outside its range is brought into it; a field the editor does not know is refused. `blur` is drawn with the canvas filter, so a browser without it (Safari before 18) shows the letters sharp. The whole format is in `packages/actioneditor-core/src/text/declarative-text-animation.ts`, and in the types (`ActionEditorPlugin.TextAnimationSpec`).

```json
"textAnimations": [
	{
		"name": "rise",
		"label": "Rise",
		"spec": {
			"unit": "word",
			"stagger": 0.05,
			"in": {
				"easing": "easeOutCubic",
				"tracks": {
					"opacity": [{ "at": 0, "value": 0 }, { "at": 1, "value": 1 }],
					"offsetY": [{ "at": 0, "value": 40 }, { "at": 1, "value": 0 }]
				}
			}
		}
	}
]
```

**`contributes.captionAnimations`**: caption animations. `spec` says which words are in the frame (`show`), what a word looks like before, while and after it is spoken (`states`), and keyframed tracks for a word and for the whole caption. The format is in `packages/actioneditor-core/src/text/declarative-caption-animation.ts` (`ActionEditorPlugin.CaptionAnimationSpec`).

```json
"captionAnimations": [
	{ "name": "glow", "label": "Glow", "spec": { "show": "all", "states": { "upcoming": { "opacity": 0.4 }, "active": { "scale": 1.2, "color": "highlight" } } } }
]
```

**`contributes.transitions`**: transitions between two clips. `spec` is 1 to 8 layers drawn in order, each the outgoing frame, the incoming frame or a flat colour, with tracks of `[at, value]` pairs over the transition's progress (`opacity`, `x`, `y`, `scale`, a `clip`). A `clip` hides `inset` of the frame from an `edge` (`left`, `right`, `top`, `bottom`) or, behind a diagonal edge, from a corner (`top-left`, `top-right`, `bottom-left`, `bottom-right`); its `feather` (0 to 1, default 0) makes the cut soft. A spec may declare up to 8 settings under `params`, each `{ "key", "label", "type", "default" }` with `type` one of `number` (with `min` and `max`, and optionally `step` and `unit`), `choice` (with 2 to 12 `options` of `{ "value", "label" }`), `boolean` or `color` (`#rrggbb`). The inspector shows them under their labels and the transition keeps the user's values. `{ "param": "<key>" }` stands in place of a keyframe's value, an `origin` coordinate or a `feather` (a number setting; `times` and `plus` scale and shift it), a clip's `edge` or the spec's `easing` (a choice setting whose options are all valid there), a colour layer's `color` (a colour setting), and in a layer's `when` (`{ "param", "is" }`: draw the layer only while a boolean or choice setting has that value). An unknown field or a reference to a setting of the wrong kind is refused; a number outside its range is pulled in, in the spec and in a stored value. A keyframe's time and a `show` window cannot be settings. The format is in `packages/actioneditor-core/src/video/declarative-transition.ts` (`ActionEditorPlugin.TransitionSpec`).

```json
"transitions": [
	{
		"name": "swipe",
		"label": "Swipe",
		"spec": {
			"defaultDuration": 0.6,
			"layers": [{ "source": "outgoing" }, { "source": "incoming", "x": [[0, 1], [1, 0]] }]
		}
	}
]
```

**`contributes.fonts`**: font families. Each is a family name and the **https** address of its file; an address of any other kind (a file inside the plugin, `http:`, `data:`) gives "The address of the font "x" must be a plain https address…" The fonts show in the font picker as one group named after the plugin. A family the editor already has (a built-in one, or another plugin's) is left out when the plugin is switched on, and so is a name with anything but letters, digits and single spaces, dots, hyphens or underscores. The file is fetched by the editor from that address when the font is used, so the address's host sees the request; the prompt says so. Because it is an https address, a project that uses the font lists the file and renders with it elsewhere.

```json
"fonts": [{ "family": "Example Sans", "src": "https://fonts.example.com/example-sans.woff2" }]
```

**`contributes.presets`**: a preset pack that comes with the plugin. It is the pack format of `lib/presets/pack.ts` without its `packVersion`, `id`, `name`, `author` and `version`: the plugin is the pack. Each key is a family (`filterLooks`, `motionPresets`, `particlePresets`, `svgAnimations`, `pipPresets`, `exportPresets`, `luts`, `stickers`, `sounds`) and each value its list of presets, checked by the pack's own rules when the plugin is switched on. A preset's `id` is a bare name; it becomes `plugin-<the plugin's id, dots as dashes>/<name>`. The pack is all or nothing: if one preset is refused, none are added, and the log says which. The plugin's id may be 45 characters at most for this: "The plugin's id is too long to add presets: it may take 45 characters." Stickers and sounds are inline `data:` addresses, so they must fit in plugin.json.

```json
"presets": {
	"filterLooks": [
		{ "id": "warm", "name": "Warm", "category": "cinematic", "effects": [{ "type": "brightness", "params": { "value": 0.1 } }] }
	]
}
```

**`contributes.streamDestinations`**: places a livestream can be sent, offered in the livestream panel's list of platforms. A destination only fills in an address; the person types their own stream key. Checked when the plugin is switched on: the address is `rtmp://` or `rtmps://` and names a host (or is empty, for one the person pastes), `rtmps` has `requiresTls: true`, and the key page is an https address or empty. A destination cannot carry code, so it has no check of its own on the key.

```json
"streamDestinations": [
	{
		"name": "studio",
		"label": "Studio server",
		"ingest": { "url": "rtmps://live.example.com:443/app", "protocol": "rtmps", "requiresTls": true },
		"keyHelp": { "label": "Stream key", "whereToFindUrl": "https://example.com/live/key", "placeholder": "sk_…" },
		"limits": { "maxBitrateKbps": 6000, "maxResolution": "1920x1080", "keyframeSeconds": 2 }
	}
]
```

A whole plugin that only adds data still has a page (`main`), which may be an empty HTML file that loads the SDK:

```json
{
	"id": "com.example.looks",
	"name": "Looks",
	"version": "1.0.0",
	"apiVersion": 1,
	"author": "Example Co",
	"main": "index.html",
	"permissions": ["editor.presets"],
	"contributes": {
		"transitions": [
			{ "name": "swipe", "label": "Swipe", "spec": { "layers": [{ "source": "outgoing" }, { "source": "incoming", "x": [[0, 1], [1, 0]] }] } }
		],
		"fonts": [{ "family": "Example Sans", "src": "https://fonts.example.com/example-sans.woff2" }]
	}
}
```

#### Answering AI requests with the plugin's own models

`contributes.llmBackends` puts the plugin's models in the editor's model picker, for the main model and for the tasks that take any model, under the backend's `label`. When the person picks one, what they ask the AI goes to the plugin's page, which answers with [`ai.onComplete`](#actioneditoraioncompletefn). The plugin may run the model in its own page, or call a service it has a `network:` permission for.

It has its own permission, `ai.backend`, and not `editor.presets`, because this is not data the editor reads: the plugin is sent what the person types. Without it: "This plugin adds an AI backend and has not asked for the "ai.backend" permission."

The privacy rules, which the editor keeps and a plugin cannot change:

- **Never automatic.** A plugin's model is used only when the person picked it. It is never a default: the editor's own defaults are built-in models.
- **Never a fallback.** When a built-in model cannot load or fails, the editor falls back to other built-in models only. When a plugin's model fails, the person is told; nothing is sent to another plugin.
- **A notice is shown.** While one of its models is in use the editor says "Answered by the plugin "<label>": what you ask is sent to it." wherever it shows its note about the loaded model.
- **Pictures are refused.** A request that carries an image fails with "The plugin "<label>" answers text only: it cannot be shown pictures." before anything is sent.
- **Not offered everywhere.** The AI Director's own model menu and the SVG tasks list built-in models and the person's own only. A plugin's `llm.chat` is never answered by a plugin's backend, its own included.
- **Only the owning plugin.** A request for a model goes to the page of the plugin that listed it and to no other.
- **Not in a livestream player.** The OBS Browser Source and the player window register no plugin's backend.

When they are there: while the plugin is switched on, is not blocked and holds the `ai.backend` grant. Switching it off, removing it or revoking that permission takes its models out of the picker at once; a choice saved for one of them then loads the default built-in model, and the editor says it switched. Until the page has called `ai.onComplete` (it is still starting, or it stopped), a request fails with "The plugin "<label>" could not answer: it is not running, or its page has not started answering AI requests."

Two checks, as for data: when the plugin is added the app checks shape and count; what a model's `id` and the labels may hold is checked when the plugin is switched on, and a backend that is refused then is left out with a line in the plugin's log ("The AI backend "main" was not added: …").

Limits: 2 backends per plugin, 8 models in each. One question (prompt, system prompt and schema together) is 400,000 characters at most, one answer 200,000 characters, and an answer has 5 minutes. An answer may be streamed ([`ai.onComplete`](#actioneditoraioncompletefn)): the pieces count toward the 200,000 characters. **A tool server cannot be one**: "A tool server has no code of its own, so it cannot answer AI requests: an AI backend belongs in a plugin." A plugin kept by a browser page (a site's web editor) cannot hold `ai.backend`; it needs the desktop app.

A whole plugin that answers from a service of its own. The key is typed into the app's window and filled into the request by the app; the page never reads it.

```json
{
	"id": "com.example.brain",
	"name": "Example Brain",
	"version": "1.0.0",
	"apiVersion": 1,
	"author": "Example Co",
	"main": "index.html",
	"permissions": ["ai.backend", "network:api.example.com", "secrets"],
	"secrets": [{ "name": "key", "label": "Example API key", "sendTo": ["api.example.com"] }],
	"contributes": {
		"llmBackends": [
			{
				"name": "main",
				"label": "Example Brain",
				"models": [
					{ "id": "fast-1", "label": "Fast", "contextTokens": 32000 },
					{ "id": "smart-1", "label": "Smart", "contextTokens": 128000 }
				]
			}
		]
	}
}
```

```js
// main.js, loaded by index.html after /sdk/v1.js
actionEditor.ai.onComplete(async (request) => {
	const res = await actionEditor.fetch("https://api.example.com/v1/complete", {
		method: "POST",
		headers: { Authorization: "Bearer {{secret:key}}" },
		body: {
			model: request.model,
			system: request.systemPrompt,
			prompt: request.prompt,
			max_tokens: request.maxTokens,
			temperature: request.temperature,
		},
	});
	if (!res.ok) throw new Error(`The service answered ${res.status}.`);
	const answer = await res.json();
	return { text: answer.text, usage: { inputTokens: answer.input_tokens, outputTokens: answer.output_tokens } };
});
```

A plugin that answers in its own page needs only `ai.backend`: `actionEditor.ai.onComplete(({ prompt }) => myModel.generate(prompt))`.

Tools for the AI are **not** listed in the manifest. A `tools` key under `contributes` is refused with "Tools for the AI are registered by the plugin when it runs; they are not listed in plugin.json."

## 4. The calls

Everything is on the global `actionEditor`. Unless marked otherwise, every call returns a promise.

**Errors.** A call that fails rejects with an `Error` that has a `code`:

| `code` | Meaning |
|---|---|
| `refused` | The person has not approved what the call needs, or the editor will not do it for a plugin. |
| `unknown` | There is no call with that name. |
| `unavailable` | This version of the app does not answer that call yet. |
| `too_large` | The call, or an answer, is over a size limit. |
| `rate` | Too many calls at once. Wait and try again. |
| `timeout` | The call took too long. |
| `failed` | The call ran and failed. `message` says why. |

```js
try {
	await actionEditor.project.state();
} catch (err) {
	if (err.code === "refused") actionEditor.log.warn(err.message);
}
```

Refused calls are counted and written to the plugin's log, which the person can read (Settings → Plugins, Developer).

**Not calls to the editor.** `actionEditor.apiVersion` is the number `1`. `actionEditor.ready` is a promise that resolves when the line to the editor is open; you do not need to wait for it, because calls made earlier wait by themselves.

### No permission needed

#### `actionEditor.info()`

Returns `{ apiVersion, app: { name, version, platform }, plugin: { id, name, version }, permissions }`. `permissions` is what the person approved, which can be less than the manifest asks for.

```js
const info = await actionEditor.info();
if (!info.permissions.includes("project.write")) actionEditor.log("read-only");
```

#### `actionEditor.log(...args)`

Also `actionEditor.log.info(…)`, `actionEditor.log.warn(…)` and `actionEditor.log.error(…)`. Returns nothing. Writes one line to this plugin's log. The line is cut at 2,000 characters and the log keeps the last 200 lines. Errors the page does not catch are logged for you.

```js
actionEditor.log("started", { clips: 3 });
actionEditor.log.error("could not load", err);
```

#### `actionEditor.ui.toast(text, options?)`

Shows a short notice in the editor, titled with the plugin's name. `options.kind` is `"info"` (the default), `"success"`, `"warning"` or `"error"`. The text is cut at 300 characters. Resolves with nothing.

```js
await actionEditor.ui.toast("Sent.", { kind: "success" });
```

#### `actionEditor.commands.register(id, label, fn)`

Gives a command its function. `id` is 1 to 64 letters, digits, dots, dashes or underscores; `label` is cut at 80 characters. A plugin can register 32 commands at most; registering an id again replaces it. When the person presses Run, `fn()` is called and has 60 seconds; if it throws, the person sees its message. Resolves with nothing.

```js
await actionEditor.commands.register("say-hi", "Say hi", () => actionEditor.ui.toast("Hi"));
```

#### `actionEditor.commands.unregister(id)`

Removes it. Resolves with nothing.

```js
await actionEditor.commands.unregister("say-hi");
```

#### `actionEditor.storage.get(key)`

The plugin's own saved values, kept by the app and still there after a restart. Resolves with the value, or `null` when nothing was saved under that name.

```js
const runs = (await actionEditor.storage.get("runs")) || 0;
```

#### `actionEditor.storage.set(key, value)`

Saves anything JSON can hold. The name is 1 to 200 characters. One value travels inside the call, so it is held to the size of one call (1 MB). A plugin can save 1,000 values and 5 MB in all; past that the call fails with "The plugin's saved data would pass 5 MB. Delete something first." Removing the plugin deletes its saved data.

```js
await actionEditor.storage.set("runs", runs + 1);
```

#### `actionEditor.storage.delete(key)`

Deletes one value. Resolves with nothing.

```js
await actionEditor.storage.delete("runs");
```

### `project.read`

#### `actionEditor.project.state()`

The open project as the AI in the editor sees it: `{ tracks, duration, … }`. Each track is `{ id, type, index, hidden, clips }` (index 0 is the front), and each clip is `{ id, kind, start, duration, text?, mergeKey? }` with times in seconds.

```js
const state = await actionEditor.project.state();
const first = state.tracks[0]?.clips[0];
```

#### `actionEditor.project.selection()`

What is selected: a list of `{ type, id, trackId? }`.

```js
const selected = await actionEditor.project.selection();
```

#### `actionEditor.project.onChange(fn)`

Calls `fn()` after the project changes. Changes are gathered for a quarter of a second, so one edit is one call. `fn` gets no arguments: read the state again. Resolves with the function that stops it.

```js
const stop = await actionEditor.project.onChange(() => refresh());
// later: stop();
```

### `project.write`

#### `actionEditor.editor.call(tool, args?)`

Runs one of the editor's own tools on the open project. The whole of [section 5](#5-editing-the-project-editorcall) is about this call. It resolves with the tool's answer and has 120 seconds.

```js
const made = await actionEditor.editor.call("editor_add_text", { text: "Hello", duration: 3 });
```

### `media.read`

#### `actionEditor.media.list()`

The files in the open project: a list of `{ id, name, kind, size, duration, width, height }`. `kind` is `"video"`, `"audio"`, `"image"` or `"model"`; `size` is bytes (0 when the project does not say); `duration` is seconds.

```js
const files = await actionEditor.media.list();
const videos = files.filter((file) => file.kind === "video");
```

#### `actionEditor.media.open(id)`

One file: `{ id, name, kind, type, size, blob, handle }`. `blob` is the file itself; `URL.createObjectURL(blob)` gives an address for an `<img>`, `<video>` or `<audio>` in your page. `handle` is a short name for the file that you can pass back to the editor (`media.add`, or `fetch` as a body) without the file crossing again. A frame keeps its 32 newest handles, and a handle is good until the page is reloaded.

```js
const file = await actionEditor.media.open(files[0].id);
document.querySelector("video").src = URL.createObjectURL(file.blob);
```

### `media.import`

#### `actionEditor.media.add(file)`

Adds a file to the open project's media. `file` has a `name` and exactly one of `blob`, `handle` or `url`. Resolves with `{ id, name, kind }`.

- The name decides the kind of file, so it must end in one of: png, jpg, jpeg, webp, gif, mp4, m4v, mov, webm, mp3, wav, m4a, aac, ogg, flac. It is 200 characters at most, with no slashes or colons, and cannot start with a dot.
- `blob`: a Blob you made, 4 GB at most.
- `handle`: a handle from `media.open` or an export.
- `url`: an `http` or `https` address that one of the plugin's `network:` permissions covers. The app downloads it, 2 GB at most. No headers are sent, so no key can travel with it.

```js
const added = await actionEditor.media.add({ blob: pngBlob, name: "cover.png" });
await actionEditor.media.add({ url: "https://files.example.com/intro.mp4", name: "intro.mp4" });
```

To put the added file on the timeline, pass its `id` to `editor.call("editor_add_media", …)`; see section 5.

### `ui.panel`

#### `actionEditor.ui.showPanel()`

Shows the plugin's page in the editor's side panel. The page is not loaded again: it is the same page, made visible. One plugin's panel is open at a time. Declare `contributes.panel` so the panel has a label. Resolves with nothing.

```js
await actionEditor.commands.register("show", "Show my panel", () => actionEditor.ui.showPanel());
```

#### `actionEditor.ui.hidePanel()`

Hides it. The person can also close it, with its close button or Escape.

```js
await actionEditor.ui.hidePanel();
```

Two helpers go with the panel and need no call to the editor. `actionEditor.ui.onPanelChange(fn)` calls `fn(shown)` when the panel is shown or hidden, by the plugin or by the person, and returns (not as a promise) the function that stops it. `actionEditor.ui.panelShown()` returns `true` or `false`.

### `network:` permissions

#### `actionEditor.fetch(url, init?)`

Asks the app to make a request. The page itself has no network. Resolves with a normal `Response`.

- **Where.** Only to an address one of the plugin's approved `network:` permissions covers: `https://<host>/…` on the usual port, `http://127.0.0.1:<port>/…`, or `http://<address>:<port>/…`. An address with a user name or password in it is refused. A named host that turns out to answer from this computer or a private network is refused.
- **`init.method`**: GET (the default), HEAD, POST, PUT, PATCH, DELETE or OPTIONS.
- **`init.headers`**: an object, a `Headers` or a list of pairs; 64 at most, each value 8 KB at most. Headers a web page may not set cannot be set here either: `Host`, `Cookie`, `Origin`, `Referer`, `Content-Length`, `Connection`, anything starting with `Proxy-` or `Sec-`, and the like. The mistake gives "The header "cookie" cannot be set by a plugin."
- **`init.body`**: text; an object or array (sent as JSON, with `content-type: application/json`); bytes; a `Blob`; a `URLSearchParams`; or a file with a `handle` (what `exports.onSend` hands over, or what `media.open` resolves with), which the app sends straight from the disk. Text and JSON travel inside the call, so they are held to the size of one call (1 MB, which is about 500,000 characters); send anything larger as a `Blob`. A Blob, bytes or a file is 4 GB at most and cannot be empty. GET and HEAD cannot have a body.
- **No cookies** are sent or kept, and the answer's `Set-Cookie` headers are left out.
- **Redirects** are followed, 5 at most, and each new address is checked like the first. A redirect to a place the plugin may not reach is refused. `authorization` is not carried to another origin.
- **Time.** 30 seconds from start to the last byte. A request that sends a file is allowed 30 seconds without a byte moving and 30 minutes in all.
- **Size.** An answer of 25 MB at most: "The answer is larger than 25 MB, the most a plugin's request can read." For a video, use `media.add({ url })`.
- `{{secret:name}}` in a header's value or a text body is filled in by the app. See [Keys](#7-keys).

```js
const res = await actionEditor.fetch("https://hooks.example.com/items", { method: "POST", body: { title: "New" } });
if (!res.ok) throw new Error(`The service answered ${res.status}.`);
```

### `secrets`

The name in each call must be one the manifest lists under `secrets`.

#### `actionEditor.secrets.has(name)`

Resolves with `true` when the person has entered that key.

```js
if (!(await actionEditor.secrets.has("token"))) await actionEditor.secrets.ask("token");
```

#### `actionEditor.secrets.ask(name)`

Opens the app's own window for the key. Resolves with `true` when one was saved and `false` when the person closed the window. It waits up to 5 minutes. The plugin never sees what was typed.

```js
const saved = await actionEditor.secrets.ask("token");
if (!saved) return { ok: false, error: "Enter the token first." };
```

#### `actionEditor.secrets.delete(name)`

Forgets the key. Resolves with nothing.

```js
await actionEditor.secrets.delete("token");
```

There is no call that reads a key.

### `export.receive`

#### `actionEditor.exports.onSend(id, fn)`

Answers one "Send to…" row of the dialog shown after an export. `id` must be one of `contributes.exportDestinations` in the manifest. When the person clicks the row, `fn(file)` is called with `{ handle, name, size, type }`: a handle for the exported file, never its bytes. Pass `file` as the body of `fetch` and the app sends the bytes. `fn` answers `{ ok: true }`, or `{ ok: false, error }` with words for the person (cut at 300 characters). It has 31 minutes.

```js
await actionEditor.exports.onSend("webhook", async (file) => {
	const res = await actionEditor.fetch("https://hooks.example.com/upload", { method: "POST", body: file });
	return res.ok ? { ok: true } : { ok: false, error: `Upload failed (${res.status}).` };
});
```

### `director.tools`

#### `actionEditor.tools.register(name, description, schema, fn)`

Adds a tool that the AI in the editor, and an AI app the person connected to the editor, can call.

- `name`: 1 to 32 lower-case letters, digits or `_`, starting with a letter. The AI sees it as `plugin_<short id>_<name>`, where the short id is made by the app from the plugin's id.
- `description`: at least 10 characters. The AI chooses a tool by it.
- `schema`: a JSON Schema object for the arguments, `{ type: "object", properties: { … }, required: [ … ] }`, with 24 fields at most and no `$ref`. Leave it out (`null`) for a tool that takes no arguments.
- `fn(args)`: answers with text or anything JSON can hold, within 60 seconds. The answer is shown to the AI as data from this plugin, cut at 16,000 characters.
- At most 8 tools per plugin, 2 KB of description and schema for each, and 32 plugin tools in the app.

Resolves with `{ name, enabled }`: the name the AI calls, and whether the person has the tool switched on (each tool has a switch in Settings → Plugins). Registering a name again replaces it. A plugin's tools exist only on this computer and go when its frame does, so register them each time the page starts.

```js
await actionEditor.tools.register("word_count", "Count the words in a piece of text.",
	{ type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	({ text }) => `${String(text).trim().split(/\s+/).length} words`);
```

#### `actionEditor.tools.unregister(name)`

Removes it. Resolves with nothing.

```js
await actionEditor.tools.unregister("word_count");
```

### `llm.local`

#### `actionEditor.llm.chat(messages, options?)`

Asks the AI model that is already running in the app. `messages` is a list of `{ role, content }` with role `"system"`, `"user"` or `"assistant"`; the last one must be the user's. At most 32 messages and 24,000 characters in all. `options.maxTokens` is 512 unless given and 1,024 at most; `options.temperature` is 0 to 2. Resolves with `{ text, model }`.

One call at a time per plugin, stopped after 120 seconds. When no model is loaded the call fails with "No local model is running. Load one first…": nothing is downloaded or started for a plugin.

```js
const { text } = await actionEditor.llm.chat([{ role: "user", content: "Three titles for a video about bread." }], { maxTokens: 200 });
```

### `clips.kinds`

#### `actionEditor.clips.onRender(id, fn)`

Draws the clip kind `id`, one of `contributes.clipKinds` in the manifest. From the moment this resolves the kind is in the Graphics panel; the editor places, moves, trims, keyframes, animates, saves and undoes its clips like any other graphic, and builds their settings panel from `fields`. The AI in the editor can add and change them too (`editor_plugin_clip`).

For each frame the editor needs, `fn(frame)` is called with `{ id, clipId, data, time, localTime, duration, width, height, frameWidth, frameHeight, mode }`: the clip's settings (`data`, keyed by the fields' `key`, already checked against them), the time from the start of the project and of the clip, the clip's length, the size to draw at in pixels, the size of the whole video frame, and `"preview"` or `"export"`. It returns, or resolves with, an `OffscreenCanvas`, a canvas, `ImageData` or an `ImageBitmap` of `width` × `height` pixels (8,192 a side at most), or `null` to draw nothing. Draw the same picture for the same `data` and `localTime`: the preview and the export must match.

`fn` has 3 seconds a frame in the editor, where the last frame stays up meanwhile, and 20 seconds in an export. A frame that fails or times out in an export stops the export with the kind's name and the time; it never leaves a gap.

Until the page calls `onRender`, and whenever the plugin is off, removed or stopped, the kind's clips stay in the project as they are but show as locked, hatched boxes, and export refuses the project ("This project has clips this copy of Action Editor cannot draw…"). The same happens wherever the plugin is not installed: in the online editor, on another computer, and on a cloud render machine where the site's owner has not approved the plugin (see "Cloud rendering" below).

```js
const meter = new OffscreenCanvas(1, 1);
await actionEditor.clips.onRender("progress", ({ data, localTime, duration, width, height }) => {
	meter.width = width;
	meter.height = height;
	const ctx = meter.getContext("2d");
	ctx.fillStyle = data.track;
	ctx.fillRect(0, 0, width, height);
	ctx.fillStyle = data.fill;
	ctx.fillRect(0, 0, width * Math.min(1, localTime / duration), height);
	return meter;
});
```

#### Cloud rendering

A template with one of your clips can be rendered in the cloud in one case only: on a site whose owner switched on "Run approved plugins on this site's cloud render machines" (the site setting `pluginCloudRender`) and approved your plugin there (`pluginCloudRenderPlugins`), from that site's own plugin directory.

- **An approval is for one version.** It names your plugin's id, the exact version and the sha256 of its `.aeplugin` file. A new version does not run in the cloud until the owner approves it. Until then a template that needs it is refused there, not rendered with a gap.
- **Where it runs.** In a cloud editor: the same editor, in Chrome, on the site's render machine. Your page is loaded in the same sandboxed frame as anywhere else, from the file the owner approved, fetched from the site's directory.
- **What it may do there.** Draw, and nothing else. Of what your manifest asks for, the cloud render gives `clips.kinds` and `editor.presets` (the looks, animations, transitions and fonts in plugin.json, which the editor draws itself). Every other permission is dropped for that run, whatever the manifest asks: no `project.*`, `media.*`, `ui.*`, `export.receive`, `director.tools`, `network:`, `secrets`, `llm.local`, `ai.backend` or `account.*`. `actionEditor.storage` holds nothing there: a read finds no value and a write is refused. Nobody sees a toast or a panel. The one list is `CLOUD_RENDER_PLUGIN_PERMISSIONS` in `lib/desktop/plugin-permission-sets.ts`.
- **So write `clips.onRender` to stand on its own.** Draw from `frame.data`, the times and the sizes alone. A kind that needs a request, a key, a stored value or the project to draw will not draw in the cloud. Register the kind when the page starts, without waiting on a call that needs another permission: a render waits 15 seconds for the kind and is refused if it has not come.
- **ShotStack never runs plugins.** A template with a plugin's clip is never sent there. The request is refused with HTTP 422 and the code `TEMPLATE_NEEDS_PLUGIN`, and the message says whether cloud plugin render is off, which plugin is not approved, or that the template renders with the editor's own render instead.
- **A template that uses only your data** (a transition, an animation, a font) and none of your clips does not load your plugin in a cloud render: it renders without that data there, as before.

On a site that requires every clip to render anywhere (`pluginRenderAnywhere`), a plugin approved for cloud render is the one kind of plugin that still draws clips: its clips render in the editor and on the site's cloud machines.

For the site's side of this, see `docs/developers/players-and-rendering.md`.

### `ai.backend`

#### `actionEditor.ai.onComplete(fn)`

Answers the models under `contributes.llmBackends` in the manifest ([above](#answering-ai-requests-with-the-plugins-own-models)). From the moment this resolves, `fn(request, signal, emit)` is called each time the person asks one of those models something. Calling it again replaces the function. A manifest with no `llmBackends` gives "ai.onComplete needs an entry under "llmBackends" in the plugin's plugin.json."

`request` is `{ backend, model, prompt, systemPrompt?, json, schema?, maxTokens?, temperature?, thinking? }`: the backend's `name` and the model's `id` from the manifest, the question, and what the caller asked for. When `json` is true the answer must be JSON; `schema` is the JSON Schema it must satisfy when there is one. The prompt already says both in words, so a model that only reads the prompt still answers correctly. `thinking` is true when a reasoning model may think first.

`fn` returns, or resolves with, the whole answer: text, or `{ text, usage: { inputTokens, outputTokens } }`. It has 5 minutes, and the answer may be 200,000 characters. The text is treated as untrusted: it is never run, and a code fence round JSON is taken off. An error `fn` throws is shown to the person as "The plugin "<label>" could not answer: <its message>", cut at 200 characters.

`signal` is an `AbortSignal` that aborts when the person stops the request or it runs out of time; the editor has already stopped waiting by then. Pass it on to your own work, or watch it. (`actionEditor.fetch` does not take a signal: a request the app has started runs to its own time limit.)

```js
await actionEditor.ai.onComplete(async ({ model, prompt, json }, signal) => {
	const text = await myModel(model).generate(prompt, { json, signal });
	return { text };
});
```

**Streaming.** `emit(delta)` sends a piece of the answer to the editor as it is produced. `fn` still ends with the whole answer; if it returns nothing after emitting, the answer is the pieces joined. A function that never calls `emit` works as it always did.

```js
await actionEditor.ai.onComplete(async ({ model, prompt }, signal, emit) => {
	let text = "";
	for await (const delta of myModel(model).stream(prompt, { signal })) {
		text += delta;
		emit(delta);
	}
	return { text };
});
```

- The pieces arrive in the order they were emitted. The SDK sends them together about 30 times a second, so emitting a token at a time is fine.
- The answer returned is what the editor uses. The pieces are handed to whichever part of the editor asked, for showing while the answer is written. The presenter script field shows them as they arrive; every other part of the editor shows the answer when it ends.
- Limits: the pieces together may be 200,000 characters ("The plugin "<label>" sent a longer answer than is accepted (200000 characters at most)."). A page that posts pieces itself, without the SDK, may send 20,000 for one answer and 200 a second; past either the request ends with "The plugin "<label>" sent its answer in too many pieces, or too fast."
- `emit` does nothing once `fn` has answered or thrown, or `signal` has aborted, and the editor drops a piece that arrives after the request ended.
- If the plugin's page closes while it is answering (switched off, reloaded, crashed), the request ends with "The plugin "<label>" could not answer: The plugin is not running."

### `account.files.read`

The four `account.*` permissions work only in a site's editor where someone is signed in (not in a guest's editor, nor in the desktop app's own copy of the editor), and only where the site gives plugins to its editor. Each call may first show the person a question of the app's own, if the site's owner asks for one: "once" (switching the plugin on is enough), "spend-post" (also each call that spends credits or posts; the default) or "every" (each account call). A question the person declines rejects the call with code `"refused"`. In a signed-in editor, `editor.call` and `media.add` also save to the account: the prompt says so.

#### `actionEditor.account.files.list(args)`

The account's files and folders, as the account tool `folder_browse` answers for the same arguments (`provider` is `"project"` unless you give it; `folderId`, `limit` and `cursor` as that tool takes them). Every https address in the answer is one `account.files.open` may then fetch for this frame.

#### `actionEditor.account.files.open(url)`

One file, by an address a list gave this frame: `{ name, type, size, blob, handle }`, as `media.open` gives. Any other address is refused. 30 minutes at most.

### `account.files.write`

#### `actionEditor.account.files.save(file)`

`{ name, blob }` or `{ name, handle }`. Saves the file to the account's storage, where it counts toward the account's space, and answers `{ url, mediaId }`. The name has no folders. 30 minutes at most.

### `account.*` permissions

#### `actionEditor.account.call(tool, args)`

Runs one of the account's tools by name, as the AI in the editor would, and answers what the tool answers. Only these tools, each under its own permission; any other is refused:

- `account.files.read`: `folder_browse`, `media_search`
- `account.files.write`: `folder_create`
- `account.credits`: `editor_generate_image`, `editor_ai_image`, `editor_animate_image`, `editor_ai_scene`, `editor_animate_scene`, `editor_generate_portrait`, `editor_upscale_video`, `narrate`, `translate`, `talking_scene`, `source_transcribe`, `template_render_video`, and `mcp_job_status` to follow a job one of them started
- `account.post`: `social_accounts_list`, `queue_add_post`, `queue_add_video`, `queue_schedule`, `queue_post_now`, `publish`. A clip goes out only when a person approved it: letting the plugin post is that approval, so the editor adds it to `queue_schedule` and `publish`. `publish` then keeps the text a clip already has, and writes one only where there is none

A tool named `editor_…` changes the open project and needs `project.write` too. As with `editor.call`, no argument may name an address or start with `__`. 30 minutes at most.

```js
const job = await actionEditor.account.call("narrate", { text: "Hello there", voice: "af_heart" });
```

### What the editor asks the plugin

Six things come the other way. The SDK handles them; you only supply functions.

| The editor asks | Your function | Time it has |
|---|---|---|
| Run a command | the `fn` given to `commands.register` | 60 seconds |
| The AI called a tool | the `fn` given to `tools.register` | 60 seconds |
| A "Send to…" row was clicked | the `fn` given to `exports.onSend` | 31 minutes |
| Draw a frame of a clip | the `fn` given to `clips.onRender` | 3 seconds in the editor, 20 in an export |
| Answer a question for one of its AI models | the `fn` given to `ai.onComplete` | 5 minutes |
| Are you there? (every 5 seconds) | none: the SDK answers | 4 seconds |

If the page misses two of those "are you there" checks in a row (an endless loop, say), the plugin is marked Stopped and started again once. If it stops answering again within 2 minutes, it stays stopped until the person restarts or reloads it. The editor itself keeps running.

## 5. Editing the project: editor.call

`actionEditor.editor.call(tool, args)` runs one of the editor's own tools, the same ones the AI in the editor uses. The arguments are checked against the tool, and small mistakes (a near-miss name, a number written as text) are repaired, with a line in the plugin's log saying what was changed. Arguments that cannot be repaired fail with "Invalid arguments for …".

**Each call is one undo step.** Whatever the tool changes, one Undo by the person takes it all back, and the step is named after the plugin and the tool. Reads make no undo step.

**Calls run one at a time**, across all plugins, in the order they were made. A plugin may have 8 calls waiting behind the one that is running; more are rejected with code `rate`.

### The tools a plugin may run

Reading:

- `editor_state`: the open project in more detail than `project.state()`.
- `editor_get_clip`: one clip.

Adding:

- `editor_add_text`, `editor_add_shape`, `editor_add_svg`, `editor_add_captions`, `editor_add_marker`, `editor_add_track`
- `template_component_insert`
- `editor_add_media`: puts a file from the open project's library on the timeline. For a plugin it works in one form only, by the file's id (see below).

Changing what is on the timeline:

- `editor_set_text`, `editor_animate_text`
- `editor_edit_clip`, `editor_edit_track`, `editor_set_props`
- `editor_set_keyframes`, `editor_set_motion`, `editor_set_motion_path`, `editor_set_transition`
- `editor_set_speed`, `editor_set_crop`, `editor_set_mask`
- `editor_set_audio`, `editor_set_effects`, `editor_set_look`
- `editor_captions_io`, `editor_set_project`

The arguments of each tool are the ones the AI uses. Call `editor_state` and `editor_get_clip` to see the ids and fields of what is there.

**Placing a file: `editor_add_media`.** A plugin passes `kind` and `mediaId`, where `mediaId` is an id from `media.list()` or the one `media.add()` resolved with. It may also pass `start`, `duration`, `trimStart`, `trackId`, `x`, `y`, `scale`, `opacity`, `fit`, `fadeIn` and `fadeOut`. Nothing else: `src`, and any other way of naming a file outside the project, is refused.

```js
const added = await actionEditor.media.add({ blob, name: "cover.png" });
await actionEditor.editor.call("editor_add_media", { kind: "image", mediaId: added.id, start: 0, duration: 4 });
```

### The three kinds of refusal

All three reject with code `refused`, and the project and its undo history are left untouched.

1. **A tool outside what a guest's editor may run.** A plugin is held to the tools the editor runs for someone with no account, whoever is signed in. For a tool outside that set the plugin gets the same sentence the AI gets for it.
2. **A tool the AI may run and a plugin may not.** The sentence is "`<tool>` is not open to plugins: `<why>`." This covers exports and renders ("it writes a file; exports are started by the person"), `editor_history` ("a plugin does not undo or redo the person's edits"), opening or starting a project, saving a template, and every tool that makes something with a model, starts a long job, reads outside the open project or fetches an address. A new editor tool stays closed to plugins until it has been read and added to the list.
3. **An argument that would reach outside the project.** Any argument that takes an address (`src`, `url`, `href`, or a name ending in `Url` or `Uri`), SVG markup that loads a file from somewhere else, and any argument whose name starts with `__`. The sentence names the argument: "editor_add_svg: "src" would make the editor fetch an address. A plugin may not pass one; it adds a file with media.add." For `editor_add_media`, an argument outside the list above is refused the same way.

A plugin's own network requests go through `fetch`, under its `network:` permissions, and never through the editor's tools.

## 6. The limits

| What | Limit |
|---|---|
| **The package** | |
| Package file (`.aeplugin`) | 50 MB |
| Unpacked, all files together | 200 MB |
| Files in a package | 2,000 |
| File types | html, js, mjs, css, json, png, jpg, jpeg, gif, webp, svg, woff, woff2, ttf, wasm, txt, md, map, mp3, mp4, webm, wav |
| `plugin.json` | 64 KB |
| **The manifest** | |
| Permissions | 32 |
| Secrets | 8, each sent to 8 places at most |
| Commands in the manifest | 32 |
| Export destinations | 8 |
| Tool servers in one manifest | 4 |
| Caption looks, text animations, caption animations, transitions, fonts | 16 of each |
| Stream destinations | 8 |
| AI backends | 2, with 8 models in each |
| Presets | 16 families, 100 presets in each |
| One caption look's `style`, one animation's or transition's `spec` | 8,192 characters as JSON |
| Everything a manifest adds as data, together | 49,152 characters as JSON |
| **Calls to the editor** | |
| One call's parameters | 1 MB (a Blob counts as a reference, not by its size) |
| Time for a call | 30 seconds, unless the call's own entry above says otherwise |
| Calls in a burst | 120, given back at 60 a second |
| Calls being answered at once | 32 |
| `editor.call` waiting in line | 8 per plugin |
| Log | 200 lines of 2,000 characters |
| Commands registered | 32 |
| **Saved values** | |
| Storage | 5 MB and 1,000 values per plugin; a name is 200 characters at most |
| **Requests** | |
| Time for a request | 30 seconds |
| Time for a request that sends a file, or a download | 30 seconds without a byte moving, 30 minutes in all |
| Answer to `fetch` | 25 MB |
| Redirects | 5 |
| Headers | 64, each value 8 KB at most |
| Body sent as text or JSON | It travels inside the call: 1 MB, about 500,000 characters. (The app's own limit for a text body is 8 MB.) |
| Body sent as a Blob, bytes or a file | 4 GB |
| File fetched by `media.add({ url })` | 2 GB |
| File added by `media.add({ blob })` | 4 GB |
| Files being sent at once | 4 per plugin |
| **Tools for the AI** | |
| Tools per plugin | 8 |
| Plugin tools in the app | 32 |
| Description and schema of one tool | 2 KB (2,048 bytes) |
| Fields in a tool's schema | 24 |
| Time for a tool to answer | 60 seconds |
| Arguments of one tool call | 64 KB |
| Answer shown to the AI | 16,000 characters |
| `llm.chat` | 32 messages, 24,000 characters, 1,024 tokens, 120 seconds |
| **Answering AI requests** (`ai.onComplete`) | |
| One question: prompt, system prompt and schema together | 400,000 characters |
| One answer | 200,000 characters |
| Time for an answer | 5 minutes |
| **Tool servers** | |
| Time to list a server's tools | 20 seconds |
| Time for one tool call | 60 seconds |
| One answer from a server | 8 MB |
| Tools kept per server | 24 |
| Tools folded in per server | 8 |
| Calls to one server at once | 4 |

## 7. Keys

A key is a token or password for a service the plugin talks to. Action Editor keeps keys encrypted on the computer. A plugin can use a key and can never read it.

1. **Declare it** under `secrets` in `plugin.json`, with the places it may be sent (`sendTo`), and ask for the `secrets` permission:

   ```json
   "permissions": ["secrets", "network:hooks.example.com"],
   "secrets": [{ "name": "token", "label": "Webhook token", "sendTo": ["hooks.example.com"] }]
   ```

2. **Ask for it** with `actionEditor.secrets.ask("token")`. The app opens its own window; the person types the key there. The person can also enter, change or remove it under Keys in Settings → Plugins.

3. **Use it** by writing `{{secret:token}}` where the key should go, in a header's value or in a text (or JSON) body of `fetch`:

   ```js
   await actionEditor.fetch("https://hooks.example.com/upload", {
   	method: "POST",
   	headers: { authorization: "Bearer {{secret:token}}" },
   	body: file,
   });
   ```

   The app puts the real key in just before the request leaves.

The rules:

- **`sendTo` decides.** The key is filled in only when the request goes to a place in that secret's `sendTo`. Anywhere else: "The secret "token" may not be sent to …". After a redirect the request is filled again for the new address, under the same rule.
- **Never in an address.** `{{secret:…}}` in a URL is refused: "A secret cannot be put in the address of a request. Send it in a header or in the body." Addresses end up in logs and history.
- **Never in a header's name**, and not in a body that is bytes, a Blob or a file.
- **Not entered yet** gives "The secret "token" has not been entered yet." Call `secrets.ask` first.
- **There is no getter.** `secrets.has` says only yes or no. If a server repeats the key back in its answer, the app takes it out before the plugin sees the answer, and the key is kept out of the log.
- `media.add({ url })` sends no headers, so no key travels with a download.
- Removing the plugin deletes its keys.

## 8. Tool servers

A tool server is an MCP server: a program, yours or someone else's, that offers tools to an AI over HTTP. Adding one runs none of its code inside Action Editor. The app connects to the address (MCP over Streamable HTTP), asks what tools it has, and offers those tools to the AI in the editor and to an AI app the person connected to the editor.

**Adding one.** Settings → Plugins → Add tool server…, then an address, an optional name, and a tick for "It needs a key". The server is added switched off, and switching it on shows the same kind of prompt as a plugin.

**The addresses accepted:**

| Written as | Means |
|---|---|
| `https://mcp.example.com/mcp` (or without `https://`) | A named host on the internet, on the usual port. |
| `local:8787/mcp`, or `http://127.0.0.1:8787/mcp` | A program on this computer. |
| `lan:192.168.1.20:8000/mcp`, or `http://192.168.1.20:8000/mcp` | One device on the home network, by a private IPv4 address (`10.`, `172.16.` to `172.31.`, `192.168.`). |

Plain `http` is for the last two only. An address may not carry a user name, anything after `?` or anything after `#`, and may not use a port Action Editor itself uses. Starting a program on the computer is not something the app does: start the server yourself and give its address.

**Keys.** If the server needs a key, the person types it into the app's own window after switching the server on. It is sent to that server alone, as `Authorization: Bearer <key>`. The key is never typed into the page.

**No OAuth.** Signing in through a browser is not supported in version 1. A server that asks for a sign-in gets a sentence saying so.

**Names.** Each tool is offered to the AI as `plugin_<short id>_<tool>`, the same form as a plugin's tool. The server's own name for the tool is turned into lower-case letters, digits and `_` (`getWeather` becomes `getweather`, `ask-question` becomes `ask_question`), and the server's own name is still used for the call.

**Limits.** The app keeps the first 24 tools a server lists. Of those, the first 8 usable ones are folded in, as long as the app has fewer than 32 plugin tools in all. A tool whose description and arguments are over 2 KB has its description shortened to fit; if that is not enough it is left out. The tools left out are still listed in Settings → Plugins, switched off, each with its reason. Listing has 20 seconds, a call has 60 seconds, an answer is 8 MB at most, and one server answers 4 calls at once. What a tool answers is shown to the AI as data from that server.

**A server that cannot be reached is asked again by itself**: after 5 s, 15 s, 45 s, 2 min, then every 5 min, for as long as it stays switched on. Meanwhile the tab says Not connected with the reason, and a call fails at once with a plain sentence, such as "The tool server could not be reached. Check that it is running and that its address is right." Reload asks straight away.

**A manifest written by hand.** "Add tool server…" writes a `plugin.json` for you. You can also write one and hand it out as an `.aeplugin` that holds nothing else:

```json
{
	"id": "com.example.weather-tools",
	"name": "Weather tools",
	"version": "1.0.0",
	"apiVersion": 1,
	"author": "Example Co",
	"permissions": ["network:mcp.example.com", "director.tools", "secrets"],
	"secrets": [{ "name": "key", "label": "Key", "sendTo": ["mcp.example.com"] }],
	"contributes": {
		"mcpServers": [{ "url": "https://mcp.example.com/mcp", "secret": "key" }]
	}
}
```

The rules for such a manifest:

- It has `contributes.mcpServers` and **no `main`**: "A tool server has no code of its own, so plugin.json must not name a page to load."
- It cannot also add commands, a panel or export destinations.
- Its permissions are `network:` ones, `director.tools` and `secrets`, and nothing else: "A tool server has no code of its own, so it cannot use the "project.read" permission."
- Each server's address must be covered by a `network:` permission in the list: "The tool server at mcp.example.com is not in the permission list (network:mcp.example.com)."
- A server's `secret` must name a declared secret whose `sendTo` covers the address.
- It needs `director.tools` approved to add its tools.

## 9. Packing and loading

### Packing

An `.aeplugin` file is the plugin's folder as a zip, with the name ending in `.aeplugin`. `plugin.json` may sit at the top of the zip, or the zip may hold the one folder that has it.

From this repository, the script packs a folder and names the file `<id>-<version>.aeplugin` beside it:

```
node scripts/desktop/pack-example.mjs path/to/my-plugin
node scripts/desktop/pack-example.mjs path/to/my-plugin out/my-plugin.aeplugin
```

It leaves out files and folders whose name starts with a dot, and any `test-*.mjs` beside `plugin.json`.

A plain `zip` works as well:

```
cd my-plugin
zip -r ../my-plugin.aeplugin . -x ".*" -x "*/.*"
```

What the app checks when it unpacks, and refuses with a sentence:

- the sizes and the file count in [the limits](#6-the-limits);
- **file types**: only the web file types listed there. No programs, shell scripts, installers or archives;
- **names**: the path rules in section 3. Hidden files (a name starting with a dot, such as `.gitignore`) are refused, which is why the `zip` line above leaves them out. `.DS_Store`, `Thumbs.db`, `desktop.ini` and the Mac's `__MACOSX` folder are ignored;
- no links, no password, no names that climb out with `..`, no two names that differ only by upper and lower case;
- an ordinary zip (stored or deflated). The 64-bit zip format and split archives are refused;
- `main` and `icon` must be files in the package.

### Loading

**Settings → Plugins → Add plugin…** opens the app's file dialog. Pick the `.aeplugin` file. The app checks it, unpacks it into its own data folder and lists it, switched off.

**Double-clicking an `.aeplugin` file, or dropping one on the app window, does the same.** The plugin is added switched off and the Plugins tab opens on it. Nothing is switched on without the permission prompt.

**Switching it on** shows the prompt: the plugin's name, author and version, and each thing it asks to do. Allow starts it. Don't Allow leaves it off.

### While you are writing one

Turn on the **Developer** switch in Settings → Plugins. It adds:

- **Load a folder…** Pick the plugin's folder. It is used where it is, with no packing, and marked "Developer". The same checks apply (names, file types, sizes, no links), except that hidden files and `node_modules` are simply skipped. Every other file in the folder must be one of the allowed types, so keep sources such as `.ts` files in another folder and load the built one.
- **The log** of each plugin: its last lines (what you passed to `actionEditor.log`, errors the page did not catch, every refused call) and a count of refused calls.
- **Open plugins folder**, and the plugin API version of the app.

**Reload**, which every plugin has, reads the files again and restarts the page with them. Press it after you edit a developer folder.

A developer folder's approval is tied to `plugin.json` only, not to every file. So editing code does not ask the person again; changing what the plugin asks for does, with "What it asks for changed since you approved it. Switch it on again to approve it as it is now."

### Updates

An update is the same plugin id with a **higher version**, added the same way. The same version again gives "Version 1.0.0 of this plugin is already installed." and a lower one gives "A newer version of this plugin (…) is already installed. Remove it first to go back to …".

The update **arrives switched off**. The permissions the person had approved carry over when the new manifest still asks for them; the prompt marks the new ones. Saved values and keys stay.

**Removing** a plugin deletes its files, its saved values and its keys. A developer folder itself is kept.

## 10. The samples

Each sample is a folder under `desktop/examples/`. Load one with Developer → Load a folder…, or pack it with `node scripts/desktop/pack-example.mjs desktop/examples/<name>` and add the file.

**`desktop/examples/hello`.** The smallest useful plugin: one command, "Count the clips", that reads the project (`project.read`), saves how many times it ran (`storage`), shows a toast and writes to its log. It also listens with `project.onChange`. Nothing else needs to be running. The same files are a template repository: press **Use this template** on [action-editor-plugin-template](https://github.com/action-editor/action-editor-plugin-template) to start a plugin of your own from them.

**`desktop/examples/clip-list`.** A side panel (`ui.panel`). It lists the clips in the open project and keeps the list fresh, adds a text clip with `editor.call("editor_add_text", …)`, and puts the first file of the project's library on the timeline with `editor_add_media` by its id. A third button passes an id that is not in the project, to show what a refusal looks like. Run its command "Show the clip list" to open the panel.

**`desktop/examples/webhook-export`.** A "Send to my webhook" row after an export (`export.receive`), which posts the exported file to a receiver on this computer (`network:local:8787`) with a key typed into the app (`secrets`). Start the receiver first:

```
node desktop/examples/webhook-export/test-receiver.mjs
```

It listens on `127.0.0.1:8787` and prints every request it gets. The sample's command "Try what this plugin may not do" makes a series of requests the app refuses (another host, another port, a redirect out, a cookie header, a key in an address, an answer that is too large) and writes each answer to the plugin's log.

**`desktop/examples/comfy-image`.** A tool for the AI (`director.tools`), `generate_image(prompt)`, that sends a small workflow to a ComfyUI on this computer (`network:local:8188`), waits for the picture and adds it to the project (`media.import`). Its command "Make a test picture" does the same without the AI. With no ComfyUI at hand, run the stand-in, which answers the same addresses with a drawn picture:

```
node desktop/examples/comfy-image/mock-comfy.mjs
```

**`desktop/examples/progress-bar`.** A kind of clip (`clips.kinds`): a bar or ring that fills over the clip's length, with a shape, two colours, steps and a percent to set. Once it is on, "Progress bar" is in the Graphics panel; add one, then move, trim and animate it like any graphic and export it. Switch the plugin off to see what a project looks like without it: the clip stays, as a locked box, and export refuses it. Nothing else needs to be running.

**`desktop/examples/tool-server`.** Not a plugin but a tool server to add by its address: a small MCP server with four tools (`echo`, `add`, `secret_note`, which answers only when the key came with the request, and `wait`).

```
node desktop/examples/tool-server/server.mjs
```

Then Settings → Plugins → Add tool server…, address `local:8787/mcp`, tick "It needs a key", switch it on and enter `my-test-key` under Keys. `--port` and `--key` change those two, `--sse` makes it answer as an event stream, and `--many` lists 12 tools so you can see which ones the app leaves out and why. It uses the same port as the webhook receiver, so run one at a time or give one of them another port.

## 11. The block list

Action Editor keeps a short list on its site of plugins and tool servers it has had to stop:

```
https://www.actioneditor.com/desktop/plugin-blocklist.json
```

Every other Action Editor site gives the same list out at its own address, `/desktop/plugin-blocklist.json`: it asks actioneditor.com for it at most once an hour. The app and a site's web editor read it from the site they belong to.

The app reads it when it starts and every six hours while it is online, and remembers the last copy, so a block also holds offline. If the list cannot be fetched or read, nothing changes: the copy from last time stays in force.

A listed plugin or tool server is switched off. The Plugins tab says "Action Editor has blocked this plugin" with the reason, and it cannot be switched on while it stays listed. It can still be removed. When an entry is taken off the list the plugin stays off until the person switches it on again.

The format:

```json
{
	"version": 1,
	"updated": "2026-12-02",
	"blocked": [
		{ "id": "com.example.bad-plugin", "reason": "It sends project files to its author." },
		{ "hash": "<64 hex characters>", "reason": "…" },
		{ "address": "mcp.bad.example", "reason": "…" }
	]
}
```

Each entry names one or more of these, and blocks whatever matches any of them:

- `id`: a plugin's id, or a tool server's.
- `hash`: 64 hex characters, the SHA-256 of a plugin's files, the same one an approval is tied to. This stops one bad release and lets a fixed one through.
- `address`: for tool servers. A host alone (`mcp.bad.example`, with `:port` if the port matters) blocks every tool server on that host. A whole address (`https://tools.example.com/evil/mcp`) blocks that one address.

`reason` is one sentence for the person, 300 characters at most. The list holds 2,000 entries and 256 KB at most.

**If your plugin is on the list and you think it should not be**, or you have fixed what was wrong, write to support@actioneditor.com with the plugin's id and version.

## 12. Types

For a bundler, or an editor that checks types, the types of `actionEditor` are in one file with no imports. It declares the global `actionEditor` and the namespace `ActionEditorPlugin` (`ActionEditorPlugin.Api`, `ActionEditorPlugin.CallError`, `ActionEditorPlugin.ProjectState` and so on).

They are to be published to npm as **`@actioneditor/plugin-sdk`** (the folder `packages/plugin-sdk-types/` in this repository). Version `1.x` of the package is plugin API version 1. Once it is published:

```
npm install --save-dev @actioneditor/plugin-sdk
```

```json
{ "compilerOptions": { "types": ["@actioneditor/plugin-sdk"] } }
```

or `import "@actioneditor/plugin-sdk";` at the top of one file.

**The package is not published yet.** Until it is, copy `public/sdk/v1.d.ts` from this repository beside your code and name it in your `tsconfig.json` (`"files"` or `"include"`), or with `/// <reference path="./v1.d.ts" />` at the top of a file. It is the same file.

The types are for your tools only. At run time the plugin still loads `/sdk/v1.js` from the app; do not bundle a copy of it.

## 13. What a plugin cannot do

In version 1 a plugin cannot:

- **Run outside an editor.** It runs in the editor on this computer, in a site's web editor where the site's owner switched plugins on (`pluginsInBrowser`), and, to draw its clips only, in the editor on a site's cloud render machine where the owner approved that version of it (`pluginCloudRender`, section 4, "Cloud rendering"). Never on ShotStack, and not while the editor is closed. Nothing runs in the background.
- **Run Node or start a program**, or read or write a path of its choosing. It has no disk.
- **Reach the network itself.** Every request is made by the app, to the places the manifest names and the person approved. No wildcards, no other ports, no WebSockets, no WebRTC.
- **Read a key back**, read cookies or the account's session, or see another plugin's data or the app's own files.
- **Run script written inside its HTML**, use `eval`, load script from another site, open a frame, or submit a form.
- **Use the browser's own storage** (`localStorage`, IndexedDB, cookies). Use `actionEditor.storage`.
- **Run every editor tool.** Only the ones in section 5. It cannot export, render, undo the person's edits, open another project, post, spend credits or start AI jobs.
- **Make a clip that draws where the plugin is not.** A clip of one of its `clipKinds` is kept wherever the project goes, but only a place running the plugin draws or exports it (a computer where a person switched it on, or a cloud render machine of a site whose owner approved it); elsewhere it is a locked box and export refuses it. Everything else a plugin makes is an ordinary clip or media file.
- **Change the editor's interface without `ui.builtins`.** Without that permission it has its one panel, its commands, its "Send to…" rows, its clip kinds and its toasts, and nothing else. With it, a plugin can hide built-in parts (`contributes.hides`) and have its panel take the place of a built-in side panel (`contributes.panel.replaces`); the prompt warns the person, Settings → Plugins names the parts, and switching the plugin off puts them back. Even then it cannot restyle or move a built-in part, draw into one, add a second panel, replace a rail section or a Settings tab with its own, or hide the Plugins tab of Settings, where it is switched off.
- **Bring a transition, an animation or a caption look as code.** Those are data in plugin.json (`contributes.transitions`, `textAnimations`, `captionAnimations`, `captionStyles`), within what their formats can say; the editor draws them. A plugin's code draws only its own clip kinds. A font is a file at an https address, never one inside the plugin, and a stream destination only fills in an address.
- **Answer the AI unasked.** Its models (`contributes.llmBackends`) are used only when the person picks one: never as a default, never as a fallback, never for pictures, and never for another plugin's `llm.chat`.
- **List its AI tools in the manifest**, or add more than the limits allow.
- **Sign in to a tool server through a browser** (OAuth), or have the app start a tool server's program.
- **Install itself.** A person adds it: from a file they have, from an install link (`actioneditor://plugin/install?…`; when the link names the file's sha256, the download must match it), or from a site's plugin directory (**Browse plugins** in Settings → Plugins, or the site's `/plugins` page), where the site's owner approved each version. However it arrives, it is added switched off.
- **Switch itself on**, or widen what it may do. Only the person does that, through the app's own prompt.
