"use client";

import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@actioneditor/ui";
import { ChevronRight, Palette, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { saveBrandImage, useBrandImageSrc } from "../services/local-brand-media";
import {
	BRAND_WATERMARK_POSITIONS,
	type BrandAsset,
	type BrandColors,
	type BrandFontRole,
	type BrandGuide,
	type BrandWatermark,
	type BrandWatermarkPosition,
	isBrandGuideEmpty,
} from "@/lib/pipeline/brand-guide";
import { useFontCategories } from "@/lib/fonts/use-font-categories";
import {
	LibraryFileAttachButtons,
	type LibraryPickedFile,
	type LibrarySourceHint,
} from "./LibraryFilePicker";

const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900] as const;

function ColorRow({
	label,
	value,
	onChange,
}: {
	label: string;
	value: string | undefined;
	onChange: (next: string | undefined) => void;
}) {
	const t = useTranslations("pipelineGenerate.brandGuide");
	const hex = value ?? "#000000";
	return (
		<div className="flex items-center justify-between gap-2">
			<span className="text-10px text-text-secondary">{label}</span>
			<div className="flex items-center gap-1.5">
				<input
					type="color"
					value={hex}
					onChange={(e) => onChange(e.target.value)}
					className="w-6 h-6 rounded border border-border cursor-pointer bg-transparent"
				/>
				<input
					type="text"
					value={value ?? ""}
					placeholder="#000000"
					onChange={(e) => {
						const next = e.target.value.trim();
						onChange(next || undefined);
					}}
					className="w-[4.5rem] px-1.5 py-0.5 text-10px font-mono text-text-primary bg-background border border-border rounded outline-none focus:border-primary"
				/>
				{value ? (
					<button
						type="button"
						onClick={() => onChange(undefined)}
						className="text-9px text-text-muted hover:text-text-primary"
					>
						{t("clear")}
					</button>
				) : null}
			</div>
		</div>
	);
}

