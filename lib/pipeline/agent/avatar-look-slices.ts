/**
 * Day-folder avatar look groups. Separate from clip/document slice ids.
 */

import {
	AI_AVATAR_KEY,
	AI_IMAGE_KEY,
	AI_MODE_KEY,
	AI_PROMPT_KEY,
	AI_STORYLINE_KEY,
	AI_VOICE_KEY,
	stringifyAiStorylineDraft,
} from "@/lib/bulk-generate/merge-ai-spec";
import type { BulkGenerateConfig } from "@/lib/bulk-generate/types";
import { pipelineRatioIds, upsertGroup } from "@/lib/bulk-generate/template-groups";
import { bookendPhysique, overshootAppearance } from "@/lib/avatar/appearance";
import type { AvatarMediaRef } from "@/lib/avatar/types";
import { classifyComposePoseRisk, shouldDeferComposeForPose } from "@/lib/ai-content/compose-pose-risk";
import { COMPOSE_SIZE_PRESETS } from "@/lib/image/compose";
import { applyPipelinePlan } from "./apply-plan";
import { applyPhotoTimeOfDay, resolvePhotoTimeOfDay } from "./photo-time-of-day";
import {
	composeLookPrompt,
	emptyPlatePrompt,
	scrubPoseWords,
	type LookIdea,
} from "./look-ideas";
import type { SourceSlice } from "./source-slices";
import type { PipelineAgentSettings, PipelinePlan } from "./types";

export const LOOK_ANCHOR_KEY = "LOOK_ANCHOR";

export type LookComposeJob = {
	groupId: string;
	prompt: string;
	imageUrl: string;
	/** Extra compose inputs after the avatar. Picture 1 stays imageUrl. */
	extraImages?: string[];
	targetKey: "CLIP_SRC";
	ratioId: string;
	width: number;
	height: number;
	platePrompt: string;
	/** Set when a people-free library photo is the canvas. Otherwise platePrompt is text-to-image. */
	backgroundUrl?: string;
	reel: boolean;
	replacesAnchor: boolean;
	afterLooks: LookIdea[];
	/** Written back onto the look calendar when the job finishes. */
	calendarStep?: Record<string, unknown>;
};

export function lookFolderName(now: Date, timeZone: string): string {
	let parts: Intl.DateTimeFormatPart[];
	try {
		parts = new Intl.DateTimeFormat("en-US", {
			timeZone,
			month: "long",
			day: "numeric",
			year: "numeric",
		}).formatToParts(now);
	} catch {
		parts = new Intl.DateTimeFormat("en-US", {
			month: "long",
			day: "numeric",
			year: "numeric",
			timeZone: "UTC",
		}).formatToParts(now);
	}
	const month = parts.find((part) => part.type === "month")?.value ?? "Month";
	const day = parts.find((part) => part.type === "day")?.value ?? "1";
	const year = parts.find((part) => part.type === "year")?.value ?? "2026";
	return `${month} - ${day} - ${year}`;
}

/** Sizes chosen on the pipeline: assigned group slots plus reframe targets. */
export function lookPipelineRatios(config: BulkGenerateConfig | null | undefined): string[] {
	const next = config ?? { groups: [] };
	const ids = new Set(pipelineRatioIds(next));
	for (const ratio of next.reframe?.targetRatios ?? []) {
		if (typeof ratio === "string" && ratio.trim()) ids.add(ratio.trim());
	}
	const list = [...ids];
	return list.length > 0 ? list : ["9:16"];
}

function nextLookIndex(
	existing: Set<string>,
	avatarKey: string,
	day: string,
	kind: "still" | "reel",
): number {
	const re = new RegExp(`^slice_look_${avatarKey}_${day}_${kind}_(\\d+)$`);
	let max = -1;
	for (const id of existing) {
		const match = id.match(re);
		if (!match) continue;
		max = Math.max(max, Number(match[1]));
	}
	return max + 1;
}

export function lookDayKey(now: Date, timeZone: string): string {
	try {
		return new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).format(now);
	} catch {
		return now.toISOString().slice(0, 10);
	}
}

const PLANNED_ACTION_WORDS = ["standing", "walking", "sitting", "lying"] as const;

/** Actions named in the brief. */
export function plannedLookActions(brief: string, refs: AvatarMediaRef[]): string[] {
	const text = brief.toLowerCase();
	const named: string[] = [];
	for (const ref of refs) {
		const action = ref.action?.trim();
		if (!action) continue;
		const key = action.toLowerCase();
		if (text.includes(key) && !named.includes(key)) named.push(key);
	}
	for (const word of PLANNED_ACTION_WORDS) {
		if (new RegExp(`\\b${word}\\b`, "i").test(brief) && !named.includes(word)) named.push(word);
	}
	return named;
}

