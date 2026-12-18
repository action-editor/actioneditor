/**
 * PLUGGABLE SEAM: clip kinds (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The clip-kind registry. One per page: the
 * preview, the editor's export, MCP renders and the box all read it, and
 * `registerCanvasFrameProviders` fills it in every bundle that draws frames.
 *
 * Data handling here is pure, so the save path and the server can use it
 * without a kind being registered.
 *
 * What plugs in: a kind of clip on the graphics track that draws itself as an
 * image (`PluginClipKind`, ./types.ts). Two things add one today:
 *   - built-in code: packages/actioneditor-editor/plugins/builtin/ (lottie,
 *     countdown), registered by `registerBuiltinClipKinds`;
 *   - a desktop plugin: `contributes.clipKinds` in its plugin.json, then
 *     `clips.onRender` from its page
 *     (packages/actioneditor-editor/services/plugins/clip-kinds.ts).
 *
 * To add a built-in kind: write the `PluginClipKind` beside countdown.ts with
 * the id `builtin/<name>`, and add it to `registerBuiltinClipKinds` in
 * plugins/builtin/index.ts. Nothing else lists kinds: the Graphics panel, the
 * inspector (PluginClipSection.tsx), the MCP ops and both renderers read
 * `listClipKinds` / `getClipKind`.
 * A plugin's kind needs no change in this repo: lib/desktop/plugin-manifest.ts
 * checks the manifest and names the kind
 * `plugin-<plugin id, dots as dashes>/<name>` (`pluginClipKindId`).
 * Either way `registerClipKind` below is the check it must pass: an
 * `owner/name` id of at most 80 characters, a whole version of 1 or more,
 * `hostTrack: "graphics"`, no field key twice.
 *
 * Keep in step:
 *   - packages/actioneditor-editor/services/plugins/clip-kind-names.ts has its
 *     own copy of `pluginClipKindId`'s format (it imports nothing);
 *   - CLIP_KIND_ID_MAX in lib/desktop/plugin-manifest.ts is the 80 of
 *     `isClipKindId`;
 *   - a built-in kind's words: `inspector.clipKinds.<name>` in
 *     lib/i18n/messages (plugins/clip-kind-text.ts falls back to the English
 *     the kind carries).
 *
 * Do not: branch on a kind's id where a clip is drawn, listed or inspected
 * (`if (clip.kind === "builtin/...")`). Put what differs in the kind (a field,
 * `renderSync`, `strict`, `naturalDuration`) and read it from the registry.
 *
 * Not pluggable yet:
 *   - `hostTrack` must be "graphics": a kind cannot bring a track type
 *     (types/track-types.ts);
 *   - a kind exists only in the bundles that registered it. A desktop
 *     plugin's kind is there only while its page is open; without it the clip
 *     is a labelled box and export refuses the project (ExportEngine,
 *     MISSING_CLIP_KIND);
 *   - a Lottie clip is still a clip type of its own (`LottieClip`), handed to
 *     the `builtin/lottie` kind by a method each renderer keeps for it
 *     (VideoEngine.renderLottieClipToCanvasCtx, renderLottieClip in
 *     packages/actioneditor-editor/editor/preview/canvas-renderers.ts).
 *
 * Tests: test/clip-kinds.test.ts, test/plugin-clip-kinds.test.ts,
 * test/lottie.test.ts, test/player-plugins.test.ts.
 */

import type { PluginClip } from "../graphics/types";
import { type ClipKindField, type ClipKindId, DEFAULT_CLIP_DATA_BUDGET, type PluginClipKind } from "./types";

const KIND_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

const kinds = new Map<string, PluginClipKind<any>>();
const listeners = new Set<() => void>();

export function isClipKindId(value: unknown): value is ClipKindId {
	return typeof value === "string" && value.length <= 80 && KIND_ID.test(value);
}

/**
 * Add a kind. Registering the same object again is a no-op (every bundle path
 * calls the registration); a different object under a taken id is refused.
 */
