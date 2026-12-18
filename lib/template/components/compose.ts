/**
 * Flatten expanders, compile recipes, write shotstack_templates per ratio.
 */

import { getServiceSupabase } from "@/lib/supabase/service";
import { withRowHistoryKept } from "./keep-row-history";
import type { BrandGuide } from "@/lib/pipeline/brand-guide";
import { cornerZone } from "@/lib/editor/corner-zone";
import { readClipMergeKey } from "@/lib/clip/merge";
import {
	normalizeBulkGenerate,
	selectedGroup,
} from "@/lib/bulk-generate/types";
import { compiledToEdit, SCENE_TRANSITION_OVERLAP } from "./build-edit";
import { flattenScenes } from "./expand-slideshow";
import { nearestComponentRatio } from "./nearest-ratio";
import { compileScenes, sceneReservesCaptionBand } from "./recipes";
import { hexLuminance, layoutQc, type LayoutIssue } from "./layout-qc";
import type { ComposeScene, SceneTransition } from "./types";
import { dimensionsForRatio } from "@/lib/mcp/video-format";

export interface ComposeRequest {
	ratios: string[];
	name?: string;
	projectId?: string;
	userId: string;
	narration?: { text?: string; enabled?: boolean };
	scenes: ComposeScene[];
	sceneTransition?: SceneTransition;
	brandGuide?: BrandGuide;
	pipelineId?: string;
	groupId?: string;
	/** PATCH these ids instead of inserting a new row per ratio. */
	existingByRatio?: Record<string, string>;
	/** Auto karaoke is on — keep authored text off the caption band on spoken scenes. */
	karaokeCaptions?: boolean;
	/** Captions slots highlight by karaoke (default) or one word at a time. */
	captionStyle?: "karaoke" | "word-highlight";
	narrateSlides?: boolean;
	/** A music bed under the whole edit (a required sound). */
	soundtrack?: { url: string; volume?: number };
	/** Short hits at timeline seconds, from `sfxForScenes`. */
	sfx?: Array<{ url: string; start: number; duration?: number; volume?: number }>;
}

/**
 * The closing card carries the brand: a tagline when the body is empty and
 * the website when nothing on the card names it. Mutates the cta scenes.
 */
