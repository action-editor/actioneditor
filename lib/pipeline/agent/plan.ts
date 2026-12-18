/**
 * Parse a 27B JSON plan, or build a grounded heuristic plan from gathered text.
 */

import { chunkText } from "./chunk-text";
import { storylineRowValues } from "./compose-group";
import { resolveAgentCta } from "./cta";
import { slicePlannerSources } from "./source-slices";
import type {
	PipelineAgentSettings,
	PipelinePlan,
	PipelinePlanJob,
	PipelinePlanRow,
	PlannerGathered,
	TeachingForm,
} from "./types";
import { EMPTY_PIPELINE_AGENT } from "./types";

const FORMS: readonly TeachingForm[] = [
	"slideshow",
	"talking_avatar",
	"broll_vo",
	"clip_wrap",
	"screen_steps",
];

export function parsePipelinePlan(raw: unknown): PipelinePlan | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const groups = Array.isArray(r.groups)
		? r.groups
				.filter((g): g is Record<string, unknown> => !!g && typeof g === "object")
				.map((g) => ({
					name: String(g.name ?? "").trim() || "Module",
					role: typeof g.role === "string" ? g.role : undefined,
					ratios: Array.isArray(g.ratios)
						? g.ratios.filter((x): x is string => typeof x === "string")
						: undefined,
					cloneFromSelected: g.cloneFromSelected !== false,
				}))
		: [];
	const rows: PipelinePlanRow[] = Array.isArray(r.rows)
		? r.rows
				.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
				.map((row) => {
					const values: Record<string, string> = {};
					const rawValues =
						row.values && typeof row.values === "object"
							? (row.values as Record<string, unknown>)
							: {};
					for (const [k, v] of Object.entries(rawValues)) {
						if (typeof v === "string" && v.trim()) values[k] = v.trim();
					}
					const form = FORMS.includes(row.teachingForm as TeachingForm)
						? (row.teachingForm as TeachingForm)
						: undefined;
					return {
						groupId: typeof row.groupId === "string" ? row.groupId : undefined,
						groupName: typeof row.groupName === "string" ? row.groupName : undefined,
						values,
						teachingForm: form,
						clipSrc: typeof row.clipSrc === "string" ? row.clipSrc : undefined,
						sourceText: typeof row.sourceText === "string" ? row.sourceText : undefined,
					};
				})
		: [];
	const jobs: PipelinePlanJob[] = Array.isArray(r.jobs)
		? r.jobs
				.filter((j): j is Record<string, unknown> => !!j && typeof j === "object")
				.map((j) => ({
					kind: j.kind as PipelinePlanJob["kind"],
					prompt: typeof j.prompt === "string" ? j.prompt : undefined,
					imageUrl: typeof j.imageUrl === "string" ? j.imageUrl : undefined,
					fileId: typeof j.fileId === "string" ? j.fileId : undefined,
					images: Array.isArray(j.images)
						? j.images.filter((x): x is string => typeof x === "string")
						: undefined,
				}))
				.filter((j) => typeof j.kind === "string")
		: [];
	if (groups.length === 0 && rows.length === 0 && jobs.length === 0) return null;
	return { groups, rows, jobs };
}

export function extractJsonObject(text: string): unknown | null {
	const raw = (text || "").trim();
	if (!raw) return null;
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		return JSON.parse(raw.slice(start, end + 1));
	} catch {
		return null;
	}
}

