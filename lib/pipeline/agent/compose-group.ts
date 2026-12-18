/**
 * Compose hook + middle + CTA when the group has no wrap that binds
 * CLIP_SRC (footage / storyline) or SOURCE (slideshow). Catalog kinds only.
 */

import type { BrandGuide } from "@/lib/pipeline/brand-guide";
import {
	AI_STORYLINE_KEY,
	stringifyAiStorylineDraft,
} from "@/lib/bulk-generate/merge-ai-spec";
import { emptySlotsForPipelineRatios } from "@/lib/bulk-generate/template-groups";
import type { BulkGenerateConfig, TemplateGroup } from "@/lib/bulk-generate/types";
import { chunkText } from "@/lib/pipeline/agent/chunk-text";
import { lastNarrationBeat, type ResolvedAgentCta } from "@/lib/pipeline/agent/cta";
import { planAutoSlideshow } from "@/lib/pipeline/agent/outline-slides";
import { critiqueHops } from "@/lib/pipeline/agent/critique-deck";
import type { TeachingForm } from "@/lib/pipeline/agent/types";
import { mergeKeysInString } from "@/lib/bulk-generate/merge-keys";
import {
	groupBindsNeededKeys,
	groupHasAssignedTemplate,
	neededBindKeys,
} from "@/lib/pipeline/agent/ready-to-generate";
import { composeTemplateComponents } from "@/lib/template/components/compose";
import { pickScenes } from "@/lib/template/components/pick";
import type { ComposeScene } from "@/lib/template/components/types";

export const DEFAULT_COMPOSE_RATIOS = ["9:16"] as const;

export function ensurePipelineSizeSlots(
	config: BulkGenerateConfig,
	group: TemplateGroup,
): TemplateGroup {
	return {
		...group,
		templatesByRatio: {
			...emptySlotsForPipelineRatios(config),
			...group.templatesByRatio,
		},
	};
}

export function missingRatioSlots(group: TemplateGroup): string[] {
	return Object.entries(group.templatesByRatio ?? {})
		.filter(([ratio, id]) => !!ratio.trim() && !id?.trim())
		.map(([ratio]) => ratio);
}

/** True when the saved canvas has no clips (empty editor / merge-only stub). */
export function templateEditIsBlank(edit: unknown): boolean {
	if (!edit || typeof edit !== "object") return true;
	const timeline = (edit as { timeline?: { tracks?: unknown } }).timeline;
	const tracks = Array.isArray(timeline?.tracks) ? timeline.tracks : [];
	for (const track of tracks) {
		const clips = (track as { clips?: unknown } | null)?.clips;
		if (Array.isArray(clips) && clips.length > 0) return false;
	}
	return true;
}

/**
 * Drop size slots whose saved template is a blank canvas. Unknown ids (not in
 * `editById`) stay assigned so a failed bind lookup cannot wipe a real wrap.
 */
export function clearBlankTemplateSlots(
	templatesByRatio: Record<string, string | undefined> | undefined,
	editById: Record<string, unknown>,
): Record<string, string> {
	const next: Record<string, string> = {};
	for (const [ratio, raw] of Object.entries(templatesByRatio ?? {})) {
		const id = (raw ?? "").trim();
		if (!id) {
			next[ratio] = "";
			continue;
		}
		if (Object.hasOwn(editById, id) && templateEditIsBlank(editById[id])) {
			next[ratio] = "";
			continue;
		}
		next[ratio] = id;
	}
	return next;
}

/** Collect {{ MERGE }} tokens from a saved Shotstack edit. */
export function bindKeysFromEdit(edit: unknown): string[] {
	const keys = new Set<string>();
	const walk = (value: unknown) => {
		if (typeof value === "string") {
			for (const key of mergeKeysInString(value)) keys.add(key);
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) walk(item);
			return;
		}
		if (value && typeof value === "object") {
			for (const item of Object.values(value as Record<string, unknown>)) {
				walk(item);
			}
		}
	};
	walk(edit);
	return [...keys];
}

/**
 * Drop inherited slots whose canvas does not bind the wrap key this
 * teachingForm needs (SOURCE vs CLIP_SRC). Leaves unknown ids alone when
 * bind keys were not provided for them.
 */
