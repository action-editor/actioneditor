/**
 * Browser helper for sibling-ratio adapt (Make / add-size / save recompose).
 */

import type { BulkGenerateConfig, TemplateGroup } from "@/lib/bulk-generate/types";
import type { AdaptMode } from "@/lib/template/components/adapt-ratio";

export type RatioAdaptClientResult = {
	ok: boolean;
	bulkGenerate?: BulkGenerateConfig;
	group?: TemplateGroup;
	templatesByRatio?: Record<string, string>;
	adapted?: Array<{ ratio: string; templateId: string }>;
	confidence?: "high" | "low";
	error?: string;
};

export async function requestRatioAdapt(opts: {
	pipelineId: string;
	groupId?: string | null;
	mode?: AdaptMode;
	ratio?: string | null;
	fromRatio?: string | null;
	skipRatio?: string | null;
	updateScenes?: boolean;
	sourceTemplateId?: string | null;
}): Promise<RatioAdaptClientResult> {
	const pipelineId = opts.pipelineId.trim();
	if (!pipelineId) return { ok: false, error: "pipelineId is required" };
	const res = await fetch("/api/pipeline-ratio-adapt", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			pipelineId,
			groupId: opts.groupId ?? undefined,
			mode: opts.mode ?? "fill-missing",
			ratio: opts.ratio ?? undefined,
			fromRatio: opts.fromRatio ?? undefined,
			skipRatio: opts.skipRatio ?? undefined,
			updateScenes: opts.updateScenes,
			sourceTemplateId: opts.sourceTemplateId ?? undefined,
		}),
	});
	const data = (await res.json().catch(() => null)) as
		| (RatioAdaptClientResult & { error?: string })
		| null;
	if (!res.ok) {
		return {
			ok: false,
			error: data?.error?.trim() || `Adapt failed (${res.status})`,
		};
	}
	return { ok: true, ...(data ?? {}) };
}
