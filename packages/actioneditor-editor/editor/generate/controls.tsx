/**
 * controls.tsx — the Generate tab's settings controls.
 *
 * Extracted from the retired BulkGeneratePlanner unchanged: aspect ratios,
 * clip length, the default-field chip editor, the liked-clip picker and the
 * searchable template dropdown are all orthogonal to how a video is composed,
 * so they survived the move from stacked slides to one template per ratio.
 */

import {
	Check,
	ChevronDown,
	Crop,
	ExternalLink,
	GitFork,
	Plus,
	Scissors,
	Search,
	Send,
	Trash2,
	X,
} from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import {
	REFRAME_PLATFORM_SHORTCUTS,
	REFRAME_RATIO_PRESETS,
} from "@/lib/pipeline/pipeline-settings";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type { BulkGenerateContext } from "@/lib/bulk-generate/combine";
import {
	clipIdeaExcerpt,
	type LikedClip,
} from "@/lib/bulk-generate/liked-clips";
import {
	type ApiExportConfig,
	emptyApiExport,
	type RatioOutput,
	type ReframeSettings,
	scaleRatioToQuality,
} from "@/lib/bulk-generate/types";
export {
	effectiveOutputQuality,
	ratioDimensions,
	resolveGenerateRatios,
} from "./ratio-dimensions";

export const OUTPUT_QUALITY_OPTIONS: {
	id: ReframeSettings["outputQuality"];
	label: string;
}[] = [
	{ id: "4k", label: "4K" },
	{ id: "1440p", label: "1440p" },
	{ id: "1080p", label: "1080p" },
	{ id: "720p", label: "720p" },
	{ id: "auto", label: "Auto" },
];

/** Resolve the concrete target ratios (scaled to quality) from reframe settings. */
export function resolveRatios(reframe: ReframeSettings): RatioOutput[] {
	if (!reframe.enabled || reframe.targetRatios.length === 0) return [];
	const out: RatioOutput[] = [];
	for (const id of reframe.targetRatios) {
		const preset = REFRAME_RATIO_PRESETS.find((p) => p.id === id);
		if (!preset) continue;
		const { width, height } = scaleRatioToQuality(
			preset.w,
			preset.h,
			reframe.outputQuality,
		);
		out.push({ id, width, height });
	}
	return out;
}

/** Ratio descriptions and platform shortcuts, shown from the messages by id (the data keeps the English). */
const RATIO_KEYS: Record<string, string> = {
	"9:16": "r9x16",
	"2:3": "r2x3",
	"1:1": "r1x1",
	"4:5": "r4x5",
	"3:2": "r3x2",
	"4:3": "r4x3",
	"16:9": "r16x9",
	"21:9": "r21x9",
};
const SHORTCUT_KEYS: Record<string, string> = {
	"TikTok / Reels": "tiktokReels",
	"Instagram Feed": "instagramFeed",
	YouTube: "youtube",
	"All Platforms": "allPlatforms",
};

export interface TemplateOption {
	id: string;
	name: string;
	is_builtin?: boolean;
	user_id?: string | null;
}

/* ------------------------------------------------------------------ */
/*  Editor context (app or GHL surface)                                */
/* ------------------------------------------------------------------ */

export interface EditorApiContext extends BulkGenerateContext {
	editorUrlPrefix: string;
}

/** The template routes for this surface; they take no experience id. */
export function buildEditorApiContext(): EditorApiContext {
	const isGhl = typeof window !== "undefined" && window.location.pathname.startsWith("/ext");
	if (isGhl) {
		const apiQs = new URLSearchParams(window.location.search);
		const query = new URLSearchParams(apiQs);
		return {
			templatesApiBase: "/api/ghl/shotstack-templates",
			templatesApiQuery: query.toString(),
			editorUrlPrefix: "/ext/media/editor",
		};
	}
	return {
		templatesApiBase: "/api/editor/shotstack-templates",
		templatesApiQuery: "",
		editorUrlPrefix: `/app/media/editor`,
	};
}

/**
 * Full MediaEditorContext (with the render/upload endpoints) needed to render a
 * generated template to a hosted MP4. Mirrors the context built by the Sources
 * tab's clip-ideas panel so Bulk Generate uses the same GHL-first / Supabase
 * fallback upload path.
 */
