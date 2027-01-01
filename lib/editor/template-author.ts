/**
 * openreel-template-author.ts — Build a template from a declarative element
 * spec, then save it as a re-editable ShotStack template.
 *
 * This runs in a live browser session (dispatched via the MCP relay) and uses
 * the same editor store + saveProjectAsTemplate path the UI uses, so authored
 * templates round-trip through openReelToShotstack exactly like hand-built ones
 * (text/SVG side-band data is emitted correctly) and render identically in
 * template_render_image and the generate_* pipelines.
 *
 * Supported elements: solid `background`, `image`, `video`, and `text`.
 * Elements render back-to-front in array order (each drawn on top of the
 * previous); a `background` color is always behind everything.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { getTextAnimation, type TextAnimationId, type TextStyle } from "@actioneditor/core";
import { saveProjectAsTemplate, waitForEditorReady } from "./automation";
import {
	MEDIA_TRANSITIONS,
	mediaTransitionKeyframes,
} from "@/packages/actioneditor-editor/editor/clip-fades";

type ProjectStore = typeof import("@/packages/actioneditor-editor/stores/project-store");

export type AuthorElementType = "text" | "image" | "video" | "background";

export interface AuthorElement {
	type: AuthorElementType;
	/** Timeline start (seconds). Default 0. */
	start?: number;
	/** On-screen duration (seconds). Default 5. */
	duration?: number;
	/** Center position as a 0..1 canvas fraction (0.5 = center). */
	x?: number;
	y?: number;
	/** Width fraction 0..1 (1 = full width). Default 1 for media, 0.8 for text. */
	scale?: number;
	/** 0..1. Default 1. */
	opacity?: number;
	/** Entrance transition. Text: any preset; image/video: `fade`. */
	transition?: string;
	/** When true, also fade the element out at the end (media) / animate out (text). */
	transitionOut?: boolean;

	// text
	text?: string;
	fontFamily?: string;
	fontSize?: number;
	color?: string;
	fontWeight?: number;
	textAlign?: "left" | "center" | "right";
	backgroundColor?: string;

	// image / video
	src?: string;
	fit?: "cover" | "contain";
	/** Source in-point for video (seconds). Default 0. */
	trimStart?: number;
}

export interface AuthorTemplateSpec {
	name: string;
	width: number;
	height: number;
	/** Solid background color (hex). Omit for a transparent/black base. */
	background?: string;
	elements: AuthorElement[];
}

export interface AuthorProgress {
	phase: string;
	message: string;
	progress: number;
}

async function getStore(): Promise<ProjectStore["useProjectStore"]> {
	const mod = await import("@/packages/actioneditor-editor/stores/project-store");
	return mod.useProjectStore;
}

async function addTrackAndGet(
	store: ProjectStore["useProjectStore"],
	type: "image" | "audio" | "text" | "graphics" | "video" | "presenter" | "captions",
	position?: number,
): Promise<string> {
	const before = new Set(store.getState().project.timeline.tracks.map((t) => t.id));
	const res = await store.getState().addTrack(type, position);
	if (!res.success) throw new Error(`Failed to add ${type} track`);
	const created = store.getState().project.timeline.tracks.find((t) => !before.has(t.id));
	if (!created) throw new Error(`Could not locate new ${type} track`);
	return created.id;
}

async function importAndGetMediaId(
	store: ProjectStore["useProjectStore"],
	file: File,
): Promise<string> {
	const res = await store.getState().importMedia(file);
	if (!res.success) {
		throw new Error(`Failed to import media: ${res.error?.message ?? "unknown"}`);
	}
	const created = store.getState().project.mediaLibrary.items.find((m) => m.id === res.actionId);
	if (!created) throw new Error("Media item not found after import");
	return created.id;
}

async function addClipAndGet(
	store: ProjectStore["useProjectStore"],
	trackId: string,
	mediaId: string,
	startTime: number,
): Promise<string> {
	const t0 = store.getState().project.timeline.tracks.find((t) => t.id === trackId);
	const before = new Set((t0?.clips ?? []).map((c) => c.id));
	const res = await store.getState().addClip(trackId, mediaId, startTime);
	if (!res.success) throw new Error(`Failed to add clip: ${res.error?.message ?? "unknown"}`);
	const t1 = store.getState().project.timeline.tracks.find((t) => t.id === trackId);
	const created = (t1?.clips ?? []).find((c) => !before.has(c.id));
	if (!created) throw new Error("Clip not found after add");
	return created.id;
}

function setClipTiming(
	store: ProjectStore["useProjectStore"],
	clipId: string,
	startTime: number,
	duration: number,
	inPoint = 0,
): void {
	const project = store.getState().project;
	const tracks = project.timeline.tracks.map((t) => ({
		...t,
		clips: t.clips.map((c) =>
			c.id === clipId
				? { ...c, startTime, duration, inPoint, outPoint: inPoint + duration }
				: c,
		),
	}));
	store.setState({ project: { ...project, timeline: { ...project.timeline, tracks } } });
}

