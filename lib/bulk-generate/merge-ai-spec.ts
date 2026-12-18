/**
 * merge-ai-spec.ts — one recipe per Merge Data row for AI stills / storylines.
 *
 * Two input styles compile to the same spec: flat `AI_*` columns, or one
 * `AI_STORYLINE` JSON cell (wins when it parses). Generate waits for every hop
 * (or the still) before that row's template render starts.
 */

import {
	emptyLine,
	primaryScript,
	spillScriptAcrossScenes,
	spokenLines,
	type SceneLine,
} from "@/lib/ai-content/storyboard";
import { COMPOSE_MAX_IMAGES } from "@/lib/image/compose";
import {
	clampClipDuration,
	clipDurationForLine,
} from "@/lib/speech/placement";
import {
	parseSelectedMap,
	parseStorylineLayout,
	type StorylineLayout,
	type StorylineSceneDraft,
} from "@/lib/storyline/draft";
import { normalizeMergeKey } from "./merge-keys";
import type { MergeRow } from "./merge-data";

const CLIP_SRC_MERGE_KEY = "CLIP_SRC";

export const AI_MODE_KEY = "AI_MODE";
export const AI_PROMPT_KEY = "AI_PROMPT";
export const AI_IMAGE_KEY = "AI_IMAGE";
export const AI_IMAGE_KEYS = ["AI_IMAGE", "AI_IMAGE_1", "AI_IMAGE_2", "AI_IMAGE_3"] as const;
export const AI_VOICEOVER_KEY = "AI_VOICEOVER";
export const AI_AVATAR_KEY = "AI_AVATAR";
export const AI_VOICE_KEY = "AI_VOICE";
export const AI_TARGET_KEY = "AI_TARGET";
export const AI_STORYLINE_KEY = "AI_STORYLINE";

export const MERGE_AI_FLAT_COLUMNS = [
	AI_MODE_KEY,
	AI_PROMPT_KEY,
	...AI_IMAGE_KEYS,
	AI_VOICEOVER_KEY,
	AI_AVATAR_KEY,
	AI_VOICE_KEY,
	AI_TARGET_KEY,
	AI_STORYLINE_KEY,
] as const;

export type MergeAiMode = "compose" | "t2i" | "t2v" | "i2v";

export type MergeAiHop = {
	url: string;
	durationSec: number;
	status?: string | null;
};

export type MergeRowAiContent = {
	specHash: string;
	storylineId?: string;
	generationId?: string;
	stillUrl?: string;
	hops?: MergeAiHop[];
	status?: "pending" | "running" | "ready" | "error";
	error?: string;
	hopIndex?: number;
	hopCount?: number;
};

export type MergeAiStillSpec = {
	kind: "still";
	mode: "compose" | "t2i";
	prompt: string;
	images: string[];
	targetKey: string;
};

export type MergeAiStorylineSpec = {
	kind: "storyline";
	layout: StorylineLayout;
	avatars: Record<string, string>;
	objects: Record<string, string>;
	scenes: StorylineSceneDraft[];
	targetKey: string;
};

export type MergeAiInvalidSpec = {
	kind: "invalid";
	error: string;
};

export type MergeAiSpec = MergeAiStillSpec | MergeAiStorylineSpec | MergeAiInvalidSpec;

/** Library row used to turn an avatar id into a starting still. */
export type AvatarStillLibraryEntry = {
	id: string;
	sourceImages?: Array<{ url?: string | null; kind?: string | null }>;
	clips?: Array<{ url?: string | null; kind?: string | null }>;
};

export function isAiStorylineKey(key: string): boolean {
	return normalizeMergeKey(key) === AI_STORYLINE_KEY;
}

export function isAiAvatarKey(key: string): boolean {
	return normalizeMergeKey(key) === AI_AVATAR_KEY;
}

export function isAiImageKey(key: string): boolean {
	const k = normalizeMergeKey(key);
	return AI_IMAGE_KEYS.includes(k as (typeof AI_IMAGE_KEYS)[number]);
}

export function isAiCompanionKey(key: string): boolean {
	const k = normalizeMergeKey(key);
	return (MERGE_AI_FLAT_COLUMNS as readonly string[]).includes(k);
}

