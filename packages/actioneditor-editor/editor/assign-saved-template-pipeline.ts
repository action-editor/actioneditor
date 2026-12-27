/**
 * Persist `assignSavedTemplate` onto the pipeline currently selected in the
 * editor. The Generate drawer registers a listener so local state updates
 * before the PATCH (otherwise a pending autosave can omit the new group).
 */

import { readActiveRail } from "@/lib/editor/active-rail";
import { isLocalPipelineId } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import {
	type AssignSavedTemplateAction,
	assignSavedTemplate,
} from "@/lib/bulk-generate/assign-saved-template";
import {
	type BulkGenerateConfig,
	normalizeBulkGenerate,
	type TemplateGroup,
} from "@/lib/bulk-generate/types";
import { getMcpRelayPipelineId } from "@/packages/actioneditor-editor/services/mcp-relay-client";
import { useGenerateVideoStore } from "@/packages/actioneditor-editor/stores/generate-video-store";

export type AssignSavedTemplateEvent = {
	pipelineId: string;
	action: AssignSavedTemplateAction;
	groupId: string;
	group: TemplateGroup;
	bulk: BulkGenerateConfig;
	/** false: the group joined and the pipeline's selected one stayed. Left out, the group is the selected one. */
	selected?: boolean;
};

type Listener = (event: AssignSavedTemplateEvent) => void;

let listener: Listener | null = null;

export function registerAssignSavedTemplateListener(fn: Listener | null): void {
	listener = fn;
}

export function notifyAssignSavedTemplate(event: AssignSavedTemplateEvent): void {
	listener?.(event);
}

/** The pipeline selected in this editor: the Generate store, the agent's, else the rail's remembered one. */
export function resolveSelectedPipelineId(): string | null {
	try {
		const fromStore = useGenerateVideoStore.getState().pipelineId?.trim();
		if (fromStore) return fromStore;
		const fromRelay = getMcpRelayPipelineId()?.trim();
		if (fromRelay) return fromRelay;
		if (getEditorHost().libraries.account) {
			const saved = readActiveRail("pipeline", "account")?.trim();
			if (saved) return saved;
		}
	} catch {
		/* private mode / SSR */
	}
	return null;
}

export type AssignSavedTemplateResult = {
	action: AssignSavedTemplateAction | "skipped";
	pipelineId: string | null;
	groupId?: string;
	adapted?: Array<{ ratio: string; templateId: string }>;
};

/** Skip when this id is the open row-fork / instance — those are not group masters. */
export async function maybeAssignSavedTemplateToSelectedPipeline(
	opts: Parameters<typeof assignSavedTemplateToSelectedPipeline>[0],
): Promise<AssignSavedTemplateResult> {
	try {
		const { getOpenTemplateLineage } = await import("./open-template-lineage");
		const open = getOpenTemplateLineage();
		if (
			open.templateId === opts.templateId &&
			(open.kind === "fork" || open.kind === "instance")
		) {
			return { action: "skipped", pipelineId: null };
		}
	} catch {
		/* lineage module unavailable */
	}
	return assignSavedTemplateToSelectedPipeline(opts);
}

export async function assignSavedTemplateToSelectedPipeline(opts: {
	templateId: string;
	name: string;
	ratioId: string;
	pipelineId?: string | null;
	/** A save nobody asked for: leave the pipeline's selected group alone (lib/bulk-generate/assign-saved-template.ts). */
	keepSelection?: boolean;
}): Promise<AssignSavedTemplateResult> {
	const templateId = opts.templateId.trim();
	if (!templateId) return { action: "skipped", pipelineId: null };
	const pipelineId =
		opts.pipelineId?.trim() ||
		resolveSelectedPipelineId() ||
		null;
	if (!pipelineId) return { action: "skipped", pipelineId: null };

	// A pipeline saved in this browser: same grouping, written to IndexedDB.
	if (isLocalPipelineId(pipelineId)) {
		const { patchLocalPipeline, readLocalPipeline } = await import("../services/local-pipelines");
		const row = await readLocalPipeline(pipelineId);
		if (!row) return { action: "skipped", pipelineId };
		const result = assignSavedTemplate(
			normalizeBulkGenerate(
				(row.generation_settings as { bulkGenerate?: BulkGenerateConfig }).bulkGenerate,
			),
			{ templateId, name: opts.name, ratioId: opts.ratioId, keepSelection: opts.keepSelection },
		);
		listener?.({
			pipelineId,
			action: result.action,
			groupId: result.groupId,
			group: result.group,
			bulk: result.bulk,
			selected: result.selected,
		});
		if (result.action === "new-group") {
			await patchLocalPipeline(pipelineId, { generationSettings: { bulkGenerate: result.bulk } });
		}
		return { action: result.action, pipelineId, groupId: result.groupId };
	}

	// A guest has no account pipelines.
	if (!getEditorHost().libraries.account) return { action: "skipped", pipelineId };

	try {
		const res = await fetch("/api/pipeline-configs", { credentials: "include" });
		if (!res.ok) return { action: "skipped", pipelineId };
		const data = (await res.json()) as {
			configs?: Array<{
				id: string;
				generation_settings?: { bulkGenerate?: BulkGenerateConfig };
			}>;
		};
		const cfg = (data.configs ?? []).find((c) => c.id === pipelineId);
		if (!cfg) return { action: "skipped", pipelineId };

		const result = assignSavedTemplate(
			normalizeBulkGenerate(cfg.generation_settings?.bulkGenerate),
			{
				templateId,
				name: opts.name,
				ratioId: opts.ratioId,
				keepSelection: opts.keepSelection,
			},
		);

		listener?.({
			pipelineId,
			action: result.action,
			groupId: result.groupId,
			group: result.group,
			bulk: result.bulk,
			selected: result.selected,
		});

		if (result.action === "new-group") {
			const patchRes = await fetch("/api/pipeline-configs", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({
					id: pipelineId,
					generationSettings: { bulkGenerate: result.bulk },
				}),
			});
			if (!patchRes.ok) {
				console.warn(
					"[assign-saved-template] pipeline PATCH failed:",
					patchRes.status,
				);
			}
		}

		let adapted: Array<{ ratio: string; templateId: string }> | undefined;
		try {
			const { requestRatioAdapt } = await import("./adapt-group-ratio");
			// A new video fills only the ratio it was authored at. Filling the
			// pipeline's other sizes here minted a second, lower-resolution copy
			// (a 4K 9:16 became a 1080p 16:9) that was not the other video.
			if (result.action === "unchanged") {
				const recomposed = await requestRatioAdapt({
					pipelineId,
					groupId: result.groupId,
					mode: "recompose-from",
					fromRatio: opts.ratioId,
					skipRatio: opts.ratioId,
					updateScenes: true,
				});
				if (recomposed.ok && recomposed.adapted?.length) {
					adapted = recomposed.adapted;
					if (recomposed.bulkGenerate) {
						listener?.({
							pipelineId,
							action: result.action,
							groupId: result.groupId,
							group: recomposed.group ?? result.group,
							bulk: recomposed.bulkGenerate,
							selected: result.selected,
						});
					}
				}
			}
		} catch (err) {
			console.warn("[assign-saved-template] ratio adapt failed:", err);
		}

		return {
			action: result.action,
			pipelineId,
			groupId: result.groupId,
			adapted,
		};
	} catch (err) {
		console.warn("[assign-saved-template] failed:", err);
		return { action: "skipped", pipelineId };
	}
}
