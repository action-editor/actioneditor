"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Loader2, LayoutTemplate } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import {
	buildImageTemplates,
	classifyImageTemplate,
	readImageForTemplate,
	saveImageTemplateGroup,
	type RatioBuild,
} from "./image-to-template-run";
import {
	IMAGE_TEMPLATE_PLATFORM_SHORTCUTS,
	IMAGE_TEMPLATE_RATIO_PRESETS,
	reduceRatioInput,
} from "@/lib/image/to-template/ratios";
import { sizeKeyFromPixels } from "@/lib/bulk-generate/row-templates";
import type { BrandGuideChoice } from "@/lib/image/to-template/brand";
import type { ImageTemplateClass, ImageTemplatePlan } from "@/lib/image/to-template/types";

type GuideOption = {
	id: string;
	name: string;
	colors?: { primary?: string; accent?: string };
	fonts?: { heading?: string; body?: string };
	logoUrl?: string;
};

type Phase = "idle" | "reading" | "confirm" | "building" | "done";

/** The kinds of still, in the menu's order; each one's label is `classes.<id>`. */
const CLASS_IDS: ImageTemplateClass[] = ["photo", "text", "mixed"];

/** A ratio id ("9:16") as a message key ("9x16"). */
const ratioKey = (id: string) => id.replace(":", "x");

