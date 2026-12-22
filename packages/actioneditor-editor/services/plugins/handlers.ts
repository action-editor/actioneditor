/**
 * What the editor does for each call a plugin makes: the handler column of
 * the call table (./call-table.ts). By the time one of these runs, the line
 * (./line.ts) has already checked the grant and the limits.
 *
 * Stage 2 answers `info`, `log`, `ui.toast`, `commands.*`, `storage.*` and
 * the three `project.*` reads. Stage 3 adds `editor.call` (one of the
 * editor's tools, by the path the AI uses: ./editor-tools.ts), `media.*`
 * (./media.ts) and the panel (./panel.ts). A row of the table with no handler
 * here is answered "not yet available".
 *
 * The editor's stores and tool code are loaded when first asked for, so
 * importing this file costs a page nothing.
 *
 * A handler's name is its row's name in ./call-table.ts, whose header says
 * what a new call touches (the row, the handler, the SDK and its types, the
 * guide). test/plugin-call-table.test.ts fails when the handlers made here
 * are not exactly the table's built rows.
 */
import type { DesktopBridge, DesktopPluginInfo, DesktopPlugins } from "@/lib/desktop/bridge";
import type { JsonSchema } from "@/lib/mcp/types";
import { getEditorHost } from "@/packages/editor-host";
import { argumentReachingOut, editorCallParams, PluginCallQueue, pluginArgumentClosed, pluginEditorTool, pluginLibraryMediaArgs, pluginToolClosed } from "./editor-tools";
import { renderAnywhereSentence } from "@/lib/desktop/plugin-allow";
import { PLUGIN_AI_BACKEND_PERMISSION } from "@/lib/desktop/plugin-manifest";
import { registerPluginClipKind } from "./clip-kinds";
import { connectPluginLLMAnswerer } from "./llm-backends";
import { makePluginAccountHandlers } from "./handlers-account";
import { makePluginAiHandlers } from "./handlers-ai";
import { makeNetworkCalls } from "./handlers-network";
import { PluginCallFailure, type PluginCallHandlers } from "./line";
import { mediaAddParams, mediaListEntries, mediaOpenParams, PluginMediaHandles } from "./media";
import { pluginDrawsHere, renderAnywhere, renderAnywhereNow } from "./render-anywhere";
import { logParams, type PluginCommand, registerCommand, storageParams, toastParams, unregisterCommand } from "./rules";

/** The interface version `info()` reports: `apiVersion` in a manifest. */
export const PLUGIN_API_VERSION = 1;

/** Changes to the project are gathered for this long before a plugin is told. */
const CHANGE_QUIET_MS = 250;

export interface PluginHandlerContext {
	id: string;
	/** The plugin as the app's list has it now. */
	info(): DesktopPluginInfo | null;
	/** In a browser (lib/desktop/browser-plugins.ts) the platform is "browser". */
	bridge: Pick<DesktopBridge, "version" | "platform">;
	plugins: DesktopPlugins;
	commands(): readonly PluginCommand[];
	setCommands(next: PluginCommand[]): void;
	/** Send the plugin news over its line. */
	emit(event: string, params?: unknown): void;
	log(level: "info" | "warn" | "error", text: string): void;
	/** Run when this frame's line closes. */
	onClose(cleanup: () => void): void;
	/** Ask the plugin over its line and wait for its answer (`PluginLine.request`): the AI calling one of its tools. */
	request?(event: string, params: unknown, timeoutMs: number, onPart?: (part: unknown) => void): Promise<unknown>;
	/** Show this plugin's page in the editor's side panel, and take it out again. */
	showPanel(): void;
	hidePanel(): void;
	/** The line `editor.call`s wait in. One for the whole editor (the broker's); left out, this file's own. */
	calls?: PluginCallQueue;
}

/** Every plugin's `editor.call` and `media.add` wait in one line: they all write the one open project. */
const sharedCalls = new PluginCallQueue();

function refuse(message: string): never {
	throw new PluginCallFailure("refused", message);
}

function fail(message: string): never {
	throw new PluginCallFailure("failed", message);
}

