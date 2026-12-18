/**
 * Prompt history for Generate Image (editor window + editor_generate_image
 * + From-images compose). Kept out of image-generate-panel so persist/MCP can
 * record without importing relay.
 */

import type { SupabaseService } from "@/lib/mcp/types";
import { COMPOSE_BODY_LOCK, COMPOSE_LIGHTING_LOCK } from "./compose";
import { seedAt, seedFrom } from "./seed";
import {
	clampGenerateCount,
	type ImageShape,
	parseGenerateShape,
	shapeFromDimensions,
} from "./gen";

export const GENERATE_PROMPT_HISTORY_MAX = 80;

/** Most past pictures one prompt row carries. */
export const PROMPT_HISTORY_OUTPUTS_MAX = 12;

/** A picture a past run of this prompt made. */
export type PromptHistoryOutput = {
	url: string;
	mediaId: string | null;
	jobId: string;
	createdAt: string;
	/** The seed this picture was drawn with, when the run said. */
	seed?: number | null;
	/** Set when the job was asked to file into a My Files folder and could not. */
	filingFailed?: { folderId: string; error: string };
};

export type PromptHistoryRow = {
	id: string;
	prompt: string;
	style: string | null;
	shape: ImageShape | null;
	imageCount: number;
	/** The seed of the newest run of this prompt that said one (a batch's first picture). */
	seed: number | null;
	createdAt: string;
	/** Newest first. Empty for prompts whose runs left no picture. */
	outputs: PromptHistoryOutput[];
};

export type PromptHistorySource = {
	id: string;
	prompt: string;
	style?: string | null;
	shape?: string | null;
	imageCount?: unknown;
	seed?: unknown;
	createdAt: string;
	outputs?: PromptHistoryOutput[];
};

/** The database has not had the update that adds image_generation_prompts.seed. */
function missingSeedColumn(error: { code?: string; message?: string }): boolean {
	return error.code === "42703" || error.code === "PGRST204" || /\bseed\b/.test(error.message ?? "");
}

/** A stored or reported seed, or null when there is none or it is out of range. */
function seedOrNull(raw: unknown): number | null {
	try {
		return seedFrom(raw) ?? null;
	} catch {
		return null;
	}
}

const PICTURE_REF_PREFIX =
	/^Use Picture 1(?:, Picture [23])* as visual references\.\s*/i;

/**
 * What the user typed — not the Picture-N / body-lock lines compose prepends
 * before the worker runs.
 */
export function historyPromptText(raw: string): string {
	let text = String(raw ?? "").trim();
	if (!text) return "";
	if (text.includes(COMPOSE_BODY_LOCK)) {
		text = text.split(COMPOSE_BODY_LOCK).join(" ");
	}
	if (text.includes(COMPOSE_LIGHTING_LOCK)) {
		text = text.split(COMPOSE_LIGHTING_LOCK).join(" ");
	}
	text = text.replace(PICTURE_REF_PREFIX, "");
	return text.replace(/\s+/g, " ").trim();
}

