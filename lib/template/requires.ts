/**
 * PLUGGABLE SEAM: what a template requires, render anywhere (index: docs/PLUGGABLE-SEAMS.md)
 *
 * What a template needs that not every place has: the plugin clip kinds its
 * clips are drawn by.
 *
 * A plugin clip is saved in the edit's `__OPENREEL_EXT__` merge entry, in the
 * `pluginClips` bucket, each with its own `kind`. A kind built into the editor
 * (`builtin/<name>`) is drawn wherever the editor's bundle runs. Any other kind
 * comes from a plugin (`plugin-<plugin id, dots as dashes>/<kind>`,
 * `pluginClipKindId` in lib/desktop/plugin-manifest.ts) and is drawn only where
 * that plugin runs: not on a render machine, not on ShotStack, not for someone
 * who opens the template without the plugin.
 *
 * Nothing is stored: the answer is read from the edit each time, so it cannot
 * go stale. Pure and browser-safe. Tested in test/template-requires.test.ts.
 *
 * This file reads the clip kinds seam (docs/PLUGGABLE-SEAMS.md) by the shape
 * of the id alone and names no kind: `builtin/<name>` needs nothing, anything
 * else is a requirement. A new built-in kind therefore changes nothing here,
 * as long as its id starts with `builtin/`; do not add a list of kinds.
 *
 * Who reads it:
 * - integrations/shotstack/render.ts (`renderShotStack`) asks `siteRenderRoute`
 *   (lib/site/plugin-cloud-render-server.ts) and then
 *   `assertTemplateRendersAnywhere` before every ShotStack render; its
 *   callers integrations/shotstack/queue.ts and
 *   integrations/agentcash/shotstack-routes.ts turn the error into a 422.
 *   ShotStack never gets an edit with a plugin's clip, whatever a site
 *   setting says.
 * - lib/editor/template-routes.ts adds `requires` to each template row, and
 *   the site's warning when its owner asks that every clip render anywhere.
 * - lib/template/packs.ts and lib/template/sources/ describe what they offer.
 * - lib/site/plugin-cloud-render.ts decides from `requires` whether a cloud
 *   editor may render the template (the owner's `pluginCloudRender` and the
 *   plugins approved for it) and what `pluginRenderAnywhere` says of it.
 *
 * To add a renderer that cannot run plugins (a cloud service, a render
 * machine without our editor): call `assertTemplateRendersAnywhere(edit)`
 * before it sends or draws the edit, and pass `TemplateNeedsPluginError` on
 * with its `code` and `status`. `renderShotStack` is the one caller today.
 * To add a render path that runs our editor on a cloud machine: it loads the
 * approved plugins first (`readyCloudRenderPlugins`,
 * packages/actioneditor-editor/services/plugins/cloud-render.ts) and never
 * names a kind or a plugin itself.
 * To add another thing a template may need that not every place has: a field
 * of TemplateRequirements, filled in `templateRequirements`, named by
 * `requirementsMessage` and refused by `assertTemplateRendersAnywhere`.
 *
 * What is reported and not refused: the transitions, text animations and
 * caption animations an edit names by a registered id (`owner/name`; a
 * plugin's are `plugin-<id, dots as dashes>/<name>`, added as data under
 * `contributes` in its plugin.json). `templateRequirements` lists them
 * (`transitions`, `textAnimations`, `captionAnimations`) so the editor can
 * say what is missing, and a livestream player can add the plugin
 * (packages/actioneditor-editor/services/player-template.ts). A render
 * elsewhere goes ahead: an id that is not registered there draws as a plain
 * cut or as no animation, never as a hole. Do not add them to the refusal.
 *
 * Keep in step:
 * - the id rule, written twice: `pluginClipKindId` in
 *   lib/desktop/plugin-manifest.ts makes `plugin-<id, dots as dashes>/<kind>`,
 *   and PLUGIN_OWNER_PREFIX / BUILTIN_OWNER here read it back;
 * - the bucket name `pluginClips` (BUCKET_MARK) with the side-band's own
 *   (lib/editor/extensions.ts);
 * - the editor's half of the rule, for a site whose owner asks that every
 *   clip render anywhere: packages/actioneditor-editor/services/plugins/
 *   render-anywhere.ts, whose header lists the files that setting passes through.
 *
 * Not pluggable yet: a plugin's clip is drawn only where that plugin's page
 * runs (the editor, its own export, a livestream player, and a cloud editor
 * for a plugin the site's owner approved for cloud render). A renderer that
 * is not our editor (ShotStack) runs no plugin, and a plugin cannot mark a
 * kind of its own as one that renders there.
 *
 * Tests: test/template-requires.test.ts, test/site-render-anywhere.test.ts,
 * test/plugin-cloud-render.test.ts.
 */

