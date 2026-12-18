import { type SceneLine, emptyLine, parseSceneLines } from "../ai-content/storyboard";
import { clampClipDuration } from "../speech/placement";

export type StorylineLayout = "alternate" | "shared_scene";

export type StorylineSceneDraft = {
	id?: string;
	sortOrder: number;
	motionPrompt: string;
	durationSec: number;
	lines: SceneLine[];
	startFrameUrl?: string | null;
	endFrameUrl?: string | null;
	lastFrameUrl?: string | null;
	currentSegmentId?: string | null;
	outputUrl?: string | null;
	status?: string | null;
	version?: number;
	generationId?: string | null;
	jobId?: string | null;
};

export function parseSelectedMap(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (typeof key === "string" && key && typeof value === "string") {
			out[key] = value;
		}
	}
	return out;
}

export function parseClipUrls(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
}

export function storylineNameFromPrompt(
	prompt: string | null | undefined,
	createdAt?: string | null,
): string {
	const trimmed = typeof prompt === "string" ? prompt.trim() : "";
	if (trimmed) return trimmed.slice(0, 48);
	if (createdAt) {
		const d = new Date(createdAt);
		if (!Number.isNaN(d.getTime())) {
			return `Storyline ${d.toLocaleDateString()}`;
		}
	}
	return "Untitled storyline";
}

export function parseStorylineLayout(raw: unknown): StorylineLayout {
	return raw === "alternate" ? "alternate" : "shared_scene";
}

export function scenesFromGenerationSegments(
	segments: Array<{
		id?: string;
		sort_order?: number;
		motion_prompt?: string | null;
		script?: string | null;
		lines?: unknown;
		duration_sec?: number | null;
		start_frame_url?: string | null;
		end_frame_url?: string | null;
		last_frame_url?: string | null;
		output_url?: string | null;
		status?: string | null;
		version?: number;
		generation_id?: string;
		job_id?: string | null;
	}>,
): StorylineSceneDraft[] {
	return segments.map((s, i) => {
		const lines = parseSceneLines(s.lines, s.script);
		return {
			sortOrder: typeof s.sort_order === "number" ? s.sort_order : i,
			motionPrompt: s.motion_prompt ?? "",
			durationSec: clampClipDuration(s.duration_sec),
			lines: lines.length ? lines : [emptyLine()],
			startFrameUrl: s.start_frame_url ?? null,
			endFrameUrl: s.end_frame_url ?? null,
			lastFrameUrl: s.last_frame_url ?? null,
			currentSegmentId: typeof s.id === "string" ? s.id : null,
			outputUrl: s.output_url ?? null,
			status: s.status ?? null,
			version: s.version,
			generationId: s.generation_id ?? null,
			jobId: typeof s.job_id === "string" ? s.job_id : null,
		};
	});
}

export function mergeAiContentSettings(
	existing: Record<string, unknown>,
	patch: { storylineId?: string | null },
): Record<string, unknown> {
	const prev =
		existing.aiContent && typeof existing.aiContent === "object"
			? (existing.aiContent as Record<string, unknown>)
			: {};
	const aiContent: Record<string, unknown> = { ...prev };
	if (patch.storylineId === null) delete aiContent.storylineId;
	else if (typeof patch.storylineId === "string") aiContent.storylineId = patch.storylineId;
	return { ...existing, aiContent };
}

export function pinnedStorylineIdFromSettings(settings: unknown): string | null {
	if (!settings || typeof settings !== "object") return null;
	const ai = (settings as Record<string, unknown>).aiContent;
	if (!ai || typeof ai !== "object") return null;
	const id = (ai as Record<string, unknown>).storylineId;
	return typeof id === "string" && id ? id : null;
}
