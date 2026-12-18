/**
 * Prompts list for the video window: the motion prompts the person's clips were made from, newest
 * first, each with the seed it drew with and the clips it made.
 *
 * Two sources, merged as Generate Image's list merges its own (lib/image/generate-history.ts):
 * - video_generation_prompts: clips made on the person's own compute (their Hugging Face, GPU
 *   machine or this computer). Those never pass through our job table, so the tab records them.
 * - mcp_jobs: clips our cloud made (editor_animate_scene for Storyline scenes, editor_animate_image).
 */

import type { SupabaseService } from "@/lib/mcp/types";
import { seedFrom } from "@/lib/image/seed";

export const VIDEO_PROMPT_HISTORY_MAX = 60;
const OUTPUTS_MAX = 8;
const PROMPT_MAX = 4000;

export const VIDEO_PROMPT_KINDS = ["scene", "i2v", "t2v", "talking"] as const;
export type VideoPromptKind = (typeof VIDEO_PROMPT_KINDS)[number];
export const VIDEO_PROMPT_RAN_ON = ["huggingface", "machine", "local"] as const;
export type VideoPromptRanOn = (typeof VIDEO_PROMPT_RAN_ON)[number];

/** The video tools whose jobs the list reads. */
export const VIDEO_PROMPT_TOOLS = ["editor_animate_scene", "editor_animate_image"] as const;

export type VideoPromptOutput = { url: string; seed: number | null; createdAt: string };

export type VideoPromptRow = {
	id: string;
	prompt: string;
	kind: VideoPromptKind | null;
	/** The seed of the newest run of this prompt that said one. */
	seed: number | null;
	ratio: string | null;
	durationSec: number | null;
	createdAt: string;
	/** Newest first. */
	outputs: VideoPromptOutput[];
};

type Source = {
	id: string;
	prompt: string;
	kind: VideoPromptKind | null;
	seed: number | null;
	ratio: string | null;
	durationSec: number | null;
	createdAt: string;
	url: string | null;
};

/** One line, the way a prompt is compared and shown. */
export function videoPromptText(raw: unknown): string {
	return String(raw ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, PROMPT_MAX);
}

function seedOf(raw: unknown): number | null {
	try {
		return seedFrom(raw) ?? null;
	} catch {
		return null;
	}
}

const isKind = (v: unknown): v is VideoPromptKind => VIDEO_PROMPT_KINDS.includes(v as VideoPromptKind);
const isRanOn = (v: unknown): v is VideoPromptRanOn => VIDEO_PROMPT_RAN_ON.includes(v as VideoPromptRanOn);
const httpUrl = (v: unknown): string | null => (typeof v === "string" && /^https?:\/\//i.test(v.trim()) ? v.trim() : null);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const seconds = (v: unknown): number | null => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 && n < 3600 ? n : null;
};

/** One row per prompt (newest first), with every run's clips under it. */
export function mergeVideoPromptRows(sources: Source[], cap = VIDEO_PROMPT_HISTORY_MAX): VideoPromptRow[] {
	const sorted = [...sources].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || 0);
	const rows = new Map<string, VideoPromptRow>();
	for (const s of sorted) {
		const prompt = videoPromptText(s.prompt);
		if (!prompt) continue;
		let row = rows.get(prompt);
		if (!row) {
			if (rows.size >= cap) continue;
			row = {
				id: s.id,
				prompt,
				kind: s.kind,
				seed: s.seed,
				ratio: s.ratio,
				durationSec: s.durationSec,
				createdAt: s.createdAt,
				outputs: [],
			};
			rows.set(prompt, row);
		} else if (row.seed == null && s.seed != null) {
			row.seed = s.seed;
		}
		if (s.url && row.outputs.length < OUTPUTS_MAX && !row.outputs.some((o) => o.url === s.url)) {
			row.outputs.push({ url: s.url, seed: s.seed, createdAt: s.createdAt });
		}
	}
	return [...rows.values()];
}

