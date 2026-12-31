/**
 * Does every class of backend work have a box that can take it? The minimum
 * fleet is one ai-image-video box and one browser-editor box on the 9B or 4B
 * tier; the Salad vision and transcribe groups add speed and capacity. This
 * reads the live machines and names the classes nobody covers, so
 * worker_fleet can say "no box can take language" before a user finds out.
 * A HighLevel workflow machine covers nothing: it runs only jobs stamped for it.
 */

import {
	editorTier,
	isEditorFamily,
	isVisionFamily,
} from "@/lib/fleet/browser-editor-replica";
import { machineFamily } from "@/lib/fleet/image-family";
import { isTranscribeReplica } from "@/lib/fleet/transcribe-replica";
import { PRESENCE_WINDOW_MS, type MachineView } from "@/lib/fleet/types";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";

export type CoverageMachine = Pick<
	MachineView,
	"instanceId" | "provider" | "status" | "enabled" | "lastSeenAt" | "imageTag" | "features"
> &
	Partial<Pick<MachineView, "imageFamily" | "llmTier">>;

export interface CoverageRow {
	work: string;
	/** Live machines that can take it, by instance id. */
	by: string[];
	/** Why nothing covers it, when `by` is empty. */
	gap?: string;
}

function live(m: CoverageMachine, now: number): boolean {
	return (
		!isWorkflowMachineId(m.instanceId) &&
		m.enabled &&
		(m.status === "ready" || m.status === "degraded") &&
		now - m.lastSeenAt <= PRESENCE_WINDOW_MS
	);
}

function passes(m: CoverageMachine, feature: string): boolean {
	return m.features?.[feature] === "pass";
}

/** The editor on a tier that runs language work and the vision backup in Chrome. */
function languageEditor(m: CoverageMachine): boolean {
	if (!isEditorFamily(m)) return false;
	const tier = editorTier(m);
	return tier === "qwen9b" || tier === "qwen4b";
}

export function fleetCoverage(machines: CoverageMachine[], now: number): CoverageRow[] {
	const up = machines.filter((m) => live(m, now));
	const ids = (pick: (m: CoverageMachine) => boolean) => up.filter(pick).map((m) => m.instanceId);
	const rows: CoverageRow[] = [
		{
			work: "ComfyUI generation (images, video, mesh, upscale, talking scenes)",
			by: ids((m) => machineFamily(m) === "ai-image-video" && passes(m, "comfy_install")),
			gap: "no ai-image-video box with comfy_install=pass",
		},
		{
			work: "Edit, render and export in Chrome",
			by: ids((m) => isEditorFamily(m)),
			gap: "no browser-editor box",
		},
		{
			work: "Language (clip ideas, social copy, Director asks)",
			by: ids((m) => languageEditor(m)),
			gap: "no browser-editor on the qwen9b or qwen4b tier (a gemma270m box is edit and export only)",
		},
		{
			work: "Vision (understand, QC, index, moments, sentence windows)",
			by: ids(
				(m) =>
					(isVisionFamily(m) && passes(m, "llm_qwen38_vision")) ||
					languageEditor(m) ||
					passes(m, "llm_qwen38_vision"),
			),
			gap: "no vision replica, no 9B/4B editor Chrome, no box with llm_qwen38_vision",
		},
		{
			work: "Transcription",
			by: ids(
				(m) =>
					isTranscribeReplica(m) ||
					// A vision row can still hold the pass its old image stamped.
					(passes(m, "stt_whisper") && !isVisionFamily(m)),
			),
			gap: "no transcribe replica and no box with stt_whisper=pass",
		},
		{
			work: "Translation (opus-mt / M2M100)",
			by: ids((m) => isVisionFamily(m) || isEditorFamily(m) || machineFamily(m) === "ai-image-video"),
			gap: "no vision, browser-editor or ai-image-video box",
		},
		{
			work: "Face compare",
			by: ids((m) => passes(m, "face_compare") || languageEditor(m)),
			gap: "no box with face_compare and no 9B/4B editor Chrome",
		},
	];
	return rows.map((r) => (r.by.length ? { work: r.work, by: r.by } : r));
}

/** One line per uncovered class, for a tool result or a cron log. */
export function coverageWarnings(machines: CoverageMachine[], now: number): string[] {
	return fleetCoverage(machines, now)
		.filter((r) => r.by.length === 0)
		.map((r) => `no box can take ${r.work}: ${r.gap}`);
}