import { OPENREEL_EXT_MERGE_KEY, parseExtensions } from "../editor/extensions";

export interface TemplateRequirements {
	/** The clip kinds no build has on its own, sorted, each once. A render away from the editor refuses these. */
	clipKinds: string[];
	/**
	 * The plugins those kinds come from, as the kind id carries them: the
	 * plugin's id with its dots as dashes (`com-example-meter` for
	 * `com.example.meter`), sorted, each once. A dash in a plugin id is saved
	 * the same way as a dot, so the dotted id cannot be rebuilt from here;
	 * compare with `shortPluginIdOfKind` on both sides.
	 */
	plugins: string[];
	/**
	 * The cross-clip transitions the template names that are not built in (`owner/name`, such as
	 * `plugin-com-example-cuts/swipe`), sorted, each once. Left out when there are none.
	 * Not a reason to refuse a render: where the id is not registered the cut is drawn without it.
	 */
	transitions?: string[];
	/** The same for text animations: where one is not registered the text is drawn without an animation. */
	textAnimations?: string[];
	/** The same for caption animations. */
	captionAnimations?: string[];
}

/** The owner of kinds every build draws. */
const BUILTIN_OWNER = "builtin";
const PLUGIN_OWNER_PREFIX = "plugin-";
/** A clip whose `kind` is not a string cannot be drawn by anything. */
export const UNKNOWN_CLIP_KIND = "unknown/unknown";
/** The cheap test before the blob is parsed: most templates have no plugin clip. */
const BUCKET_MARK = '"pluginClips"';

