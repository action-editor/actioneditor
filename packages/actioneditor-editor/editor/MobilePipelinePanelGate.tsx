"use client";

import { Folder, ListVideo, Loader2, Plus } from "lucide-react";
import { useTranslations } from "use-intl";
import { guestSignInHref } from "@/lib/editor/session";
import type {
	PipelinePanelBlock,
	PipelinePanelId,
} from "./mobile-pipeline-panels";

const PANEL_ICON = {
	pipeline: Folder,
	review: ListVideo,
} as const;

/**
 * The phone's Pipeline or Review Queue panel when it cannot open on a pipeline
 * yet (mobile-pipeline-panels.ts decides which case this is). Every case says
 * what is missing and has a button that fixes it.
 */
export function MobilePipelinePanelGate({
	panel,
	block,
	pipelines,
	loading,
	creating,
	onSelect,
	onCreate,
	onOpenPipeline,
}: {
	panel: PipelinePanelId;
	block: Exclude<PipelinePanelBlock, null>;
	pipelines: ReadonlyArray<{ id: string; name: string; local?: boolean }>;
	loading: boolean;
	creating: boolean;
	/** Select a pipeline; the panel stays open and shows it. */
	onSelect: (id: string) => void;
	/** Make a pipeline and select it. */
	onCreate: () => void;
	/** Show the selected pipeline's settings (where it can be saved to the account). */
	onOpenPipeline?: () => void;
}) {
	const t = useTranslations("editorPanelsB.mobilePipelinePanelGate");
	if (block === "pick") {
		const Icon = PANEL_ICON[panel];
		return (
			<div
				data-pipeline-panel-gate="pick"
				className="w-full h-full overflow-y-auto p-4 space-y-3"
			>
				<div className="flex items-center gap-2 text-2 font-semibold text-text-primary">
					<Icon size={16} className="text-text-secondary" />
					{panel === "pipeline" ? t("pickPipeline") : t("pickPipelineFirst")}
				</div>
				<p className="text-1 text-text-muted">{t(`purpose.${panel}`)}</p>
				{loading ? (
					<p className="flex items-center gap-2 text-1 text-text-muted">
						<Loader2 size={12} className="animate-spin" />
						{t("loadingPipelines")}
					</p>
				) : pipelines.length > 0 ? (
					<ul className="space-y-1">
						{pipelines.map((p) => (
							<li key={p.id}>
								<button
									type="button"
									onClick={() => onSelect(p.id)}
									className="w-full flex items-center gap-2 px-3 py-2 rounded-lg border border-border bg-background-secondary text-left text-2 text-text-primary hover:bg-background-tertiary transition-colors"
								>
									<Folder size={14} className="shrink-0 text-text-secondary" />
									<span className="flex-1 min-w-0 truncate">
										{p.name || t("untitledPipeline")}
									</span>
									{p.local ? (
										<span className="shrink-0 text-10px text-text-muted">
											{t("onThisDevice")}
										</span>
									) : null}
								</button>
							</li>
						))}
					</ul>
				) : (
					<p className="text-1 text-text-muted">{t("noPipelinesYet")}</p>
				)}
				<button
					type="button"
					onClick={onCreate}
					disabled={creating}
					className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-primary text-2 font-semibold text-primary-foreground hover:bg-primary/80 disabled:opacity-50 transition-colors"
				>
					{creating ? (
						<Loader2 size={14} className="animate-spin" />
					) : (
						<Plus size={14} />
					)}
					{creating ? t("makingPipeline") : t("newPipeline")}
				</button>
			</div>
		);
	}

	return (
		<PipelineAccountNote
			panel={panel}
			block={block}
			onOpenPipeline={onOpenPipeline}
		/>
	);
}

/**
 * The Review Queue on a pipeline nothing on the server holds: a guest's,
 * or one saved on this device only. Also the pipeline settings' own "To review"
 * section, which showed a guest nothing and a pipeline saved on this device "No
 * videos to review", as if its queue were only empty. There the settings are
 * already open, so it is given no `onOpenPipeline`.
 */
export function PipelineAccountNote({
	panel,
	block,
	onOpenPipeline,
}: {
	panel: PipelinePanelId;
	block: "signup" | "device-only";
	/** Show the pipeline's settings, where it can be saved to the account. */
	onOpenPipeline?: () => void;
}) {
	const t = useTranslations("editorPanelsB.mobilePipelinePanelGate");
	const Icon = PANEL_ICON[panel];
	const name = t(`panelName.${panel}`);
	const reason = panel === "pipeline" ? "" : t(`deviceOnlyReason.${panel}`);
	return (
		<div
			data-pipeline-panel-gate={block}
			className="w-full h-full overflow-y-auto p-4 space-y-3"
		>
			<div className="flex items-center gap-2 text-2 font-semibold text-text-primary">
				<Icon size={16} className="text-text-secondary" />
				{block === "signup"
					? t("needsFreeAccount", { name })
					: t("pipelineHasNo", { name })}
			</div>
			<p className="text-1 text-text-muted">
				{reason ? `${reason} ` : ""}
				{t("savedOnDeviceOnly", { name })}
			</p>
			{block === "signup" ? (
				<>
					<p className="text-1 text-text-muted">
						{t("freeAccountKeeps")}
					</p>
					<a
						href={guestSignInHref()}
						className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-primary text-2 font-semibold text-primary-foreground hover:bg-primary/80 transition-colors"
					>
						{t("signUpFree")}
					</a>
				</>
			) : onOpenPipeline ? (
				<p className="text-1 text-text-muted">
					{t("openAndSave")}
				</p>
			) : (
				<p className="text-1 text-text-muted">
					{t("pressSave")}
				</p>
			)}
			{onOpenPipeline ? (
				<button
					type="button"
					onClick={onOpenPipeline}
					className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-border bg-background-secondary text-2 text-text-primary hover:bg-background-tertiary transition-colors"
				>
					<Folder size={14} />
					{t("openPipelineSettings")}
				</button>
			) : null}
		</div>
	);
}