export function registerClipKind<D>(kind: PluginClipKind<D>): void {
	if (!isClipKindId(kind.kind)) throw new Error(`Clip kind id "${kind.kind}" must look like owner/name.`);
	if (!Number.isInteger(kind.version) || kind.version < 1)
		throw new Error(`Clip kind "${kind.kind}" needs a whole version of 1 or more.`);
	if (kind.hostTrack !== "graphics") throw new Error(`Clip kind "${kind.kind}" must sit on the graphics track.`);
	const seen = new Set<string>();
	for (const field of kind.fields) {
		if (seen.has(field.key)) throw new Error(`Clip kind "${kind.kind}" lists the field "${field.key}" twice.`);
		seen.add(field.key);
	}
	const existing = kinds.get(kind.kind);
	if (existing === kind) return;
	if (existing) throw new Error(`Clip kind "${kind.kind}" is already registered.`);
	kinds.set(kind.kind, kind as PluginClipKind<any>);
	for (const fn of listeners) fn();
}

/** For tests, and for a desktop plugin that is switched off later. */
export function unregisterClipKind(id: string): boolean {
	const gone = kinds.delete(id);
	if (gone) for (const fn of listeners) fn();
	return gone;
}

export function getClipKind<D = Record<string, unknown>>(id: string): PluginClipKind<D> | undefined {
	return kinds.get(id) as PluginClipKind<D> | undefined;
}

export function listClipKinds(): PluginClipKind<any>[] {
	return [...kinds.values()];
}

/** Called after a kind is added or removed. Returns the unsubscribe. */
export function onClipKindsChanged(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/** The kinds a set of clips needs that are not registered here, each once. */
export function missingClipKinds(clips: ReadonlyArray<Pick<PluginClip, "kind">>): string[] {
	const out = new Set<string>();
	for (const clip of clips) if (!kinds.has(clip.kind)) out.add(clip.kind);
	return [...out];
}

/** Bytes `data` takes as saved JSON. */
export function clipDataBytes(data: unknown): number {
	const json = JSON.stringify(data ?? null);
	return new TextEncoder().encode(json).length;
}

/**
 * `data` for a kind, checked: fields of the wrong type fall back to the
 * defaults, numbers are clamped, text is cut to its length, a choice must be
 * one of its options. Keys the kind does not list are kept, so a newer
 * version's data survives an older editor.
 */
export function normalizeClipData<D>(kind: PluginClipKind<D>, data: unknown): D {
	const base = kind.defaults() as Record<string, unknown>;
	const input = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
	const out: Record<string, unknown> = { ...input };
	for (const field of kind.fields) {
		const value = input[field.key];
		out[field.key] = checkField(field, value) ?? base[field.key];
	}
	return out as D;
}

function checkField(field: ClipKindField, value: unknown): unknown {
	switch (field.type) {
		case "number": {
			if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
			let n = value;
			if (field.min !== undefined) n = Math.max(field.min, n);
			if (field.max !== undefined) n = Math.min(field.max, n);
			return n;
		}
		case "text":
			if (typeof value !== "string") return undefined;
			return field.maxLength !== undefined ? value.slice(0, field.maxLength) : value;
		case "boolean":
			return typeof value === "boolean" ? value : undefined;
		case "color":
			return typeof value === "string" && /^#[0-9a-fA-F]{3,8}$/.test(value) ? value : undefined;
		case "choice":
			return typeof value === "string" && field.options.some((o) => o.value === value) ? value : undefined;
	}
}

/**
 * Bring a clip's data up to its kind's version, when the kind is here and the
 * clip is older. A missing kind, or a clip from a newer version, is returned
 * as it is: its data is not ours to change.
 */
export function upgradeClipData<D>(kind: PluginClipKind<D>, clip: PluginClip): PluginClip<D> {
	if (clip.v === kind.version) return clip as PluginClip<D>;
	if (clip.v > kind.version) return clip as PluginClip<D>;
	const migrated = kind.migrate ? kind.migrate(clip.data, clip.v) : clip.data;
	return { ...clip, v: kind.version, data: normalizeClipData(kind, migrated) };
}

/** Why `data` cannot be stored for this kind, or null when it can. */
export function clipDataProblem(kind: PluginClipKind<any>, data: unknown): string | null {
	const budget = kind.budgetBytes ?? DEFAULT_CLIP_DATA_BUDGET;
	const bytes = clipDataBytes(data);
	if (bytes > budget) return `The clip's settings take ${bytes} bytes; a ${kind.label} clip may take ${budget}.`;
	return null;
}