/** Grounded fallback when llama-server is down or returns unparseable JSON. */
export function heuristicPlan(
	gathered: PlannerGathered,
	agent: PipelineAgentSettings = EMPTY_PIPELINE_AGENT,
	opts?: { ctaLine?: string; avatarId?: string; voiceId?: string },
): PipelinePlan {
	const jobs: PipelinePlanJob[] = [];
	for (const file of gathered.ocrCandidates) {
		jobs.push({ kind: "ocr", fileId: file.fileId, imageUrl: file.url });
	}

	const { slices } = slicePlannerSources(gathered, agent);
	const ctaLine =
		opts?.ctaLine ?? resolveAgentCta(agent).line;

	if (slices.length === 0) {
		// Footage-only: clip ideas become groups later. Do not enqueue generate_run
		// on an empty Clip wrap — harvest / applyClipIdeasToPipeline does that.
		return {
			groups: [],
			rows: [],
			jobs,
		};
	}

	const rows: PipelinePlanRow[] = [];
	for (const slice of slices) {
		const title = slice.title.slice(0, 120) || "Untitled";
		const snippet = chunkText(slice.text, 800)[0] ?? slice.text;
		const teachingForm = slice.teachingForm;
		let values: Record<string, string> = {
			MODULE_TITLE: title,
			HEADLINE: title,
			CTA: ctaLine,
		};
		if (snippet) {
			values.AI_VOICEOVER = snippet.slice(0, 600);
			values.AI_PROMPT = `Teach or illustrate: ${title}. ${snippet.slice(0, 280)}`;
			values.SOURCE = slice.text;
		}
		if (slice.enclosureUrl) values.CLIP_SRC = slice.enclosureUrl;
		if (slice.imageUrls?.length) values.MEDIA = slice.imageUrls.join("\n");
		if (teachingForm === "talking_avatar") {
			values = {
				...values,
				...storylineRowValues({
					title,
					text: slice.text,
					ctaLine,
					avatarId: opts?.avatarId,
					voiceId: opts?.voiceId,
				}),
			};
		} else if (
			teachingForm === "slideshow" &&
			values.AI_PROMPT &&
			!(slice.imageUrls?.length) &&
			!values.MEDIA
		) {
			jobs.push({
				kind: "txt2img",
				prompt: values.AI_PROMPT,
				groupId: slice.groupId,
			});
		}
		rows.push({
			groupId: slice.groupId,
			groupName: slice.groupName,
			values,
			teachingForm,
			clipSrc: values.CLIP_SRC,
			sourceText: slice.text,
			imageUrls: slice.imageUrls,
		});
	}

	if (rows.some((r) => r.values.CLIP_SRC || r.values.SOURCE || r.values.AI_STORYLINE)) {
		jobs.push({ kind: "generate_run" }, { kind: "social_meta" }, { kind: "qc" });
	}

	return {
		groups: rows.map((r) => ({
			name: r.groupName || "Slice",
			role: "module",
			cloneFromSelected: true,
		})),
		rows,
		jobs,
	};
}

export function plannerSystemPrompt(): string {
	return `You are a video pipeline planner. Reply with one JSON object, no markdown:
{"groups":[{"name":string,"role":string,"cloneFromSelected":true}],"rows":[{"groupName":string,"teachingForm":"slideshow|talking_avatar|broll_vo|clip_wrap|screen_steps","values":{"MODULE_TITLE":string,"HEADLINE":string,"CLIP_SRC":string,"AI_VOICEOVER":string,"AI_PROMPT":string,"AI_MODE":"t2v|i2v|t2i"}}],"jobs":[{"kind":"ocr|svg|txt2img|i2v|t2v|generate_run|social_meta|qc","prompt":string,"fileId":string}]}
Rules:
- Quote titles and leads from the SOURCE blocks. Do not invent facts.
- Prefer CLIP_SRC from footage/enclosure URLs in the sources.
- RSS, website pages, and docs: one row per chapter or item, each with its own groupName. Footage-only: leave rows empty and omit generate_run.
- At most IDEAS_PER_RUN rows. Do not emit more.
- teachingForm slideshow uses SOURCE + AI_VOICEOVER; talking_avatar uses AI_STORYLINE. Do not invent URLs.`;
}

export function plannerUserPrompt(
	gathered: PlannerGathered,
	ideasPerRun?: number,
): string {
	const parts = [
		typeof ideasPerRun === "number" && Number.isFinite(ideasPerRun)
			? `IDEAS_PER_RUN: ${Math.max(0, Math.round(ideasPerRun))}. At most this many rows.`
			: "",
		gathered.notes ? `NOTES: ${gathered.notes}` : "",
		"FOOTAGE:",
		gathered.footage.map((f) => `- ${f.name} ${f.url ?? ""}`).join("\n") || "(none)",
		"SOURCES:",
	];
	for (const block of gathered.blocks.slice(0, 16)) {
		const body = chunkText(block.text, 1400)[0] ?? "";
		parts.push(`---${block.kind.toUpperCase()} ${block.title}---\n${body}`);
	}
	if (gathered.ocrCandidates.length) {
		parts.push(
			`OCR_NEEDED: ${gathered.ocrCandidates.map((f) => f.fileId).join(", ")}`,
		);
	}
	return parts.filter(Boolean).join("\n");
}