/** The runner puts "Couldn't run <tool>: " before an error's own words (lib/ai-director/run-mcp-tool.ts). */
function ownWords(text: string, tool: string): string {
	const prefix = `Couldn't run ${tool}: `;
	return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/** "editor_add_text" as it reads in the History panel: "add text". */
function toolWords(tool: string): string {
	return tool.replace(/^editor_/, "").replace(/_/g, " ");
}

function done(result: { ok: true } | { ok: false; error: string }): null {
	if (!result.ok) throw new PluginCallFailure("failed", result.error);
	return null;
}

export function makePluginHandlers(ctx: PluginHandlerContext): PluginCallHandlers {
	let watching = false;
	const calls = ctx.calls ?? sharedCalls;
	/** The files this frame was handed, by handle. Gone with the frame. */
	const handles = new PluginMediaHandles<Blob>();
	ctx.onClose(() => handles.clear());
	/** Stage 4, the network half: `fetch`, `secrets.*`, `exports.onSend`, and the download behind `media.add({ url })` (./handlers-network.ts). */
	const network = makeNetworkCalls(ctx, { handles });

	/** The permission can be taken back while a call waits its turn. */
	const stillGranted = (permission: string): void => {
		if (!ctx.info()?.grants.includes(permission)) refuse(`This plugin does not have the "${permission}" permission.`);
	};

	return {
		info: () => {
			const info = ctx.info();
			return {
				apiVersion: PLUGIN_API_VERSION,
				app: { name: "Action Editor", version: ctx.bridge.version, platform: ctx.bridge.platform },
				plugin: { id: ctx.id, name: info?.name ?? ctx.id, version: info?.version ?? "" },
				// What the user approved, which can be less than the manifest asks for.
				permissions: [...(info?.grants ?? [])],
			};
		},

		log: (params) => {
			const { level, text } = logParams(params);
			if (text) ctx.log(level, text);
			return null;
		},

		"ui.toast": async (params) => {
			const { text, kind } = toastParams(params);
			const { toast } = await import("../../stores/notification-store");
			// The plugin's name is the title: a toast always says who is speaking.
			toast[kind](ctx.info()?.name ?? ctx.id, text);
			return null;
		},

		"commands.register": (params) => {
			ctx.setCommands(registerCommand(ctx.commands(), params));
			return null;
		},
		"commands.unregister": (params) => {
			const before = ctx.commands();
			const after = unregisterCommand(before, params);
			if (after !== before) ctx.setCommands(after);
			return null;
		},

		// Kept by the main process, which checks again that the plugin is installed and on.
		"storage.get": async (params) => {
			const result = await ctx.plugins.storageGet(ctx.id, storageParams(params).key);
			if (!result.ok) throw new PluginCallFailure("failed", result.error);
			return result.value ?? null;
		},
		"storage.set": async (params) => {
			const { key, value } = storageParams(params);
			return done(await ctx.plugins.storageSet(ctx.id, key, value));
		},
		"storage.delete": async (params) => done(await ctx.plugins.storageDelete(ctx.id, storageParams(params).key)),

		// The state `editor_state` gives the AI, from the same function (services/mcp-editor-ops/lifecycle.ts).
		"project.state": async () => {
			const ops = await import("../mcp-editor-ops");
			// Through JSON: what goes to the plugin is data, with nothing a message cannot carry.
			return JSON.parse(JSON.stringify(await ops.editorState()));
		},

		"project.selection": async () => {
			const { useUIStore } = await import("../../stores/ui-store");
			return useUIStore.getState().selectedItems.map((item) => ({
				type: item.type,
				id: item.id,
				...(item.trackId ? { trackId: item.trackId } : {}),
			}));
		},

		// Asked once per frame; from then on the plugin gets "project.change" each time the project settles.
		"project.onChange": async () => {
			if (watching) return null;
			watching = true;
			const { useProjectStore } = await import("../../stores/project-store");
			let timer: ReturnType<typeof setTimeout> | null = null;
			const stop = useProjectStore.subscribe((state, before) => {
				if (state.project === before.project || timer) return;
				timer = setTimeout(() => {
					timer = null;
					// The permission can be taken back while the plugin runs.
					if (ctx.info()?.grants.includes("project.read")) ctx.emit("project.change");
				}, CHANGE_QUIET_MS);
			});
			ctx.onClose(() => {
				stop();
				if (timer) clearTimeout(timer);
			});
			return null;
		},

		// One of the editor's own tools, by the path the AI in the editor uses.
		"editor.call": async (params) => {
			const { tool, args } = editorCallParams(params);
			const guest = await import("@/lib/ai-director/guest-tools");
			// The outer limit is what a guest's editor may run, whoever is signed in; past it, the AI's own words.
			if (!(await guest.guestCanRunTool(tool))) refuse(guest.guestToolUnavailable(tool));
			const spec = pluginEditorTool(tool);
			if (!spec) refuse(pluginToolClosed(tool));
			const reaching = argumentReachingOut(args);
			if (reaching) refuse(pluginArgumentClosed(tool, reaching));

			// A tool open only for a file in the project's library (editor_add_media): the file's id and where
			// its clip goes, and nothing that names a file anywhere else.
			const library = spec.form === "library";
			const given = library ? pluginLibraryMediaArgs(tool, args) : args;

			// Checked against the tool's schema and repaired where close, as a call from an AI client is (lib/mcp/validate-args.ts).
			let checked = given;
			const schema = await guest.guestToolInputSchema(tool);
			if (schema) {
				const { validateToolArgs, describeCorrections } = await import("@/lib/mcp/validate-args");
				// The id is the plugin form's own argument, which the tool's schema does not have: it is checked above and
				// where the call runs, and the schema checks the rest (the kind, the times, the place).
				const { mediaId, ...rest } = given;
				const verdict = validateToolArgs({ name: tool, description: "", runtime: "browser", inputSchema: schema as unknown as JsonSchema }, library ? rest : given);
				if (!verdict.ok) fail(`Invalid arguments for ${tool}: ${verdict.problems.join("; ")}.`);
				checked = library ? { ...verdict.args, mediaId } : verdict.args;
				const corrected = describeCorrections(verdict.corrections);
				if (corrected) ctx.log("info", `editor.call ${tool}: ${corrected}`);
				// A repair renames near-miss keys (`url` to `src`): the address check is made on what will run.
				const stillReaching = argumentReachingOut(checked);
				if (stillReaching) refuse(pluginArgumentClosed(tool, stillReaching));
				if (library) checked = pluginLibraryMediaArgs(tool, checked);
			}

			return calls.run(ctx.id, async () => {
				stillGranted("project.write");
				const { useProjectStore } = await import("../../stores/project-store");
				if (!useProjectStore.getState().project) fail("No project is open.");
				if (getEditorHost().director.accountTools) {
					// An account's runner sends a tool this page cannot run to the server. A plugin's call never leaves the page.
					const relay = await import("../mcp-relay-client");
					await relay.ensureDefaultMcpRelayHandlers();
					if (!relay.getMcpRelayHandler(tool)) refuse(guest.guestToolUnavailable(tool));
				}
				// One call is one undo step: every edit the tool makes, on either undo stack, joins this group
				// (ActionHistory.beginGroup; a group the tool opens itself folds into it).
				const history = spec.edits ? useProjectStore.getState().actionHistory : null;
				if (library) {
					// The placing half of editor_add_media only (services/mcp-editor-ops/media.ts): the tool's own handler
					// fetches, and is never called for a plugin. A file the project does not have is refused there
					// before anything is changed.
					const ops = await import("../mcp-editor-ops");
					history?.beginGroup(`${ctx.info()?.name ?? ctx.id}: ${toolWords(tool)}`);
					try {
						const placed = await ops.editorPlaceLibraryMedia(checked).catch((err: unknown) => fail(err instanceof Error ? err.message : `Couldn't run ${tool}.`));
						return JSON.parse(JSON.stringify(placed));
					} finally {
						history?.endGroup();
					}
				}
				const { runDirectorMcpTool, rawToolResult } = await import("@/lib/ai-director/run-mcp-tool");
				history?.beginGroup(`${ctx.info()?.name ?? ctx.id}: ${toolWords(tool)}`);
				let run: Awaited<ReturnType<typeof runDirectorMcpTool>>;
				try {
					run = await runDirectorMcpTool(tool, checked);
				} finally {
					history?.endGroup();
				}
				if (!run.ok) fail(ownWords(run.detail || run.summary, tool));
				const raw = rawToolResult(run);
				// Through JSON: what goes to the plugin is data, with nothing a message cannot carry.
				return JSON.parse(JSON.stringify(raw === undefined ? { note: run.summary } : raw));
			});
		},

		"media.list": async () => {
			const { useProjectStore } = await import("../../stores/project-store");
			return mediaListEntries(useProjectStore.getState().project?.mediaLibrary.items ?? []);
		},

		// The file itself, as a Blob: a reference to what the editor keeps, not a copy (./media.ts).
		"media.open": async (params) => {
			const { id } = mediaOpenParams(params);
			const { useProjectStore } = await import("../../stores/project-store");
			const item = useProjectStore.getState().project?.mediaLibrary.items.find((m) => m.id === id && !m.isPlaceholder && !m.isPending);
			if (!item) fail("There is no file with that id in the open project.");
			let blob: Blob | null = item.blob;
			if (!blob) {
				const { loadMediaBlob } = await import("../media-storage");
				blob = await loadMediaBlob(id).catch(() => null);
			}
			if (!blob) fail("That file is not on this computer right now.");
			return { id, name: item.name, kind: item.type, type: blob.type, size: blob.size, blob, handle: handles.give(blob) };
		},

		"media.add": async (params) => {
			const { name, type, source } = mediaAddParams<Blob>(params);
			// An address is fetched by the app itself, under this plugin's network permissions.
			const blob = source.kind === "blob" ? source.blob : source.kind === "url" ? await network.download(source.url) : handles.take(source.handle);
			return calls.run(ctx.id, async () => {
				stillGranted("media.import");
				const { useProjectStore } = await import("../../stores/project-store");
				const store = useProjectStore.getState();
				if (!store.project) fail("No project is open.");
				const before = new Set(store.project.mediaLibrary.items.map((m) => m.id));
				// The kind is the name's ending, never what the plugin says the bytes are; the editor's import decodes them or refuses.
				const result = await store.importMedia(new File([blob], name, { type }));
				if (!result.success) fail(result.error?.message ?? "The editor could not import that file.");
				const added = useProjectStore.getState().project?.mediaLibrary.items.find((m) => !before.has(m.id));
				if (!added) fail("The editor could not import that file.");
				return { id: added.id, name: added.name, kind: added.type };
			});
		},

		"ui.showPanel": () => {
			ctx.showPanel();
			return null;
		},
		"ui.hidePanel": () => {
			ctx.hidePanel();
			return null;
		},

		...network.handlers,

		// A clip kind from plugin.json, drawn by this page from now until it closes (./clip-kinds.ts).
		// The kinds are the manifest's `contributes.clipKinds`, already checked; the render-anywhere
		// rule is asked here and again per frame (`allowed`), so no clip kind's own code repeats it.
		"clips.onRender": async (params) => {
			const request = ctx.request;
			if (!request) fail("This version of Action Editor cannot ask a plugin to draw.");
			// The site's owner asked that every clip render anywhere (./render-anywhere.ts).
			// A plugin approved for cloud render there renders anywhere on that site, and keeps drawing.
			const rule = await renderAnywhere();
			const self = () => ({ id: ctx.id, version: ctx.info()?.version });
			if (!pluginDrawsHere(rule, self())) fail(renderAnywhereSentence(rule.site));
			let open = true;
			const remove = registerPluginClipKind(ctx.id, ctx.info()?.contributes?.clipKinds, params, {
				// Asked again as it draws: the owner may switch the rule on while the editor is open.
				allowed: () => open && (ctx.info()?.grants.includes("clips.kinds") ?? false) && pluginDrawsHere(renderAnywhereNow(), self()),
				request: (frame, timeoutMs) => request("clip.render", frame, timeoutMs),
				log: (level, text) => ctx.log(level, text),
			});
			ctx.onClose(() => {
				open = false;
				remove();
			});
			return null;
		},

		// The AI backends from plugin.json (`contributes.llmBackends`) are answered by this page from now
		// until it closes (./llm-backends.ts). The broker registered them when the plugin was switched on;
		// this only says where a request for one of them is sent.
		"ai.onComplete": () => {
			const request = ctx.request;
			if (!request) fail("This version of Action Editor cannot ask a plugin to answer AI requests.");
			if (!ctx.info()?.contributes?.llmBackends?.length) fail('ai.onComplete needs an entry under "llmBackends" in the plugin\'s plugin.json.');
			let open = true;
			const remove = connectPluginLLMAnswerer(ctx.id, {
				request: (event, params, timeoutMs, onPart) => request(event, params, timeoutMs, onPart),
				emit: (event, params) => ctx.emit(event, params),
				// Asked again at each request: the permission can be taken back while the page runs.
				allowed: () => open && (ctx.info()?.grants.includes(PLUGIN_AI_BACKEND_PERMISSION) ?? false),
			});
			ctx.onClose(() => {
				open = false;
				remove();
			});
			return null;
		},

		// Stage 4, the AI half: `tools.register`, `tools.unregister`, `llm.chat` (./handlers-ai.ts).
		...makePluginAiHandlers(ctx),

		// Stage P5: the signed-in account (./handlers-account.ts).
		...makePluginAccountHandlers(ctx, { handles, stillGranted }),
	};
}
