/**
 * Which of the editor's tools a plugin may run through `editor.call`, and in
 * what order two calls run.
 *
 * A plugin's call goes down the path the AI in the editor uses
 * (lib/ai-director/run-mcp-tool.ts), and is held to what a guest's editor may
 * run, whoever is signed in. That is the outer limit; a tool outside it is
 * refused with the words the AI gets (`guestToolUnavailable` in
 * lib/ai-director/guest-tools.ts). Inside it, a plugin gets less than the AI:
 * only the tools in `PLUGIN_EDITOR_TOOLS`, each of which changes or reads the
 * open project and nothing else. The permission prompt says "Change the
 * project that is open in the editor", and that is all `editor.call` does.
 *
 * So these stay closed even though a guest's AI can run them:
 *
 * - tools that make something with a model or start a long job (pictures,
 *   scenes, voices, captions from audio, tracking, silence and beat passes):
 *   they download models, hold the device for minutes, and on an account
 *   some of them spend credits;
 * - tools that write a file or leave the project (exports, renders, saving
 *   or opening a template, starting a new project);
 * - tools that read what is outside the open project (files on This
 *   computer, pipelines, templates, searches);
 * - tools that fetch an address (feeds and websites, and `editor_add_media`
 *   in every form but the one below): a plugin's network requests go through
 *   `fetch` and its `network:` grants;
 * - `editor_history`: a plugin does not undo the person's own edits.
 *
 * A tool is added here only after its handler
 * (services/mcp-relay-handlers.ts) has been read for network use, jobs and
 * files. A new editor tool is closed to plugins until someone does that.
 *
 * One tool is open in one form only. `editor_add_media` as the AI runs it
 * (`addOneMedia` in services/mcp-editor-ops/media.ts) fetches `src`, or a part of a
 * source named by `provider` and `sourceFileId`, and imports what comes back.
 * Read to the end, its second half only puts a library item on a row
 * (`placeMediaClip`: the row rules, the clip's time, place and fades), with no
 * request and no file. That half is what a plugin gets, as
 * `editor_add_media { kind, mediaId }` with the id `media.list` or
 * `media.add` gave: `pluginLibraryMediaArgs` below lets through the id and the
 * placement arguments and nothing else, and the handler runs
 * `editorPlaceLibraryMedia`, which never reaches the fetching half. So a
 * plugin can place a file it added with `media.add`, and still cannot make
 * the editor's page fetch.
 *
 * Pure: no DOM, no stores, no imports that run. Tested in
 * test/plugin-editor-tools.test.ts.
 */
import { PluginCallFailure } from "./line";

/**
 * `edits: false` is a read: it needs no undo step. `form: "library"` is a tool
 * open only for a file in the open project's library (`pluginLibraryMediaArgs`).
 */
export interface PluginEditorTool {
	edits: boolean;
	form?: "library";
}

const EDIT: PluginEditorTool = { edits: true };
const READ: PluginEditorTool = { edits: false };

export const PLUGIN_EDITOR_TOOLS: Readonly<Record<string, PluginEditorTool>> = Object.freeze({
	// Reading the open project in more detail than `project.state()`.
	editor_state: READ,
	editor_get_clip: READ,
	// Adding things that are drawn from their own arguments.
	editor_add_text: EDIT,
	editor_add_shape: EDIT,
	editor_add_svg: EDIT,
	editor_add_captions: EDIT,
	editor_add_marker: EDIT,
	editor_add_track: EDIT,
	template_component_insert: EDIT,
	// Putting a file from the open project's library on the timeline, by its id. Never by an address.
	editor_add_media: Object.freeze({ edits: true, form: "library" as const }),
	// Changing what is already on the timeline.
	editor_set_text: EDIT,
	editor_animate_text: EDIT,
	editor_edit_clip: EDIT,
	editor_edit_track: EDIT,
	editor_set_props: EDIT,
	editor_set_keyframes: EDIT,
	editor_set_motion: EDIT,
	editor_set_motion_path: EDIT,
	editor_set_transition: EDIT,
	editor_set_speed: EDIT,
	editor_set_crop: EDIT,
	editor_set_mask: EDIT,
	editor_set_audio: EDIT,
	editor_set_effects: EDIT,
	editor_set_look: EDIT,
	editor_captions_io: EDIT,
	editor_set_project: EDIT,
});

export function pluginEditorTool(tool: string): PluginEditorTool | null {
	return Object.hasOwn(PLUGIN_EDITOR_TOOLS, tool) ? PLUGIN_EDITOR_TOOLS[tool] : null;
}