export function ImageTemplatePanel({
	pipelineId,
	imageUrl,
	imageName,
	width,
	height,
}: {
	pipelineId: string;
	imageUrl: string;
	imageName: string;
	width: number;
	height: number;
}) {
	const t = useTranslations("editorPanelsA.imageTemplatePanel");
	const [phase, setPhase] = useState<Phase>("idle");
	const [status, setStatus] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [plan, setPlan] = useState<ImageTemplatePlan | null>(null);
	const [imageClass, setImageClass] = useState<ImageTemplateClass>("photo");
	const [ratios, setRatios] = useState<string[]>([]);
	const [custom, setCustom] = useState("");
	const [customError, setCustomError] = useState<string | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [guides, setGuides] = useState<GuideOption[]>([]);
	const [guideId, setGuideId] = useState("");
	const [built, setBuilt] = useState<RatioBuild[]>([]);
	const [failed, setFailed] = useState<Array<{ ratioId: string; message: string }>>([]);
	const [groupId, setGroupId] = useState<string | null>(null);

	const sourceRatio = useMemo(
		() => (width > 0 && height > 0 ? sizeKeyFromPixels(width, height) : "1:1"),
		[width, height],
	);

	useEffect(() => {
		// Signed-in surfaces only.
		if (!getEditorHost().libraries.account) return;
		void fetch("/api/v1/brand-guides", { credentials: "include" })
			.then(async (res) => {
				if (!res.ok) return;
				const json = (await res.json()) as { guides?: GuideOption[] };
				if (Array.isArray(json.guides)) setGuides(json.guides);
			})
			.catch(() => undefined);
	}, []);

	function toggleRatio(id: string) {
		setRatios((current) =>
			current.includes(id) ? current.filter((ratio) => ratio !== id) : [...current, id],
		);
	}

	function addShortcut(ids: readonly string[]) {
		setRatios((current) => Array.from(new Set([...current, ...ids])));
	}

	function addCustom() {
		const id = reduceRatioInput(custom);
		if (!id) {
			setCustomError(t("ratioHint"));
			return;
		}
		setCustomError(null);
		setCustom("");
		setRatios((current) => (current.includes(id) ? current : [...current, id]));
	}

	async function readStill() {
		setError(null);
		setFailed([]);
		setPhase("reading");
		setStatus(t("reading"));
		try {
			const read = await readImageForTemplate(imageUrl, setStatus);
			if (!getEditorHost().compute.cloud) throw new Error(t("openFromEditor"));
			setStatus(t("naming"));
			const next = await classifyImageTemplate({
				ocrText: read.ocrText,
				askAnswer: read.askAnswer,
			});
			setPlan(next);
			setImageClass(next.class);
			setRatios((current) => (current.length > 0 ? current : [sourceRatio]));
			setPhase("confirm");
			setStatus("");
		} catch (err) {
			setError(err instanceof Error ? err.message : t("readFailed"));
			setPhase("confirm");
		}
	}

	function guideChoice(): BrandGuideChoice | null {
		const guide = guides.find((row) => row.id === guideId);
		if (!guide) return null;
		return {
			field: guide.colors?.primary,
			accent: guide.colors?.accent,
			headingFont: guide.fonts?.heading,
			bodyFont: guide.fonts?.body,
			logoUrl: guide.logoUrl,
		};
	}

	async function build(retry: boolean) {
		if (!plan || ratios.length === 0) return;
		if (!getEditorHost().storage.account) {
			setError(t("openFromEditor"));
			return;
		}
		setError(null);
		setPhase("building");
		const active: ImageTemplatePlan = { ...plan, class: imageClass };
		if (imageClass === "photo") {
			active.lines = [];
			active.pictures = [{ key: "PHOTO", role: "background" }];
		} else if (imageClass === "text") {
			active.pictures = [];
		} else if (!active.pictures.some((picture) => picture.role === "background")) {
			active.pictures = [{ key: "BG", role: "background" }, ...active.pictures];
		}
		try {
			const result = await buildImageTemplates({
				pipelineId,
				imageUrl,
				imageName,
				sourceWidth: width,
				sourceHeight: height,
				plan: active,
				ratios,
				guide: guideChoice(),
				groupId: retry ? groupId : null,
				alreadyBuilt: retry ? built : [],
				onProgress: setStatus,
			});
			setBuilt(result.built);
			setGroupId(result.group.id);
			setFailed(result.failed);
			const saved = await saveImageTemplateGroup({
				pipelineId,
				group: result.group,
			});
			setGroupId(saved.id);
			setPhase(result.failed.length > 0 ? "confirm" : "done");
			setStatus("");
			if (result.failed.length > 0) {
				setError(result.failed.map((row) => `${row.ratioId}: ${row.message}`).join(" "));
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : t("buildFailed"));
			setPhase("confirm");
			setStatus("");
		}
	}

	if (phase === "idle") {
		return (
			<button
				type="button"
				onClick={() => void readStill()}
				title={t("makeTemplateTitle")}
				className="flex items-center gap-1.5 px-2.5 h-8 mr-1 rounded-lg text-1 font-medium text-text-primary hover:bg-background-elevated transition-colors shrink-0 disabled:opacity-40"
			>
				<LayoutTemplate size={13} />
				{t("makeTemplate")}
			</button>
		);
	}

	return (
		<div className="absolute right-4 top-16 z-30 w-[min(100%-2rem,320px)] rounded-lg border border-border bg-background p-3 shadow-lg space-y-2 text-left">
			{phase === "reading" || phase === "building" ? (
				<p className="flex items-center gap-2 text-1 text-text-secondary">
					<Loader2 size={14} className="animate-spin text-primary" />
					{status || t("working")}
				</p>
			) : null}
			{phase === "done" ? (
				<p className="text-1 text-text-primary">
					{t("done")}
				</p>
			) : null}
			{phase === "confirm" && plan ? (
				<>
					<label className="block text-11px text-text-muted">
						{t("whatIsThis")}
						<select
							className="mt-1 w-full rounded border border-border bg-background px-2 py-1 text-1 text-text-primary"
							value={imageClass}
							onChange={(event) => setImageClass(event.target.value as ImageTemplateClass)}
						>
							{CLASS_IDS.map((id) => (
								<option key={id} value={id}>
									{t(`classes.${id}`)}
								</option>
							))}
						</select>
					</label>
					<div className="relative">
						<button
							type="button"
							onClick={() => setMenuOpen((open) => !open)}
							className="w-full rounded border border-border bg-background px-2 py-1 text-left text-1 text-text-primary"
						>
							{ratios.length === 0 ? t("chooseSizes") : ratios.join(", ")}
						</button>
						{menuOpen ? (
							<div className="absolute z-10 mt-1 w-full rounded border border-border bg-background p-2 space-y-1 shadow-lg">
								<div className="flex flex-wrap gap-1">
									{IMAGE_TEMPLATE_PLATFORM_SHORTCUTS.map((shortcut) => (
										<button
											key={shortcut.label}
											type="button"
											onClick={() => addShortcut(shortcut.ratios)}
											className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-10px text-primary"
										>
											{shortcut.label === "All Platforms" ? t("allPlatforms") : shortcut.label}
										</button>
									))}
								</div>
								{IMAGE_TEMPLATE_RATIO_PRESETS.map((preset) => (
									<label key={preset.id} className="flex items-center gap-2 text-1 text-text-primary">
										<input
											type="checkbox"
											checked={ratios.includes(preset.id)}
											onChange={() => toggleRatio(preset.id)}
										/>
										{preset.label}
										<span className="text-text-muted">
											{t.has(`ratios.${ratioKey(preset.id)}` as never)
												? t(`ratios.${ratioKey(preset.id)}` as never)
												: preset.desc}
										</span>
									</label>
								))}
								{ratios
									.filter((id) => !IMAGE_TEMPLATE_RATIO_PRESETS.some((preset) => preset.id === id))
									.map((id) => (
										<label key={id} className="flex items-center gap-2 text-1 text-text-primary">
											<input type="checkbox" checked onChange={() => toggleRatio(id)} />
											{id}
										</label>
									))}
								<div className="flex gap-1 pt-1">
									<input
										value={custom}
										onChange={(event) => setCustom(event.target.value)}
										placeholder="5:4"
										className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-1"
									/>
									<button
										type="button"
										onClick={addCustom}
										className="rounded border border-border px-2 text-11px"
									>
										{t("add")}
									</button>
								</div>
								{customError ? <p className="text-10px text-red-11">{customError}</p> : null}
							</div>
						) : null}
					</div>
					<label className="block text-11px text-text-muted">
						{t("brandGuide")}
						<select
							className="mt-1 w-full rounded border border-border bg-background px-2 py-1 text-1 text-text-primary"
							value={guideId}
							onChange={(event) => setGuideId(event.target.value)}
						>
							<option value="">{t("keepColors")}</option>
							{guides.map((guide) => (
								<option key={guide.id} value={guide.id}>
									{guide.name}
								</option>
							))}
						</select>
					</label>
					<div className="flex gap-2">
						<button
							type="button"
							disabled={ratios.length === 0}
							onClick={() => void build(built.length > 0)}
							className="flex-1 rounded bg-primary px-2 py-1.5 text-1 font-medium text-primary-foreground disabled:opacity-40"
						>
							{failed.length > 0 || built.length > 0 ? t("retry") : t("createTemplates")}
						</button>
						<button
							type="button"
							onClick={() => {
								setPhase("idle");
								setPlan(null);
								setError(null);
								setFailed([]);
								setBuilt([]);
								setGroupId(null);
							}}
							className="rounded border border-border px-2 py-1.5 text-1"
						>
							{t("cancel")}
						</button>
					</div>
				</>
			) : null}
			{error ? <p className="text-11px text-red-11 leading-relaxed">{error}</p> : null}
			{phase === "confirm" && !plan && error ? (
				<button
					type="button"
					onClick={() => void readStill()}
					className="rounded border border-border px-2 py-1 text-1"
				>
					{t("retry")}
				</button>
			) : null}
		</div>
	);
}
