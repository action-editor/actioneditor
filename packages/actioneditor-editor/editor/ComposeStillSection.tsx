"use client";

import { ChevronDown, ChevronRight, Loader2, Plus, X } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useEffect, useMemo, useState } from "react";
import { isHttpStillUrl } from "@/lib/ai-content/chain";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import {
	COMPOSE_MAX_IMAGES,
	COMPOSE_SIZE_PRESETS,
	composePresetId,
	composeUrlFromResult,
	snapComposeSize,
} from "@/lib/image/compose";
import { keepFile } from "../services/local-storylines";
import {
	LibraryFileAttachButtons,
	type LibrarySourceHint,
} from "./LibraryFilePicker";
import { GenerateImageButton } from "./GenerateImageButton";
import { cancelMcpJob } from "./cancel-mcp-job";
import { useMcpJobProgress } from "./use-mcp-job-progress";
import { FeatureLockBadge } from "./feature-lock";
import { useWorkRoute, WorkRunOn } from "../components/RunOnChoice";
import { machineForKind } from "../services/gpu-machine";
import { MediaImg } from "./LocalMediaElements";
import { requestSignup } from "@/lib/plan/upgrade-offers";
import { getEditorHost } from "@/packages/editor-host";
import {
	machineCaptionGroup,
	machineCaptionKey,
	makeMachineStill,
} from "../services/machine-still";

type LibraryStill = { url: string; name: string };