/** A finished (or failed) cloud job as a source, or null when it carries no motion prompt. */
export function videoJobSource(row: { id?: unknown; tool?: unknown; args?: unknown; status?: unknown; result?: unknown; created_at?: unknown }): Source | null {
	const args = row.args && typeof row.args === "object" && !Array.isArray(row.args) ? (row.args as Record<string, unknown>) : {};
	const prompt = videoPromptText(args.motionPrompt);
	if (!prompt) return null;
	const result =
		row.result && typeof row.result === "object" && !Array.isArray(row.result) ? (row.result as Record<string, unknown>) : null;
	const done = row.status === "done" && result != null && result.ok !== false;
	const talking = typeof args.script === "string" && args.script.trim() !== "";
	return {
		id: String(row.id ?? ""),
		prompt,
		kind: row.tool === "editor_animate_image" ? "i2v" : talking ? "talking" : args.backend === "t2v" ? "t2v" : "scene",
		seed: seedOf(result?.seed) ?? seedOf(args.seed),
		ratio: text(args.ratio),
		durationSec: seconds(args.durationSec),
		createdAt: String(row.created_at ?? ""),
		url: done ? httpUrl(result?.url) : null,
	};
}

export type RecordVideoPromptInput = {
	prompt: unknown;
	kind?: unknown;
	seed?: unknown;
	ratio?: unknown;
	durationSec?: unknown;
	outputUrl?: unknown;
	ranOn?: unknown;
};

/** The row a run on the person's own compute writes; null when it has no prompt. */
export function videoPromptInsert(userId: string, input: RecordVideoPromptInput): Record<string, unknown> | null {
	const prompt = videoPromptText(input.prompt);
	if (!prompt) return null;
	return {
		user_id: userId,
		prompt,
		kind: isKind(input.kind) ? input.kind : null,
		seed: seedOf(input.seed),
		ratio: text(input.ratio)?.slice(0, 16) ?? null,
		duration_seconds: seconds(input.durationSec),
		output_url: httpUrl(input.outputUrl),
		ran_on: isRanOn(input.ranOn) ? input.ranOn : null,
	};
}

export async function recordVideoPrompt(supabase: SupabaseService, userId: string, input: RecordVideoPromptInput): Promise<boolean> {
	const row = videoPromptInsert(userId, input);
	if (!row) return false;
	const { error } = await supabase.from("video_generation_prompts").insert(row);
	if (error) throw new Error(error.message);
	return true;
}

export async function listVideoPromptHistory(supabase: SupabaseService, userId: string, limit = VIDEO_PROMPT_HISTORY_MAX): Promise<VideoPromptRow[]> {
	const cap = Math.min(VIDEO_PROMPT_HISTORY_MAX, Math.max(1, limit));
	const own = await supabase
		.from("video_generation_prompts")
		.select("id, prompt, kind, seed, ratio, duration_seconds, output_url, created_at")
		.eq("user_id", userId)
		.order("created_at", { ascending: false })
		.limit(cap * 3);
	// The table comes with a database update; until it has run, the cloud's clips still list.
	if (own.error) console.warn("[video-prompt-history] own runs not read:", own.error.message);
	const sources: Source[] = (own.error ? [] : (own.data ?? [])).map((row) => ({
		id: String(row.id),
		prompt: String(row.prompt ?? ""),
		kind: isKind(row.kind) ? row.kind : null,
		seed: seedOf(row.seed),
		ratio: text(row.ratio),
		durationSec: seconds(row.duration_seconds),
		createdAt: String(row.created_at),
		url: httpUrl(row.output_url),
	}));
	const jobs = await supabase
		.from("mcp_jobs")
		.select("id, tool, args, status, result, created_at")
		.eq("user_id", userId)
		.in("tool", [...VIDEO_PROMPT_TOOLS])
		.order("created_at", { ascending: false })
		.limit(cap * 3);
	if (!jobs.error) {
		for (const row of jobs.data ?? []) {
			const source = videoJobSource(row);
			if (source) sources.push(source);
		}
	}
	return mergeVideoPromptRows(sources, cap);
}
