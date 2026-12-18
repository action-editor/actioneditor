/**
 * Read-only dry-run line for Generate Ideas Now — no new settings.
 */

export type ConversionPreviewInput = {
	documentCount: number;
	photoCount: number;
	footageCount: number;
	rssFeedCount: number;
	brandIdeasPerRun: number;
	transcribedFootage?: number;
	avatarLooksCount?: number;
};

/**
 * One preview line as an id and its numbers, so the UI can word it in the
 * reader's language (`pipelineGenerate.clipIdeas.preview.<id>`).
 * `conversionPreviewLines` gives the English.
 */
export type ConversionPreviewPart =
	| { id: "documents"; values: { documents: number; groups: number; budget: number } }
	| { id: "photos"; values: { photos: number; albums: number } }
	| { id: "rssFeeds"; values: { count: number } }
	| { id: "videosAfterTranscript"; values: { count: number } }
	| { id: "videosTranscribing"; values: { count: number } }
	| { id: "avatarLooks"; values: { count: number } }
	| { id: "selectSources"; values: Record<string, never> }
	| { id: "runBudget"; values: { budget: number } };

export function conversionPreviewParts(input: ConversionPreviewInput): ConversionPreviewPart[] {
	const budget = Math.max(0, input.brandIdeasPerRun);
	const parts: ConversionPreviewPart[] = [];
	if (input.documentCount > 0) {
		const guess = Math.min(budget, Math.max(1, input.documentCount));
		parts.push({
			id: "documents",
			values: { documents: input.documentCount, groups: guess, budget },
		});
	}
	if (input.photoCount > 0) {
		parts.push({
			id: "photos",
			values: { photos: input.photoCount, albums: Math.ceil(input.photoCount / 8) },
		});
	}
	if (input.rssFeedCount > 0) {
		parts.push({ id: "rssFeeds", values: { count: input.rssFeedCount } });
	}
	if (input.footageCount > 0) {
		const ready = input.transcribedFootage ?? 0;
		parts.push({
			id: ready > 0 ? "videosAfterTranscript" : "videosTranscribing",
			values: { count: input.footageCount },
		});
	}
	if ((input.avatarLooksCount ?? 0) > 0) {
		parts.push({ id: "avatarLooks", values: { count: input.avatarLooksCount ?? 0 } });
	}
	if (parts.length === 0) {
		parts.push({ id: "selectSources", values: {} });
	} else {
		parts.push({ id: "runBudget", values: { budget } });
	}
	return parts;
}

const s_ = (n: number) => (n === 1 ? "" : "s");

function englishPreviewLine(part: ConversionPreviewPart): string {
	switch (part.id) {
		case "documents":
			return `${part.values.documents} document${s_(part.values.documents)} → up to ${part.values.groups} group${s_(part.values.groups)} (budget ${part.values.budget})`;
		case "photos":
			return `${part.values.photos} photo${s_(part.values.photos)} → ${part.values.albums} album${s_(part.values.albums)}`;
		case "rssFeeds":
			return `${part.values.count} RSS feed${s_(part.values.count)}`;
		case "videosAfterTranscript":
			return `${part.values.count} video${s_(part.values.count)} — will clip after transcript`;
		case "videosTranscribing":
			return `${part.values.count} video${s_(part.values.count)} — transcribing`;
		case "avatarLooks":
			return `Avatar looks → ${part.values.count} group${s_(part.values.count)} in today's folder`;
		case "selectSources":
			return "Select documents, photos, footage, or an RSS feed on Sources.";
		case "runBudget":
			return `This run up to ${part.values.budget} own-brand group${s_(part.values.budget)}.`;
	}
}

export function conversionPreviewLines(input: ConversionPreviewInput): string[] {
	return conversionPreviewParts(input).map(englishPreviewLine);
}

/** What the work graph is doing, as an id (`pipelineGenerate.clipIdeas.workGraph.<id>`). */
export type WorkGraphStatusId =
	| "stills"
	| "storylineHop"
	| "readingDocument"
	| "rendering"
	| "qc"
	| "harvest"
	| "outlined"
	| "working";

export function workGraphStatusId(graph: {
	phase?: string | null;
	kinds?: string[] | null;
} | null | undefined): WorkGraphStatusId | null {
	if (!graph) return null;
	const kinds = graph.kinds ?? [];
	if (kinds.includes("txt2img")) return "stills";
	if (kinds.includes("t2v") || kinds.includes("i2v")) return "storylineHop";
	if (kinds.includes("ocr")) return "readingDocument";
	if (kinds.includes("generate_run")) return "rendering";
	if (kinds.includes("qc")) return "qc";
	if (graph.phase === "harvest") return "harvest";
	if (graph.phase === "plan") return "outlined";
	return "working";
}

const WORK_GRAPH_ENGLISH: Record<WorkGraphStatusId, string> = {
	stills: "Stills…",
	storylineHop: "Storyline hop…",
	readingDocument: "Reading document…",
	rendering: "Rendering…",
	qc: "QC…",
	harvest: "Harvest…",
	outlined: "Outlined — groups ready",
	working: "Working…",
};

export function workGraphStatusLabel(graph: {
	phase?: string | null;
	kinds?: string[] | null;
} | null | undefined): string | null {
	const id = workGraphStatusId(graph);
	return id ? WORK_GRAPH_ENGLISH[id] : null;
}