export function isHttpMediaUrl(value: string | null | undefined): boolean {
	return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}

function cell(row: MergeRow, key: string): string {
	const want = normalizeMergeKey(key);
	const raw = row.values[want];
	return typeof raw === "string" ? raw.trim() : "";
}

function parseMode(raw: string): MergeAiMode | null {
	const v = raw.trim().toLowerCase();
	if (v === "compose" || v === "t2i" || v === "t2v" || v === "i2v") return v;
	return null;
}

function looksLikeImageKey(key: string): boolean {
	return /(^|_)(IMAGE|IMG|PHOTO|STILL|HERO|LOGO|POSTER)(_|$)/.test(key);
}

function collectFlatImages(row: MergeRow): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const key of AI_IMAGE_KEYS) {
		const url = cell(row, key);
		if (!isHttpMediaUrl(url) || seen.has(url)) continue;
		seen.add(url);
		out.push(url);
		if (out.length >= COMPOSE_MAX_IMAGES) break;
	}
	return out;
}

function parseLinesFromScene(raw: Record<string, unknown>): SceneLine[] {
	const script = typeof raw.script === "string" ? raw.script : "";
	if (Array.isArray(raw.lines)) {
		const lines: SceneLine[] = [];
		for (const item of raw.lines) {
			if (!item || typeof item !== "object") continue;
			const o = item as Record<string, unknown>;
			const start = Number(o.startSec);
			const line: SceneLine = {
				script: typeof o.script === "string" ? o.script : "",
				startSec: Number.isFinite(start) ? start : 0,
			};
			if (typeof o.avatarId === "string") line.avatarId = o.avatarId;
			if (typeof o.voiceId === "string") line.voiceId = o.voiceId;
			lines.push(line);
		}
		if (lines.length) return lines;
	}
	if (script.trim()) {
		const line: SceneLine = { script, startSec: 0 };
		if (typeof raw.avatarId === "string") line.avatarId = raw.avatarId;
		if (typeof raw.voiceId === "string") line.voiceId = raw.voiceId;
		return [line];
	}
	return [emptyLine()];
}

function parseSceneDraft(
	raw: unknown,
	index: number,
	opts?: { allowEmpty?: boolean },
): StorylineSceneDraft | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const o = raw as Record<string, unknown>;
	const motionPrompt = typeof o.motionPrompt === "string" ? o.motionPrompt : "";
	const lines = parseLinesFromScene(o);
	const spoken = primaryScript(lines);
	if (!opts?.allowEmpty && !motionPrompt.trim() && !spoken) return null;
	const start =
		typeof o.startFrameUrl === "string"
			? o.startFrameUrl
			: typeof o.startImageUrl === "string"
				? o.startImageUrl
				: null;
	const end = typeof o.endFrameUrl === "string" ? o.endFrameUrl : null;
	return {
		id: typeof o.id === "string" && o.id ? o.id : undefined,
		sortOrder: typeof o.sortOrder === "number" ? o.sortOrder : index,
		motionPrompt,
		durationSec: clampClipDuration(
			typeof o.durationSec === "number" ? o.durationSec : undefined,
		),
		lines: lines.length ? lines : [emptyLine()],
		startFrameUrl: start,
		endFrameUrl: end,
	};
}

export type MergeAiStorylineDraft = {
	layout: StorylineLayout;
	avatars: Record<string, string>;
	objects: Record<string, string>;
	targetKey: string;
	scenes: StorylineSceneDraft[];
};

function envelopeFromJson(raw: string): Record<string, unknown> | null {
	const text = raw.trim();
	if (!text) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	if (Array.isArray(parsed)) return { scenes: parsed };
	if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
	return null;
}

