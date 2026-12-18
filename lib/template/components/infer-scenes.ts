/**
 * Best-effort ComposeScene[] from a hand-authored Shotstack edit.
 * Lossy: custom motion, 3D, and masks are dropped; captions/presenter are
 * overlays copied separately, not scene slots (except CAPTIONS when present).
 */

import { PRESENTER_OVERLAY_MERGE_KEY } from "@/lib/bulk-generate/types";
import type { ComposeScene } from "./types";

export type InferConfidence = "high" | "low";

export interface InferScenesResult {
	scenes: ComposeScene[];
	confidence: InferConfidence;
}

type RawClip = {
	start: number;
	length: number;
	type: string;
	text: string;
	src: string;
	id: string;
	fontSize: number;
};

const MERGE_TOKEN = /^\s*\{\{\s*([A-Za-z0-9_]+)\s*\}\}\s*$/;

function clipRecords(
	edit: Record<string, unknown> | null | undefined,
): RawClip[] {
	const timeline = (edit?.timeline ?? {}) as Record<string, unknown>;
	const tracks = Array.isArray(timeline.tracks) ? timeline.tracks : [];
	const out: RawClip[] = [];
	for (const track of tracks) {
		if (!track || typeof track !== "object") continue;
		const clips = Array.isArray((track as { clips?: unknown }).clips)
			? (track as { clips: unknown[] }).clips
			: [];
		for (const raw of clips) {
			if (!raw || typeof raw !== "object") continue;
			const clip = raw as Record<string, unknown>;
			const asset = (clip.asset ?? {}) as Record<string, unknown>;
			const type = String(asset.type ?? "").toLowerCase();
			const start = Number(clip.start);
			const length = Number(clip.length ?? clip.duration);
			const rawText =
				typeof asset.text === "string"
					? asset.text
					: typeof asset.html === "string"
						? asset.html
						: "";
			out.push({
				start: Number.isFinite(start) ? start : 0,
				length: Number.isFinite(length) && length > 0 ? length : 1,
				type,
				text: type === "html" ? htmlVisibleText(rawText) : rawText,
				src: typeof asset.src === "string" ? asset.src : "",
				id: typeof clip.id === "string" ? clip.id : "",
				fontSize: Number(
					(asset.font as { size?: unknown } | undefined)?.size ?? 0,
				),
			});
		}
	}
	return out;
}

export function isCaptionClip(clip: Pick<RawClip, "type">): boolean {
	return (
		clip.type === "caption" ||
		clip.type === "rich-caption" ||
		clip.type === "subtitle" ||
		clip.type === "richcaption"
	);
}

export function isPresenterClip(
	clip: Pick<RawClip, "id" | "src" | "type">,
): boolean {
	if (clip.id.toLowerCase().includes("presenter")) return true;
	const src = clip.src.toUpperCase();
	return src.includes(PRESENTER_OVERLAY_MERGE_KEY);
}

export function htmlVisibleText(html: string): string {
	return html
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/\s+/g, " ")
		.trim();
}

function isOverlayClip(clip: RawClip): boolean {
	if (isCaptionClip(clip) || isPresenterClip(clip)) return true;
	if (clip.type === "audio") return true;
	if (clip.type === "html" && !clip.text.trim()) return true;
	return false;
}

function isMediaClip(clip: RawClip): boolean {
	return clip.type === "video" || clip.type === "image";
}

function isTextClip(clip: RawClip): boolean {
	return (
		clip.type === "text" ||
		clip.type === "html-text" ||
		(clip.type === "html" && !!clip.text.trim())
	);
}

function tokenOrValue(raw: string): string {
	const m = raw.trim().match(MERGE_TOKEN);
	if (m?.[1]) return `{{ ${m[1].toUpperCase()} }}`;
	return raw.trim();
}