/** Any real avatar photo. Tags do not gate it. `random` is for tests. */
export function pickLookStill(
	refs: AvatarMediaRef[],
	random: () => number = Math.random,
): AvatarMediaRef | null {
	const pool = refs.filter((ref) => ref.url.startsWith("http") && !ref.duplicateOf);
	if (pool.length === 0) return null;
	const index = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)));
	return pool[index] ?? null;
}

function sizeForRatio(ratioId: string): { width: number; height: number } {
	const preset = COMPOSE_SIZE_PRESETS.find((item) => item.id === ratioId);
	return preset ? { width: preset.width, height: preset.height } : { width: 768, height: 1344 };
}

export function lookAnchorFromConfig(
	config: BulkGenerateConfig | null | undefined,
	avatarId: string,
	day: string,
): { url: string | null; inFlight: boolean } {
	const avatarKey = avatarId.replace(/[^a-z0-9]/gi, "").slice(0, 8);
	const prefix = `slice_look_${avatarKey}_${day}_`;
	const groups = (config?.groups ?? []).filter((group) => group.id.startsWith(prefix));
	if (groups.length === 0) return { url: null, inFlight: false };
	for (let index = groups.length - 1; index >= 0; index--) {
		const row = groups[index]?.mergeData?.rows?.[0];
		const url = row?.values?.[LOOK_ANCHOR_KEY]?.trim() ?? "";
		if (url.startsWith("http")) return { url, inFlight: false };
	}
	return { url: null, inFlight: true };
}

/** LLM JSON array of outfit lines. Empty when the box did not return one. */
export function parseOutfitLines(text: string, count: number): string[] {
	const match = text.match(/\[[\s\S]*\]/);
	if (!match) return [];
	try {
		const parsed = JSON.parse(match[0]) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter((line): line is string => typeof line === "string" && line.trim().length > 0)
			.map((line) => line.trim())
			.slice(0, Math.max(0, count));
	} catch {
		return [];
	}
}

export type LookVisionStep = "mint" | "tags-then-compose" | "tags-then-appearance" | "appearance-then-compose";

/** Photos without a pose tag go through vision before Qwen. Missing physique does too. */
export function lookVisionGate(refs: AvatarMediaRef[], appearance: string): LookVisionStep {
	const photos = refs.filter((ref) => ref.url.startsWith("http") && !ref.duplicateOf);
	const missingPose = photos.some((ref) => !ref.action?.trim() && !ref.inspectedAt);
	const missingBody = !appearance.trim();
	if (photos.length === 0) return "mint";
	if (missingPose && missingBody) return "tags-then-appearance";
	if (missingPose) return "tags-then-compose";
	if (missingBody) return "appearance-then-compose";
	return "mint";
}

