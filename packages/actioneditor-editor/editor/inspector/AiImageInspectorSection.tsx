"use client";

/**
 * AiImageInspectorSection — the recipe behind a generated still.
 *
 * The point of keeping a recipe on an image clip is regeneration: change the
 * prompt, swap the avatar's photo, add an object, and press Generate again
 * without rebuilding the request from scratch. Compose is the mode that earns
 * it — "this person, holding this product, in front of this background" is
 * several references plus a sentence, and nobody wants to retype that.
 *
 * Text-to-image goes to `/api/ai-content/generate-image` (Qwen-Image); the other
 * two go to `/api/ai-content/compose` (FLUX.2 klein), which is the same
 * endpoint whether there is one reference image or five. "Run on" sends either
 * to the person's own compute instead (this computer, their GPU machine or
 * their Hugging Face: services/machine-still.ts), on any plan, guests too.
 */

import { AlertTriangle, Layers, Loader2, Plus, Trash2, X } from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { MIN_HOP_SEC } from "@/lib/ai-scene/group";
import { getEditorHost } from "@/packages/editor-host";
import { requestSignup } from "@/lib/plan/upgrade-offers";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import type { AiImageExt } from "@/lib/editor/extensions";
import {
	deleteAiImage,
	landAiImageBlob,
	landAiImageMedia,
	patchAiImage,
	setAiImageDuration,
} from "../../services/ai-scene-actions";
import { type AvatarPublic, useAvatarsStore } from "../../stores/avatars-store";
import { toast } from "../../stores/notification-store";
import { type ObjectPublic, useObjectsStore } from "../../stores/objects-store";
import { useProjectStore } from "../../stores/project-store";
import { useAiImageForClip } from "../ai-scene-ext";
import { watchAiRecipes } from "../../services/ai-recipe-jobs";
import { cancelMcpJob } from "../cancel-mcp-job";
import { useMcpJobProgress } from "../use-mcp-job-progress";
import { FeatureLockBadge } from "../feature-lock";
import { useWorkRoute, WorkRunOn } from "../../components/RunOnChoice";
import { machineForKind } from "../../services/gpu-machine";
import {
	machineCaptionGroup,
	machineCaptionKey,
	makeMachineStill,
} from "../../services/machine-still";

const AvatarEditorDialog = React.lazy(() =>
	import("../AvatarEditorDialog").then((m) => ({
		default: m.AvatarEditorDialog,
	})),
);
const ObjectEditorDialog = React.lazy(() =>
	import("../ObjectEditorDialog").then((m) => ({
		default: m.ObjectEditorDialog,
	})),
);

const labelCls =
	"text-9px font-medium uppercase tracking-wider text-text-muted";
const inputCls =
	"w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary placeholder:text-text-muted";
const chipCls =
	"px-2 py-1 rounded-lg border text-10px font-medium transition-colors";

/** Labels and hints live in inspectorSections.aiImageInspectorSection.modes.<id>. */
const MODES: Array<{ id: AiImageExt["mode"] }> = [
	{ id: "t2i" },
	{ id: "i2i" },
	{ id: "compose" },
];

const SHAPES: Array<{
	id: string;
	label: string;
	width: number;
	height: number;
}> = [
	{ id: "portrait", label: "9:16", width: 768, height: 1344 },
	{ id: "2:3", label: "2:3", width: 768, height: 1152 },
	{ id: "square", label: "1:1", width: 1024, height: 1024 },
	{ id: "3:2", label: "3:2", width: 1152, height: 768 },
	{ id: "landscape", label: "16:9", width: 1344, height: 768 },
];

function firstStill(avatar: AvatarPublic | undefined): string | undefined {
	return avatar?.sourceImages?.[0]?.url;
}

function objectStill(object: ObjectPublic | undefined): string | undefined {
	return object?.photos?.[0]?.url;
}

export interface AiImageInspectorSectionProps {
	clipId: string;
}

export const AiImageInspectorSection: React.FC<
	AiImageInspectorSectionProps