function setMediaOriginalUrl(
	store: ProjectStore["useProjectStore"],
	mediaId: string,
	url: string,
): void {
	const project = store.getState().project;
	const items = project.mediaLibrary.items.map((m) =>
		m.id === mediaId ? { ...m, originalUrl: url } : m,
	);
	store.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } });
}

function setTimelineDuration(store: ProjectStore["useProjectStore"], duration: number): void {
	const project = store.getState().project;
	store.setState({ project: { ...project, timeline: { ...project.timeline, duration } } });
}

function extFromMime(mime: string): string {
	if (mime.includes("png")) return "png";
	if (mime.includes("webp")) return "webp";
	if (mime.includes("gif")) return "gif";
	if (mime.includes("mp4")) return "mp4";
	if (mime.includes("webm")) return "webm";
	if (mime.includes("quicktime") || mime.includes("mov")) return "mov";
	return "jpg";
}

function clamp01(v: number | undefined, fallback: number): number {
	if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
	return Math.max(0, Math.min(1, v));
}

/** Media (video/image) transition presets. The generator is the one the
 * Inspector's Entry/Exit panel and editor_set_transition use
 * (packages/actioneditor-editor/editor/clip-fades.ts): this file used to carry its own
 * copy, "kept in sync" by hand, which had drifted in ids and length. */
export { MEDIA_TRANSITIONS };

/** The backdrop the editor's own Background control makes: one picture behind everything, as long as the video. Returns its clip. */
async function insertBackground(color: string): Promise<string> {
	const [{ applyBackgroundPreset }, { solidBackgroundPreset }] = await Promise.all([
		import("@/packages/actioneditor-editor/services/background-track-ops"),
		import("@/packages/actioneditor-editor/services/background-generator"),
	]);
	const clipId = await applyBackgroundPreset(solidBackgroundPreset(color));
	if (!clipId) throw new Error("the editor could not add it");
	return clipId;
}

/** What the template will not hold, since its file is in this browser alone; one more try is made to upload it. */
async function filesNotUploaded(): Promise<Array<{ name: string; clipIds: string[] }>> {
	const { settleLocalMediaForSave } = await import("@/packages/actioneditor-editor/services/local-media-persist");
	return settleLocalMediaForSave({ wait: true, retry: true, warnEveryTime: false, waitMs: 45_000 });
}

export interface AuthoredTemplate {
	templateId: string;
	totalDuration: number;
	elementCount: number;
	width: number;
	height: number;
	/** What was asked for and is not in the template, one sentence each. */
	problems: string[];
}

/**
 * Build all elements into a fresh project and save it as a template. An editor
 * on screen saves what it has open first, and goes on with the new template.
 */
export async function authorTemplateFromSpec(
	spec: AuthorTemplateSpec,
	context: MediaEditorContext,
	onProgress?: (p: AuthorProgress) => void,
): Promise<AuthoredTemplate> {
	if ((spec.elements ?? []).length === 0) {
		throw new Error("At least one element is required to author a template.");
	}
	onProgress?.({ phase: "prepare", message: "Preparing editor…", progress: 4 });
	await waitForEditorReady();
	const [store, { autoSaveManager }, { editorOnScreen }, { leaveRowPreview }] = await Promise.all([
		getStore(),
		import("@/packages/actioneditor-editor/services/auto-save"),
		import("@/packages/actioneditor-editor/editor/host-open-template"),
		import("@/packages/actioneditor-editor/editor/generate/row-preview"),
	]);
	if (store.getState().generationInProgress) {
		throw new Error("A Generate run is using the editor. Wait for it to finish (or cancel it), then try again.");
	}
	await editorOnScreen()?.saveBeforeLeaving();
	// Nothing of it is saved by itself before it has a template of its own.
	autoSaveManager.pause();
	// A table row goes with the project it is shown on.
	leaveRowPreview();
	try {
		const made = await buildAndSave(spec, context, onProgress);
		const name = spec.name || "Untitled Template";
		editorOnScreen()?.follow({ id: made.templateId, name, isBuiltin: false, isOwned: true });
		return made;
	} catch (err) {
		// Half a template. It is saved only when somebody goes on with it.
		autoSaveManager.markProjectLoaded();
		throw err;
	} finally {
		autoSaveManager.resume();
	}
}