export function mintAvatarLookConfig(opts: {
	config: BulkGenerateConfig;
	agent: PipelineAgentSettings;
	avatarId: string;
	refs: AvatarMediaRef[];
	interests: string;
	bio: string;
	voiceId: string;
	appearance?: string;
	outfitLines?: string[];
	lookIdeas?: LookIdea[];
	personUrl?: string;
	/** A compose for this avatar is already running. Do not mint another body. */
	deferForAnchor?: boolean;
	now: Date;
}): { config: BulkGenerateConfig; jobs: LookComposeJob[] } {
	const looks = opts.agent.avatarLooks;
	if (!looks?.enabled || !opts.avatarId || opts.deferForAnchor) {
		return { config: opts.config, jobs: [] };
	}
	const images = Math.max(0, looks.imagesPerRun);
	const videos = Math.max(0, looks.videosPerRun);
	if (images + videos === 0) return { config: opts.config, jobs: [] };

	const day = lookDayKey(opts.now, opts.agent.timezone || "UTC");
	const avatarKey = opts.avatarId.replace(/[^a-z0-9]/gi, "").slice(0, 8);
	const existing = new Set((opts.config.groups ?? []).map((g) => g.id));
	const varyClothes = looks.varyClothes === true;
	const savedIdeas = opts.lookIdeas?.filter((idea) => idea.activity.trim() || idea.location.trim()) ?? [];
	const outfitLines = (opts.outfitLines ?? []).map((line) => line.trim()).filter(Boolean);
	if (savedIdeas.length === 0 && outfitLines.length === 0) {
		return { config: opts.config, jobs: [] };
	}
	const ideas: LookIdea[] =
		savedIdeas.length > 0
			? savedIdeas.slice(0, images + videos)
			: outfitLines.slice(0, images + videos).map((activity) => ({
					activity,
					location: "",
					keepClothes: !varyClothes,
				}));
	const talking = looks.videoMode === "talking" && Boolean(opts.voiceId.trim());
	const script = (looks.talkingPoints || opts.bio || opts.interests).trim();
	const physique = overshootAppearance(opts.appearance);
	const light = resolvePhotoTimeOfDay(
		opts.agent.photoTimeOfDay,
		opts.now,
		opts.agent.timezone || "UTC",
	);
	const folder = lookFolderName(opts.now, opts.agent.timezone || "UTC");
	const ratios = lookPipelineRatios(opts.config);
	let stillN = nextLookIndex(existing, avatarKey, day, "still");
	let reelN = nextLookIndex(existing, avatarKey, day, "reel");
	const rows: PipelinePlan["rows"] = [];
	const slices: SourceSlice[] = [];
	const jobs: LookComposeJob[] = [];
	const held: LookIdea[] = [];
	let holding = false;

	const push = (kind: "still" | "reel", index: number, mode: "compose" | "i2v") => {
		const idea = ideas[index] ?? ideas[0];
		if (!idea) return;
		if (holding) {
			held.push(idea);
			return;
		}
		const n = kind === "still" ? stillN++ : reelN++;
		const groupId = `slice_look_${avatarKey}_${day}_${kind}_${n}`;
		if (existing.has(groupId)) return;
		const activity = scrubPoseWords(idea.activity) || idea.activity;
		const still = pickLookStill(opts.refs);
		if (!still) return;
		const personUrl = still.url;
		const scene = applyPhotoTimeOfDay(
			composeLookPrompt({ ...idea, keepClothes: varyClothes ? idea.keepClothes : true }),
			light,
		);
		const prompt = bookendPhysique(scene, physique);
		if (shouldDeferComposeForPose(classifyComposePoseRisk(prompt))) return;
		const replacesAnchor = varyClothes && idea.keepClothes === false;
		const values: Record<string, string> = {
			MODULE_TITLE: kind === "still" ? `Look · still ${n + 1}` : `Look · reel ${n + 1}`,
			HEADLINE: activity,
			[AI_MODE_KEY]: mode,
			[AI_PROMPT_KEY]: prompt,
			[AI_IMAGE_KEY]: personUrl,
			[AI_AVATAR_KEY]: opts.avatarId,
			[LOOK_ANCHOR_KEY]: personUrl,
		};
		if (mode === "i2v" && talking && script) {
			values[AI_VOICE_KEY] = opts.voiceId;
			values[AI_STORYLINE_KEY] = stringifyAiStorylineDraft({
				layout: "shared_scene",
				avatars: { [opts.avatarId]: personUrl },
				objects: {},
				targetKey: "CLIP_SRC",
				scenes: [
					{
						sortOrder: 0,
						motionPrompt: scene,
						durationSec: 5,
						startFrameUrl: personUrl,
						lines: [
							{
								script,
								startSec: 0,
								avatarId: opts.avatarId,
								voiceId: opts.voiceId,
							},
						],
					},
				],
			});
		}
		rows.push({ groupId, groupName: values.MODULE_TITLE, values });
		slices.push({
			id: groupId,
			groupId,
			groupName: values.MODULE_TITLE,
			kind: "photos",
			title: values.MODULE_TITLE,
			text: prompt,
			teachingForm: mode === "i2v" ? "talking_avatar" : "slideshow",
			sourceFolderName: folder,
		});
		for (const ratioId of ratios) {
			const size = sizeForRatio(ratioId);
			jobs.push({
				groupId,
				prompt,
				imageUrl: personUrl,
				targetKey: "CLIP_SRC",
				ratioId,
				width: size.width,
				height: size.height,
				platePrompt: applyPhotoTimeOfDay(emptyPlatePrompt(idea), light),
				reel: kind === "reel",
				replacesAnchor,
				afterLooks: [],
			});
		}
		if (replacesAnchor) holding = true;
	};

	for (let i = 0; i < images; i++) push("still", i, "compose");
	for (let i = 0; i < videos; i++) push("reel", images + i, "i2v");
	if (holding && jobs.length > 0) {
		jobs[jobs.length - 1] = { ...jobs[jobs.length - 1], afterLooks: held };
	}
	if (rows.length === 0) return { config: opts.config, jobs: [] };

	const plan: PipelinePlan = { groups: [], rows, jobs: [] };
	let config = applyPipelinePlan(opts.config, plan, { perModuleGroups: true, slices });
	for (const row of rows) {
		const group = (config.groups ?? []).find((item) => item.id === row.groupId);
		if (!group || group.kind === "folder") continue;
		const templatesByRatio: Record<string, string> = {};
		for (const ratio of ratios) templatesByRatio[ratio] = "";
		config = upsertGroup(config, { ...group, templatesByRatio }, false);
	}
	return { config, jobs };
}