export function clearWrongEngineSlots(
	templatesByRatio: Record<string, string | undefined> | undefined,
	teachingForm: TeachingForm | undefined,
	boundKeysByTemplateId: Record<string, string[]>,
): Record<string, string> {
	const needed = neededBindKeys(teachingForm);
	const next: Record<string, string> = {};
	for (const [ratio, raw] of Object.entries(templatesByRatio ?? {})) {
		const id = (raw ?? "").trim();
		if (!id) {
			next[ratio] = "";
			continue;
		}
		if (!Object.hasOwn(boundKeysByTemplateId, id)) {
			next[ratio] = id;
			continue;
		}
		const keys = new Set(
			(boundKeysByTemplateId[id] ?? []).map((k) => k.trim().toUpperCase()),
		);
		next[ratio] = needed.some((key) => keys.has(key)) ? id : "";
	}
	return next;
}

/** `Composed name (9:16)` — the suffix composeTemplateComponents writes. */
export function ratioFromComposedTemplateName(name: string): string | null {
	const m = name.trim().match(/\((\d+:\d+)\)\s*$/);
	return m?.[1] ?? null;
}

async function relinkSavedTemplatesForGroup(
	pipelineId: string,
	groupId: string,
	templatesByRatio: Record<string, string | undefined>,
): Promise<Record<string, string>> {
	const next: Record<string, string> = {};
	try {
		const { getServiceSupabase } = await import("@/lib/supabase/service");
		const supabase = getServiceSupabase();
		const { data, error } = await supabase
			.from("shotstack_templates")
			.select("id, name")
			.eq("pipeline_id", pipelineId)
			.eq("template_group_id", groupId);
		if (error) return next;
		for (const row of data ?? []) {
			const ratio = ratioFromComposedTemplateName(String(row.name ?? ""));
			if (!ratio || templatesByRatio[ratio]?.trim()) continue;
			next[ratio] = String(row.id);
		}
	} catch {
		return next;
	}
	return next;
}

async function loadTemplateEditsById(
	ids: string[],
): Promise<Record<string, unknown> | null> {
	const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
	if (unique.length === 0) return {};
	try {
		const { getServiceSupabase } = await import("@/lib/supabase/service");
		const supabase = getServiceSupabase();
		const { data, error } = await supabase
			.from("shotstack_templates")
			.select("id, edit")
			.in("id", unique);
		if (error) {
			console.warn("[pipeline-agent] failed to load wrap templates:", error.message);
			return null;
		}
		const map: Record<string, unknown> = {};
		for (const row of data ?? []) {
			map[String(row.id)] = row.edit ?? {};
		}
		return map;
	} catch (e) {
		console.warn(
			"[pipeline-agent] wrap template lookup skipped:",
			e instanceof Error ? e.message : e,
		);
		return null;
	}
}

export function ratiosForGroup(group: TemplateGroup): string[] {
	const missing = missingRatioSlots(group);
	if (missing.length > 0) return missing;
	const assigned = Object.entries(group.templatesByRatio ?? {})
		.filter(([, id]) => !!id?.trim())
		.map(([ratio]) => ratio);
	if (assigned.length > 0) return assigned;
	return [...DEFAULT_COMPOSE_RATIOS];
}