export function mergePromptHistoryRows(
	sources: PromptHistorySource[],
	cap: number,
): PromptHistoryRow[] {
	const limit = Math.min(GENERATE_PROMPT_HISTORY_MAX, Math.max(1, cap));
	const sorted = [...sources].sort(
		(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || 0,
	);
	// Every run of a prompt contributes its pictures, not only the newest one:
	// the prompt table and the job that ran it are two sources for one row.
	const outputsByPrompt = new Map<string, PromptHistoryOutput[]>();
	for (const row of sorted) {
		const prompt = historyPromptText(row.prompt);
		if (!prompt || !row.outputs?.length) continue;
		const list = outputsByPrompt.get(prompt) ?? [];
		for (const out of row.outputs) {
			if (list.length >= PROMPT_HISTORY_OUTPUTS_MAX) break;
			if (!list.some((o) => o.url === out.url)) list.push(out);
		}
		outputsByPrompt.set(prompt, list);
	}

	// The newest run that said its seed: the prompt table's row, or the job that ran it.
	const seedByPrompt = new Map<string, number>();
	for (const row of sorted) {
		const prompt = historyPromptText(row.prompt);
		const seed = seedOrNull(row.seed);
		if (prompt && seed != null && !seedByPrompt.has(prompt)) seedByPrompt.set(prompt, seed);
	}

	const seen = new Set<string>();
	const rows: PromptHistoryRow[] = [];
	for (const row of sorted) {
		const prompt = historyPromptText(row.prompt);
		if (!prompt || seen.has(prompt)) continue;
		seen.add(prompt);
		const shape = parseGenerateShape(row.shape);
		rows.push({
			id: String(row.id),
			prompt,
			style:
				typeof row.style === "string" && row.style.trim() ? row.style : null,
			shape: row.shape ? shape : null,
			imageCount: clampGenerateCount(row.imageCount, 1),
			seed: seedByPrompt.get(prompt) ?? null,
			createdAt: String(row.createdAt),
			outputs: outputsByPrompt.get(prompt) ?? [],
		});
		if (rows.length >= limit) break;
	}
	return rows;
}

/** The pictures a finished job kept, as history outputs. */
function jobOutputs(row: {
	id?: unknown;
	status?: unknown;
	result?: unknown;
	created_at?: unknown;
}): PromptHistoryOutput[] {
	if (row.status !== "done") return [];
	const result =
		row.result && typeof row.result === "object" && !Array.isArray(row.result)
			? (row.result as Record<string, unknown>)
			: null;
	if (!result || result.ok === false) return [];
	const jobId = String(row.id ?? "");
	const createdAt = String(row.created_at ?? "");
	const savedTo = result.savedTo as
		| { status?: unknown; folderId?: unknown; error?: unknown }
		| null
		| undefined;
	const filingFailed =
		savedTo?.status === "failed" && typeof savedTo.folderId === "string"
			? {
					folderId: savedTo.folderId,
					error: typeof savedTo.error === "string" ? savedTo.error : "",
				}
			: undefined;
	const kept = Array.isArray(result.kept) ? result.kept : [];
	const first = jobSeed(row);
	const outputs: PromptHistoryOutput[] = [];
	for (const [i, entry] of kept.entries()) {
		if (!entry || typeof entry !== "object") continue;
		const { url, mediaId } = entry as { url?: unknown; mediaId?: unknown };
		if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
		outputs.push({
			url,
			mediaId: typeof mediaId === "string" ? mediaId : null,
			jobId,
			createdAt,
			// A batch counts up from its first seed (lib/image/seed.ts).
			seed: first == null ? null : seedAt(first, i),
			...(filingFailed ? { filingFailed } : {}),
		});
	}
	if (outputs.length === 0 && typeof result.url === "string" && /^https?:\/\//i.test(result.url)) {
		outputs.push({
			url: result.url,
			mediaId: typeof result.mediaId === "string" ? result.mediaId : null,
			jobId,
			createdAt,
			seed: first,
			...(filingFailed ? { filingFailed } : {}),
		});
	}
	return outputs;
}

/** The seed a job drew its first picture with: what the worker reported, else what it was asked. */
function jobSeed(row: { args?: unknown; result?: unknown }): number | null {
	const result = row.result && typeof row.result === "object" ? (row.result as Record<string, unknown>) : null;
	const recipe = result?.generationRecipe && typeof result.generationRecipe === "object" ? (result.generationRecipe as Record<string, unknown>) : null;
	const args = row.args && typeof row.args === "object" ? (row.args as Record<string, unknown>) : null;
	return seedOrNull(recipe?.seed) ?? seedOrNull(result?.seed) ?? seedOrNull(args?.seed);
}

export async function recordGeneratePrompt(opts: {
	supabase: SupabaseService;
	userId: string;
	/** Not read: prompts belong to the account. */
	projectId?: string | null;
	prompt: string;
	style?: string;
	shape: ImageShape;
	count: number;
	/** The seed the run drew its first picture with, when it is known. */
	seed?: unknown;
}): Promise<string | null> {
	const prompt = historyPromptText(opts.prompt);
	if (!prompt) return null;
	const seed = seedOrNull(opts.seed);
	const insert = (withSeed: boolean) =>
		opts.supabase
			.from("image_generation_prompts")
			.insert({
				user_id: opts.userId,
				prompt,
				style: opts.style?.trim() || null,
				shape: opts.shape,
				image_count: opts.count,
				...(withSeed && seed != null ? { seed } : {}),
			})
			.select("id")
			.single();
	let { data, error } = await insert(true);
	// A database not yet updated has no seed column: the prompt is still kept.
	if (error && seed != null && missingSeedColumn(error)) ({ data, error } = await insert(false));
	if (error) {
		console.warn("[image-generate-history] insert failed:", error.message);
		return null;
	}
	return data?.id ? String(data.id) : null;
}

/**
 * The seed a run turned out to draw with, on the prompt row it saved as it started (a run on the
 * person's own compute learns it at the end). Only the account's own row; false when none matched.
 */
export async function setGeneratePromptSeed(opts: { supabase: SupabaseService; userId: string; id: string; seed: unknown }): Promise<boolean> {
	const seed = seedOrNull(opts.seed);
	if (seed == null || !/^[0-9a-f-]{36}$/i.test(opts.id)) return false;
	const { data, error } = await opts.supabase
		.from("image_generation_prompts")
		.update({ seed })
		.eq("id", opts.id)
		.eq("user_id", opts.userId)
		.select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

function jobHistorySource(row: {
	id?: unknown;
	args?: unknown;
	status?: unknown;
	result?: unknown;
	created_at?: unknown;
}): PromptHistorySource | null {
	const args =
		row.args && typeof row.args === "object" && !Array.isArray(row.args)
			? (row.args as Record<string, unknown>)
			: {};
	const prompt = typeof args.prompt === "string" ? args.prompt : "";
	if (!historyPromptText(prompt)) return null;
	const seed = jobSeed(row);
	const style = typeof args.style === "string" ? args.style : null;
	const shape = args.shape
		? parseGenerateShape(args.shape)
		: shapeFromDimensions(args.width, args.height);
	return {
		id: String(row.id ?? ""),
		prompt,
		style,
		shape,
		imageCount: args.count,
		seed,
		createdAt: String(row.created_at ?? ""),
		outputs: jobOutputs(row),
	};
}

export async function listGeneratePromptHistory(opts: {
	supabase: SupabaseService;
	userId: string;
	/** Not read: prompts belong to the account. */
	projectId?: string | null;
	limit?: number;
}): Promise<PromptHistoryRow[]> {
	const cap = Math.min(
		GENERATE_PROMPT_HISTORY_MAX,
		Math.max(1, opts.limit ?? GENERATE_PROMPT_HISTORY_MAX),
	);
	const query = (columns: string) =>
		opts.supabase
			.from("image_generation_prompts")
			.select(columns)
			.eq("user_id", opts.userId)
			.order("created_at", { ascending: false })
			.limit(cap * 3);
	let { data, error } = await query("id, prompt, style, shape, image_count, seed, created_at");
	// A database not yet updated has no seed column: the list still shows.
	if (error && missingSeedColumn(error)) ({ data, error } = await query("id, prompt, style, shape, image_count, created_at"));
	if (error) throw new Error(error.message);

	const sources: PromptHistorySource[] = ((data ?? []) as unknown as Array<Record<string, unknown>>).map((row) => ({
		id: String(row.id),
		prompt: String(row.prompt ?? ""),
		style: typeof row.style === "string" ? row.style : null,
		shape: typeof row.shape === "string" ? row.shape : null,
		imageCount: row.image_count,
		seed: row.seed,
		createdAt: String(row.created_at),
	}));

	// From-images compose never wrote the history table. Jobs still have those
	// prompts, so the sidebar can list them without a one-off backfill.
	const jobs = await opts.supabase
		.from("mcp_jobs")
		.select("id, args, status, result, created_at")
		.eq("user_id", opts.userId)
		.in("tool", ["editor_generate_image", "editor_compose_image"])
		.order("created_at", { ascending: false })
		.limit(cap * 3);
	if (!jobs.error) {
		for (const row of jobs.data ?? []) {
			const source = jobHistorySource(row);
			if (!source) continue;
			sources.push(source);
		}
	}

	return mergePromptHistoryRows(sources, cap);
}