export function buildFullEditorContext(): MediaEditorContext {
	const isGhl = typeof window !== "undefined" && window.location.pathname.startsWith("/ext");
	if (isGhl) {
		const apiQs = new URLSearchParams(window.location.search);
		const locationId = apiQs.get("locationId") || apiQs.get("location_id") || "";
		const companyId = apiQs.get("companyId") || apiQs.get("company_id") || "";
		const query = new URLSearchParams(apiQs);
		return {
			templatesApiBase: "/api/ghl/shotstack-templates",
			templatesApiQuery: query.toString(),
			browserRenderUrl: "/api/ghl/shotstack/browser-render",
			browserRenderFields: {
				...(locationId ? { locationId } : {}),
				...(companyId ? { companyId } : {}),
			},
			editorUrlPrefix: "/ext/media/editor",
			backUrl: `/ext/media${typeof window !== "undefined" ? window.location.search : ""}`,
			imageUploadUrl: "/api/ghl/shotstack-templates/upload-image",
			videoUploadUrl: "/api/ghl/shotstack-templates/upload-video",
			presignedUploadUrl: "/api/ghl/shotstack/presigned-upload",
			confirmUploadUrl: "/api/ghl/shotstack/confirm-upload",
			resolveUploadTargetUrl: "/api/ghl/shotstack/resolve-upload-target",
		};
	}
	return {
		templatesApiBase: "/api/editor/shotstack-templates",
		templatesApiQuery: "",
		browserRenderUrl: "/api/editor/shotstack/browser-render",
		browserRenderFields: {},
		editorUrlPrefix: `/app/media/editor`,
		backUrl: `/app/media`,
		imageUploadUrl: "/api/editor/shotstack-templates/upload-image",
		videoUploadUrl: "/api/editor/shotstack-templates/upload-video",
		presignedUploadUrl: "/api/editor/shotstack/presigned-upload",
		confirmUploadUrl: "/api/editor/shotstack/confirm-upload",
		resolveUploadTargetUrl: "/api/editor/shotstack/resolve-upload-target",
	};
}

/* ------------------------------------------------------------------ */
/*  Template selector (searchable + create-new)                        */
/* ------------------------------------------------------------------ */

function templateOptionOwned(
	template: TemplateOption,
	currentUserId?: string | null,
): boolean {
	return (
		!!currentUserId &&
		!!template.user_id &&
		template.user_id === currentUserId &&
		!template.is_builtin
	);
}