/** Editor parse: keeps empty draft scenes and does not overflow-split. */
export function parseAiStorylineDraft(raw: string): MergeAiStorylineDraft | null {
	const envelope = envelopeFromJson(raw);
	if (!envelope) return null;
	const sceneRows = Array.isArray(envelope.scenes)
		? envelope.scenes
		: envelope.motionPrompt || envelope.script
			? [envelope]
			: [];
	const scenes = sceneRows
		.map((row, i) => parseSceneDraft(row, i, { allowEmpty: true }))
		.filter((s): s is StorylineSceneDraft => s !== null);
	const targetRaw =
		typeof envelope.targetKey === "string" ? envelope.targetKey : "";
	return {
		layout: parseStorylineLayout(envelope.layout),
		avatars: parseSelectedMap(envelope.avatars ?? envelope.selectedAvatars),
		objects: parseSelectedMap(envelope.objects ?? envelope.selectedObjects),
		scenes: scenes.length
			? scenes.map((s, i) => ({ ...s, sortOrder: i }))
			: [emptyEditorScene(0)],
		targetKey: normalizeMergeKey(targetRaw) || CLIP_SRC_MERGE_KEY,
	};
}

export function emptyEditorScene(sortOrder = 0): StorylineSceneDraft {
	return {
		sortOrder,
		motionPrompt: "",
		durationSec: 5,
		lines: [emptyLine()],
	};
}

export function emptyAiStorylineDraft(): MergeAiStorylineDraft {
	return {
		layout: "shared_scene",
		avatars: {},
		objects: {},
		targetKey: CLIP_SRC_MERGE_KEY,
		scenes: [emptyEditorScene(0)],
	};
}

export function stringifyAiStorylineDraft(draft: MergeAiStorylineDraft): string {
	return JSON.stringify(
		{
			layout: draft.layout,
			...(Object.keys(draft.avatars).length ? { avatars: draft.avatars } : {}),
			...(Object.keys(draft.objects).length ? { objects: draft.objects } : {}),
			targetKey: draft.targetKey || CLIP_SRC_MERGE_KEY,
			scenes: draft.scenes.map((s, i) => ({
				motionPrompt: s.motionPrompt,
				durationSec: s.durationSec,
				startFrameUrl: s.startFrameUrl || undefined,
				endFrameUrl: s.endFrameUrl || undefined,
				script: spokenLines(s.lines)[0]?.script || undefined,
				voiceId: s.lines[0]?.voiceId || undefined,
				avatarId: s.lines[0]?.avatarId || undefined,
				sortOrder: i,
			})),
		},
		null,
		2,
	);
}

function overflowScenes(scenes: StorylineSceneDraft[]): StorylineSceneDraft[] {
	let next = scenes.map((s, i) => ({ ...s, sortOrder: i }));
	for (let i = 0; i < next.length; i++) {
		next = spillScriptAcrossScenes(next, i, {
			newScene: (sortOrder, avatarId) => ({
				sortOrder,
				motionPrompt: "",
				durationSec: 5,
				lines: [emptyLine(0, avatarId)],
			}),
		});
	}
	return next.map((s, i) => ({
		...s,
		sortOrder: i,
		durationSec: clipDurationForLine(primaryScript(s.lines), s.durationSec),
	}));
}

function parseStorylineJson(raw: string): Omit<MergeAiStorylineSpec, "kind"> | null {
	const envelope = envelopeFromJson(raw);
	if (!envelope) return null;
	const sceneRows = Array.isArray(envelope.scenes)
		? envelope.scenes
		: envelope.motionPrompt || envelope.script
			? [envelope]
			: [];
	const scenes = sceneRows
		.map((row, i) => parseSceneDraft(row, i))
		.filter((s): s is StorylineSceneDraft => s !== null);
	if (scenes.length === 0) return null;

	const targetRaw =
		typeof envelope.targetKey === "string" ? envelope.targetKey : "";
	return {
		layout: parseStorylineLayout(envelope.layout),
		avatars: parseSelectedMap(envelope.avatars ?? envelope.selectedAvatars),
		objects: parseSelectedMap(envelope.objects ?? envelope.selectedObjects),
		scenes: overflowScenes(scenes),
		targetKey: normalizeMergeKey(targetRaw) || CLIP_SRC_MERGE_KEY,
	};
}

function avatarMapFromFlat(row: MergeRow): Record<string, string> {
	const raw = cell(row, AI_AVATAR_KEY);
	if (!raw) return {};
	if (isHttpMediaUrl(raw)) return { avatar: raw };
	return { [raw]: "" };
}