async function buildAndSave(
	spec: AuthorTemplateSpec,
	context: MediaEditorContext,
	onProgress?: (p: AuthorProgress) => void,
): Promise<AuthoredTemplate> {
	const width = Math.max(2, Math.round(spec.width));
	const height = Math.max(2, Math.round(spec.height));
	const elements = spec.elements ?? [];

	const emit = (phase: string, message: string, progress: number) =>
		onProgress?.({ phase, message, progress });

	const store = await getStore();

	store.getState().createNewProject(spec.name || "Untitled Template", {
		width,
		height,
		frameRate: 30,
		sampleRate: 48000,
		channels: 2,
	});
	const totalDuration = elements.reduce((max, el) => {
		const start = typeof el.start === "number" && el.start >= 0 ? el.start : 0;
		const dur = typeof el.duration === "number" && el.duration > 0 ? el.duration : 5;
		return Math.max(max, start + dur);
	}, 0);

	const problems: string[] = [];
	const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));
	const background = spec.background?.trim();
	let backgroundClip: string | null = null;
	if (background) {
		emit("background", "Adding background…", 8);
		try {
			backgroundClip = await insertBackground(background);
		} catch (err) {
			console.warn("[template-author] Background failed:", err);
			problems.push(`The background ${background} is not in the template: ${reason(err)}`);
		}
	}

	let built = 0;
	for (let i = 0; i < elements.length; i++) {
		const el = elements[i];
		const start = typeof el.start === "number" && el.start >= 0 ? el.start : 0;
		const duration = typeof el.duration === "number" && el.duration > 0 ? el.duration : 5;
		const opacity = clamp01(el.opacity, 1);
		const x = clamp01(el.x, 0.5);
		const y = clamp01(el.y, 0.5);
		const pct = 10 + Math.round((i / elements.length) * 80);

		try {
			if (el.type === "text") {
				if (!el.text || !el.text.trim()) continue;
				emit("text", `Adding text "${el.text.slice(0, 24)}"…`, pct);
				const trackId = await addTrackAndGet(store, "text", 0);
				const scale = clamp01(el.scale, 0.8);
				const style: Partial<TextStyle> = {
					fontSize: el.fontSize ?? Math.round(Math.min(width, height) * 0.07),
					fontFamily: el.fontFamily ?? "Inter",
					color: el.color ?? "#ffffff",
					fontWeight: (el.fontWeight ?? 700) as TextStyle["fontWeight"],
					textAlign: el.textAlign ?? "center",
					...(el.backgroundColor ? { backgroundColor: el.backgroundColor } : {}),
				};
				const clip = store.getState().createTextClip(trackId, start, el.text, duration, style);
				if (!clip) continue;
				store.getState().updateTextTransform(clip.id, {
					position: { x, y },
					scale: { x: scale, y: scale },
					opacity,
				});
				if (el.transition) {
					// A built-in or a registered text animation; a name nothing here
					// draws fades in.
					const preset: TextAnimationId = getTextAnimation(el.transition) ? el.transition : "fade";
					store.getState().applyTextAnimationPreset(
						clip.id,
						preset,
						0.6,
						el.transitionOut ? 0.6 : undefined,
					);
				}
				built++;
			} else if (el.type === "image" || el.type === "video") {
				if (!el.src) continue;
				emit(el.type, `Adding ${el.type}…`, pct);
				const res = await fetch(el.src, { credentials: "omit" });
				if (!res.ok) throw new Error(`Fetch ${el.src} → ${res.status}`);
				const blob = await res.blob();
				const mime = blob.type || (el.type === "video" ? "video/mp4" : "image/jpeg");
				const file = new File([blob], `el-${i + 1}.${extFromMime(mime)}`, { type: mime });
				const mediaId = await importAndGetMediaId(store, file);
				setMediaOriginalUrl(store, mediaId, el.src);
				const trackType = el.type === "video" ? "video" : "image";
				const trackId = await addTrackAndGet(store, trackType, 0);
				const clipId = await addClipAndGet(store, trackId, mediaId, start);
				const trimStart =
					el.type === "video" && typeof el.trimStart === "number" && el.trimStart > 0
						? el.trimStart
						: 0;
				setClipTiming(store, clipId, start, duration, trimStart);
				const scale = clamp01(el.scale, 1);
				const baseXpx = (x - 0.5) * width;
				const baseYpx = (y - 0.5) * height;
				store.getState().updateClipTransform(clipId, {
					position: { x: baseXpx, y: baseYpx },
					scale: { x: scale, y: scale },
					opacity,
					fitMode: el.fit ?? "cover",
				});
				if (el.transition || el.transitionOut) {
					const preset = el.transition && MEDIA_TRANSITIONS.has(el.transition)
						? el.transition
						: "fade";
					const kfs = mediaTransitionKeyframes({
						entry: el.transition ? preset : null,
						exit: el.transitionOut ? preset : null,
						duration,
						baseXpx,
						baseYpx,
						baseScale: scale,
						opacity,
						width,
						height,
					});
					if (kfs.length > 0) store.getState().updateClipKeyframes(clipId, kfs as never);
				}
				built++;
			}
			// "background" handled above; a per-element background is ignored here.
		} catch (err) {
			console.warn(`[template-author] Element ${i + 1} (${el.type}) failed:`, err);
			problems.push(`Element ${i + 1} (${el.type}) is not in the template: ${reason(err)}`);
		}
	}

	setTimelineDuration(store, totalDuration);
	// The backdrop went in before there was anything to be as long as.
	store.getState().syncBackgroundTrack();

	for (const file of await filesNotUploaded()) {
		const what = backgroundClip && file.clipIds.includes(backgroundClip) ? `The background ${background}` : file.name;
		problems.push(`${what} is not in the template: its picture could not be uploaded.`);
	}

	emit("saving", "Saving template…", 92);
	const templateId = await saveProjectAsTemplate(context, spec.name || "Untitled Template", { markSaved: true });

	emit("done", "Template saved", 100);
	return { templateId, totalDuration, elementCount: built, width, height, problems };
}