export const TemplateSelector: React.FC<{
	value: string;
	onChange: (id: string) => void;
	templates: TemplateOption[];
	onCreateNew: () => void;
	placeholder?: string;
	currentUserId?: string | null;
	onDelete?: (template: TemplateOption) => void | Promise<void>;
	deletingId?: string | null;
	/** Open the template in the editor without changing this slot. */
	onOpen?: (templateId: string) => void;
	/** Clone the template into this slot (resize + assign + edit). */
	onFork?: (templateId: string) => void;
	busy?: boolean;
	/** Group-aware title/hint so identical stored names stay distinguishable. */
	metaById?: Record<string, { title: string; hint?: string }>;
}> = ({
	value,
	onChange,
	templates,
	onCreateNew,
	placeholder,
	currentUserId,
	onDelete,
	deletingId,
	onOpen,
	onFork,
	busy,
	metaById,
}) => {
	const t = useTranslations("generate.controls.templateSelector");
	const [isOpen, setIsOpen] = useState(false);
	const [searchTerm, setSearchTerm] = useState("");
	const wrapperRef = useRef<HTMLDivElement>(null);

	const currentTemplate = templates.find((tpl) => tpl.id === value);
	const currentMeta = currentTemplate
		? metaById?.[currentTemplate.id]
		: undefined;
	const filtered = templates.filter((tpl) => {
		const q = searchTerm.toLowerCase();
		if (tpl.name.toLowerCase().includes(q)) return true;
		const meta = metaById?.[tpl.id];
		return (
			(meta?.title ?? "").toLowerCase().includes(q) ||
			(meta?.hint ?? "").toLowerCase().includes(q)
		);
	});

	useEffect(() => {
		function handleClickOutside(event: MouseEvent) {
			if (
				wrapperRef.current &&
				!wrapperRef.current.contains(event.target as Node)
			) {
				setIsOpen(false);
			}
		}
		document.addEventListener("mousedown", handleClickOutside);
		return () => document.removeEventListener("mousedown", handleClickOutside);
	}, []);

	return (
		<div className="relative" ref={wrapperRef}>
			<button
				type="button"
				onClick={() => setIsOpen(!isOpen)}
				className="w-full px-2 py-1.5 border border-border rounded text-1 bg-background-secondary hover:bg-background-tertiary transition-colors flex justify-between items-center"
			>
				<span className="truncate text-text-primary font-medium">
					{currentTemplate
						? (currentMeta?.title ?? currentTemplate.name)
						: (placeholder ?? t("placeholder"))}
				</span>
				<ChevronDown
					className={`w-3.5 h-3.5 text-text-muted transition-transform ${isOpen ? "rotate-180" : ""}`}
				/>
			</button>

			{isOpen && (
				<div className="absolute z-(--layer-float) top-full left-0 right-0 mt-1 bg-background-secondary border border-border shadow-xl rounded-md flex flex-col max-h-56 overflow-hidden">
					<div className="p-1.5 border-b border-border">
						<div className="relative">
							<Search className="absolute left-2 top-1.5 w-3 h-3 text-text-muted" />
							<input
								autoFocus
								type="text"
								placeholder={t("search")}
								value={searchTerm}
								onChange={(e) => setSearchTerm(e.target.value)}
								className="w-full pl-6 pr-2 py-1 text-1 bg-background-tertiary border border-border rounded outline-none focus:ring-1 focus:ring-primary/50 text-text-primary"
								onClick={(e) => e.stopPropagation()}
							/>
						</div>
					</div>
					<div className="overflow-y-auto scrollbar-thin flex-1 py-1">
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								setIsOpen(false);
								setSearchTerm("");
								onCreateNew();
							}}
							className="w-full text-left px-2.5 py-1.5 text-1 text-primary hover:bg-primary/10 cursor-pointer flex items-center gap-1.5 font-medium border-b border-border"
						>
							<Plus className="w-3 h-3" /> {t("newBlank")}
						</button>
						{filtered.length > 0 ? (
							filtered.map((template) => (
								<div
									key={template.id}
									className="flex items-center gap-0.5 hover:bg-primary/10"
								>
									<button
										type="button"
										title={t("loadAsIs")}
										onClick={(e) => {
											e.stopPropagation();
											onChange(template.id);
											setIsOpen(false);
											setSearchTerm("");
										}}
										className="flex-1 min-w-0 text-left px-2.5 py-1.5 text-1 text-text-secondary hover:text-text-primary cursor-pointer truncate transition-colors"
									>
										<span className="block truncate">
											{metaById?.[template.id]?.title ?? template.name}
										</span>
										{metaById?.[template.id]?.hint ? (
											<span className="block truncate text-9px text-text-muted">
												{metaById[template.id].hint}
											</span>
										) : null}
									</button>
									{onOpen ? (
										<button
											type="button"
											title={t("openTitle", { name: template.name })}
											aria-label={t("openLabel", { name: template.name })}
											onClick={(e) => {
												e.stopPropagation();
												setIsOpen(false);
												onOpen(template.id);
											}}
											className="shrink-0 p-1.5 rounded text-text-muted hover:text-primary"
										>
											<ExternalLink className="w-3 h-3" />
										</button>
									) : null}
									{onFork ? (
										<button
											type="button"
											disabled={busy}
											title={t("forkTitle", { name: template.name })}
											aria-label={t("forkLabel", { name: template.name })}
											onClick={(e) => {
												e.stopPropagation();
												setIsOpen(false);
												setSearchTerm("");
												onFork(template.id);
											}}
											className="shrink-0 p-1.5 rounded text-text-muted hover:text-primary disabled:opacity-50"
										>
											<GitFork className="w-3 h-3" />
										</button>
									) : null}
									{onDelete && templateOptionOwned(template, currentUserId) ? (
										<button
											type="button"
											disabled={deletingId === template.id}
											title={t("deleteLabel", { name: template.name })}
											aria-label={t("deleteLabel", { name: template.name })}
											onClick={(e) => {
												e.stopPropagation();
												void onDelete(template);
											}}
											className="shrink-0 p-1.5 mr-1 rounded text-text-muted hover:text-red-11 disabled:opacity-50"
										>
											<Trash2 className="w-3 h-3" />
										</button>
									) : null}
								</div>
							))
						) : (
							<div className="px-3 py-3 text-1 text-text-muted text-center">
								{t("noneFound")}
							</div>
						)}
					</div>
				</div>
			)}
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Reframe / aspect-ratio controls (mirrors the pipeline reframe UI)  */
/* ------------------------------------------------------------------ */