function compileFlatSpec(row: MergeRow): MergeAiSpec | null {
	const prompt = cell(row, AI_PROMPT_KEY);
	const voiceover = cell(row, AI_VOICEOVER_KEY);
	const images = collectFlatImages(row);
	const mode = parseMode(cell(row, AI_MODE_KEY));
	const targetHint = normalizeMergeKey(cell(row, AI_TARGET_KEY));
	const imageTarget = targetHint ? looksLikeImageKey(targetHint) : false;

	const stillMode: "compose" | "t2i" | null =
		mode === "compose" || mode === "t2i"
			? mode
			: !mode && imageTarget && images.length >= 1
				? "compose"
				: !mode && imageTarget && images.length === 0 && prompt
					? "t2i"
					: !mode && images.length >= 2 && !voiceover && !targetHint
						? "compose"
						: null;

	if (stillMode) {
		if (!prompt) return null;
		if (stillMode === "compose" && images.length < 1) return null;
		return {
			kind: "still",
			mode: stillMode,
			prompt,
			images,
			targetKey: targetHint || "HERO_IMAGE",
		};
	}

	if (!prompt && !voiceover) return null;
	const start = images[0] ?? "";
	const inferred: MergeAiMode = mode ?? (start ? "i2v" : "t2v");
	if (inferred === "compose" || inferred === "t2i") return null;

	const avatarId = cell(row, AI_AVATAR_KEY);
	const voiceId = cell(row, AI_VOICE_KEY);
	const lines: SceneLine[] = voiceover
		? [
				{
					script: voiceover,
					startSec: 0,
					...(isHttpMediaUrl(avatarId) || !avatarId ? {} : { avatarId }),
					...(voiceId ? { voiceId } : {}),
				},
			]
		: [emptyLine()];

	const scene: StorylineSceneDraft = {
		sortOrder: 0,
		motionPrompt: prompt,
		durationSec: clipDurationForLine(voiceover, 5),
		lines,
		startFrameUrl: start || null,
	};

	return {
		kind: "storyline",
		layout: "shared_scene",
		avatars: avatarMapFromFlat(row),
		objects: {},
		scenes: overflowScenes([scene]),
		targetKey: targetHint || CLIP_SRC_MERGE_KEY,
	};
}

/** Syntax error in `AI_STORYLINE`. Empty / valid JSON (even unused) is fine. */
export function aiStorylineJsonError(raw: string): string | null {
	const text = raw.trim();
	if (!text) return null;
	try {
		JSON.parse(text);
		return null;
	} catch {
		return "AI_STORYLINE is not valid JSON";
	}
}

/** Flat columns or `AI_STORYLINE` JSON. JSON wins when it parses. */
export function resolveMergeAiSpec(row: MergeRow | null | undefined): MergeAiSpec | null {
	if (!row) return null;
	const raw = cell(row, AI_STORYLINE_KEY);
	const jsonError = aiStorylineJsonError(raw);
	if (jsonError) return { kind: "invalid", error: jsonError };
	const json = parseStorylineJson(raw);
	if (json) return { kind: "storyline", ...json };
	return compileFlatSpec(row);
}

export function stillUrlForAvatarId(
	avatarId: string,
	library: AvatarStillLibraryEntry[],
): string | null {
	const id = avatarId.trim();
	if (!id || isHttpMediaUrl(id)) return isHttpMediaUrl(id) ? id.trim() : null;
	const avatar = library.find((a) => a.id === id);
	if (!avatar) return null;
	for (const img of avatar.sourceImages ?? []) {
		if (!isHttpMediaUrl(img.url)) continue;
		if (img.kind === "model" || /\.(glb|gltf|vrm)(\?|$)/i.test(img.url!.trim())) continue;
		return img.url!.trim();
	}
	for (const clip of avatar.clips ?? []) {
		if (!isHttpMediaUrl(clip.url)) continue;
		if (clip.kind === "video") continue;
		return clip.url!.trim();
	}
	return null;
}

function collectAvatarIds(spec: MergeAiStorylineSpec): string[] {
	const ids = new Set<string>();
	for (const [id, url] of Object.entries(spec.avatars)) {
		if (!id) continue;
		if (id === "avatar" && isHttpMediaUrl(url)) continue;
		if (!isHttpMediaUrl(id)) ids.add(id);
	}
	for (const scene of spec.scenes) {
		for (const line of scene.lines) {
			const id = line.avatarId?.trim();
			if (id && !isHttpMediaUrl(id)) ids.add(id);
		}
	}
	return [...ids];
}