function isObj(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Whether every build draws this kind: `builtin/<name>`. */
export function isBuiltinClipKind(kind: string): boolean {
	const slash = kind.indexOf("/");
	return slash > 0 && kind.slice(0, slash) === BUILTIN_OWNER && slash < kind.length - 1;
}

/**
 * The plugin a kind id names, dots as dashes (`plugin-com-example-meter/progress`
 * → `com-example-meter`), or null for a kind that is not a plugin's.
 */
export function shortPluginIdOfKind(kind: string): string | null {
	const slash = kind.indexOf("/");
	if (slash <= PLUGIN_OWNER_PREFIX.length || !kind.startsWith(PLUGIN_OWNER_PREFIX)) return null;
	return kind.slice(PLUGIN_OWNER_PREFIX.length, slash);
}

/** The `__OPENREEL_EXT__` blobs of an edit, as saved (normally one). */
function extBlobs(edit: unknown): string[] {
	if (!isObj(edit) || !Array.isArray(edit.merge)) return [];
	const out: string[] = [];
	for (const entry of edit.merge) {
		if (!isObj(entry) || typeof entry.find !== "string" || typeof entry.replace !== "string") continue;
		if (entry.find.includes(OPENREEL_EXT_MERGE_KEY)) out.push(entry.replace);
	}
	return out;
}

/** The kinds of the plugin clips saved in an edit, in saved order, repeats kept. */
export function pluginClipKindsIn(edit: unknown): string[] {
	const kinds: string[] = [];
	for (const blob of extBlobs(edit)) {
		if (!blob.includes(BUCKET_MARK)) continue;
		const ext = parseExtensions(blob);
		const clips = (ext as { pluginClips?: unknown } | null)?.pluginClips;
		if (!Array.isArray(clips)) continue;
		for (const clip of clips) {
			if (!isObj(clip)) continue;
			const kind = typeof clip.kind === "string" ? clip.kind.trim() : "";
			kinds.push(kind || UNKNOWN_CLIP_KIND);
		}
	}
	return kinds;
}

/** An id something registered: `owner/name`. A built-in's id has no slash. */
const REGISTERED_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const isRegisteredId = (value: unknown): value is string => typeof value === "string" && value.length <= 80 && REGISTERED_ID.test(value);

/** The registered ids an edit names for the three families a plugin can add as data. */
export interface TemplateRegisteredIds {
	transitions: string[];
	textAnimations: string[];
	captionAnimations: string[];
}

/**
 * The transitions, text animations and caption animations an edit names that are not built in
 * (an id with a slash), each sorted and once. Where they are saved:
 * - a transition: the incoming clip's `openreelClip.transitionFrom.type` (lib/clip/state-sideband.ts);
 * - a text animation: a title's `asset.animation.preset`, and `textAnimations.<clip id>.preset` in the
 *   `__OPENREEL_EXT__` blob (lib/editor/extensions.ts);
 * - a caption animation: a caption's `asset.animation.style`.
 * Read by the shape of the id alone: no id is named here.
 */
export function registeredIdsIn(edit: unknown): TemplateRegisteredIds {
	const transitions = new Set<string>();
	const textAnimations = new Set<string>();
	const captionAnimations = new Set<string>();
	const tracks = isObj(edit) && isObj(edit.timeline) && Array.isArray(edit.timeline.tracks) ? edit.timeline.tracks : [];
	for (const track of tracks) {
		if (!isObj(track) || !Array.isArray(track.clips)) continue;
		for (const clip of track.clips) {
			if (!isObj(clip)) continue;
			const from = isObj(clip.openreelClip) ? clip.openreelClip.transitionFrom : null;
			if (isObj(from) && isRegisteredId(from.type)) transitions.add(from.type);
			const animation = isObj(clip.asset) ? clip.asset.animation : null;
			if (!isObj(animation)) continue;
			if (isRegisteredId(animation.preset)) textAnimations.add(animation.preset);
			if (isRegisteredId(animation.style)) captionAnimations.add(animation.style);
		}
	}
	for (const blob of extBlobs(edit)) {
		// The cheap test before the blob is parsed, as for plugin clips.
		if (!blob.includes('"textAnimations"')) continue;
		const saved = (parseExtensions(blob) as { textAnimations?: unknown } | null)?.textAnimations;
		if (!isObj(saved)) continue;
		for (const entry of Object.values(saved)) if (isObj(entry) && isRegisteredId(entry.preset)) textAnimations.add(entry.preset);
	}
	return { transitions: [...transitions].sort(), textAnimations: [...textAnimations].sort(), captionAnimations: [...captionAnimations].sort() };
}

/**
 * What a template (its ShotStack-format `edit`) needs that not every place has: the plugin clip
 * kinds and the plugins they come from, and the registered transitions and animations it names.
 * Built-in kinds are not requirements. An edit that cannot be read needs nothing: it has no plugin
 * clip anyone could draw.
 *
 * Only `clipKinds` stops a render (`assertTemplateRendersAnywhere`). The three lists of ids are
 * there so the editor can say what is missing; each is left out when it is empty.
 */
export function templateRequirements(edit: unknown): TemplateRequirements {
	const clipKinds = new Set<string>();
	const plugins = new Set<string>();
	for (const kind of pluginClipKindsIn(edit)) {
		if (isBuiltinClipKind(kind)) continue;
		clipKinds.add(kind);
		const plugin = shortPluginIdOfKind(kind);
		if (plugin) plugins.add(plugin);
	}
	const out: TemplateRequirements = { clipKinds: [...clipKinds].sort(), plugins: [...plugins].sort() };
	const ids = registeredIdsIn(edit);
	if (ids.transitions.length > 0) out.transitions = ids.transitions;
	if (ids.textAnimations.length > 0) out.textAnimations = ids.textAnimations;
	if (ids.captionAnimations.length > 0) out.captionAnimations = ids.captionAnimations;
	return out;
}

/** Whether the template draws the same everywhere: it has no plugin clip kind. */
export function templateRendersAnywhere(edit: unknown): boolean {
	return templateRequirements(edit).clipKinds.length === 0;
}

export const TEMPLATE_NEEDS_PLUGIN = "TEMPLATE_NEEDS_PLUGIN";

/** The sentence a refusal shows, naming the kinds. */
export function requirementsMessage(requires: TemplateRequirements): string {
	const kinds = requires.clipKinds;
	if (kinds.length === 0) return "";
	const shown = kinds.slice(0, 5).join(", ") + (kinds.length > 5 ? ` and ${kinds.length - 5} more` : "");
	return kinds.length === 1
		? `This template has a clip of the kind ${shown}, which a plugin draws. It cannot be rendered here: export it in the editor with that plugin installed, or remove the clip.`
		: `This template has clips of kinds plugins draw (${shown}). It cannot be rendered here: export it in the editor with those plugins installed, or remove the clips.`;
}

/** A render refused because the edit needs plugin clip kinds: thrown by {@link assertTemplateRendersAnywhere}. */
export class TemplateNeedsPluginError extends Error {
	readonly code = TEMPLATE_NEEDS_PLUGIN;
	readonly status = 422;
	/** `message`: the sentence of whoever decided (`renderRoute`, lib/site/plugin-cloud-render.ts); left out, the plain one. */
	constructor(
		readonly requires: TemplateRequirements,
		message?: string,
	) {
		super(message || requirementsMessage(requires));
		this.name = "TemplateNeedsPluginError";
	}
}

/**
 * For a renderer that cannot run plugins (ShotStack): refuse an edit whose
 * plugin clips would be left out, instead of sending it and shipping a hole.
 */
export function assertTemplateRendersAnywhere(edit: unknown): void {
	const requires = templateRequirements(edit);
	if (requires.clipKinds.length > 0) throw new TemplateNeedsPluginError(requires);
}

/** A template row with what it needs added, for the template API. The row is not changed. */
export function withTemplateRequirements<T extends { edit?: unknown }>(row: T): T & { requires: TemplateRequirements } {
	return { ...row, requires: templateRequirements(row.edit) };
}