export const ReframeControls: React.FC<{
	reframe: ReframeSettings;
	onChange: (updater: (prev: ReframeSettings) => ReframeSettings) => void;
	/** Quality + crop knobs only — group slots own the run's ratios. */
	hideTargetRatios?: boolean;
	/** Sit inside a parent card (no extra chrome). */
	embedded?: boolean;
	/** First-paint open state. Quality stays visible when collapsed. */
	defaultExpanded?: boolean;
}> = ({
	reframe,
	onChange,
	hideTargetRatios,
	embedded,
	defaultExpanded,
}) => {
	const t = useTranslations("generate.controls.reframe");
	const [expanded, setExpanded] = useState(
		defaultExpanded ?? reframe.enabled,
	);
	const qualityText = (id: string, label: string) => (id === "auto" ? t("qualityAuto") : label);
	const qualityLabel = qualityText(
		reframe.outputQuality,
		OUTPUT_QUALITY_OPTIONS.find((o) => o.id === reframe.outputQuality)
			?.label ?? reframe.outputQuality,
	);
	const update = <K extends keyof ReframeSettings>(
		key: K,
		value: ReframeSettings[K],
	) => onChange((prev) => ({ ...prev, [key]: value }));
	const toggleRatio = (id: string) =>
		onChange((prev) => ({
			...prev,
			targetRatios: prev.targetRatios.includes(id)
				? prev.targetRatios.filter((r) => r !== id)
				: [...prev.targetRatios, id],
		}));
	const applyShortcut = (ratios: readonly string[]) =>
		onChange((prev) => ({
			...prev,
			targetRatios: Array.from(new Set([...prev.targetRatios, ...ratios])),
		}));

	return (
		<div
			className={
				embedded
					? ""
					: "rounded-lg border border-border bg-background-tertiary"
			}
		>
			<div
				className={`flex items-start gap-2.5 ${embedded ? "" : "p-2.5"}`}
			>
				<Crop size={14} className="text-primary mt-0.5 shrink-0" />
				<div className="flex-1 min-w-0">
					<div className="flex justify-between items-center gap-2">
						<button
							type="button"
							onClick={() => setExpanded(!expanded)}
							className="text-11px font-medium text-text-primary flex items-center gap-1 hover:text-primary transition-colors min-w-0"
						>
							{t("title")}
							<ChevronDown
								size={12}
								className={`transition-transform shrink-0 ${expanded ? "rotate-180" : ""}`}
							/>
						</button>
						<div className="flex items-center gap-2 shrink-0">
							<span
								className="text-10px px-1.5 py-0.5 rounded font-medium bg-primary/10 text-primary tabular-nums"
								title={t("outputQuality")}
							>
								{qualityLabel}
							</span>
							{!hideTargetRatios && (
								<label className="relative inline-flex items-center cursor-pointer">
									<input
										type="checkbox"
										className="sr-only peer"
										checked={reframe.enabled}
										onChange={(e) => {
											update("enabled", e.target.checked);
											if (e.target.checked) setExpanded(true);
										}}
									/>
									<div className="w-7 h-4 bg-border rounded-full peer peer-checked:bg-primary transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-3 after:w-3 after:transition-transform peer-checked:after:translate-x-3 after:shadow-sm" />
								</label>
							)}
						</div>
					</div>
					{expanded && (
						<p
							className={`${embedded ? "text-10px" : "text-9px"} text-text-muted mt-0.5 leading-relaxed`}
						>
							{hideTargetRatios ? t("hintPipeline") : t("hintRatios")}
						</p>
					)}
				</div>
			</div>

			{(hideTargetRatios || reframe.enabled) && expanded && (
				<div
					className={`space-y-3 border-t border-border pt-2.5 ${
						embedded ? "" : "px-2.5 pb-2.5"
					}`}
				>
					{!hideTargetRatios && (
						<>
							{/* Quick add */}
							<div>
								<span className="block text-9px font-bold text-text-muted uppercase tracking-wider mb-1.5">
									{t("quickAdd")}
								</span>
								<div className="flex flex-wrap gap-1.5">
									{REFRAME_PLATFORM_SHORTCUTS.map((shortcut) => (
										<button
											key={shortcut.label}
											type="button"
											onClick={() => applyShortcut(shortcut.ratios)}
											className="px-2 py-1 rounded-full text-9px font-semibold border border-primary/30 text-primary bg-primary/10 hover:bg-primary/20 transition-colors"
										>
											{SHORTCUT_KEYS[shortcut.label]
												? t(`shortcuts.${SHORTCUT_KEYS[shortcut.label]}` as never)
												: shortcut.label}
										</button>
									))}
								</div>
							</div>

							{/* Target Ratios */}
							<div>
								<span className="block text-9px font-bold text-text-muted uppercase tracking-wider mb-1.5">
									{t("targetRatios")}
								</span>
								<div className="grid grid-cols-3 gap-1.5">
									{REFRAME_RATIO_PRESETS.map((preset) => {
										const isSelected = reframe.targetRatios.includes(preset.id);
										const aspectW = preset.w / Math.max(preset.w, preset.h);
										const aspectH = preset.h / Math.max(preset.w, preset.h);
										return (
											<button
												key={preset.id}
												type="button"
												onClick={() => toggleRatio(preset.id)}
												className={`flex flex-col items-center gap-1 p-2 rounded-md border transition-all ${
													isSelected
														? "border-primary bg-primary/10"
														: "border-border hover:border-primary/40 bg-background-secondary"
												}`}
											>
												<div
													className={`rounded-sm ${isSelected ? "bg-primary" : "bg-text-muted/50"}`}
													style={{
														width: `${Math.round(aspectW * 22)}px`,
														height: `${Math.round(aspectH * 22)}px`,
													}}
												/>
												<span className="text-9px font-bold text-text-primary">
													{preset.label}
												</span>
												<span className="text-8px text-text-muted">
													{RATIO_KEYS[preset.id]
														? t(`ratios.${RATIO_KEYS[preset.id]}` as never)
														: preset.desc}
												</span>
											</button>
										);
									})}
								</div>
								{reframe.targetRatios.length > 0 && (
									<p className="text-9px text-primary mt-1">
										{t("ratioCount", { count: reframe.targetRatios.length })}
									</p>
								)}
							</div>
						</>
					)}

					{/* Output Quality */}
					<div>
						<span
							className={
								embedded
									? "block text-11px font-medium text-text-secondary mb-1.5"
									: "block text-9px font-bold text-text-muted uppercase tracking-wider mb-1.5"
							}
						>
							{t("outputQuality")}
						</span>
						<div className="flex flex-wrap gap-1">
							{OUTPUT_QUALITY_OPTIONS.map((opt) => {
								const isSelected = reframe.outputQuality === opt.id;
								return (
									<button
										key={opt.id}
										type="button"
										onClick={() => update("outputQuality", opt.id)}
										className={`px-2 py-1 rounded text-9px font-semibold transition-colors ${
											isSelected
												? "bg-primary/15 text-primary ring-1 ring-primary/40"
												: "bg-background-secondary text-text-muted hover:text-text-primary"
										}`}
									>
										{qualityText(opt.id, opt.label)}
									</button>
								);
							})}
						</div>
					</div>

					{/* Force Zoomed Out (fit whole frame, no crop) */}
					<label className="flex items-center justify-between">
						<span className="text-10px text-text-secondary">
							{t("forceZoomedOut")}
							<span className="block text-8px text-text-muted">
								{t("forceZoomedOutHint")}
							</span>
						</span>
						<input
							type="checkbox"
							className="rounded accent-primary"
							checked={reframe.forceZoomedOut ?? false}
							onChange={(e) => update("forceZoomedOut", e.target.checked)}
						/>
					</label>

					{/* Face-tracking controls — only meaningful for templates that
					    contain raw source video to re-crop; hidden when zoomed out. */}
					{!reframe.forceZoomedOut && (
						<>
							<label className="flex items-center justify-between">
								<span className="text-10px text-text-secondary">
									{t("followSubject")}
								</span>
								<input
									type="checkbox"
									className="rounded accent-primary"
									checked={reframe.followSubject}
									onChange={(e) => update("followSubject", e.target.checked)}
								/>
							</label>
							<div className="flex items-center justify-between">
								<span className="text-10px text-text-secondary">
									{t("panSpeed")}
								</span>
								<div className="flex items-center gap-1.5">
									<input
										type="range"
										min={0}
										max={100}
										value={Math.round(reframe.trackingSpeed * 100)}
										onChange={(e) =>
											update(
												"trackingSpeed",
												parseInt(e.target.value, 10) / 100,
											)
										}
										className="w-20 h-1 accent-primary"
									/>
									<span className="text-9px text-text-muted w-8 text-right">
										{Math.round(reframe.trackingSpeed * 100)}%
									</span>
								</div>
							</div>
							<div className="flex items-center justify-between">
								<span className="text-10px text-text-secondary">
									{t("smoothing")}
								</span>
								<div className="flex items-center gap-1.5">
									<input
										type="range"
										min={0}
										max={100}
										value={Math.round(reframe.smoothing * 100)}
										onChange={(e) =>
											update("smoothing", parseInt(e.target.value, 10) / 100)
										}
										className="w-20 h-1 accent-primary"
									/>
									<span className="text-9px text-text-muted w-8 text-right">
										{Math.round(reframe.smoothing * 100)}%
									</span>
								</div>
							</div>

							{/* Text Preservation */}
							<div className="pt-2 border-t border-border">
								<span className="block text-10px font-medium text-text-secondary mb-1">
									{t("textPreservation")}
								</span>
								<div className="flex items-center justify-between">
									<span className="text-10px text-text-secondary">
										{t("expansion")}
									</span>
									<div className="flex items-center gap-1.5">
										<input
											type="range"
											min={0}
											max={50}
											value={Math.round(
												(reframe.textAwareExpansion ?? 0.25) * 100,
											)}
											onChange={(e) =>
												update(
													"textAwareExpansion",
													parseInt(e.target.value, 10) / 100,
												)
											}
											className="w-20 h-1 accent-primary"
										/>
										<span className="text-9px text-text-muted w-10 text-right">
											{Math.round(
												(reframe.textAwareExpansion ?? 0.25) * 100,
											) === 0
												? t("off")
												: `${Math.round((reframe.textAwareExpansion ?? 0.25) * 100)}%`}
										</span>
									</div>
								</div>
							</div>
						</>
					)}
				</div>
			)}
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Send to API endpoint (pipeline-wide webhook after each finished row) */
/* ------------------------------------------------------------------ */

export const ApiExportControls: React.FC<{
	value: ApiExportConfig | undefined;
	onChange: (next: ApiExportConfig) => void;
	/** Sit inside a parent card (no extra chrome). */
	embedded?: boolean;
	/** First-paint open state. Defaults to open when a URL is already set. */
	defaultExpanded?: boolean;
	title?: string;
	hint?: string;
}> = ({
	value,
	onChange,
	embedded,
	defaultExpanded,
	title,
	hint,
}) => {
	const t = useTranslations("generate.controls.apiExport");
	const apiExport = value ?? emptyApiExport();
	const hasUrl = apiExport.endpointUrl.trim().length > 0;
	const enabled = apiExport.enabled && hasUrl;
	const [expanded, setExpanded] = useState(defaultExpanded ?? enabled);

	const commit = (patch: Partial<ApiExportConfig>) =>
		onChange({ ...emptyApiExport(), ...apiExport, ...patch });

	const setEndpointUrl = (endpointUrl: string) => {
		const hadUrl = apiExport.endpointUrl.trim().length > 0;
		const nextHasUrl = endpointUrl.trim().length > 0;
		commit({
			endpointUrl,
			enabled: nextHasUrl ? (hadUrl ? apiExport.enabled : true) : false,
		});
		if (nextHasUrl) setExpanded(true);
	};

	const setEnabled = (next: boolean) => {
		if (next && !hasUrl) {
			setExpanded(true);
			return;
		}
		commit({ enabled: next });
		if (next) setExpanded(true);
	};

	return (
		<div
			className={
				embedded
					? ""
					: "rounded-lg border border-border bg-background-tertiary"
			}
		>
			<div
				className={`flex items-start gap-2.5 ${embedded ? "" : "p-2.5"}`}
			>
				<Send size={14} className="text-primary mt-0.5 shrink-0" />
				<div className="flex-1 min-w-0">
					<div className="flex justify-between items-center gap-2">
						<button
							type="button"
							onClick={() => setExpanded(!expanded)}
							className="text-11px font-medium text-text-primary flex items-center gap-1 hover:text-primary transition-colors min-w-0"
						>
							{title ?? t("title")}
							<ChevronDown
								size={12}
								className={`transition-transform shrink-0 ${expanded ? "rotate-180" : ""}`}
							/>
						</button>
						<div className="flex items-center gap-2 shrink-0">
							{enabled && (
								<span
									className="text-10px px-1.5 py-0.5 rounded font-medium bg-primary/10 text-primary"
									title={apiExport.endpointUrl}
								>
									{t("on")}
								</span>
							)}
							<label className="relative inline-flex items-center cursor-pointer">
								<input
									type="checkbox"
									className="sr-only peer"
									checked={enabled}
									onChange={(e) => setEnabled(e.target.checked)}
								/>
								<div className="w-7 h-4 bg-border rounded-full peer peer-checked:bg-primary transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-3 after:w-3 after:transition-transform peer-checked:after:translate-x-3 after:shadow-sm" />
							</label>
						</div>
					</div>
					{expanded && (
						<p
							className={`${embedded ? "text-10px" : "text-9px"} text-text-muted mt-0.5 leading-relaxed`}
						>
							{hint ?? t("hint")}
						</p>
					)}
				</div>
			</div>

			{expanded && (
				<div
					className={`space-y-2 border-t border-border pt-2.5 ${
						embedded ? "" : "px-2.5 pb-2.5"
					}`}
				>
					<input
						type="url"
						value={apiExport.endpointUrl}
						placeholder={t("urlPlaceholder")}
						onChange={(e) => setEndpointUrl(e.target.value)}
						className="w-full px-2 py-1.5 bg-background-secondary border border-border rounded text-10px text-text-primary focus:ring-1 focus:ring-primary/50 outline-none"
					/>
					<label className="flex items-center gap-2 text-9px text-text-muted cursor-pointer">
						<input
							type="checkbox"
							checked={!!apiExport.useServerProxy}
							onChange={(e) =>
								commit({ useServerProxy: e.target.checked })
							}
							className="accent-primary"
						/>
						{t("routeViaServer")}
					</label>
				</div>
			)}
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Video Length (pipeline-wide; on the Generate settings card)       */
/* ------------------------------------------------------------------ */

/**
 * Pipeline-wide Video Length controls. These min/max seconds gate clip-idea
 * detection on Auto, Ideas Now, and the Clip Ideas panel.
 */
export const ClipLengthControls: React.FC<{
	clipLength: { min: number; max: number };
	onClipLengthChange: (key: "min" | "max", value: number | undefined) => void;
	durationWarning?: string | null;
	embedded?: boolean;
	defaultExpanded?: boolean;
}> = ({
	clipLength,
	onClipLengthChange,
	durationWarning,
	embedded,
	defaultExpanded = true,
}) => {
	const t = useTranslations("generate.controls.clipLength");
	const [expanded, setExpanded] = useState(defaultExpanded);

	return (
		<div
			data-tour="clip-length"
			className={
				embedded
					? "space-y-2"
					: "rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2"
			}
		>
			<button
				type="button"
				onClick={() => setExpanded(!expanded)}
				className="w-full text-11px font-medium text-text-primary flex items-center gap-1 hover:text-primary transition-colors"
			>
				{t("title")}
				<ChevronDown
					size={12}
					className={`ml-auto transition-transform ${expanded ? "rotate-180" : ""}`}
				/>
			</button>

			{expanded && (
				<div className="space-y-1.5">
					<p className="text-11px font-medium text-text-secondary">
						{t("seconds")}
					</p>
					<div className="flex gap-2 items-center">
						<input
							type="number"
							min={1}
							placeholder={t("min")}
							value={clipLength.min ?? ""}
							onChange={(e) =>
								onClipLengthChange(
									"min",
									e.target.value ? parseInt(e.target.value) : undefined,
								)
							}
							className="flex-1 min-w-0 px-2 py-1 text-10px border border-border rounded-md bg-background-secondary text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-1 focus:ring-primary/40"
						/>
						<span className="text-10px text-text-muted shrink-0">–</span>
						<input
							type="number"
							min={1}
							placeholder={t("max")}
							value={clipLength.max ?? ""}
							onChange={(e) =>
								onClipLengthChange(
									"max",
									e.target.value ? parseInt(e.target.value) : undefined,
								)
							}
							className="flex-1 min-w-0 px-2 py-1 text-10px border border-border rounded-md bg-background-secondary text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-1 focus:ring-primary/40"
						/>
					</div>
					<p className="text-10px text-text-muted leading-relaxed">
						{t("hint")}
					</p>
					{durationWarning && (
						<p className="text-8px text-amber-11 leading-relaxed">
							{durationWarning}
						</p>
					)}
				</div>
			)}
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Editable chip list (used for the always-present default fields)    */
/* ------------------------------------------------------------------ */

export const ChipListEditor: React.FC<{
	values: string[];
	onChange: (next: string[]) => void;
	placeholder?: string;
}> = ({ values, onChange, placeholder }) => {
	const t = useTranslations("generate.controls.chipList");
	const [draft, setDraft] = useState("");

	const commit = (raw: string) => {
		const key = raw.trim().replace(/\s+/g, "_").toUpperCase();
		if (!key) return;
		if (values.some((v) => v.toUpperCase() === key)) {
			setDraft("");
			return;
		}
		onChange([...values, key]);
		setDraft("");
	};

	return (
		<div className="flex flex-wrap items-center gap-1">
			{values.map((v) => (
				<span
					key={v}
					className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-background-secondary border border-border text-9px font-mono text-text-secondary"
				>
					{v}
					<button
						type="button"
						onClick={() => onChange(values.filter((x) => x !== v))}
						className="text-text-muted hover:text-red-11"
						title={t("removeField")}
					>
						<X className="w-2.5 h-2.5" />
					</button>
				</span>
			))}
			<input
				type="text"
				value={draft}
				placeholder={placeholder}
				onChange={(e) => setDraft(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === ",") {
						e.preventDefault();
						commit(draft);
					} else if (e.key === "Backspace" && !draft && values.length > 0) {
						onChange(values.slice(0, -1));
					}
				}}
				onBlur={() => commit(draft)}
				className="flex-1 min-w-ui-80 px-1.5 py-0.5 bg-transparent text-9px font-mono text-text-primary outline-none"
			/>
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Liked clips palette                                                */
/* ------------------------------------------------------------------ */

/**
 * The liked-clip palette.
 *
 * These are no longer a rival input to the table — they are footage you match
 * onto its rows, so this only picks which clips are in play.
 */
export const LikedClipsSection: React.FC<{
	clips: LikedClip[];
	selectedIds: Set<string>;
	onToggle: (id: string) => void;
	allSelected: boolean;
	onToggleAll: () => void;
	disabled?: boolean;
}> = ({ clips, selectedIds, onToggle, allSelected, onToggleAll, disabled }) => {
	const t = useTranslations("generate.controls.likedClips");
	return (
		<div className="rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2">
			<div className="flex items-center justify-between gap-2">
				<div className="flex items-center gap-2 text-10px font-semibold text-text-secondary uppercase tracking-wider">
					<Scissors size={12} className="text-primary" /> {t("title")}
				</div>
				{clips.length > 0 && (
					<button
						type="button"
						onClick={onToggleAll}
						disabled={disabled}
						className="text-9px font-semibold text-primary hover:underline disabled:opacity-50"
					>
						{allSelected ? t("clearAll") : t("selectAll")}
					</button>
				)}
			</div>
			{clips.length === 0 ? (
				<p className="text-9px text-text-muted leading-relaxed">
					{t("empty")}
				</p>
			) : (
				<>
					<p className="text-9px text-text-muted leading-relaxed">
						{t("selected", { selected: selectedIds.size, total: clips.length })}
					</p>
					<div className="flex flex-col gap-1 max-h-56 overflow-y-auto scrollbar-thin">
						{clips.map((clip, index) => {
							const selected = selectedIds.has(clip.id);
							const dur = Math.max(0, clip.endSec - clip.startSec);
							return (
								<button
									key={clip.id}
									type="button"
									onClick={() => onToggle(clip.id)}
									disabled={disabled}
									className={`w-full text-left px-2 py-1.5 rounded border transition-colors flex items-start gap-2 disabled:opacity-50 ${
										selected
											? "border-primary/60 bg-primary/10"
											: "border-border bg-background-secondary hover:border-primary/40"
									}`}
								>
									<span
										className={`mt-0.5 w-3.5 h-3.5 shrink-0 rounded border flex items-center justify-center ${
											selected
												? "bg-primary border-primary text-primary-foreground"
												: "border-border"
										}`}
									>
										{selected && <Check className="w-2.5 h-2.5" />}
									</span>
									<span className="min-w-0 flex-1">
										<span className="block text-10px font-medium text-text-primary truncate">
											{/* The number a table cell can reference instead of an id. */}
											<span className="font-mono text-text-muted">
												{index + 1}.
											</span>{" "}
											{clip.title}
										</span>
										<span className="block text-8px text-text-muted truncate">
											{clip.sourceName} · {dur.toFixed(1)}s
											{clipIdeaExcerpt(clip.text)
												? ` · ${clipIdeaExcerpt(clip.text, 64)}`
												: ""}
										</span>
									</span>
								</button>
							);
						})}
					</div>
				</>
			)}
		</div>
	);
};