/** What a guest's AI may run and a plugin may not, when the reason is worth saying. */
const CLOSED_BECAUSE: Readonly<Record<string, string>> = Object.freeze({
	editor_history: "a plugin does not undo or redo the person's edits",
	editor_begin: "it replaces the open project",
	editor_open: "it replaces the open project",
	editor_save_template: "it saves outside the open project",
	editor_export_video: "it writes a file; exports are started by the person",
	editor_export_audio: "it writes a file; exports are started by the person",
	editor_render_gif: "it writes a file; exports are started by the person",
	editor_render_preview: "it writes a file; exports are started by the person",
});

/** The sentence for a tool a guest's editor could run and a plugin may not. */
export function pluginToolClosed(tool: string): string {
	const why = Object.hasOwn(CLOSED_BECAUSE, tool) ? CLOSED_BECAUSE[tool] : "a plugin may run only the tools that edit the open project";
	return `${tool} is not open to plugins: ${why}.`;
}

export const PLUGIN_TOOL_NAME_MAX = 80;
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

/** `editor.call`'s parameters: the tool's name and its arguments as a plain object. */
export function editorCallParams(params: unknown): { tool: string; args: Record<string, unknown> } {
	const record = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
	const { tool, args } = record;
	if (typeof tool !== "string" || tool.length > PLUGIN_TOOL_NAME_MAX || !TOOL_NAME.test(tool)) {
		throw new PluginCallFailure("failed", "editor.call needs a tool's name, such as editor_add_text.");
	}
	if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
		throw new PluginCallFailure("failed", "A tool's arguments are one object.");
	}
	return { tool, args: (args ?? {}) as Record<string, unknown> };
}

// ---------------------------------------------------------------- arguments that would reach outside the project

/** Argument names that take an address: `src`, `url`, `href`, and anything ending in Url or Uri. */
const ADDRESS_KEY = /^(src|href|url|uri)$|(Url|URL|Uri|URI|_url|_uri|_src)$/;
/** A value that starts like an address: a scheme, or `//host`. */
const STARTS_AS_ADDRESS = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
/**
 * Markup that names a file somewhere else: an href/src to a scheme or `//`, a
 * CSS url() to one, or an @import. The editor draws an SVG as a picture, which
 * loads nothing from outside and runs no script; this is a second check, so
 * that does not have to stay true for a plugin to be safe. Pictures inside
 * the markup (`data:image/…`) and `#id` references are let through.
 */