export function fillEndCard(scenes: ComposeScene[], guide: BrandGuide | null | undefined): void {
	if (!guide) return;
	for (const scene of scenes) {
		if (scene.kind !== "cta") continue;
		const values = scene.values;
		const text = (key: string) => (Array.isArray(values[key]) ? values[key].join(" ") : String(values[key] ?? "")).trim();
		const onCard = [text("TITLE"), text("BODY"), text("CTA")].join("\n").toLowerCase();
		const site = (guide.website ?? "").trim();
		const siteShown = site && onCard.includes(site.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, ""));
		const lines: string[] = [];
		if (!text("BODY") && guide.tagline) lines.push(guide.tagline);
		if (site && !siteShown) lines.push(site.replace(/^https?:\/\//, "").replace(/\/$/, ""));
		if (lines.length === 0) continue;
		values.BODY = [text("BODY"), ...lines].filter(Boolean).join("\n").slice(0, 160);
	}
}

export interface ComposeResult {
	templatesByRatio: Record<string, string>;
	mergeKeys: string[];
	totalDuration: number;
	/** Layout problems found before render, per ratio. Empty lists when clean. */
	qc: Array<{ ratio: string; issues: LayoutIssue[] }>;
}

function contrastOn(field: string | undefined): string {
	if (!field) return "#ffffff";
	return hexLuminance(field) > 0.45 ? "#111111" : "#ffffff";
}

/** Logo/watermark windows that do not sit on CLIP_SRC footage. */
export function logoWindowsAvoidingVideo(
	clips: ReadonlyArray<{ start?: unknown; length?: unknown; asset?: { type?: string } }>,
): Array<{ start: number; length: number }> {
	const videos = clips.filter((clip) => clip.asset?.type === "video");
	const total = Math.max(
		0,
		...clips.map((clip) => Number(clip.start ?? 0) + Number(clip.length ?? 0)),
	);
	if (videos.length === 0) {
		return total > 0 ? [{ start: 0, length: total }] : [];
	}
	const spans = videos
		.map((clip) => {
			const start = Number(clip.start ?? 0);
			return { start, end: start + Number(clip.length ?? 0) };
		})
		.sort((a, b) => a.start - b.start);
	const holes: Array<{ start: number; length: number }> = [];
	let cursor = 0;
	for (const span of spans) {
		if (span.start > cursor + 0.05) {
			holes.push({ start: cursor, length: span.start - cursor });
		}
		cursor = Math.max(cursor, span.end);
	}
	if (total > cursor + 0.05) {
		holes.push({ start: cursor, length: total - cursor });
	}
	return holes.filter((hole) => hole.length >= 0.2);
}

/**
 * What a text clip is to the brand guide, from its merge key. Compose names
 * keys per scene (S1_TITLE, S3_BODY_LINE_2), so the role is read off the
 * key's tail, not the whole key.
 */
export function brandTextRole(mergeKey: string, text = ""): "heading" | "cta" | "body" {
	const key = mergeKey.toUpperCase();
	if (/(^|_)CTA$/.test(key)) return "cta";
	if (/(^|_)(TITLE|HEADLINE|MODULE_TITLE|QUOTE|STAT)(_LINE_\d+)?$/.test(key)) return "heading";
	if (!key && (/\bcta\b/i.test(text) || /\bcomment\b|\bvisit\b/i.test(text))) return "cta";
	return "body";
}

function applyBrand(
	edit: Record<string, unknown>,
	guide?: BrandGuide,
): Record<string, unknown> {
	if (!guide) return edit;
	const heading = guide.fonts?.heading;
	const body = guide.fonts?.body;
	const field = guide.colors?.primary || guide.colors?.secondary;
	const headingColor = heading?.color ?? guide.colors?.accent ?? contrastOn(field);
	const bodyColor =
		body?.color && body.color.toLowerCase() !== field?.toLowerCase()
			? body.color
			: headingColor !== field
				? headingColor
				: contrastOn(field);
	const ctaColor =
		guide.colors?.accent && guide.colors.accent.toLowerCase() !== field?.toLowerCase()
			? guide.colors.accent
			: bodyColor;
	const headingFamily = heading?.family;
	const bodyFamily = body?.family ?? headingFamily;
	const timeline = (edit.timeline ?? {}) as Record<string, unknown>;
	const tracks = (timeline.tracks ?? []) as Array<{
		clips?: Array<Record<string, unknown>>;
	}>;
	for (const track of tracks) {
		for (const clip of track.clips ?? []) {
			const asset = clip.asset as Record<string, unknown> | undefined;
			if (!asset || asset.type !== "text") continue;
			const font = { ...((asset.font as Record<string, unknown>) ?? {}) };
			const text = String(asset.text ?? "");
			const mergeKey = String(
				clip.mergeKey ?? asset.mergeKey ?? readClipMergeKey(clip) ?? "",
			).toUpperCase();
			const role = brandTextRole(mergeKey, text);
			const isCta = role === "cta";
			const isHeading = role === "heading";
			if (isHeading && headingFamily) font.family = headingFamily;
			else if (bodyFamily) font.family = bodyFamily;
			if (isCta && ctaColor) font.color = ctaColor;
			else if (isHeading && headingColor) font.color = headingColor;
			else if (bodyColor) font.color = bodyColor;
			asset.font = font;
		}
	}
	// `side` is the stamp's box as a fraction of the shorter canvas edge.
	const stamp = guide.logo?.url
		? { url: guide.logo.url, side: 0.12, opacity: 1 }
		: guide.watermark?.url
			? {
					url: guide.watermark.url,
					side: guide.watermark.scale ?? 0.1,
					opacity: guide.watermark.opacity ?? 0.7,
				}
			: null;
	if (stamp) {
		const size = ((edit.output as { size?: { width?: number; height?: number } } | undefined)?.size ?? {}) as {
			width?: number;
			height?: number;
		};
		// Placed by zone, like the composer's own pictures: the editor fits the
		// picture into the corner box whatever its aspect. A `topRight` anchor
		// read as the top centre here, since the reader matches lowercase only.
		const zone = cornerZone("topRight", { width: size.width ?? 1080, height: size.height ?? 1920 }, stamp.side, 0.06);
		const allClips = tracks.flatMap((track) => track.clips ?? []);
		for (const hole of logoWindowsAvoidingVideo(allClips)) {
			tracks.push({
				clips: [
					{
						start: hole.start,
						length: hole.length,
						position: "center",
						// On the clip, where the reader looks for it: whole inside the box.
						fit: "contain",
						scale: 1,
						opacity: stamp.opacity,
						openreelZone: zone,
						asset: { type: "image", src: stamp.url },
					},
				],
			});
		}
	}
	return {
		...edit,
		timeline: {
			...timeline,
			...(field ? { background: field } : {}),
			tracks,
		},
	};
}

export async function composeTemplateComponents(
	req: ComposeRequest,
): Promise<ComposeResult> {
	const ratios = req.ratios.map((id) => id.trim()).filter(Boolean);
	const first = ratios[0];
	if (!first) throw new Error("At least one ratio is required");

	const atomic = await flattenScenes(req.scenes, nearestComponentRatio(first));
	if (req.narration?.enabled && req.narration.text) {
		for (const scene of atomic) {
			if (!scene.values.AI_VOICEOVER) {
				scene.values.AI_VOICEOVER = req.narration.text;
			}
		}
	}

	const supabase = getServiceSupabase();
	const templatesByRatio: Record<string, string> = {};
	let mergeKeys: string[] = [];
	let totalDuration = 0;
	const qc: ComposeResult["qc"] = [];

	for (const ratio of ratios) {
		const zoneRatio = nearestComponentRatio(ratio);
		const compileOpts = {
			karaokeCaptions: req.karaokeCaptions,
			narrateSlides: req.narrateSlides,
			...(req.captionStyle ? { captionStyle: req.captionStyle } : {}),
			// Media slots and slide overlays follow the brand's Look.
			...(req.brandGuide?.look ? { deckLook: req.brandGuide.look } : {}),
		};
		const compiled = compileScenes(atomic, zoneRatio, compileOpts);
		mergeKeys = compiled.mergeKeys;
		qc.push({
			ratio,
			issues: layoutQc(compiled.scenes, {
				captionBand: atomic.map((scene) => sceneReservesCaptionBand(scene, compileOpts)),
				ratio: zoneRatio,
			}),
		});
		const overlap =
			req.sceneTransition && req.sceneTransition !== "cut"
				? SCENE_TRANSITION_OVERLAP[req.sceneTransition]
				: 0;
		totalDuration = Math.max(
			0.1,
			compiled.totalDuration -
				overlap * Math.max(0, compiled.scenes.length - 1),
		);
		if (req.narration?.enabled) {
			mergeKeys = [...mergeKeys, "AI_VOICEOVER"];
		}
		let edit = compiledToEdit(
			compiled.scenes,
			zoneRatio,
			req.name ?? "Composed template",
			{
				sceneTransition: req.sceneTransition,
				...(req.soundtrack ? { soundtrack: req.soundtrack } : {}),
				...(req.sfx?.length ? { sfx: req.sfx } : {}),
			},
		);
		try {
			const size = dimensionsForRatio(ratio, "1080p");
			const output = { ...((edit.output ?? {}) as Record<string, unknown>) };
			edit = {
				...edit,
				output: { ...output, format: output.format ?? "mp4", size },
			};
		} catch {
			/* keep compiled size */
		}
		edit = applyBrand(edit, req.brandGuide);
		if (req.narration?.text) {
			const merge = Array.isArray(edit.merge) ? [...edit.merge] : [];
			merge.push({ find: "{{ AI_VOICEOVER }}", replace: req.narration.text });
			edit = { ...edit, merge };
		}

		const now = new Date().toISOString();
		const existingId = (req.existingByRatio?.[ratio] ?? "").trim();
		if (existingId) {
			const { error } = await supabase
				.from("shotstack_templates")
				.update({
					// The row's saved undo steps go with the rebuilt edit.
					edit: await withRowHistoryKept(supabase, existingId, edit),
					pipeline_id: req.pipelineId ?? null,
					template_group_id: req.groupId ?? null,
					updated_at: now,
				})
				.eq("id", existingId);
			if (error) throw new Error(error.message);
			templatesByRatio[ratio] = existingId;
		} else {
			const { data, error } = await supabase
				.from("shotstack_templates")
				.insert({
					user_id: req.userId,
					name: `${req.name ?? "Composed template"} (${ratio})`,
					edit,
					default_env: "stage",
					is_builtin: false,
					kind: "master",
					pipeline_id: req.pipelineId ?? null,
					template_group_id: req.groupId ?? null,
					updated_at: now,
				})
				.select("id")
				.single();
			if (error || !data) {
				throw new Error(error?.message ?? "Failed to create composed template");
			}
			templatesByRatio[ratio] = data.id as string;
		}
	}

	if (req.pipelineId && req.groupId) {
		const { data: row } = await supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", req.pipelineId)
			.maybeSingle();
		const gen = (row?.generation_settings ?? {}) as Record<string, unknown>;
		const bulk = normalizeBulkGenerate(
			(gen.bulkGenerate ?? {}) as Record<string, unknown>,
		);
		const group = selectedGroup(bulk);
		const targetId = req.groupId || group.id;
		const target = (bulk.groups ?? []).find((g) => g.id === targetId) ?? group;
		if (target.kind === "folder") {
			return { templatesByRatio, mergeKeys, totalDuration, qc };
		}
		const groups = (bulk.groups ?? []).map((g) => {
			if (g.id !== targetId) return g;
			const ratioSync = { ...(g.ratioSync ?? {}) };
			for (const ratio of Object.keys(templatesByRatio)) {
				ratioSync[ratio] = { autoUpdate: true };
			}
			return {
				...g,
				templatesByRatio: { ...g.templatesByRatio, ...templatesByRatio },
				componentScenes: req.scenes,
				ratioSync,
			};
		});
		await supabase
			.from("pipeline_configs")
			.update({
				generation_settings: { ...gen, bulkGenerate: { ...bulk, groups } },
			})
			.eq("id", req.pipelineId);
	}

	return { templatesByRatio, mergeKeys, totalDuration, qc };
}