export function ComposeStillSection({
	editable,
	disabled,
	libraryStills,
	suggestedUrls,
	sourceFiles,
	onUseAsSceneStart,
	onPreview,
	onError,
	onBusyChange,
}: {
	editable: boolean;
	disabled: boolean;
	libraryStills: LibraryStill[];
	suggestedUrls: string[];
	sourceFiles?: LibrarySourceHint[];
	onUseAsSceneStart: (url: string) => void;
	onPreview: (url: string) => void;
	onError: (message: string) => void;
	onBusyChange: (busy: boolean) => void;
}) {
	const t = useTranslations("generate.composeStill");
	// Keys under generate.image.gpu(.local|.huggingface), picked at run time.
	const tg = useTranslations("generate.image") as unknown as (key: string, values?: Record<string, string | number>) => string;
	// "Run on": this computer, the person's GPU machine or their Hugging Face make the still
	// instead of the cloud GPU; it is stored like an upload so a scene can start from its address.
	const route = useWorkRoute("imageEdit", "image_edit");
	const onSite = route.runner === "site";
	const [machineCaption, setMachineCaption] = useState<string | null>(null);
	const machineStop = React.useRef<AbortController | null>(null);
	const [images, setImages] = useState<string[]>([]);
	const [prompt, setPrompt] = useState("");
	const [width, setWidth] = useState(768);
	const [height, setHeight] = useState(1024);
	const [resultUrl, setResultUrl] = useState<string | null>(null);
	const [jobId, setJobId] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [open, setOpen] = useState(false);
	const jobProgress = useMcpJobProgress(jobId, { typicalMs: 3 * 60_000 });
	const composeBusy = Boolean(
		submitting || machineCaption || (jobId && !jobProgress.job?.done && !jobProgress.job?.failed),
	);

	useEffect(() => {
		onBusyChange(composeBusy);
		return () => onBusyChange(false);
	}, [composeBusy, onBusyChange]);

	useEffect(() => {
		if (composeBusy) setOpen(true);
	}, [composeBusy]);

	useEffect(() => {
		if (!jobId) return;
		if (jobProgress.job?.failed) {
			if (!isMcpJobCancelled(jobProgress.job.error)) {
				onError(jobProgress.job.error || t("failed"));
			}
			setJobId(null);
			return;
		}
		if (!jobProgress.job?.done) return;
		const url =
			jobProgress.job.url ||
			composeUrlFromResult(
				(jobProgress.job as { result?: unknown }).result,
			);
		if (url) setResultUrl(url);
		else onError(t("noImageUrl"));
		setJobId(null);
	}, [jobId, jobProgress.job, onError, t]);

	const preset = composePresetId(width, height);
	const size = useMemo(() => snapComposeSize(width, height), [width, height]);

	const addImages = (urls: string[]) => {
		setImages((prev) => {
			const next = [...prev];
			for (const url of urls) {
				if (!isHttpStillUrl(url) || next.includes(url)) continue;
				if (next.length >= COMPOSE_MAX_IMAGES) break;
				next.push(url.trim());
			}
			return next;
		});
	};

	const applySize = (w: number, h: number) => {
		const snapped = snapComposeSize(w, h);
		setWidth(snapped.width);
		setHeight(snapped.height);
	};

	const canGenerate =
		editable &&
		!disabled &&
		!composeBusy &&
		images.length >= 1 &&
		prompt.trim().length > 0;

	const generateOnMachine = async (
		picked: NonNullable<Awaited<ReturnType<typeof machineForKind>>>,
	) => {
		const g = machineCaptionGroup(picked);
		const stop = new AbortController();
		machineStop.current = stop;
		setMachineCaption(tg(`${g}.sending`));
		try {
			const still = await makeMachineStill(
				picked,
				"image_edit",
				{ prompt: prompt.trim(), imageUrls: images, width: size.width, height: size.height },
				{
					signal: stop.signal,
					onUpdate: (job) => {
						const c = machineCaptionKey(job);
						setMachineCaption(tg(`${g}.${c.key}`, c.pct == null ? undefined : { pct: c.pct }));
					},
				},
			);
			if (stop.signal.aborted) return;
			// An account's storage, or for a guest this browser (local-storylines.ts).
			setResultUrl(await keepFile(still, `compose-${Date.now()}.png`, still.type || "image/png"));
		} catch (e) {
			if (!stop.signal.aborted) {
				onError(tg(`${g}.failedWith`, { message: e instanceof Error ? e.message : String(e) }));
			}
		} finally {
			if (machineStop.current === stop) machineStop.current = null;
			setMachineCaption(null);
		}
	};

	const generate = async () => {
		if (!canGenerate) return;
		setSubmitting(true);
		onError("");
		const picked = await machineForKind("image_edit", { site: onSite });
		if (picked) {
			setSubmitting(false);
			await generateOnMachine(picked);
			return;
		}
		if (!getEditorHost().compute.cloud) {
			// The cloud GPU needs an account: a guest is asked to sign up, never sent to the server.
			setSubmitting(false);
			requestSignup("comfy", "cloud");
			return;
		}
		try {
			const res = await fetch("/api/ai-content/compose", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					prompt: prompt.trim(),
					images,
					width: size.width,
					height: size.height,
				}),
			});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || t("failed"));
			if (json.status === "running" && json.jobId) {
				setJobId(json.jobId);
				return;
			}
			if (json.url) setResultUrl(json.url);
			else throw new Error(t("noImageUrl"));
		} catch (e) {
			onError(e instanceof Error ? e.message : t("failed"));
		} finally {
			setSubmitting(false);
		}
	};

	const usableSuggested = suggestedUrls.filter(
		(url) => isHttpStillUrl(url) && !images.includes(url),
	);

	return (
		<div className="rounded-lg border border-border overflow-hidden">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				aria-expanded={open}
				className="w-full flex items-center justify-between gap-2 px-2 py-1.5 text-left hover:bg-background-tertiary"
			>
				<span className="flex items-center gap-1.5 min-w-0">
					{open ? (
						<ChevronDown size={12} className="text-text-muted shrink-0" />
					) : (
						<ChevronRight size={12} className="text-text-muted shrink-0" />
					)}
					<span className="text-11px font-medium text-text-secondary">
						{t("heading")}
					</span>
				</span>
				<span className="text-10px text-text-muted shrink-0">
					{composeBusy
						? t("status.composing")
						: resultUrl
							? t("status.ready")
							: t("status.optional")}
				</span>
			</button>
			{open ? (
				<div className="px-2 pb-2 space-y-2">
			<p className="text-10px text-text-muted">
				{t("intro", { max: COMPOSE_MAX_IMAGES })}
			</p>
			<GenerateImageButton
				label={t("generateFirst")}
				useAction={{
					label: t("addToCompose"),
					onUse: (still) => addImages([still.url]),
				}}
			/>
			{images.length ? (
				<div className="flex gap-1 flex-wrap">
					{images.map((url, i) => (
						<div key={url} className="relative w-14 h-14 shrink-0">
							<button
								type="button"
								onClick={() => onPreview(url)}
								className="block w-full h-full rounded border border-border overflow-hidden bg-black"
								title={t("picture", { number: i + 1 })}
							>
								<MediaImg src={url} alt="" className="w-full h-full object-cover" />
							</button>
							<span className="absolute bottom-0 left-0 text-8px px-0.5 bg-black/70 text-white">
								{i + 1}
							</span>
							{editable && !composeBusy ? (
								<button
									type="button"
									onClick={() =>
										setImages((prev) => prev.filter((u) => u !== url))
									}
									className="absolute top-0 right-0 h-4 w-4 rounded-bl bg-black/70 text-white flex items-center justify-center"
									aria-label={t("removeImage")}
								>
									<X size={9} />
								</button>
							) : null}
						</div>
					))}
				</div>
			) : null}
			{libraryStills.length && images.length < COMPOSE_MAX_IMAGES ? (
				<div className="grid grid-cols-6 gap-1">
					{libraryStills
						.filter((img) => !images.includes(img.url))
						.slice(0, 12)
						.map((img) => (
							<button
								key={img.url}
								type="button"
								disabled={!editable || composeBusy}
								title={img.name}
								onClick={() => addImages([img.url])}
								className="rounded border border-border overflow-hidden bg-black disabled:opacity-40"
							>
								<MediaImg
									src={img.url}
									alt={img.name}
									className="aspect-square w-full object-cover"
								/>
							</button>
						))}
				</div>
			) : null}
			{usableSuggested.length && images.length < COMPOSE_MAX_IMAGES ? (
				<button
					type="button"
					disabled={!editable || composeBusy}
					onClick={() => addImages(usableSuggested)}
					className="text-10px px-1.5 py-0.5 rounded border border-border disabled:opacity-40"
				>
					<Plus size={10} className="inline mr-0.5" />
					{t("useSelected")}
				</button>
			) : null}
			<LibraryFileAttachButtons
				title={t("addImages")}
				accept={["image"]}
				multiple
				localAccept="image/*"
				embedded
				sourceFiles={sourceFiles}
				pickedUrls={images}
				disabled={!editable || composeBusy || images.length >= COMPOSE_MAX_IMAGES}
				onRemove={(url) => setImages((prev) => prev.filter((u) => u !== url))}
				onLibrary={(files) => addImages(files.map((f) => f.url).filter(Boolean))}
				onLocal={(files) => {
					void (async () => {
						for (const file of Array.from(files)) {
							if (images.length >= COMPOSE_MAX_IMAGES) break;
							try {
								addImages([await keepFile(file, file.name, file.type || "image/jpeg")]);
							} catch (e) {
								onError(
									e instanceof Error ? e.message : t("uploadFailed"),
								);
							}
						}
					})();
				}}
			/>
			<textarea
				value={prompt}
				disabled={!editable || composeBusy}
				onChange={(e) => setPrompt(e.target.value)}
				rows={3}
				placeholder={t("promptPlaceholder")}
				className="w-full text-11px px-2 py-1.5 rounded border border-border bg-background resize-y min-h-[4rem]"
			/>
			<div className="flex flex-wrap gap-1">
				{COMPOSE_SIZE_PRESETS.map((p) => (
					<button
						key={p.id}
						type="button"
						disabled={!editable || composeBusy}
						onClick={() => applySize(p.width, p.height)}
						className={`text-10px px-1.5 py-0.5 rounded border ${
							preset === p.id
								? "border-primary bg-primary/10"
								: "border-border"
						} disabled:opacity-40`}
					>
						{p.label}
					</button>
				))}
				<span
					className={`text-10px px-1.5 py-0.5 rounded border ${
						preset === "custom"
							? "border-primary bg-primary/10"
							: "border-border text-text-muted"
					}`}
				>
					{t("custom")}
				</span>
			</div>
			<div className="flex items-center gap-2 text-10px">
				<label className="flex items-center gap-1">
					{t("widthShort")}
					<input
						type="number"
						min={256}
						max={1536}
						step={16}
						value={width}
						disabled={!editable || composeBusy}
						onChange={(e) => setWidth(Number(e.target.value) || 0)}
						onBlur={() => applySize(width, height)}
						className="w-16 px-1 py-0.5 rounded border border-border bg-background tabular-nums"
					/>
				</label>
				<label className="flex items-center gap-1">
					{t("heightShort")}
					<input
						type="number"
						min={256}
						max={1536}
						step={16}
						value={height}
						disabled={!editable || composeBusy}
						onChange={(e) => setHeight(Number(e.target.value) || 0)}
						onBlur={() => applySize(width, height)}
						className="w-16 px-1 py-0.5 rounded border border-border bg-background tabular-nums"
					/>
				</label>
				<span className="text-text-muted tabular-nums">
					{size.width}×{size.height}
				</span>
			</div>
			<div className="flex justify-end">
				<WorkRunOn kind="imageEdit" machineKind="image_edit" task="image edits" disabled={composeBusy} />
			</div>
			<button
				type="button"
				disabled={!canGenerate}
				onClick={() => void generate()}
				className="w-full text-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
			>
				{composeBusy ? (
					<Loader2 size={12} className="animate-spin mx-auto" />
				) : (
					<>
						{t("generate")} {onSite ? <FeatureLockBadge feature="comfy" bucket="comfy_generation" /> : null}
					</>
				)}
			</button>
			{machineCaption ? (
				<div className="space-y-1">
					<div className="text-10px text-text-muted">{machineCaption}</div>
					<button
						type="button"
						onClick={() => machineStop.current?.abort()}
						className="w-full text-11px px-2 py-1 rounded-lg border border-border text-text-secondary hover:text-text-primary"
					>
						{t("cancel")}
					</button>
				</div>
			) : composeBusy ? (
				<div className="space-y-1">
					<div
						className="text-10px text-text-muted tabular-nums"
						title={jobProgress.label || t("composingStill")}
					>
						{jobProgress.caption}
					</div>
					<div className="h-1.5 rounded-full bg-background-tertiary overflow-hidden border border-border">
						<div
							className="h-full bg-primary transition-[width] duration-700 ease-out"
							style={{ width: `${jobProgress.percent}%` }}
						/>
					</div>
					{jobId ? (
						<button
							type="button"
							onClick={() => {
								const id = jobId;
								setJobId(null);
								if (id) void cancelMcpJob(id).catch(() => undefined);
							}}
							className="w-full text-11px px-2 py-1 rounded-lg border border-border text-text-secondary hover:text-text-primary"
						>
							{t("cancel")}
						</button>
					) : null}
				</div>
			) : null}
			{resultUrl ? (
				<div className="space-y-1">
					<button
						type="button"
						onClick={() => onPreview(resultUrl)}
						className="block w-full rounded border border-border overflow-hidden bg-black"
					>
						<MediaImg
							src={resultUrl}
							alt={t("composedAlt")}
							className="w-full aspect-[3/4] object-contain bg-black"
						/>
					</button>
					<button
						type="button"
						disabled={!editable || disabled}
						onClick={() => onUseAsSceneStart(resultUrl)}
						className="w-full text-10px px-2 py-1 rounded border border-border disabled:opacity-40"
					>
						{t("useAsSceneStart")}
					</button>
				</div>
			) : null}
			</div>
			) : null}
		</div>
	);
}