const MARKUP_REACHES_OUT = /(?:href|src)\s*=\s*["']?\s*(?:[a-z][a-z0-9+.-]*:|\/\/)|url\(\s*["']?\s*(?:https?:|\/\/|ftp:|file:)|@import/i;
/** Arguments that take markup or a document (an SVG, a caption file) rather than an address. */
const MARKUP_KEYS: ReadonlySet<string> = new Set(["svg"]);
/** Arguments that take a file's text or an address (a LUT). */
const TEXT_OR_ADDRESS_KEYS: ReadonlySet<string> = new Set(["lut"]);

/**
 * The first argument that would make the editor's page fetch something, as
 * its path (`items.0.src`), or null. A plugin has no network of its own, and
 * the editor's page must not become one for it: an address in an argument is
 * a request made with whatever the plugin put in it.
 *
 * Arguments the editor reads for itself are refused too (`__schema`, the
 * runner's own switches).
 */
export function argumentReachingOut(args: Record<string, unknown>): string | null {
	const walk = (value: unknown, path: string, key: string, depth: number): string | null => {
		if (depth > 12) return path || "(arguments)";
		if (typeof value === "string") {
			if (!value.trim()) return null;
			if (ADDRESS_KEY.test(key)) return path;
			if (TEXT_OR_ADDRESS_KEYS.has(key) && STARTS_AS_ADDRESS.test(value) && !/\n/.test(value.trim())) return path;
			if (MARKUP_KEYS.has(key) && MARKUP_REACHES_OUT.test(value.replace(/(?:href|src)\s*=\s*["']?\s*(?:data:image\/|#)/gi, ""))) return path;
			return null;
		}
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) {
				const found = walk(value[i], path ? `${path}.${i}` : String(i), key, depth + 1);
				if (found) return found;
			}
			return null;
		}
		if (value && typeof value === "object") {
			for (const [name, inner] of Object.entries(value as Record<string, unknown>)) {
				const at = path ? `${path}.${name}` : name;
				if (name.startsWith("__")) return at;
				const found = walk(inner, at, name, depth + 1);
				if (found) return found;
			}
		}
		return null;
	};
	return walk(args, "", "", 0);
}

/** The sentence for a call refused by `argumentReachingOut`. */
export function pluginArgumentClosed(tool: string, path: string): string {
	if (path.split(".").some((part) => part.startsWith("__"))) return `${tool}: "${path}" is one of the editor's own arguments and is not open to plugins.`;
	return `${tool}: "${path}" would make the editor fetch an address. A plugin may not pass one; it adds a file with media.add.`;
}

// ---------------------------------------------------------------- a file from the library, by its id

/** As `PLUGIN_MEDIA_ID_MAX` in ./media.ts. */
const LIBRARY_MEDIA_ID_MAX = 200;
/**
 * What `editor_add_media` takes from a plugin: the file, and where its clip
 * goes. Each is read by the placing half of the tool only. Not here, and so
 * refused: `src` and `items` (addresses), `provider`, `sourceFileId`, `parts`
 * and `totalDurationSec` (a file outside the project, on This computer or in
 * the person's storage), `name` (the import's), `sessionId` (another open
 * template), and any argument the tool gains later, until it is read.
 */
export const PLUGIN_LIBRARY_MEDIA_ARGS: readonly string[] = Object.freeze(["kind", "mediaId", "start", "duration", "trimStart", "trackId", "x", "y", "scale", "opacity", "fit", "fadeIn", "fadeOut"]);

/** An id is a name the editor gave a file. An address, or a path to a file, is neither. */
function looksLikeAddressOrPath(value: string): boolean {
	return STARTS_AS_ADDRESS.test(value) || /[/\\]/.test(value) || /^[.~]/.test(value.trim());
}

/**
 * The arguments of a tool open in its library form, or a refusal. Run before
 * the arguments are checked against the tool's schema and again after, so a
 * repair cannot bring a closed argument back.
 *
 * Whether the id names a file in the open project is asked where the call
 * runs (`editorPlaceLibraryMedia`), in its turn in the line, when the answer
 * is still true.
 */
export function pluginLibraryMediaArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
	for (const key of Object.keys(args)) {
		if (args[key] === undefined) continue;
		if (!PLUGIN_LIBRARY_MEDIA_ARGS.includes(key)) {
			throw new PluginCallFailure("refused", `${tool}: "${key}" is not open to plugins. A plugin places a file from the open project by its id: ${PLUGIN_LIBRARY_MEDIA_ARGS.join(", ")}.`);
		}
	}
	const { mediaId } = args;
	if (typeof mediaId !== "string" || !mediaId.trim()) {
		throw new PluginCallFailure("failed", `${tool} needs mediaId: the id of a file in the open project, from media.list or media.add.`);
	}
	if (looksLikeAddressOrPath(mediaId)) {
		throw new PluginCallFailure("refused", `${tool}: "mediaId" is the id of a file in the open project, from media.list or media.add, not an address or a path. A plugin adds a file with media.add.`);
	}
	if (mediaId.length > LIBRARY_MEDIA_ID_MAX) throw new PluginCallFailure("failed", "There is no file with that id in the open project.");
	const out: Record<string, unknown> = {};
	for (const key of PLUGIN_LIBRARY_MEDIA_ARGS) if (args[key] !== undefined) out[key] = args[key];
	return out;
}

// ---------------------------------------------------------------- one call at a time

/** Calls of one plugin that may wait behind the one running. */
export const PLUGIN_EDITOR_CALLS_WAITING_MAX = 8;

/**
 * Runs `editor.call`s one after another: across every plugin, since they all
 * write the one open project, and each call is one undo step that must not
 * have another plugin's edits folded into it. A second call waits for the
 * first; a plugin that queues more than `maxWaiting` behind its running call
 * is told to slow down.
 */
export class PluginCallQueue {
	private tail: Promise<unknown> = Promise.resolve();
	private readonly waiting = new Map<string, number>();

	constructor(private readonly maxWaiting = PLUGIN_EDITOR_CALLS_WAITING_MAX) {}

	/** Calls of this plugin running or waiting. */
	pending(pluginId: string): number {
		return this.waiting.get(pluginId) ?? 0;
	}

	run<T>(pluginId: string, work: () => Promise<T>): Promise<T> {
		const count = this.pending(pluginId);
		// The running one and `maxWaiting` behind it.
		if (count > this.maxWaiting) {
			return Promise.reject(new PluginCallFailure("rate", "Too many editor.call calls are waiting. Wait for one to finish."));
		}
		this.waiting.set(pluginId, count + 1);
		const done = () => {
			const left = this.pending(pluginId) - 1;
			if (left > 0) this.waiting.set(pluginId, left);
			else this.waiting.delete(pluginId);
		};
		const next = this.tail.then(work);
		// The chain goes on whatever one call does.
		this.tail = next.then(
			() => undefined,
			() => undefined,
		);
		return next.finally(done);
	}
}
