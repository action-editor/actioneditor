# @actioneditor/plugin-sdk

TypeScript types for [Action Editor](https://actioneditor.com) desktop plugins, plugin API version 1.

A plugin is a folder of web files that runs in a locked frame inside the Action Editor desktop app. Its page loads the app's own script, `<script src="/sdk/v1.js"></script>`, and that script defines one global, `actionEditor`. This package describes that global to TypeScript and to editors that check types. It holds types only: nothing in it runs, and a plugin does not need it to work.

## Install

```
npm install --save-dev @actioneditor/plugin-sdk
```

## Use

Pick one of these. Each makes the global `actionEditor` and the `ActionEditorPlugin` namespace known.

In `tsconfig.json`:

```json
{ "compilerOptions": { "lib": ["es2022", "dom"], "types": ["@actioneditor/plugin-sdk"] } }
```

Or at the top of one file:

```ts
import "@actioneditor/plugin-sdk";
```

Plain JavaScript checked by an editor works too: put `/// <reference types="@actioneditor/plugin-sdk" />` on the first line of `main.js`.

## Example

```ts
import "@actioneditor/plugin-sdk";

await actionEditor.commands.register("count-clips", "Count the clips", async () => {
	// Needs "project.read" in plugin.json.
	const state: ActionEditorPlugin.ProjectState = await actionEditor.project.state();
	const clips = state.tracks.reduce((count, track) => count + track.clips.length, 0);
	await actionEditor.ui.toast(`${clips} clips in this project.`);
});
```

A call the person has not approved is rejected with an `ActionEditorPlugin.CallError`, whose `code` is `"refused"`.

## More

The whole guide (the manifest, every call, the limits, the samples) is at [actioneditor.com/plugins/docs](https://www.actioneditor.com/plugins/docs).

`v1.d.ts` here is the same file the app ships beside its script. The version of this package follows the plugin API version: `1.x` is API version 1.

## Licence

MIT. See `LICENSE`.