> = ({ clipId }) => {
	const t = useTranslations("inspectorSections.aiImageInspectorSection");
	// Keys under generate.image.gpu(.local|.huggingface), picked at run time.
	const tg = useTranslations("generate.image") as unknown as (key: string, values?: Record<string, string | number>) => string;
	const recipe = useAiImageForClip(clipId);
	const avatars = useAvatarsStore((s) => s.avatars);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	const objects = useObjectsStore((s) => s.objects);
	const fetchObjects = useObjectsStore((s) => s.fetchObjects);
	const clip = useProjectStore((s) =>
		s.project.timeline.tracks
			.flatMap((t) => t.clips)
			.find((c) => c.id === clipId),
	);

	const [error, setError] = useState("");
	/** What the on-device model is doing, for a guest. */
	const [submitting, setSubmitting] = useState(false);
	const [jobId, setJobId] = useState<string | null>(recipe?.jobId ?? null);
	const [extraDraft, setExtraDraft] = useState("");
	const [editingAvatar, setEditingAvatar] = useState<
		AvatarPublic | null | false
	>(false);
	const [editingObject, setEditingObject] = useState<
		ObjectPublic | null | false
	>(false);
	const progress = useMcpJobProgress(jobId, { typicalMs: 3 * 60_000 });
	/** What the person's own compute is doing, while a job runs there. */
	const [machineCaption, setMachineCaption] = useState<string | null>(null);
	const machineStop = React.useRef<AbortController | null>(null);
	const machineKind = recipe?.mode === "t2i" ? "txt2img" : "image_edit";
	const route = useWorkRoute(machineKind === "txt2img" ? "imageGen" : "imageEdit", machineKind);
	const onSite = route.runner === "site";

	useEffect(() => {
		void fetchAvatars();
		void fetchObjects();
	}, [fetchAvatars, fetchObjects]);

	const land = useCallback(
		async (url: string) => {
			try {
				await landAiImageMedia({ clipId, url });
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
			}
		},
		[clipId],
	);

	useEffect(() => {
		if (!jobId) return;
		if (progress.job?.failed) {
			if (isMcpJobCancelled(progress.job.error)) {
				setJobId(null);
				patchAiImage(clipId, { status: "idle", jobId: undefined });
				return;
			}
			setError(progress.job.error || t("generateFailed"));
			setJobId(null);
			patchAiImage(clipId, { status: "error", jobId: undefined });
			return;
		}
		if (!progress.job?.done) return;
		const url = progress.job.url;
		setJobId(null);
		if (!url) {
			setError(t("finishedWithoutImage"));
			patchAiImage(clipId, { status: "error", jobId: undefined });
			return;
		}
		void land(url);
	}, [jobId, progress.job, clipId, land, t]);

	/** Reference images, in the order the compose prompt refers to them. */
	const references = useMemo(() => {
		if (!recipe) return [];
		const urls: string[] = [];
		if (recipe.mode === "i2i") {
			if (recipe.initImageUrl) urls.push(recipe.initImageUrl);
			return urls;
		}
		if (recipe.avatarImageUrl) urls.push(recipe.avatarImageUrl);
		for (const url of recipe.objectImageUrls ?? []) urls.push(url);
		for (const url of recipe.extraImageUrls ?? []) urls.push(url);
		return urls;
	}, [recipe]);

	if (!recipe) return null;

	const blocker = !recipe.prompt.trim()
		? t("blockerPrompt")
		: recipe.mode !== "t2i" && references.length === 0
			? recipe.mode === "i2i"
				? t("blockerStart")
				: t("blockerReferences")
			: null;

	/** The still on this computer, the person's GPU machine or their Hugging Face. */
	const generateOnMachine = async (
		picked: NonNullable<Awaited<ReturnType<typeof machineForKind>>>,
	) => {
		const g = machineCaptionGroup(picked);
		const stop = new AbortController();
		machineStop.current = stop;
		setSubmitting(true);
		setError("");
		setMachineCaption(tg(`${g}.sending`));
		patchAiImage(clipId, { status: "pending", jobId: undefined });
		try {
			const still = await makeMachineStill(
				picked,
				machineKind,
				{
					prompt: recipe.prompt.trim(),
					imageUrls: references,
					width: recipe.width ?? (recipe.mode === "t2i" ? 1024 : 768),
					height: recipe.height ?? 1024,
				},
				{
					signal: stop.signal,
					onUpdate: (job) => {
						const c = machineCaptionKey(job);
						setMachineCaption(tg(`${g}.${c.key}`, c.pct == null ? undefined : { pct: c.pct }));
					},
				},
			);
			if (stop.signal.aborted) return;
			await landAiImageBlob({ clipId, blob: still });
		} catch (e) {
			if (stop.signal.aborted) {
				patchAiImage(clipId, { status: "idle", jobId: undefined });
				return;
			}
			setError(tg(`${g}.failedWith`, { message: e instanceof Error ? e.message : String(e) }));
			patchAiImage(clipId, { status: "error", jobId: undefined });
		} finally {
			if (machineStop.current === stop) machineStop.current = null;
			setMachineCaption(null);
			setSubmitting(false);
		}
	};

	const generate = async () => {
		if (blocker) return;
		const picked = await machineForKind(machineKind, { site: onSite });
		if (picked) {
			await generateOnMachine(picked);
			return;
		}
		// Pictures are made on a cloud box, which a guest has no account to queue on.
		if (!getEditorHost().compute.cloud) {
			requestSignup("comfy", "cloud", t("signupDetail"));
			return;
		}
		setSubmitting(true);
		setError("");
		try {
			const res =
				recipe.mode === "t2i"
					? await fetch("/api/ai-content/generate-image", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								prompt: recipe.prompt.trim(),
								shape:
									(recipe.width ?? 1024) > (recipe.height ?? 1024)
										? "landscape"
										: (recipe.width ?? 1024) < (recipe.height ?? 1024)
											? "portrait"
											: "square",
								count: 1,
								landsOnClip: true,
							}),
						})
					: await fetch("/api/ai-content/compose", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								prompt: recipe.prompt.trim(),
								images: references,
								width: recipe.width ?? 768,
								height: recipe.height ?? 1024,
								landsOnClip: true,
							}),
						});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				kept?: Array<{ url: string }>;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || t("generateFailed"));
			if (json.status === "running" && json.jobId) {
				setJobId(json.jobId);
				patchAiImage(clipId, { status: "pending", jobId: json.jobId });
				// This panel closes when another clip is selected; the picture still lands.
				watchAiRecipes();
				return;
			}
			const url = json.url ?? json.kept?.[0]?.url;
			if (!url) throw new Error(t("finishedWithoutImage"));
			await land(url);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
			patchAiImage(clipId, { status: "error", jobId: undefined });
		} finally {
			setSubmitting(false);
		}
	};

	const running = Boolean(jobId) || submitting;
	const selectedObjectIds = recipe.objectIds ?? [];

	const setObject = (id: string, on: boolean) => {
		const ids = on
			? [...selectedObjectIds.filter((o) => o !== id), id]
			: selectedObjectIds.filter((o) => o !== id);
		patchAiImage(clipId, {
			objectIds: ids,
			objectImageUrls: ids
				.map((objectId) => objectStill(objects.find((o) => o.id === objectId)))
				.filter((url): url is string => Boolean(url)),
		});
	};

	return (
		<div className="space-y-3">
			<div className="flex flex-wrap gap-1">
				{MODES.map((mode) => (
					<button
						key={mode.id}
						type="button"
						onClick={() => patchAiImage(clipId, { mode: mode.id })}
						className={`${chipCls} ${
							recipe.mode === mode.id
								? "border-primary/50 bg-primary/10 text-primary"
								: "border-border text-text-secondary hover:text-text-primary"
						}`}
					>
						{t(`modes.${mode.id}.label` as never)}
					</button>
				))}
			</div>
			<p className="text-9px text-text-muted leading-relaxed">
				{t(`modes.${recipe.mode}.hint` as never)}
			</p>

			<label className="block space-y-1">
				<span className={labelCls}>{t("prompt")}</span>
				<textarea
					className={`${inputCls} min-h-ui-56 resize-y`}
					placeholder={
						recipe.mode === "compose"
							? t("promptPlaceholderCompose")
							: t("promptPlaceholder")
					}
					value={recipe.prompt}
					onChange={(e) => patchAiImage(clipId, { prompt: e.target.value })}
				/>
			</label>

			{recipe.mode === "i2i" && (
				<label className="block space-y-1">
					<span className={labelCls}>{t("startFrom")}</span>
					<input
						className={inputCls}
						placeholder="https://…"
						value={recipe.initImageUrl ?? ""}
						onChange={(e) =>
							patchAiImage(clipId, {
								initImageUrl: e.target.value.trim() || undefined,
							})
						}
					/>
				</label>
			)}

			{recipe.mode === "compose" && (
				<>
					<div className="space-y-1">
						<div className="flex items-center justify-between">
							<span className={labelCls}>{t("avatar")}</span>
							<button
								type="button"
								onClick={() => setEditingAvatar(null)}
								className="text-9px text-primary hover:underline flex items-center gap-0.5"
							>
								<Plus size={9} /> {t("new")}
							</button>
						</div>
						<select
							className={inputCls}
							value={recipe.avatarId ?? ""}
							onChange={(e) => {
								const avatar = avatars.find((a) => a.id === e.target.value);
								patchAiImage(clipId, {
									avatarId: avatar?.id,
									avatarImageUrl: firstStill(avatar),
								});
							}}
						>
							<option value="">{t("noAvatar")}</option>
							{avatars.map((avatar) => (
								<option key={avatar.id} value={avatar.id}>
									{avatar.name}
								</option>
							))}
						</select>
						{recipe.avatarId && (
							<div className="flex flex-wrap gap-1">
								{(
									avatars.find((a) => a.id === recipe.avatarId)?.sourceImages ??
									[]
								).map((image) => (
									<button
										key={image.url}
										type="button"
										onClick={() =>
											patchAiImage(clipId, { avatarImageUrl: image.url })
										}
										title={image.name ?? image.url}
										className={`w-8 h-8 rounded border overflow-hidden ${
											recipe.avatarImageUrl === image.url
												? "border-primary"
												: "border-border"
										}`}
									>
										{/* biome-ignore lint/performance/noImgElement: remote URL */}
										<img
											src={image.url}
											alt=""
											className="w-full h-full object-cover"
										/>
									</button>
								))}
							</div>
						)}
					</div>

					<div className="space-y-1">
						<div className="flex items-center justify-between">
							<span className={labelCls}>{t("objects")}</span>
							<button
								type="button"
								onClick={() => setEditingObject(null)}
								className="text-9px text-primary hover:underline flex items-center gap-0.5"
							>
								<Plus size={9} /> {t("new")}
							</button>
						</div>
						{objects.length === 0 ? (
							<p className="text-10px text-text-muted">
								{t("noObjects")}
							</p>
						) : (
							<div className="flex flex-wrap gap-1">
								{objects.map((object) => (
									<button
										key={object.id}
										type="button"
										onClick={() =>
											setObject(
												object.id,
												!selectedObjectIds.includes(object.id),
											)
										}
										className={`${chipCls} ${
											selectedObjectIds.includes(object.id)
												? "border-primary/50 bg-primary/10 text-primary"
												: "border-border text-text-secondary hover:text-text-primary"
										}`}
									>
										{object.name}
									</button>
								))}
							</div>
						)}
					</div>

					<div className="space-y-1">
						<span className={labelCls}>{t("otherReferences")}</span>
						<div className="flex gap-1">
							<input
								className={inputCls}
								placeholder={t("referencePlaceholder")}
								value={extraDraft}
								onChange={(e) => setExtraDraft(e.target.value)}
							/>
							<button
								type="button"
								disabled={!extraDraft.trim()}
								onClick={() => {
									patchAiImage(clipId, {
										extraImageUrls: [
											...(recipe.extraImageUrls ?? []),
											extraDraft.trim(),
										],
									});
									setExtraDraft("");
								}}
								className="px-2 rounded-lg border border-border text-10px text-text-secondary hover:text-text-primary disabled:opacity-40"
							>
								{t("add")}
							</button>
						</div>
						{(recipe.extraImageUrls ?? []).map((url) => (
							<div key={url} className="flex items-center gap-1">
								<span className="flex-1 min-w-0 text-10px text-text-muted truncate">
									{url}
								</span>
								<button
									type="button"
									onClick={() =>
										patchAiImage(clipId, {
											extraImageUrls: (recipe.extraImageUrls ?? []).filter(
												(u) => u !== url,
											),
										})
									}
									className="text-text-muted hover:text-red-11"
								>
									<X size={10} />
								</button>
							</div>
						))}
					</div>
				</>
			)}

			<div className="grid grid-cols-2 gap-2">
				<div className="space-y-1">
					<span className={labelCls}>{t("shape")}</span>
					<div className="flex gap-1">
						{SHAPES.map((shape) => (
							<button
								key={shape.id}
								type="button"
								onClick={() =>
									patchAiImage(clipId, {
										width: shape.width,
										height: shape.height,
									})
								}
								className={`${chipCls} flex-1 ${
									(recipe.width ?? 768) === shape.width &&
									(recipe.height ?? 1024) === shape.height
										? "border-primary/50 bg-primary/10 text-primary"
										: "border-border text-text-secondary hover:text-text-primary"
								}`}
							>
								{shape.label}
							</button>
						))}
					</div>
				</div>
				<label className="block space-y-1">
					<span className={labelCls}>{t("holdFor")}</span>
					<input
						type="number"
						min={MIN_HOP_SEC}
						step={0.5}
						className={inputCls}
						value={clip?.duration ?? 0}
						onChange={(e) => setAiImageDuration(clipId, Number(e.target.value))}
					/>
				</label>
			</div>

			{references.length > 0 && recipe.mode !== "t2i" && (
				<div className="space-y-1">
					<span className={labelCls}>
						{t("references", { count: references.length })}
					</span>
					<div className="flex flex-wrap gap-1">
						{references.map((url, index) => (
							<div
								key={url}
								className="w-10 h-10 rounded border border-border overflow-hidden relative"
								title={t("picture", { number: index + 1 })}
							>
								{/* biome-ignore lint/performance/noImgElement: remote URL */}
								<img src={url} alt="" className="w-full h-full object-cover" />
								<span className="absolute bottom-0 right-0 px-0.5 text-8px bg-black/60 text-white">
									{index + 1}
								</span>
							</div>
						))}
					</div>
				</div>
			)}

			{blocker && (
				<p className="text-10px text-amber-11 flex items-start gap-1">
					<AlertTriangle size={10} className="mt-px shrink-0" />
					{blocker}
				</p>
			)}
			{error ? <p className="text-10px text-red-11">{error}</p> : null}

			{machineCaption ? (
				<div className="space-y-1">
					<p className="text-9px text-text-muted flex items-center gap-1">
						<Loader2 size={9} className="animate-spin" />
						{machineCaption}
					</p>
					<button
						type="button"
						onClick={() => machineStop.current?.abort()}
						className="w-full flex items-center justify-center px-2 py-1.5 rounded-lg border border-border text-10px text-text-secondary hover:text-text-primary"
					>
						{t("cancel")}
					</button>
				</div>
			) : jobId ? (
				<div className="space-y-1">
					<div className="h-1 rounded bg-background-tertiary overflow-hidden">
						<div
							className="h-full bg-primary transition-all"
							style={{ width: `${progress.percent}%` }}
						/>
					</div>
					<p
						className="text-9px text-text-muted flex items-center gap-1"
						title={progress.label}
					>
						<Loader2 size={9} className="animate-spin" />
						{progress.caption}
					</p>
					<button
						type="button"
						onClick={() => {
							const id = jobId;
							setJobId(null);
							patchAiImage(clipId, { status: "idle", jobId: undefined });
							if (id) void cancelMcpJob(id).catch(() => undefined);
						}}
						className="w-full flex items-center justify-center px-2 py-1.5 rounded-lg border border-border text-10px text-text-secondary hover:text-text-primary"
					>
						{t("cancel")}
					</button>
				</div>
			) : (
				<>
				<div className="flex justify-end">
					<WorkRunOn
						kind={machineKind === "txt2img" ? "imageGen" : "imageEdit"}
						machineKind={machineKind}
						task={machineKind === "txt2img" ? "AI images" : "image edits"}
						disabled={running}
					/>
				</div>
				<button
					type="button"
					disabled={running || Boolean(blocker)}
					onClick={() => void generate()}
					className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg bg-primary text-primary-foreground text-11px font-medium disabled:opacity-40"
				>
					{running ? (
						<Loader2 size={11} className="animate-spin" />
					) : (
						<Layers size={11} />
					)}
					{recipe.status === "done" ? t("regenerate") : t("generate")}
					{onSite ? <FeatureLockBadge feature="comfy" bucket="comfy_generation" /> : null}
				</button>
				</>
			)}

			<button
				type="button"
				onClick={() => {
					void deleteAiImage(clipId).catch((e: unknown) =>
						toast.error(
							t("deleteFailed"),
							e instanceof Error ? e.message : String(e),
						),
					);
				}}
				className="w-full flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border border-border text-10px text-text-muted hover:text-red-11 hover:border-red-8/40"
			>
				<Trash2 size={10} /> {t("delete")}
			</button>

			{editingAvatar !== false && (
				<React.Suspense fallback={null}>
					<AvatarEditorDialog
						avatar={editingAvatar}
						onClose={() => setEditingAvatar(false)}
						onSaved={() => {
							setEditingAvatar(false);
							void fetchAvatars();
						}}
					/>
				</React.Suspense>
			)}
			{editingObject !== false && (
				<React.Suspense fallback={null}>
					<ObjectEditorDialog
						object={editingObject}
						onClose={() => setEditingObject(false)}
						onSaved={() => {
							setEditingObject(false);
							void fetchObjects();
						}}
					/>
				</React.Suspense>
			)}
		</div>
	);
};
