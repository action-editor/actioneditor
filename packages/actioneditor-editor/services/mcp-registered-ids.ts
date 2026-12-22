/**
 * mcp-registered-ids.ts: the ids an editor tool takes that name an entry of a
 * registry (a text animation, a caption animation, a PiP layout, a particle
 * preset, an SVG animation preset).
 *
 * A tool's schema is written on a server that cannot know what this editor
 * has loaded, so it lists the built-in names and lets any `owner/name` id
 * through (builtInOrRegistered in lib/mcp/tools/editor/shared.ts). Each function here reads the live
 * registry when the call arrives: a built-in or a registered id is returned,
 * and anything else is refused with a message that names it and lists what is
 * registered. Nothing is swapped for a default.
 *
 * Apart from `mcp-editor-ops` so it loads outside a browser and can be tested
 * (test/mcp-registered-ids.test.ts). Cross-clip transitions have the same
 * check in the ops (`requireCrossClipTransition` in mcp-editor-ops/properties.ts).
 */

import {
	captionAnimationIdFor,
	defaultTransitionParams,
	getTextAnimation,
	getTransition,
	isBuiltInTransition,
	isNamespacedPresetId,
	listCaptionAnimations,
	listTextAnimations,
	particlePresetRegistry,
	pipPresetRegistry,
	svgAnimationPresetRegistry,
	type TextAnimationId,
} from "@actioneditor/core";
import { str } from "./mcp-arg-coercion";

type PipPreset = NonNullable<ReturnType<typeof pipPresetRegistry.get>>;
type ParticlePreset = NonNullable<ReturnType<typeof particlePresetRegistry.get>>;
type SvgAnimationPreset = NonNullable<ReturnType<typeof svgAnimationPresetRegistry.get>>;

/**
 * The error for an id no registry entry answers to. An `owner/name` id is one
 * a plugin or a pack would have added, so the message says it is not loaded
 * here; any other value is a wrong name.
 */
function unknownId(op: string, field: string, value: unknown, known: readonly string[]): Error {
	const id = str(value).trim();
	return new Error(
		isNamespacedPresetId(id)
			? `${op}: the ${field} "${id}" is not registered in this editor (its plugin or preset pack may be off or not installed). Registered: ${known.join(", ")}`
			: `${op}: ${field} must be one of ${known.join(", ")} (got ${JSON.stringify(value)})`,
	);
}

/**
 * The `params` a new cross-clip transition of `type` starts with: the
 * descriptor's defaults, then the caller's values for the settings the
 * descriptor declares (`getTransition(type).params`). A key it does not
 * declare is left out and named in `ignored`; the renderer holds each value
 * to its range. A built-in declares none (its settings are the tool's own
 * `direction` and `softness`) and starts from nothing, as it always has.
 */
export function crossClipTransitionParams(
	type: string,
	given: unknown,
): { params: Record<string, unknown>; ignored: string[] } {
	const descriptor = getTransition(type);
	const declared = new Set((descriptor?.params ?? []).map((field) => field.key));
	const params: Record<string, unknown> = isBuiltInTransition(type) ? {} : { ...defaultTransitionParams(type) };
	const ignored: string[] = [];
	if (given && typeof given === "object" && !Array.isArray(given)) {
		for (const [key, value] of Object.entries(given as Record<string, unknown>)) {
			if (value === undefined) continue;
			if (declared.has(key)) params[key] = value;
			else ignored.push(key);
		}
	}
	return { params, ignored };
}

/** A text animation: a built-in preset, or one a plugin registered here. */
export function requireTextAnimation(v: unknown, field: string, op: string): TextAnimationId {
	const id = str(v).trim();
	if (id && getTextAnimation(id)) return id;
	throw unknownId(
		op,
		field,
		v,
		listTextAnimations().map((a) => a.id),
	);
}

/**
 * A caption animation, as the id a subtitle's `animationStyle` holds. Another
 * name of an animation ("highlight") is read as that animation.
 */
export function requireCaptionAnimation(v: unknown, field: string, op: string): string {
	const id = captionAnimationIdFor(str(v).trim());
	if (id) return id;
	throw unknownId(
		op,
		field,
		v,
		listCaptionAnimations().map((a) => a.id),
	);
}

/** A PiP layout: a built-in, or one a preset pack or plugin registered here. */
export function requirePipPreset(v: unknown, field: string, op: string): PipPreset {
	const preset = pipPresetRegistry.get(str(v).trim());
	if (preset) return preset;
	throw unknownId(
		op,
		field,
		v,
		pipPresetRegistry.list().map((p) => p.id),
	);
}

/**
 * A particle preset by its id (built-in or registered), or the first preset
 * of an effect type ("sparkle", "confetti").
 */
export function requireParticlePreset(v: unknown, field: string, op: string): ParticlePreset {
	const name = str(v).trim();
	const presets = particlePresetRegistry.list();
	const preset = particlePresetRegistry.get(name) ?? presets.find((p) => p.type === name);
	if (preset) return preset;
	throw unknownId(op, field, v, [...new Set([...presets.map((p) => p.type), ...presets.map((p) => p.id)])]);
}

/**
 * An SVG entry/exit animation: one of the animation types the renderers draw
 * (a built-in preset's id is its type), or a registered preset, which names a
 * type with its own duration and easing. Null when `v` is neither.
 * "zoom-in" / "zoom-out" are read as "scale".
 */
export function findSvgAnimation(v: unknown): SvgAnimationPreset | null {
	const name = str(v).trim();
	if (!name) return null;
	return svgAnimationPresetRegistry.get(name === "zoom-in" || name === "zoom-out" ? "scale" : name) ?? null;
}

/** {@link findSvgAnimation}, or a thrown error naming the value. */
export function requireSvgAnimation(v: unknown, field: string, op: string): SvgAnimationPreset {
	const preset = findSvgAnimation(v);
	if (preset) return preset;
	throw unknownId(
		op,
		field,
		v,
		svgAnimationPresetRegistry.list().map((p) => p.id),
	);
}