export function scenesForSlice(opts: {
	title: string;
	text: string;
	teachingForm?: TeachingForm;
	hasFootage?: boolean;
	imageUrls?: string[];
	ctaLine: string;
	narrateSlides?: boolean;
	/** Lines burned on the footage. Empty keeps a plain footage scene. */
	overlayLines?: string[];
}): ComposeScene[] {
	const images = (opts.imageUrls ?? []).filter(Boolean);
	if (
		opts.teachingForm === "clip_wrap" ||
		opts.teachingForm === "talking_avatar"
	) {
		const cta = opts.ctaLine.trim();
		const overlay = (opts.overlayLines ?? [])
			.map((line) => line.trim())
			.filter(Boolean);
		const footage = overlay.length
			? {
					kind: "footage_lower_third",
					values: {
						CLIP_SRC: "",
						TITLE: overlay[0].slice(0, 80),
						...(overlay[1] ? { BODY: overlay[1].slice(0, 80) } : {}),
					},
				}
			: { kind: "footage", values: { CLIP_SRC: "" } };
		return [
			footage,
			{
				kind: "cta",
				values: {
					CTA: cta || "Follow for more",
				},
			},
		];
	}
	const narrate = opts.narrateSlides === true;
	const plannedSlides =
		opts.teachingForm === "slideshow"
			? planAutoSlideshow({
					title: opts.title,
					text: opts.text,
					ctaLine: opts.ctaLine,
					narrate,
					images,
				})
			: undefined;
	const picked = pickScenes({
		textBlocks: [opts.title, opts.text],
		hasFootage: opts.hasFootage === true,
		hasPdf: opts.teachingForm === "slideshow",
		longForm: opts.teachingForm === "slideshow" || (opts.text?.length ?? 0) > 600,
		hasImages: images.length > 0,
		imageCount: images.length,
		wantTitle: true,
		wantOutro: true,
		narrationEnabled: narrate,
	});
	const scenes: ComposeScene[] = picked.scenes.map((scene): ComposeScene => {
		if (scene.kind === "cta") {
			return {
				...scene,
				values: {
					...scene.values,
					TITLE: opts.ctaLine.slice(0, 80) || "Thanks",
					CTA: opts.ctaLine || "Follow for more",
					...(narrate
						? { AI_VOICEOVER: lastNarrationBeat(opts.ctaLine) }
						: {}),
				},
			};
		}
		if (scene.kind === "title" || scene.kind === "footage_title") {
			return {
				...scene,
				values: { ...scene.values, TITLE: opts.title.slice(0, 80) },
			};
		}
		if (scene.kind === "slideshow") {
			return {
				...scene,
				values: {
					...scene.values,
					SOURCE: opts.text,
					...(images.length ? { MEDIA: images } : {}),
				},
				expand: {
					...scene.expand,
					narrationEnabled: narrate,
					includeTitleSlide: false,
					includeOutroSlide: false,
					heuristicOnly: true,
					...(plannedSlides?.length ? { plannedSlides } : {}),
				},
			};
		}
		if (scene.kind === "title_bullets") {
			return {
				...scene,
				values: {
					...scene.values,
					TITLE: opts.title.slice(0, 80),
					BODY: plannedSlides?.[0]?.body ?? opts.text,
					...(images.length ? { MEDIA: images } : {}),
				},
				motion: {
					...scene.motion,
					BODY: {
						recipe: narrate ? "with_speech" : "sequence_lines",
						secondsPerItem: 2,
						stack: "accumulate",
						enter: "slide-left",
					},
					...(images.length === 1
						? { MEDIA: { recipe: "ken_burns" } }
						: images.length > 1
							? { MEDIA: { recipe: "crossfade", secondsPerItem: 3 } }
							: {}),
				},
			};
		}
		return scene;
	});
	return scenes;
}

export function storylineJsonFromChapter(opts: {
	title: string;
	text: string;
	ctaLine: string;
	avatarId?: string;
	voiceId?: string;
}): string {
	const chunks = chunkText(opts.text, 400).slice(0, 5);
	const drafted = (chunks.length ? chunks : [opts.text || opts.title]).map((script) => ({
		motionPrompt: `${opts.title}: ${script.slice(0, 180)}`,
		script: undefined,
	}));
	const criticized = critiqueHops(drafted, {
		source: opts.text || opts.title,
		ctaLine: opts.ctaLine,
	});
	const hops = criticized.value.map((h, i, all) =>
		i === all.length - 1
			? { ...h, motionPrompt: `${opts.ctaLine}: ${h.motionPrompt}`.slice(0, 280) }
			: h,
	);
	if (hops.length > 0 && !hops[hops.length - 1]!.motionPrompt.includes(opts.ctaLine)) {
		hops[hops.length - 1] = {
			...hops[hops.length - 1]!,
			motionPrompt: opts.ctaLine,
		};
	}
	return stringifyAiStorylineDraft({
		layout: "shared_scene",
		avatars: {},
		objects: {},
		targetKey: "CLIP_SRC",
		scenes: hops.map((h, i) => ({
			sortOrder: i,
			motionPrompt: h.motionPrompt,
			durationSec: i === hops.length - 1 ? 4 : 6,
			lines: [{ script: "", startSec: 0 }],
		})),
	});
}

export function storylineRowValues(opts: {
	title: string;
	text: string;
	ctaLine: string;
	avatarId?: string;
	voiceId?: string;
}): Record<string, string> {
	return {
		MODULE_TITLE: opts.title,
		HEADLINE: opts.title,
		CTA: opts.ctaLine,
		[AI_STORYLINE_KEY]: storylineJsonFromChapter(opts),
	};
}

