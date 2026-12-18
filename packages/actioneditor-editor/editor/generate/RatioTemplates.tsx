"use client";

import {
	AlertTriangle,
	Braces,
	Copy,
	ExternalLink,
	GitFork,
	Layers,
	Loader2,
	Plus,
	RefreshCw,
} from "lucide-react";
import type React from "react";
import { useTranslations } from "use-intl";
import { useCallback, useState } from "react";
import { type TemplateOption, TemplateSelector } from "./controls";

/**
 * One template per target ratio.
 *
 * This is the whole composition step now. The planner used to stack templates
 * into lanes because a single template could not express "intro, then footage
 * of unknown length, then an outro glued to the tail" — clip timing policies
 * can, so a ratio needs exactly one template, laid out at that size.
 *
 * Nothing is auto-reframed between ratios: a 9:16 layout squeezed into 16:9 is
 * never what anyone wanted, so a missing ratio is an error the run refuses on.
 */
export const RatioTemplates: React.FC<{
	/** Selected target ratios, in order. */
	ratioIds: string[];
	templatesByRatio: Record<string, string>;
	templates: TemplateOption[];
	/** Merge keys each template binds, for the per-ratio chips. */
	mergeKeysByTemplateId: Record<string, string[]>;
	refreshing?: boolean;
	onRefresh: () => void;
	onAssign: (ratioId: string, templateId: string) => void | Promise<void>;
	onUnassign: (ratioId: string) => void;
	/** Create a blank template already sized to the ratio. Returns its id. */
	onCreateForRatio: (ratioId: string) => Promise<string>;
	/** Copy an assigned template into another ratio, resized. Returns its id. */
	onCopyToRatio: (fromTemplateId: string, toRatioId: string) => Promise<string>;
	onOpenEditor: (templateId: string, ratioId: string) => void;
	disabled?: boolean;
	currentUserId?: string | null;
	onDeleteTemplate?: (template: TemplateOption) => void | Promise<void>;
	deletingTemplateId?: string | null;
	/** Add a size slot to this group (empty until a template is assigned). */
	onAddRatio?: (ratioId: string) => void;
	addableRatioIds?: string[];
	/** Nested inside the combined Templates card — no outer chrome or size picker. */
	embedded?: boolean;
	/** Per-size auto-update flags. Missing keys are off (grandfather). */
	ratioSync?: Record<string, { autoUpdate: boolean }>;
	onSetAutoUpdate?: (ratioId: string, autoUpdate: boolean) => void;
	/**
	 * Place an empty size with template-component layout from a sibling.
	 * Distinct from Fork (clone + resize, relative positions kept).
	 */
	onAdaptToRatio?: (fromRatio: string, toRatio: string) => Promise<string>;
	/** Group-aware picker labels for templates used on this pipeline. */
	templateMetaById?: Record<string, { title: string; hint?: string }>;
}> = ({
	ratioIds,
	templatesByRatio,
	templates,
	mergeKeysByTemplateId,
	refreshing,
	onRefresh,
	onAssign,
	onUnassign,
	onCreateForRatio,
	onCopyToRatio,
	onOpenEditor,
	disabled,
	currentUserId,
	onDeleteTemplate,
	deletingTemplateId,
	onAddRatio,
	addableRatioIds = [],
	embedded = false,
	ratioSync,
	onSetAutoUpdate,
	onAdaptToRatio,
	templateMetaById,
}) => {
	const t = useTranslations("pipelineGenerate.ratioTemplates");
	const [busyRatio, setBusyRatio] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const run = useCallback(
		async (ratioId: string, action: () => Promise<string>) => {
			setBusyRatio(ratioId);
			setError(null);
			try {
				const id = await action();
				// Persist before opening the editor — if an embedding iframe navigates
				// instead of spawning a tab, the drawer's 800ms autosave is cancelled.
				await onAssign(ratioId, id);
				// Straight into the editor: a blank template is not a finished step,
				// and the point of this card is to get to laying one out.
				onOpenEditor(id, ratioId);
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setBusyRatio(null);
			}
		},
		[onAssign, onOpenEditor],
	);

	// Any assigned template is a candidate to copy from into an empty ratio.
	const assignedElsewhere = (ratioId: string) =>
		Object.entries(templatesByRatio).filter(([r, id]) => r !== ratioId && !!id);

	return (
		<div
			className={
				embedded
					? "space-y-2"
					: "rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2"
			}
		>
			{!embedded && (
				<>
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2 text-10px font-semibold text-text-secondary uppercase tracking-wider">
							<Layers size={12} className="text-primary" /> {t("templates")}
						</div>
						<button
							type="button"
							onClick={onRefresh}
							disabled={refreshing}
							className="flex items-center gap-1 text-9px font-semibold text-text-muted hover:text-text-primary disabled:opacity-50 transition-colors"
							title={t("reloadTitle")}
						>
							{refreshing ? (
								<Loader2 className="w-3 h-3 animate-spin" />
							) : (
								<RefreshCw className="w-3 h-3" />
							)}
							{t("refresh")}
						</button>
					</div>
					<p className="text-9px text-text-muted leading-relaxed">
						{t("intro")}
					</p>
				</>
			)}

			{ratioIds.length === 0 ? (
				<p className="text-9px text-text-muted leading-relaxed">
					{embedded
						? t("emptyEmbedded")
						: t("empty")}
				</p>
			) : (
				<div className="space-y-2">
					{ratioIds.map((ratioId) => {
						const templateId = templatesByRatio[ratioId] ?? "";
						const keys = templateId
							? (mergeKeysByTemplateId[templateId] ?? [])
							: [];
						const busy = busyRatio === ratioId;
						const copySources = assignedElsewhere(ratioId);
						return (
							<div
								key={ratioId}
								className={`rounded-md border p-2 space-y-1.5 ${
									templateId
										? "border-border bg-background-secondary"
										: "border-amber-8/40 bg-amber-9/5"
								}`}
							>
								<div className="flex items-center justify-between gap-2">
									<div className="flex items-center gap-2 min-w-0">
										<span className="text-10px font-bold font-mono text-text-primary">
											{ratioId}
										</span>
										{onSetAutoUpdate && (
											<label
												className="flex items-center gap-1 text-8px text-text-muted"
												title={t("autoUpdateTitle")}
											>
												<input
													type="checkbox"
													checked={ratioSync?.[ratioId]?.autoUpdate === true}
													disabled={disabled || !templateId}
													onChange={(e) =>
														onSetAutoUpdate(ratioId, e.target.checked)
													}
													className="rounded border-border"
												/>
												{t("autoUpdate")}
											</label>
										)}
									</div>
									{templateId ? (
										<div className="flex items-center gap-1">
											<button
												type="button"
												onClick={() => onOpenEditor(templateId, ratioId)}
												className="flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-9px font-semibold text-primary hover:bg-primary/20"
												title={t("loadTitle", { ratio: ratioId })}
											>
												<ExternalLink className="w-2.5 h-2.5" /> {t("load")}
											</button>
											<button
												type="button"
												disabled={busy || disabled}
												onClick={() =>
													run(ratioId, () => onCopyToRatio(templateId, ratioId))
												}
												className="flex items-center gap-1 text-9px font-semibold text-primary hover:underline disabled:opacity-50"
												title={t("forkTitle")}
											>
												{busy ? (
													<Loader2 className="w-2.5 h-2.5 animate-spin" />
												) : (
													<GitFork className="w-2.5 h-2.5" />
												)}
												{t("fork")}
											</button>
											<button
												type="button"
												onClick={() => onUnassign(ratioId)}
												disabled={disabled}
												className="text-9px font-semibold text-text-muted hover:text-red-11 disabled:opacity-50"
												title={t("clearTitle")}
											>
												{t("clear")}
											</button>
										</div>
									) : (
										<span className="flex items-center gap-1 text-9px text-amber-11">
											<AlertTriangle className="w-2.5 h-2.5" /> {t("needsTemplate")}
										</span>
									)}
								</div>

								<TemplateSelector
									value={templateId}
									templates={templates}
									placeholder={t("pickerPlaceholder", { ratio: ratioId })}
									onChange={(id) => onAssign(ratioId, id)}
									onCreateNew={() =>
										run(ratioId, () => onCreateForRatio(ratioId))
									}
									onOpen={(id) => onOpenEditor(id, ratioId)}
									onFork={(id) =>
										run(ratioId, () => onCopyToRatio(id, ratioId))
									}
									busy={busy}
									currentUserId={currentUserId}
									onDelete={onDeleteTemplate}
									deletingId={deletingTemplateId}
									metaById={templateMetaById}
								/>

								<div className="flex flex-wrap items-center gap-1">
									<button
										type="button"
										data-tour="template-blank"
										disabled={busy || disabled}
										onClick={() =>
											run(ratioId, () => onCreateForRatio(ratioId))
										}
										className="flex items-center gap-1 px-1.5 py-1 rounded border border-border bg-background-tertiary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-50"
									>
										{busy ? (
											<Loader2 className="w-2.5 h-2.5 animate-spin" />
										) : (
											<Plus className="w-2.5 h-2.5" />
										)}
										{t("blankAt", { ratio: ratioId })}
									</button>
									{copySources.map(([fromRatio, fromId]) => (
										<span key={fromRatio} className="inline-flex items-center gap-1">
											{onAdaptToRatio && !templateId && !!fromId && (
												<button
													type="button"
													disabled={busy || disabled}
													onClick={() =>
														run(ratioId, () =>
															onAdaptToRatio(fromRatio, ratioId),
														)
													}
													title={t("makeTitle", { from: fromRatio })}
													className="flex items-center gap-1 px-1.5 py-1 rounded border border-primary/30 bg-primary/10 text-9px font-semibold text-primary hover:bg-primary/20 transition-colors disabled:opacity-50"
												>
													{busy ? (
														<Loader2 className="w-2.5 h-2.5 animate-spin" />
													) : (
														<Layers className="w-2.5 h-2.5" />
													)}
													{copySources.length > 1
														? t("makeFrom", { ratio: ratioId, from: fromRatio })
														: t("make", { ratio: ratioId })}
												</button>
											)}
											<button
												type="button"
												disabled={busy || disabled}
												onClick={() =>
													run(ratioId, () => onCopyToRatio(fromId, ratioId))
												}
												title={t("copyTitle", { from: fromRatio })}
												className="flex items-center gap-1 px-1.5 py-1 rounded border border-border bg-background-tertiary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-50"
											>
												<Copy className="w-2.5 h-2.5" />{" "}
												{copySources.length > 1
													? t("forkFrom", { ratio: ratioId, from: fromRatio })
													: t("forkRatio", { ratio: ratioId })}
											</button>
										</span>
									))}
								</div>

								{keys.length > 0 && (
									<div className="flex flex-wrap items-center gap-1">
										<Braces size={9} className="text-amber-11 shrink-0" />
										{keys.map((key) => (
											<span
												key={key}
												className="px-1 rounded bg-amber-9/15 border border-amber-8/30 text-8px font-mono text-amber-11"
											>
												{key}
											</span>
										))}
									</div>
								)}
								{templateId && keys.length === 0 && (
									<p className="text-8px text-text-muted leading-tight">
										{t("noMergeFields")}
									</p>
								)}
							</div>
						);
					})}
				</div>
			)}

			{!embedded && onAddRatio && addableRatioIds.length > 0 && (
				<label className="flex items-center gap-1.5 text-9px text-text-secondary">
					<Plus className="w-2.5 h-2.5 text-primary" />
					{t("addSize")}
					<select
						value=""
						disabled={disabled}
						onChange={(e) => {
							const id = e.target.value;
							if (id) onAddRatio(id);
						}}
						className="flex-1 rounded border border-border bg-background-secondary px-1.5 py-1 text-10px text-text-primary outline-none focus:border-primary disabled:opacity-50"
					>
						<option value="">{t("chooseRatio")}</option>
						{addableRatioIds.map((id) => (
							<option key={id} value={id}>
								{id}
							</option>
						))}
					</select>
				</label>
			)}

			{error && (
				<p className="text-9px text-red-11 leading-relaxed">{error}</p>
			)}
		</div>
	);
};

export default RatioTemplates;