function firstAvatarStillUrl(avatars: Record<string, string>): string | null {
	for (const url of Object.values(avatars)) {
		if (isHttpMediaUrl(url)) return url.trim();
	}
	return null;
}

/**
 * Fill empty `avatars[id]` entries from the library and, when hop 1 has no
 * start still, use that URL so I2V is not a bare id.
 */
export function applyMergeAiLibraryStills(
	spec: MergeAiStorylineSpec,
	library: AvatarStillLibraryEntry[],
): MergeAiStorylineSpec {
	const avatars = { ...spec.avatars };
	for (const id of collectAvatarIds(spec)) {
		if (isHttpMediaUrl(avatars[id])) continue;
		const url = stillUrlForAvatarId(id, library);
		if (url) avatars[id] = url;
	}
	const firstStill = firstAvatarStillUrl(avatars);
	const scenes = spec.scenes.map((s, i) => {
		if (i !== 0 || isHttpMediaUrl(s.startFrameUrl)) return s;
		return firstStill ? { ...s, startFrameUrl: firstStill } : s;
	});
	return { ...spec, avatars, scenes };
}

export function mergeAiMissingAvatarStill(spec: MergeAiStorylineSpec): string | null {
	for (const id of collectAvatarIds(spec)) {
		if (!isHttpMediaUrl(spec.avatars[id])) {
			return `Avatar "${id}" has no still. Use a library avatar with a source image, or paste a still URL in AI_AVATAR / AI_IMAGE.`;
		}
	}
	return null;
}

function specPayload(spec: MergeAiSpec): unknown {
	if (spec.kind === "invalid") {
		return { kind: spec.kind, error: spec.error };
	}
	if (spec.kind === "still") {
		return {
			kind: spec.kind,
			mode: spec.mode,
			prompt: spec.prompt,
			images: spec.images,
			targetKey: spec.targetKey,
		};
	}
	return {
		kind: spec.kind,
		layout: spec.layout,
		avatars: spec.avatars,
		objects: spec.objects,
		targetKey: spec.targetKey,
		scenes: spec.scenes.map((s) => ({
			motionPrompt: s.motionPrompt,
			durationSec: s.durationSec,
			startFrameUrl: s.startFrameUrl ?? null,
			endFrameUrl: s.endFrameUrl ?? null,
			lines: s.lines.map((l) => ({
				script: l.script,
				startSec: l.startSec,
				avatarId: l.avatarId ?? "",
				voiceId: l.voiceId ?? "",
			})),
		})),
	};
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const obj = value as Record<string, unknown>;
	return `{${Object.keys(obj)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
		.join(",")}}`;
}

export function hashMergeAiSpec(spec: MergeAiSpec): string {
	const json = stableStringify(specPayload(spec));
	let h = 5381;
	for (let i = 0; i < json.length; i++) {
		h = (Math.imul(h, 33) ^ json.charCodeAt(i)) >>> 0;
	}
	return h.toString(16);
}

export function normalizeMergeRowAiContent(raw: unknown): MergeRowAiContent | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const specHash = typeof r.specHash === "string" ? r.specHash.trim() : "";
	if (!specHash) return undefined;
	const hops: MergeAiHop[] = [];
	if (Array.isArray(r.hops)) {
		for (const item of r.hops) {
			if (!item || typeof item !== "object") continue;
			const o = item as Record<string, unknown>;
			const url = typeof o.url === "string" ? o.url.trim() : "";
			const durationSec = Number(o.durationSec);
			if (!isHttpMediaUrl(url)) continue;
			hops.push({
				url,
				durationSec:
					Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 5,
				status: typeof o.status === "string" ? o.status : undefined,
			});
		}
	}
	const status =
		r.status === "pending" ||
		r.status === "running" ||
		r.status === "ready" ||
		r.status === "error"
			? r.status
			: undefined;
	const stillUrl = typeof r.stillUrl === "string" && isHttpMediaUrl(r.stillUrl)
		? r.stillUrl.trim()
		: undefined;
	return {
		specHash,
		...(typeof r.storylineId === "string" && r.storylineId
			? { storylineId: r.storylineId }
			: {}),
		...(typeof r.generationId === "string" && r.generationId
			? { generationId: r.generationId }
			: {}),
		...(stillUrl ? { stillUrl } : {}),
		...(hops.length ? { hops } : {}),
		...(status ? { status } : {}),
		...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
		...(typeof r.hopIndex === "number" ? { hopIndex: r.hopIndex } : {}),
		...(typeof r.hopCount === "number" ? { hopCount: r.hopCount } : {}),
	};
}

