/**
 * Clip kinds a desktop plugin draws.
 *
 * The plugin's manifest lists each kind under `contributes.clipKinds`: its
 * label and settings. When its page calls `clips.onRender(id, fn)`, the kind
 * is registered with the editor's clip-kind registry, so it shows in the
 * Graphics panel, gets the generic settings inspector, and is placed, timed,
 * saved, undone and listed like any other. Each frame is drawn by asking the
 * plugin's page (`clip.render`), which answers with an ImageBitmap.
 *
 * When the page closes (the plugin is switched off, removed or reloaded) the
 * kind is taken out again. Its clips stay in the project, byte for byte, as
 * locked, labelled boxes, and export refuses them, as for any missing kind.
 */
import { type ClipKindField, type ClipRenderEnv, type PluginClip, type PluginClipKind, registerClipKind, unregisterClipKind } from "@actioneditor/core";
import { type PluginClipKindField, type PluginClipKindSpec, pluginClipKindId } from "@/lib/desktop/plugin-manifest";
import { PluginCallFailure } from "./line";

/** How long a frame may take: the preview shows the last one meanwhile; export waits. */
export const PLUGIN_CLIP_RENDER_MS = { preview: 3_000, export: 20_000 } as const;
/** The largest image a plugin may answer with, per side. */
export const PLUGIN_CLIP_MAX_SIDE = 8192;

/** What the plugin's `onRender` function is handed. */
export interface PluginClipFrameRequest {
	/** The kind's id as the manifest has it. */
	id: string;
	clipId: string;
	/** The clip's settings, checked against the kind's fields. */
	data: Record<string, unknown>;
	/** Seconds from the start of the project, and from the start of the clip. */
	time: number;
	localTime: number;
	/** The clip's length in seconds. */
	duration: number;
	/** The image to draw, in pixels. */
	width: number;
	height: number;
	/** The whole frame being made, in pixels. */
	frameWidth: number;
	frameHeight: number;
	mode: ClipRenderEnv["mode"];
}

export interface PluginClipKindHost {
	/** Whether the plugin may still draw (its `clips.kinds` grant, its page open). */
	allowed(): boolean;
	request(params: PluginClipFrameRequest, timeoutMs: number): Promise<unknown>;
	log(level: "warn" | "error", text: string): void;
}

/** The registry's field from the manifest's: the same, without the default. */
export function clipKindField(field: PluginClipKindField): ClipKindField {
	const { default: _default, ...rest } = field;
	return rest as ClipKindField;
}

function isBitmap(value: unknown): value is ImageBitmap {
	return typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap;
}

/** A registry kind that draws through the plugin's page. */
export function pluginClipKind(pluginId: string, spec: PluginClipKindSpec, host: PluginClipKindHost): PluginClipKind<Record<string, unknown>> {
	const defaults = Object.fromEntries(spec.fields.map((field) => [field.key, field.default]));
	let complained = false;
	const complainOnce = (text: string) => {
		if (complained) return;
		complained = true;
		host.log("warn", text);
	};
	return {
		kind: pluginClipKindId(pluginId, spec.id) as PluginClipKind["kind"],
		version: spec.version,
		label: spec.label,
		hostTrack: "graphics",
		strict: true,
		fields: spec.fields.map(clipKindField),
		defaults: () => ({ ...defaults }),
		...(spec.defaultScale ? { defaultScale: { ...spec.defaultScale } } : {}),
		...(spec.defaultDuration !== undefined ? { naturalDuration: () => spec.defaultDuration } : {}),
		async render(clip: PluginClip<Record<string, unknown>>, t: number, w: number, h: number, env: ClipRenderEnv) {
			if (!host.allowed() || w < 1 || h < 1) return null;
			const params: PluginClipFrameRequest = {
				id: spec.id,
				clipId: clip.id,
				data: { ...(clip.data ?? {}) },
				time: t,
				localTime: Math.max(0, t - clip.startTime),
				duration: clip.duration,
				width: Math.round(w),
				height: Math.round(h),
				frameWidth: env.frameWidth,
				frameHeight: env.frameHeight,
				mode: env.mode,
			};
			let answer: unknown;
			try {
				answer = await host.request(params, PLUGIN_CLIP_RENDER_MS[env.mode]);
			} catch (err) {
				// In export a frame the plugin could not draw is an error, not a hole in the video.
				if (env.mode === "export") throw err;
				complainOnce(`"${spec.id}" could not draw a frame: ${err instanceof Error ? err.message : String(err)}`);
				return null;
			}
			if (answer === null || answer === undefined) return null;
			if (!isBitmap(answer)) {
				complainOnce(`"${spec.id}" answered with something that is not a picture: return an ImageBitmap, a canvas or ImageData.`);
				return null;
			}
			if (answer.width > PLUGIN_CLIP_MAX_SIDE || answer.height > PLUGIN_CLIP_MAX_SIDE) {
				answer.close();
				complainOnce(`"${spec.id}" answered with a picture larger than ${PLUGIN_CLIP_MAX_SIDE} pixels a side.`);
				return null;
			}
			return answer;
		},
	};
}

/** The kinds registered for each plugin page now, by kind id. */
const registered = new Map<string, { pluginId: string; kind: PluginClipKind<any> }>();

/**
 * `clips.onRender`: the kind the manifest declares under this id is drawn by
 * this page from now on. Registering it again (a reloaded page) replaces the
 * old one. Returns the function that takes it out.
 */
export function registerPluginClipKind(pluginId: string, specs: readonly PluginClipKindSpec[] | undefined, params: unknown, host: PluginClipKindHost): () => void {
	const id = params && typeof params === "object" ? (params as { id?: unknown }).id : undefined;
	const spec = typeof id === "string" ? specs?.find((s) => s.id === id) : undefined;
	if (!spec) {
		throw new PluginCallFailure("failed", 'clips.onRender needs the id of one of the "clipKinds" in the plugin\'s plugin.json.');
	}
	const kind = pluginClipKind(pluginId, spec, host);
	const before = registered.get(kind.kind);
	if (before) unregisterClipKind(kind.kind);
	registerClipKind(kind);
	registered.set(kind.kind, { pluginId, kind });
	return () => {
		if (registered.get(kind.kind)?.kind !== kind) return;
		registered.delete(kind.kind);
		unregisterClipKind(kind.kind);
	};
}

/** The kind ids a plugin's page has registered now. For the Plugins tab and tests. */
export function pluginClipKindsOf(pluginId: string): string[] {
	return [...registered].filter(([, entry]) => entry.pluginId === pluginId).map(([kindId]) => kindId);
}
