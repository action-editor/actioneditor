/**
 * PLUGGABLE SEAM: caption looks (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The caption-look registry: the looks a caption can be given, built-in ones
 * (caption-style-presets.ts) and ones added at run time.
 *
 * A look is DATA ONLY. Registering one runs no code of the contributor's, and
 * applying one writes its `style` into the caption's saved `captionStyle`, so
 * a cloud render draws it without knowing the look ever existed.
 *
 * Modelled on plugins/registry.ts. Pure: safe on the server.
 *
 * What plugs in: a `CaptionStyleDescriptor` (id, label, a `CaptionStyle`, an
 * optional swatch). Built-in code adds the built-in looks. An editor plugin
 * adds its own from plugin.json (`contributes.captionStyles`: a name, a label,
 * a style; lib/desktop/plugin-manifest.ts): the plugin broker registers each
 * one as `plugin-<plugin id, dots as dashes>/<name>` while the plugin is
 * switched on and holds `editor.presets`, and takes it out when it is not
 * (packages/actioneditor-editor/services/plugins/contributions.ts). A preset
 * pack (lib/presets/pack.ts) carries no looks.
 *
 * To add a built-in look: add a `look(...)` row with a bare id to
 * BUILTIN_CAPTION_STYLES in caption-style-presets.ts.
 * To add one from a plugin: an entry of `contributes.captionStyles`
 * (docs/PLUGINS.md, section 3). The manifest checks its shape and size; this
 * registry checks the rest when it is registered.
 * To add any other: call `registerCaptionStyle` with an `owner/name` id (at
 * most 80 characters), a label and a `style`. It must be plain JSON data of at
 * most CAPTION_STYLE_BUDGET_BYTES.
 *
 * Keep in step when the built-in looks change:
 *   - PRESET_NAME_KEY in
 *     packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx
 *     and `inspectorSections.captionStyleSection.presetNames.<key>` in
 *     lib/i18n/messages;
 *   - `editorDialogs.subtitleControls.presets.<id>` in lib/i18n/messages (a
 *     look with no entry there shows its own label);
 *   - test/caption-style-registry.test.ts pins the built-in ids and styles.
 * Nothing else lists looks: the caption inspector (CaptionStyleSection.tsx)
 * reads `listCaptionStyles`, and the pipeline's settings (SubtitleControls.tsx)
 * read it through `listCaptionPresets` in lib/caption/subtitle-builder.ts.
 *
 * Do not: keep a second list of looks, or test for a look's id when a caption
 * is drawn. A caption does not remember its look; only the `captionStyle`
 * copied from it is saved and drawn.
 *
 * Not pluggable yet:
 *   - the `engine-...` rows (SubtitleEngine's basic styles) are built-in
 *     only: `listCaptionStyles` leaves them out and nothing can add one;
 *   - a look can only name an animation by `style.animation.style`. The
 *     animation itself is code and a seam of its own
 *     (caption-animation-renderer.ts).
 *
 * Tests: test/caption-style-registry.test.ts; test/plugin-contributions.test.ts
 * (a plugin's looks coming and going).
 */

import {
	BUILTIN_CAPTION_STYLES,
	type CaptionStyleDescriptor,
	builtinCaptionStyles,
} from "./caption-style-presets";

const LOOK_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/** The most a look may take as JSON. A look is a few dozen numbers and colours. */
export const CAPTION_STYLE_BUDGET_BYTES = 8 * 1024;

const builtinIds = new Set(BUILTIN_CAPTION_STYLES.map((row) => row.id));
/** Built-in looks first, in the table's order; then registered ones, in the order they came. */
const builtinLooks: readonly CaptionStyleDescriptor[] = builtinCaptionStyles("look");
const added = new Map<string, CaptionStyleDescriptor>();
const listeners = new Set<() => void>();

/** `owner/name`: the form every look that is not built in must have. */
export function isCaptionStyleId(value: unknown): value is string {
	return typeof value === "string" && value.length <= 80 && LOOK_ID.test(value);
}

/** Why `value` is not plain JSON data, or null when it is. */
function notData(value: unknown, path: string, depth = 0): string | null {
	if (value === null) return null;
	const type = typeof value;
	if (type === "string" || type === "boolean") return null;
	if (type === "number") return Number.isFinite(value) ? null : `${path} is not a finite number`;
	if (type !== "object") return `${path} is a ${type}`;
	if (depth > 8) return `${path} is nested too deeply`;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const problem = notData(value[i], `${path}[${i}]`, depth + 1);
			if (problem) return problem;
		}
		return null;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return `${path} is not a plain object`;
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		if (child === undefined) continue;
		const problem = notData(child, `${path}.${key}`, depth + 1);
		if (problem) return problem;
	}
	return null;
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

/**
 * Add a look. Its id must be `owner/name` and it must be plain data: a
 * function, a class instance or anything else JSON cannot hold is refused.
 * A copy is kept (frozen), so the caller changing its object later changes
 * nothing here. Registering the same data again is a no-op (every bundle path
 * may call the registration); different data under a taken id is refused.
 */
export function registerCaptionStyle(look: CaptionStyleDescriptor): void {
	const id = (look as { id?: unknown } | null)?.id;
	if (!isCaptionStyleId(id)) throw new Error(`Caption style id "${String(id)}" must look like owner/name.`);
	if (typeof look.label !== "string" || !look.label.trim()) throw new Error(`Caption style "${id}" needs a label.`);
	if (!look.style || typeof look.style !== "object" || Array.isArray(look.style))
		throw new Error(`Caption style "${id}" needs a style.`);
	const problem = notData(look, "look");
	if (problem) throw new Error(`Caption style "${id}" must be plain data: ${problem}.`);
	const json = JSON.stringify(look);
	const bytes = new TextEncoder().encode(json).length;
	if (bytes > CAPTION_STYLE_BUDGET_BYTES)
		throw new Error(`Caption style "${id}" takes ${bytes} bytes; a look may take ${CAPTION_STYLE_BUDGET_BYTES}.`);
	const existing = added.get(id);
	if (existing) {
		if (JSON.stringify(existing) === json) return;
		throw new Error(`Caption style "${id}" is already registered.`);
	}
	added.set(id, deepFreeze(JSON.parse(json) as CaptionStyleDescriptor));
	for (const fn of listeners) fn();
}

/** Take a registered look away. A built-in look cannot be removed. */
export function unregisterCaptionStyle(id: string): boolean {
	const gone = added.delete(id);
	if (gone) for (const fn of listeners) fn();
	return gone;
}

/**
 * A look by id: a registered one, or any built-in row (the inspector's looks
 * by their bare id, SubtitleEngine's by `engine-…`).
 */
export function getCaptionStyle(id: string): CaptionStyleDescriptor | undefined {
	return added.get(id) ?? (builtinIds.has(id) ? BUILTIN_CAPTION_STYLES.find((row) => row.id === id) : undefined);
}

/**
 * The looks a person picks from: the six built-in rich looks, then the
 * registered ones. The `engine-…` rows are not in this list; they were never
 * offered next to the rich looks, and still are not.
 */
export function listCaptionStyles(): CaptionStyleDescriptor[] {
	return [...builtinLooks, ...added.values()];
}

/** Only the looks added at run time. */
export function listRegisteredCaptionStyles(): CaptionStyleDescriptor[] {
	return [...added.values()];
}

/** Called after a look is added or removed. Returns the unsubscribe. */
export function onCaptionStylesChanged(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}