/** Why this row must not place clips or render yet. Null = gate open. */
export function mergeAiPlaceBlockedReason(
	hops: MergeAiHop[] | undefined,
	expectedCount: number,
): string | null {
	const list = hops ?? [];
	if (list.some((h) => h.status === "running")) {
		return "Wait for every hop to finish before generating this row";
	}
	if (list.some((h) => h.status === "failed")) {
		return "A hop failed; this row's video was skipped";
	}
	const ready = list.filter((h) => isHttpMediaUrl(h.url) && h.status !== "failed");
	if (expectedCount > 0 && ready.length < expectedCount) {
		return "Wait for every hop to finish before generating this row";
	}
	if (ready.length === 0) {
		return "No finished clips to place";
	}
	return null;
}

export function isMergeAiReady(
	ai: MergeRowAiContent | undefined,
	spec: MergeAiSpec,
): boolean {
	if (!ai || ai.specHash !== hashMergeAiSpec(spec)) return false;
	if (ai.status === "error" || ai.status === "running" || ai.status === "pending") {
		return false;
	}
	if (spec.kind === "invalid") return false;
	if (spec.kind === "still") return isHttpMediaUrl(ai.stillUrl);
	return mergeAiPlaceBlockedReason(ai.hops, spec.scenes.length) === null;
}

/** Values generate / preview should substitute, including a finished still or first hop. */
export function mergeRowRenderValues(row: MergeRow | null | undefined): Record<string, string> {
	const values: Record<string, string> = {};
	for (const [k, v] of Object.entries(row?.values ?? {})) {
		const key = normalizeMergeKey(k);
		const value = typeof v === "string" ? v.trim() : "";
		if (key && value) values[key] = value;
	}
	if (!row) return values;
	const spec = resolveMergeAiSpec(row);
	if (!spec) return values;
	const ai = row.aiContent;
	if (spec.kind === "still" && isHttpMediaUrl(ai?.stillUrl)) {
		values[spec.targetKey] = ai!.stillUrl!;
	}
	if (spec.kind === "storyline" && isHttpMediaUrl(ai?.hops?.[0]?.url)) {
		values[spec.targetKey] = ai!.hops![0].url;
	}
	return values;
}

export function mergeAiStatusLabel(ai: MergeRowAiContent | undefined): string | null {
	if (!ai) return null;
	if (ai.status === "error") return ai.error || "AI failed";
	if (ai.status === "running") {
		if (ai.hopCount && ai.hopIndex) return `AI hop ${ai.hopIndex}/${ai.hopCount}`;
		return "Generating AI…";
	}
	if (ai.status === "ready") {
		if (ai.hops?.length) return `${ai.hops.length} hop${ai.hops.length === 1 ? "" : "s"} ready`;
		if (ai.stillUrl) return "Still ready";
		return "AI ready";
	}
	if (ai.status === "pending") return "AI pending";
	return null;
}

export function stringifyAiStoryline(spec: MergeAiStorylineSpec): string {
	return JSON.stringify(
		{
			layout: spec.layout,
			avatars: spec.avatars,
			objects: spec.objects,
			targetKey: spec.targetKey,
			scenes: spec.scenes.map((s) => ({
				motionPrompt: s.motionPrompt,
				durationSec: s.durationSec,
				startFrameUrl: s.startFrameUrl ?? undefined,
				endFrameUrl: s.endFrameUrl ?? undefined,
				script: spokenLines(s.lines)[0]?.script || undefined,
				voiceId: s.lines[0]?.voiceId || undefined,
				avatarId: s.lines[0]?.avatarId || undefined,
			})),
		},
		null,
		2,
	);
}

export function emptyAiStorylineJson(): string {
	return stringifyAiStorylineDraft(emptyAiStorylineDraft());
}
