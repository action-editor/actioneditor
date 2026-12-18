import React, { useState, useEffect, useCallback, useMemo } from "react";
import { Loader2, RectangleHorizontal } from "lucide-react";
import { useProjectStore } from "../stores/project-store";
import { useEditorTemplateId } from "./editor-template-id";
import { getEditorHost } from "@/packages/editor-host";
import { buildEditorApiContext } from "./generate/controls";
import { getHostOpenTemplate } from "./host-open-template";
import { openEditorTab } from "../services/editor-tabs";
import {
	ratioVariantsForTemplate,
	type GroupRatioVariant,
} from "@/lib/bulk-generate/template-groups";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface RatioVariant {
	/** Ratio label (e.g. "9:16"), or null for a single "source" variant. */
	ratio: string | null;
	templateId: string;
}

interface QueueItem {
	template_id?: string | null;
	social_meta?: {
		clip_group_id?: string;
		reframe_ratio?: string;
		[key: string]: unknown;
	} | null;
}

export interface AspectRatioBarPipeline {
	id?: string;
	generation_settings?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** Preferred display order for common ratios; unknown ratios sort last. */
const RATIO_ORDER = ["9:16", "2:3", "4:5", "3:4", "1:1", "3:2", "4:3", "16:9", "21:9"];
function ratioSortKey(ratio: string | null): number {
	if (!ratio) return RATIO_ORDER.length + 1;
	const i = RATIO_ORDER.indexOf(ratio);
	return i === -1 ? RATIO_ORDER.length : i;
}

function gcd(a: number, b: number): number {
	return b === 0 ? a : gcd(b, a % b);
}

/** Reduce raw canvas dimensions to a "w:h" ratio label (e.g. 1080x1920 -> "9:16"). */
function ratioLabelFromDims(w?: number, h?: number): string | null {
	if (!w || !h) return null;
	const g = gcd(Math.round(w), Math.round(h)) || 1;
	return `${Math.round(w / g)}:${Math.round(h / g)}`;
}

function toBarVariants(rows: GroupRatioVariant[]): RatioVariant[] {
	return rows.map((v) => ({ ratio: v.ratio, templateId: v.templateId }));
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

/**
 * Header above the preview. Prefers the other aspect-ratio templates in the
 * same Generate template group so you can jump 9:16 ↔ 16:9 without leaving
 * the editor. Falls back to generated clip-group variants, then the open
 * canvas size.
 */
export const AspectRatioBar: React.FC<{
	pipelines?: AspectRatioBarPipeline[];
}> = ({ pipelines = [] }) => {
	const templateId = useEditorTemplateId();
	const [queueVariants, setQueueVariants] = useState<RatioVariant[]>([]);
	const [switchingId, setSwitchingId] = useState<string | null>(null);
	const [lineageHint, setLineageHint] = useState<{
		templateGroupId?: string;
		pipelineId?: string;
	}>({});

	const projectSettings = useProjectStore((s) => s.project?.settings);
	const projectRatioLabel = useMemo(
		() => ratioLabelFromDims(projectSettings?.width, projectSettings?.height),
		[projectSettings?.width, projectSettings?.height],
	);

	const groupVariants = useMemo(() => {
		if (!templateId) return [];
		return toBarVariants(
			ratioVariantsForTemplate(pipelines, {
				templateId,
				templateGroupId: lineageHint.templateGroupId,
				pipelineId: lineageHint.pipelineId,
			}),
		);
	}, [pipelines, templateId, lineageHint]);

	useEffect(() => {
		setLineageHint({});
		setQueueVariants([]);
	}, [templateId]);

	useEffect(() => {
		if (!getEditorHost().libraries.account || !templateId || pipelines.length === 0) return;
		if (ratioVariantsForTemplate(pipelines, { templateId }).length > 0) return;
		let cancelled = false;
		(async () => {
			try {
				const ctx = buildEditorApiContext();
				const qs = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
				const res = await fetch(
					`${ctx.templatesApiBase}/${encodeURIComponent(templateId)}${qs}`,
					{ credentials: "include" },
				);
				if (!res.ok) return;
				const j = (await res.json()) as {
					pipeline_id?: unknown;
					template_group_id?: unknown;
				};
				if (cancelled) return;
				setLineageHint({
					pipelineId:
						typeof j.pipeline_id === "string" ? j.pipeline_id : undefined,
					templateGroupId:
						typeof j.template_group_id === "string"
							? j.template_group_id
							: undefined,
				});
			} catch (err) {
				console.warn("[AspectRatioBar] Failed to load template group:", err);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [templateId, pipelines]);

	useEffect(() => {
		if (!getEditorHost().libraries.account || !templateId) return;
		if (groupVariants.length > 0) return;

		let cancelled = false;
		(async () => {
			try {
				const res = await fetch("/api/pipeline-queue?limit=200", {
					credentials: "include",
				});
				if (!res.ok) return;
				const { items } = (await res.json()) as { items?: QueueItem[] };
				const rows = items ?? [];

				const current = rows.find((it) => it.template_id === templateId);
				if (!current) return;

				const groupId = current.social_meta?.clip_group_id;

				let next: RatioVariant[];
				if (groupId) {
					const byRatio = new Map<string, string>();
					for (const it of rows) {
						if (it.social_meta?.clip_group_id !== groupId) continue;
						const ratio = it.social_meta?.reframe_ratio;
						if (!ratio || !it.template_id) continue;
						if (!byRatio.has(ratio)) byRatio.set(ratio, it.template_id);
					}
					next = Array.from(byRatio, ([ratio, tid]) => ({
						ratio,
						templateId: tid,
					}));
				} else {
					next = [
						{
							ratio: current.social_meta?.reframe_ratio ?? null,
							templateId: current.template_id as string,
						},
					];
				}

				next.sort((a, b) => ratioSortKey(a.ratio) - ratioSortKey(b.ratio));
				if (!cancelled && next.length >= 1) setQueueVariants(next);
			} catch (err) {
				console.warn("[AspectRatioBar] Failed to load ratio variants:", err);
			}
		})();

		return () => {
			cancelled = true;
		};
	}, [templateId, groupVariants.length]);

	const handleSwitch = useCallback(
		async (variant: RatioVariant) => {
			if (variant.templateId === templateId || switchingId) return;
			if (!getHostOpenTemplate()) return;
			setSwitchingId(variant.templateId);
			try {
				// Each ratio is its own template, so switching ratio opens (or returns
				// to) that ratio's session rather than reusing this one.
				await openEditorTab({
					templateId: variant.templateId,
					title: variant.ratio,
				});
			} catch (err) {
				console.warn("[AspectRatioBar] Failed to switch template:", err);
				setSwitchingId(null);
			}
		},
		[templateId, switchingId],
	);

	const variants =
		groupVariants.length > 0
			? groupVariants
			: queueVariants.length > 0
				? queueVariants
				: templateId && projectRatioLabel
					? [{ ratio: projectRatioLabel, templateId }]
					: [];

	if (variants.length < 1) return null;

	const isSingle = variants.length === 1;
	const anyActive = variants.some((v) => v.templateId === templateId);

	return (
		<div data-tour="aspect-ratio-bar" className="shrink-0 flex items-center gap-2 px-4 py-2">
			<span className="flex items-center gap-1.5 text-11px font-medium text-text-muted uppercase tracking-wider">
				<RectangleHorizontal size={13} />
				{isSingle ? "Aspect ratio" : "Aspect ratios"}
			</span>
			<div className="flex items-center gap-1.5">
				{variants.map((variant) => {
					const isActive =
						variant.templateId === templateId ||
						(!anyActive && variant.ratio === projectRatioLabel);
					const isSwitching = switchingId === variant.templateId;
					const label = variant.ratio ?? projectRatioLabel ?? "Video";
					return (
						<button
							key={`${variant.ratio ?? "src"}:${variant.templateId}`}
							type="button"
							title={
								isActive
									? `Currently viewing ${label}`
									: `Open the ${label} template in this group`
							}
							onClick={() => handleSwitch(variant)}
							disabled={isActive || switchingId !== null}
							className={`
                flex items-center gap-1.5 px-2.5 py-1 rounded-md text-1 font-medium
                transition-all duration-150 disabled:cursor-default
                ${
									isActive
										? "bg-primary/20 text-primary ring-1 ring-primary/40"
										: "text-text-secondary hover:text-text-primary hover:bg-background-tertiary disabled:opacity-60"
								}
              `}
						>
							{isSwitching ? (
								<Loader2 size={12} className="animate-spin" />
							) : (
								<span className="tabular-nums">{label}</span>
							)}
						</button>
					);
				})}
			</div>
		</div>
	);
};

export default AspectRatioBar;