function FontCard({
	label,
	value,
	onChange,
}: {
	label: string;
	value: BrandFontRole | undefined;
	onChange: (next: BrandFontRole | undefined) => void;
}) {
	const t = useTranslations("pipelineGenerate.brandGuide");
	const fontCategories = useFontCategories();
	const role = value ?? {};
	const patch = (partial: Partial<BrandFontRole>) => {
		const next = { ...role, ...partial };
		if (
			!next.family &&
			next.size === undefined &&
			next.weight === undefined &&
			!next.color
		) {
			onChange(undefined);
			return;
		}
		onChange(next);
	};
	return (
		<div className="space-y-1.5 px-3 py-2">
			<p className="text-10px font-medium text-text-secondary">{label}</p>
			<div className="flex items-center justify-between gap-2">
				<span className="text-10px text-text-muted">{t("family")}</span>
				<Select
					value={role.family ?? "__none__"}
					onValueChange={(v) =>
						patch({ family: v === "__none__" ? undefined : v })
					}
				>
					<SelectTrigger className="max-w-ui-140 h-7 bg-background border-border text-text-primary text-10px">
						<SelectValue placeholder={t("optional")} />
					</SelectTrigger>
					<SelectContent className="bg-background-secondary border-border max-h-80">
						<SelectItem value="__none__" className="text-10px">
							{t("default")}
						</SelectItem>
						{Object.entries(fontCategories).map(([category, fonts]) => (
							<SelectGroup key={category}>
								<SelectLabel className="text-text-muted text-10px">
									{t.has(`fontCategories.${category}` as never)
										? t(`fontCategories.${category}` as never)
										: category}
								</SelectLabel>
								{fonts.map((font) => (
									<SelectItem
										key={font}
										value={font}
										style={{ fontFamily: font }}
										className="text-10px"
									>
										{font}
									</SelectItem>
								))}
							</SelectGroup>
						))}
					</SelectContent>
				</Select>
			</div>
			<div className="flex items-center justify-between gap-2">
				<span className="text-10px text-text-muted">{t("size")}</span>
				<input
					type="number"
					min={8}
					max={200}
					value={role.size ?? ""}
					placeholder="—"
					onChange={(e) => {
						const n = Number(e.target.value);
						patch({
							size: Number.isFinite(n) && e.target.value ? n : undefined,
						});
					}}
					className="w-16 px-1.5 py-0.5 text-10px font-mono text-right bg-background border border-border rounded outline-none focus:border-primary"
				/>
			</div>
			<div className="flex items-center justify-between gap-2">
				<span className="text-10px text-text-muted">{t("weight")}</span>
				<Select
					value={role.weight != null ? String(role.weight) : "__none__"}
					onValueChange={(v) =>
						patch({ weight: v === "__none__" ? undefined : Number(v) })
					}
				>
					<SelectTrigger className="max-w-ui-90 h-7 bg-background border-border text-text-primary text-10px">
						<SelectValue placeholder="—" />
					</SelectTrigger>
					<SelectContent className="bg-background-secondary border-border">
						<SelectItem value="__none__" className="text-10px">
							{t("default")}
						</SelectItem>
						{WEIGHTS.map((w) => (
							<SelectItem key={w} value={String(w)} className="text-10px">
								{w}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<ColorRow
				label={t("color")}
				value={role.color}
				onChange={(color) => patch({ color })}
			/>
		</div>
	);
}

function AssetPicker({
	title,
	asset,
	onChange,
	sourceFiles,
}: {
	title: string;
	asset: BrandAsset | undefined;
	onChange: (next: BrandAsset | undefined) => void;
	sourceFiles?: LibrarySourceHint[];
}) {
	const t = useTranslations("pipelineGenerate.brandGuide");
	// A guest's image is kept in this browser (`local://`): show it from there.
	const previewSrc = useBrandImageSrc(asset?.url);
	const applyPicked = (files: LibraryPickedFile[]) => {
		const first = files[0];
		if (!first?.url) return;
		onChange({
			url: first.url,
			name: first.name,
			fileId: first.fileId,
			contentType: first.contentType,
		});
	};
	return (
		<div className="space-y-1.5">
			{asset?.url ? (
				<div className="flex items-center gap-2">
					<img
						src={previewSrc || undefined}
						alt=""
						className="w-10 h-10 rounded object-contain bg-background border border-border"
					/>
					<span className="min-w-0 flex-1 text-10px text-text-primary truncate">
						{asset.name || t("image")}
					</span>
					<button
						type="button"
						onClick={() => onChange(undefined)}
						className="p-1 text-text-muted hover:text-text-primary"
						title={t("remove")}
					>
						<X size={12} />
					</button>
				</div>
			) : null}
			<LibraryFileAttachButtons
				title={title}
				accept={["image"]}
				multiple={false}
				localAccept="image/*"
				embedded
				sourceFiles={sourceFiles}
				pickedUrls={asset?.url ? [asset.url] : []}
				onRemove={() => onChange(undefined)}
				onLibrary={applyPicked}
				onLocal={async (files) => {
					const file = files[0];
					if (!file) return;
					// A guest has no storage of ours (and the Claude artifact cannot reach it): keep it here.
					if (!getEditorHost().storage.account) {
						onChange(await saveBrandImage(file, { name: file.name }));
						return;
					}
					const { url } = await uploadToAppStorage({
						blob: file,
						filename: file.name,
						contentType: file.type,
						kind: "image",
					});
					if (url) {
						onChange({
							url,
							name: file.name,
							contentType: file.type || undefined,
						});
					}
				}}
			/>
		</div>
	);
}

export function BrandGuideFields({
	guide,
	onChange,
	sourceFiles,
}: {
	guide: BrandGuide;
	onChange: (next: BrandGuide) => void;
	sourceFiles?: LibrarySourceHint[];
}) {
	const t = useTranslations("pipelineGenerate.brandGuide");
	const setColor = (key: keyof BrandColors, value: string | undefined) => {
		const colors = { ...(guide.colors ?? {}) };
		if (value) colors[key] = value;
		else delete colors[key];
		onChange({
			...guide,
			colors: Object.keys(colors).length ? colors : undefined,
		});
	};
	const setFont = (
		role: "heading" | "body",
		value: BrandFontRole | undefined,
	) => {
		const fonts = { ...(guide.fonts ?? {}) };
		if (value) fonts[role] = value;
		else delete fonts[role];
		onChange({
			...guide,
			fonts: fonts.heading || fonts.body ? fonts : undefined,
		});
	};
	const setWatermark = (next: BrandWatermark | undefined) => {
		onChange({ ...guide, watermark: next });
	};
	const colors = guide.colors ?? {};
	const swatches = [
		colors.primary,
		colors.secondary,
		colors.accent,
		colors.accent2,
	].filter(Boolean) as string[];
	return (
		<div className="border-t border-border divide-y divide-border">
			{swatches.length > 0 ? (
				<div className="flex gap-1 px-3 py-2">
					{swatches.map((c) => (
						<span
							key={c}
							className="w-5 h-5 rounded border border-border"
							style={{ background: c }}
							title={c}
						/>
					))}
				</div>
			) : null}
			<div className="space-y-1.5 px-3 py-2">
				<p className="text-10px font-medium text-text-secondary">{t("colors")}</p>
				<ColorRow
					label={t("primary")}
					value={colors.primary}
					onChange={(v) => setColor("primary", v)}
				/>
				<ColorRow
					label={t("secondary")}
					value={colors.secondary}
					onChange={(v) => setColor("secondary", v)}
				/>
				<ColorRow
					label={t("accent")}
					value={colors.accent}
					onChange={(v) => setColor("accent", v)}
				/>
				<ColorRow
					label={t("accent2")}
					value={colors.accent2}
					onChange={(v) => setColor("accent2", v)}
				/>
			</div>
			<FontCard
				label={t("headingFont")}
				value={guide.fonts?.heading}
				onChange={(v) => setFont("heading", v)}
			/>
			<FontCard
				label={t("bodyFont")}
				value={guide.fonts?.body}
				onChange={(v) => setFont("body", v)}
			/>
			<div className="space-y-1.5 px-3 py-2">
				<label className="block text-10px text-text-secondary">
					{t("brandName")}
					<input
						value={guide.brandName ?? ""}
						onChange={(e) =>
							onChange({
								...guide,
								brandName: e.target.value.trim() || undefined,
							})
						}
						className="mt-1 w-full text-11px px-2 py-1 rounded-md border border-border bg-background"
					/>
				</label>
				<label className="block text-10px text-text-secondary">
					{t("tagline")}
					<input
						value={guide.tagline ?? ""}
						onChange={(e) =>
							onChange({
								...guide,
								tagline: e.target.value.trim() || undefined,
							})
						}
						className="mt-1 w-full text-11px px-2 py-1 rounded-md border border-border bg-background"
					/>
				</label>
			</div>
			<div className="space-y-1.5 px-3 py-2">
				<p className="text-10px font-medium text-text-secondary">{t("logo")}</p>
				<AssetPicker
					title={t("chooseLogo")}
					asset={guide.logo}
					onChange={(logo) => onChange({ ...guide, logo })}
					sourceFiles={sourceFiles}
				/>
			</div>
			<div className="space-y-1.5 px-3 py-2">
				<p className="text-10px font-medium text-text-secondary">{t("watermark")}</p>
				<AssetPicker
					title={t("chooseWatermark")}
					asset={guide.watermark}
					onChange={(asset) => {
						if (!asset) {
							setWatermark(undefined);
							return;
						}
						setWatermark({
							...asset,
							position: guide.watermark?.position ?? "bottom-right",
							opacity: guide.watermark?.opacity ?? 0.85,
							scale: guide.watermark?.scale ?? 0.12,
						});
					}}
					sourceFiles={sourceFiles}
				/>
				{guide.watermark?.url ? (
					<div className="space-y-1.5 pt-1">
						<div className="flex items-center justify-between gap-2">
							<span className="text-10px text-text-muted">{t("corner")}</span>
							<Select
								value={guide.watermark.position ?? "bottom-right"}
								onValueChange={(v) =>
									guide.watermark &&
									setWatermark({
										...guide.watermark,
										position: v as BrandWatermarkPosition,
									})
								}
							>
								<SelectTrigger className="max-w-ui-130 h-7 bg-background border-border text-text-primary text-10px">
									<SelectValue />
								</SelectTrigger>
								<SelectContent className="bg-background-secondary border-border">
									{BRAND_WATERMARK_POSITIONS.map((p) => (
										<SelectItem key={p} value={p} className="text-10px">
											{t(`positions.${p}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<div className="flex items-center justify-between gap-2">
							<span className="text-10px text-text-muted">{t("opacity")}</span>
							<input
								type="number"
								min={0}
								max={1}
								step={0.05}
								value={guide.watermark.opacity ?? 0.85}
								onChange={(e) =>
									guide.watermark &&
									setWatermark({
										...guide.watermark,
										opacity: Number(e.target.value),
									})
								}
								className="w-16 px-1.5 py-0.5 text-10px font-mono text-right bg-background border border-border rounded"
							/>
						</div>
						<div className="flex items-center justify-between gap-2">
							<span className="text-10px text-text-muted">{t("scale")}</span>
							<input
								type="number"
								min={0.02}
								max={0.5}
								step={0.01}
								value={guide.watermark.scale ?? 0.12}
								onChange={(e) =>
									guide.watermark &&
									setWatermark({
										...guide.watermark,
										scale: Number(e.target.value),
									})
								}
								className="w-16 px-1.5 py-0.5 text-10px font-mono text-right bg-background border border-border rounded"
							/>
						</div>
					</div>
				) : null}
			</div>
			<div className="space-y-1.5 px-3 py-2">
				<label className="block text-10px text-text-secondary">
					{t("voiceNotes")}
					<textarea
						value={guide.voiceNotes ?? ""}
						onChange={(e) =>
							onChange({
								...guide,
								voiceNotes: e.target.value.trim() || undefined,
							})
						}
						rows={2}
						placeholder={t("voiceNotesPlaceholder")}
						className="mt-1 w-full text-11px px-2 py-1 rounded-md border border-border bg-background resize-none"
					/>
				</label>
				<label className="block text-10px text-text-secondary">
					{t("visualNotes")}
					<textarea
						value={guide.visualNotes ?? ""}
						onChange={(e) =>
							onChange({
								...guide,
								visualNotes: e.target.value.trim() || undefined,
							})
						}
						rows={2}
						placeholder={t("visualNotesPlaceholder")}
						className="mt-1 w-full text-11px px-2 py-1 rounded-md border border-border bg-background resize-none"
					/>
				</label>
			</div>
		</div>
	);
}

export function PipelineBrandGuideSection({
	pipelineGuide,
	onPipelineGuideChange,
	sourceFiles,
}: {
	pipelineGuide: BrandGuide;
	onPipelineGuideChange: (next: BrandGuide) => void;
	sourceFiles?: LibrarySourceHint[];
}) {
	const t = useTranslations("pipelineGenerate.brandGuide");
	const [expanded, setExpanded] = useState(false);
	const guide = pipelineGuide;

	const colors = guide.colors ?? {};
	const swatches = [
		colors.primary,
		colors.secondary,
		colors.accent,
		colors.accent2,
	].filter(Boolean) as string[];
	const filled = !isBrandGuideEmpty(guide);
	return (
		<div
			data-tour="pipeline-brand-guide"
			className={`rounded-lg border bg-background-tertiary ${
				filled ? "border-primary/60" : "border-border"
			}`}
		>
			<div className="flex items-center gap-2 p-2.5">
				<button
					type="button"
					aria-expanded={expanded}
					onClick={() => setExpanded((v) => !v)}
					className="min-w-0 flex-1 flex items-center gap-2 text-left hover:opacity-90"
				>
					<Palette size={14} className="text-primary shrink-0" />
					<h4 className="text-11px font-semibold text-text-primary uppercase tracking-wider flex items-center gap-1">
						{t("title")}
						<ChevronRight
							size={12}
							className={`text-text-muted transition-transform ${expanded ? "rotate-90" : ""}`}
						/>
					</h4>
					{!expanded && guide.brandName ? (
						<span className="truncate text-9px text-text-muted">
							{guide.brandName}
						</span>
					) : null}
					{!expanded && swatches.length > 0 ? (
						<span className="flex shrink-0 gap-0.5">
							{swatches.map((c) => (
								<span
									key={c}
									className="w-3 h-3 rounded-sm border border-border"
									style={{ background: c }}
								/>
							))}
						</span>
					) : null}
					{!expanded && !filled ? (
						<span className="text-9px text-text-muted">
							{t("summaryEmpty")}
						</span>
					) : null}
				</button>
			</div>

			{expanded && (
				<BrandGuideFields
					guide={guide}
					onChange={onPipelineGuideChange}
					sourceFiles={sourceFiles}
				/>
			)}
		</div>
	);
}
