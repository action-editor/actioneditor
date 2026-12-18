/**
 * One webhook POST per merge row, after every assigned size has a video URL.
 */

import { resolveRowTemplate } from "./row-templates";
import { OUTPUT_FIELD_KEYS, type ApiExportConfig } from "./types";
import type { MergeRow } from "./merge-data";

export interface RowWebhookVideo {
	jobIndex: number;
	ratioId?: string;
	templateId: string;
	videoUrl: string;
	values: Record<string, string>;
}

/** How many sizes this job will try to render. */
export function expectedRatioCountForRow(
	templatesByRatio: Record<string, string> | null | undefined,
	row: Pick<MergeRow, "templatesByRatio"> | null | undefined,
	ratioIds: string[],
): number {
	return ratioIds.filter((id) => !!resolveRowTemplate(templatesByRatio, row, id))
		.length;
}

export function buildRowWebhookPayload(opts: {
	fields: string[];
	videos: RowWebhookVideo[];
	pipelineName: string;
	groupId: string;
	groupName: string;
}): Record<string, unknown> {
	const first = opts.videos[0];
	const videos: Record<string, string> = {};
	const templates: Record<string, string> = {};
	for (const r of opts.videos) {
		const ratio = (r.ratioId ?? "").trim();
		if (!ratio) continue;
		videos[ratio] = r.videoUrl;
		templates[ratio] = r.templateId;
	}
	const payload: Record<string, unknown> = {
		videos,
		templates,
		GROUP_ID: opts.groupId,
		GROUP_NAME: opts.groupName,
	};
	if (!first) return payload;
	for (const field of opts.fields) {
		switch (field) {
			case OUTPUT_FIELD_KEYS.videoUrl:
				payload[field] = first.videoUrl;
				break;
			case OUTPUT_FIELD_KEYS.ratio:
				payload[field] = Object.keys(videos).join(",");
				break;
			case OUTPUT_FIELD_KEYS.templateId:
				payload[field] = first.templateId;
				break;
			case OUTPUT_FIELD_KEYS.rowIndex:
				payload[field] = first.jobIndex;
				break;
			case OUTPUT_FIELD_KEYS.pipelineName:
				payload[field] = opts.pipelineName || "Bulk Generate";
				break;
			default:
				payload[field] = first.values[field] ?? "";
		}
	}
	return payload;
}

export function resolveRowApiExport(
	groupExport: ApiExportConfig | undefined,
	pipelineExport: ApiExportConfig | undefined,
): ApiExportConfig | undefined {
	return groupExport ?? pipelineExport;
}