export async function composeGroupIfEmpty(opts: {
	userId: string;
	pipelineId: string;
	group: TemplateGroup;
	config: BulkGenerateConfig;
	title: string;
	text: string;
	teachingForm?: TeachingForm;
	hasFootage?: boolean;
	imageUrls?: string[];
	cta: ResolvedAgentCta;
	narrateSlides?: boolean;
	karaokeCaptions?: boolean;
	/** Burned onto the footage scene: on-screen lines and in-video tags. */
	overlayLines?: string[];
	brandGuide?: BrandGuide;
	projectId?: string;
	/** When set, slideshow scenes are planned on that box's Qwen 9B instead of chunked. */
	llmInstanceId?: string;
	/** Template id → bound merge keys. Loaded from shotstack_templates when omitted. */
	boundKeysByTemplateId?: Record<string, string[]>;
	/** Template id → Shotstack edit. Tests inject this; production loads from DB. */
	editsByTemplateId?: Record<string, unknown>;
}): Promise<TemplateGroup> {
	const slotted = ensurePipelineSizeSlots(opts.config, opts.group);
	const assignedIds = Object.values(slotted.templatesByRatio ?? {})
		.map((id) => id?.trim() ?? "")
		.filter(Boolean);
	const loaded =
		opts.editsByTemplateId ?? (await loadTemplateEditsById(assignedIds));
	const binds: Record<string, string[]> = { ...(opts.boundKeysByTemplateId ?? {}) };
	if (loaded) {
		for (const [id, edit] of Object.entries(loaded)) {
			if (!binds[id]) binds[id] = bindKeysFromEdit(edit);
		}
	}
	let templatesByRatio =
		loaded == null
			? (slotted.templatesByRatio ?? {})
			: clearBlankTemplateSlots(slotted.templatesByRatio, loaded);
	templatesByRatio = clearWrongEngineSlots(
		templatesByRatio,
		opts.teachingForm,
		binds,
	);
	if (
		!opts.editsByTemplateId &&
		opts.pipelineId &&
		missingRatioSlots({ ...slotted, templatesByRatio }).length > 0
	) {
		templatesByRatio = {
			...templatesByRatio,
			...(await relinkSavedTemplatesForGroup(
				opts.pipelineId,
				opts.group.id,
				templatesByRatio,
			)),
		};
	}
	const group = { ...slotted, templatesByRatio };
	const missing = missingRatioSlots(group);
	// Filled size slots stay as-is when the canvas already binds the wrap
	// this teachingForm needs. A CLIP_SRC inherit on a slideshow (or a
	// SOURCE inherit on storyline) is cleared above so compose can author.
	if (missing.length === 0) {
		const filled = groupHasAssignedTemplate(group);
		if (filled && groupBindsNeededKeys(group, opts.teachingForm, binds)) {
			return { ...opts.group, ...group };
		}
		if (filled) return { ...opts.group, ...group };
	}
	const scenes = scenesForSlice({
		title: opts.title,
		text: opts.text,
		teachingForm: opts.teachingForm,
		hasFootage: opts.hasFootage,
		imageUrls: opts.imageUrls,
		ctaLine: opts.cta.line,
		narrateSlides: opts.narrateSlides,
		overlayLines: opts.overlayLines,
	});
	if (opts.llmInstanceId) {
		const { planDeckOnMachine } = await import("./plan-deck-on-machine");
		for (const scene of scenes) {
			if (scene.kind !== "slideshow") continue;
			const images = Array.isArray(scene.values.MEDIA)
				? scene.values.MEDIA.map(String)
				: scene.values.MEDIA
					? [String(scene.values.MEDIA)]
					: [];
			const planned = await planDeckOnMachine({
				instanceId: opts.llmInstanceId,
				userId: opts.userId,
				topic: opts.title,
				source: String(scene.values.SOURCE ?? opts.text),
				images,
				slideCount: scene.expand?.slideCount,
			});
			scene.expand = {
				...scene.expand,
				plannedSlides: planned,
				heuristicOnly: true,
			};
		}
	}
	try {
		const result = await composeTemplateComponents({
			ratios: ratiosForGroup(group),
			name: group.name || opts.title,
			userId: opts.userId,
			projectId: opts.projectId,
			pipelineId: opts.pipelineId,
			groupId: opts.group.id,
			scenes,
			brandGuide: opts.brandGuide,
			narration:
				opts.narrateSlides && opts.teachingForm === "slideshow"
					? { enabled: true, text: opts.text }
					: undefined,
			karaokeCaptions: opts.karaokeCaptions === true,
			narrateSlides: opts.narrateSlides === true,
		});
		return {
			...group,
			templatesByRatio: {
				...group.templatesByRatio,
				...result.templatesByRatio,
			},
			componentScenes: scenes,
			composeError: undefined,
		};
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		console.warn(
			"[pipeline-agent] compose failed; leaving group without template",
			group.id,
			message,
		);
		return { ...group, composeError: message };
	}
}
