/**
 * Harvest-wake publish gates. Auto-approve only after copy + QC pass.
 */

import type { PipelineAgentPublish } from "./types";

export function socialMetaHasCopy(meta: unknown): boolean {
	if (!meta || typeof meta !== "object") return false;
	const r = meta as Record<string, unknown>;
	if (typeof r.title === "string" && r.title.trim()) return true;
	if (typeof r.description === "string" && r.description.trim()) return true;
	return Array.isArray(r.platforms) && r.platforms.length > 0;
}

/** A finished check's result passed. `inFull`: it looked at the pictures too, not the quick check (lib/render/qc.ts QC_QUICK_ARG). */
export function qcResultPassed(result: unknown, inFull = false): boolean {
	if (!result || typeof result !== "object") return false;
	const r = result as Record<string, unknown>;
	const verdict =
		r.verdict && typeof r.verdict === "object"
			? (r.verdict as Record<string, unknown>)
			: null;
	return verdict?.pass === true && !(inFull && verdict.quick === true);
}

export function qcQuestionForCta(ctaLine: string): string {
	const parts = [ctaLine.trim()].filter(Boolean);
	if (parts.length === 0) return "";
	return `Do the last frames show these on-screen in the safe area: ${parts.join(", ")}? Reply JSON with onScreen:true/false.`;
}

export function qcJobMatchesItem(
	args: unknown,
	queueItemId: string,
): boolean {
	if (!args || typeof args !== "object") return false;
	const r = args as Record<string, unknown>;
	const id = String(r.queueItemId ?? r.id ?? "");
	return id === queueItemId;
}

export function shouldAutoApproveItem(opts: {
	status: string;
	hasCopy: boolean;
	qcPass: boolean;
	autoApprove: boolean;
	publish: PipelineAgentPublish;
	/** Auto-post destination. Without one, After videos still leaves clips in review. */
	hasAutoPostDestination?: boolean;
}): boolean {
	if (!opts.autoApprove || opts.publish === "review") return false;
	if (opts.hasAutoPostDestination === false) return false;
	if (opts.status !== "reviewing") return false;
	return opts.hasCopy && opts.qcPass;
}