function clusterScenes(clips: RawClip[]): RawClip[][] {
	if (clips.length === 0) return [];
	const sorted = [...clips].sort(
		(a, b) => a.start - b.start || a.length - b.length,
	);
	const groups: RawClip[][] = [];
	let current: RawClip[] = [];
	let end = Number.NEGATIVE_INFINITY;
	for (const clip of sorted) {
		if (current.length === 0 || clip.start < end - 0.15) {
			current.push(clip);
			end = Math.max(end, clip.start + clip.length);
			continue;
		}
		groups.push(current);
		current = [clip];
		end = clip.start + clip.length;
	}
	if (current.length) groups.push(current);
	return groups;
}

function pickKind(opts: {
	hasVideo: boolean;
	hasImage: boolean;
	imageCount: number;
	title: string;
	body: string;
	hasCaptions: boolean;
}): string {
	const { hasVideo, hasImage, imageCount, title, body, hasCaptions } = opts;
	if (hasVideo && title && hasCaptions) return "fitted_media_title_captions";
	if (hasVideo && hasCaptions) return "fitted_media_captions";
	if (hasVideo && title) return "split_media_start";
	if (hasVideo) return "footage";
	if (hasImage && title && body) return "split_media_start";
	if (hasImage && title) return "media_frame";
	if (imageCount > 1) return "media_sequence";
	if (hasImage) return "full_bleed";
	if (title && body) return "title_body";
	return "title";
}

function sceneFromCluster(
	clips: RawClip[],
	hasCaptions: boolean,
): ComposeScene | null {
	const media = clips.filter(isMediaClip);
	const texts = clips
		.filter(isTextClip)
		.sort((a, b) => b.fontSize - a.fontSize || a.start - b.start);
	const videos = media.filter((c) => c.type === "video");
	const images = media.filter((c) => c.type === "image");
	const title = tokenOrValue(texts[0]?.text ?? "");
	const body = texts
		.slice(1)
		.map((t) => tokenOrValue(t.text))
		.filter(Boolean)
		.join("\n");
	const mediaSrcs = media.map((c) => tokenOrValue(c.src)).filter(Boolean);
	if (!title && mediaSrcs.length === 0) return null;

	const kind = pickKind({
		hasVideo: videos.length > 0,
		hasImage: images.length > 0,
		imageCount: images.length,
		title,
		body,
		hasCaptions,
	});
	const values: Record<string, string | string[]> = {};
	if (title) values.TITLE = title;
	if (body) values.BODY = body;
	if (kind.startsWith("footage") || kind.startsWith("fitted_media")) {
		if (mediaSrcs[0]) values.CLIP_SRC = mediaSrcs[0];
	} else if (mediaSrcs.length > 1) {
		values.MEDIA = mediaSrcs;
	} else if (mediaSrcs[0]) {
		values.MEDIA = mediaSrcs[0];
	}
	if (hasCaptions && (kind.includes("caption") || values.CLIP_SRC)) {
		values.CAPTIONS = "";
	}
	if (kind === "full_bleed" && !values.TITLE) {
		values.TITLE = " ";
	}
	return { kind, values };
}

/** Infer component scenes from a Shotstack-shaped edit. */
export function inferScenesFromEdit(
	edit: Record<string, unknown> | null | undefined,
): InferScenesResult {
	const all = clipRecords(edit);
	const hasCaptions = all.some(isCaptionClip);
	const content = all.filter(
		(c) => !isOverlayClip(c) && (isMediaClip(c) || isTextClip(c)),
	);
	if (content.length === 0) {
		return { scenes: [], confidence: "low" };
	}
	const scenes: ComposeScene[] = [];
	for (const cluster of clusterScenes(content)) {
		const scene = sceneFromCluster(cluster, hasCaptions);
		if (scene) scenes.push(scene);
	}
	if (scenes.length === 0) return { scenes: [], confidence: "low" };
	const hasSignal = scenes.some((s) =>
		Object.values(s.values).some((v) => {
			if (Array.isArray(v)) return v.some((x) => x.trim());
			return String(v).trim().length > 0;
		}),
	);
	return { scenes, confidence: hasSignal ? "high" : "low" };
}
