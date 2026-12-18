/**
 * Build PlannedSlide[] + timeline durations so generate_run can call
 * narrateCatalogDeck on a composed slideshow group.
 */

import { heuristicDeckFromSource } from "@/lib/template/components/expand-slideshow";
import type { ComposeScene } from "@/lib/template/components/types";
import type { PlannedSlide } from "@/lib/video-template/types";
import type { TemplateGroup } from "./types";

export function groupWantsSlideNarration(
	group: Pick<TemplateGroup, "componentScenes"> | null | undefined,
	narrateSlides?: boolean,
): boolean {
	const scenes = group?.componentScenes ?? [];
	if (scenes.some((s) => String(s.values?.AI_VOICEOVER ?? "").trim())) return true;
	if (scenes.some((s) => s.expand?.narrationEnabled === true)) return true;
	if (narrateSlides !== true) return false;
	return scenes.some((s) => s.kind === "slideshow" || s.kind === "title_bullets");
}

function sceneImages(scene: ComposeScene): string[] {
	const media = scene.values.MEDIA;
	if (Array.isArray(media)) return media.map(String).filter(Boolean);
	if (typeof media === "string" && media.trim()) return [media.trim()];
	return [];
}

export function plannedSlidesForNarration(
	group: Pick<TemplateGroup, "componentScenes">,
	values: Record<string, string> = {},
): PlannedSlide[] {
	const scenes = group.componentScenes ?? [];
	const out: PlannedSlide[] = [];
	for (const scene of scenes) {
		if (scene.kind === "slideshow") {
			if (scene.expand?.plannedSlides?.length) {
				out.push(...scene.expand.plannedSlides);
				continue;
			}
			const source = String(
				scene.values.SOURCE ?? values.SOURCE ?? values.BODY ?? values.AI_VOICEOVER ?? "",
			);
			out.push(
				...heuristicDeckFromSource(source, {
					slideCount: scene.expand?.slideCount,
					images: sceneImages(scene),
				}),
			);
			continue;
		}
		const spoken = String(scene.values.AI_VOICEOVER ?? "").trim();
		if (spoken) {
			const heading = String(scene.values.TITLE ?? values.HEADLINE ?? "");
			out.push({
				kind:
					scene.kind === "title" || scene.kind === "footage_title"
						? "title"
						: scene.kind === "cta"
							? "outro"
							: "content",
				heading,
				body: String(scene.values.BODY ?? ""),
				narration: spoken,
			});
			continue;
		}
		if (scene.kind === "title" || scene.kind === "footage_title") {
			const title = String(
				scene.values.TITLE ?? values.HEADLINE ?? values.MODULE_TITLE ?? "",
			);
			out.push({
				kind: "title",
				heading: title,
				body: "",
				narration: title,
			});
			continue;
		}
		if (scene.kind === "cta") {
			const line = String(
				scene.values.AI_VOICEOVER ??
					scene.values.CTA ??
					values.AI_VOICEOVER ??
					values.CTA ??
					"",
			);
			out.push({
				kind: "outro",
				heading: String(scene.values.TITLE ?? ""),
				body: line,
				narration: line,
			});
			continue;
		}
		if (scene.kind === "title_bullets") {
			const body = String(scene.values.BODY ?? values.BODY ?? values.SOURCE ?? "");
			const heading = String(scene.values.TITLE ?? values.HEADLINE ?? "");
			out.push({
				kind: "content",
				heading,
				body,
				narration: body || heading,
			});
		}
	}
	return out.filter((s) => s.narration.trim());
}

/** Scene lengths in the same order as {@link plannedSlidesForNarration}. */
export function narrationDurations(
	group: Pick<TemplateGroup, "componentScenes">,
	values: Record<string, string> = {},
): number[] {
	const slides = plannedSlidesForNarration(group, values);
	const timed: number[] = [];
	for (const scene of group.componentScenes ?? []) {
		if (scene.kind === "slideshow") {
			const count = scene.expand?.plannedSlides?.length ?? 0;
			const each =
				count > 0 && scene.duration && scene.duration > 0
					? scene.duration / count
					: 5;
			for (let i = 0; i < count; i++) timed.push(each);
			continue;
		}
		if (typeof scene.duration === "number" && scene.duration > 0) {
			timed.push(scene.duration);
		}
	}
	return timed.length === slides.length ? timed : [];
}

export function voiceIdFromScenes(
	group: Pick<TemplateGroup, "componentScenes"> | null | undefined,
): string | undefined {
	for (const scene of group?.componentScenes ?? []) {
		const id = String(scene.values.AI_VOICE ?? "").trim();
		if (id) return id;
	}
	return undefined;
}

export function scenesWantKaraoke(
	group: Pick<TemplateGroup, "componentScenes"> | null | undefined,
): boolean {
	return (group?.componentScenes ?? []).some((scene) => scene.expand?.karaoke === true);
}

export function slideDurationsFromTimeline(
	tracks: ReadonlyArray<{
		type?: string;
		clips?: ReadonlyArray<{ startTime?: number; duration?: number }>;
	}>,
): number[] {
	const clips = tracks
		.filter((t) => t.type !== "audio")
		.flatMap((t) => t.clips ?? [])
		.filter((c) => typeof c.startTime === "number" && Number.isFinite(c.startTime))
		.map((c) => ({
			start: c.startTime ?? 0,
			end: (c.startTime ?? 0) + (c.duration && c.duration > 0 ? c.duration : 0.1),
		}))
		.sort((a, b) => a.start - b.start || a.end - b.end);
	if (clips.length === 0) return [];
	const out: number[] = [];
	let start = clips[0]?.start ?? 0;
	let end = clips[0]?.end ?? start;
	for (const clip of clips.slice(1)) {
		if (clip.start < end - 0.15) {
			end = Math.max(end, clip.end);
			continue;
		}
		out.push(Math.max(0.1, end - start));
		start = clip.start;
		end = clip.end;
	}
	out.push(Math.max(0.1, end - start));
	return out;
}
