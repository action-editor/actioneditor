"use client";

/**
 * TalkingPortraitInspectorSection — every setting behind a locally rendered
 * talking portrait, on the clip it fills.
 *
 * The render is a still plus a script: Kokoro (or a Chatterbox clone) speaks the
 * script, JoyVASA turns that audio into head motion and LivePortrait paints it
 * onto the still, all in this tab on WebGPU. When the ONNX pack is unreachable
 * the same inputs still produce a lite mouth-kit preview, which is why the
 * settings are worth keeping on the clip: the neural take is a re-press of
 * Generate once the pack lands, not a rebuild.
 */

import {
	AlertTriangle,
	Loader2,
	RefreshCw,
	RotateCcw,
	StopCircle,
	Trash2,
	Upload,
	UserRound,
} from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TalkingPortraitExt } from "@/lib/editor/extensions";
import {
	deleteTalkingPortrait,
	patchTalkingPortrait,
} from "../../services/ai-scene-actions";
import { isWebGpuAvailable } from "../../services/browser-ai/gpu-arbitration";
import { probeTalkingPortraitNeuralModels } from "../../services/browser-talking-portrait/client";
import { persistImportedMedia } from "../../services/local-media-persist";
import {
	abortTalkingPortraitJob,
	startTalkingPortraitJob,
	useTalkingPortraitJob,
} from "../../services/talking-portrait-jobs";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";
import { readAiRecipes, useTalkingPortraitForClip } from "../ai-scene-ext";
import { ScriptTranslationBox } from "./ScriptTranslationBox";
import { VoiceSettingsControls } from "./VoiceSettingsControls";

const labelCls =
	"text-9px font-medium uppercase tracking-wider text-text-muted block";
const inputCls =
	"w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary transition-colors";
const chipCls =
	"px-2 py-1 rounded-lg border text-10px font-medium transition-colors";

const FRAME_RATES = [8, 12, 15, 24];

/** Labels and hints are under `inspectorSections.talkingPortraitInspectorSection.qualities.<id>`. */
const QUALITIES: Array<NonNullable<TalkingPortraitExt["quality"]>> = [
	"preview",
	"quality",
];

/** The bytes of the chosen still, wherever it currently lives. */
async function resolveStillBlob(
	recipe: TalkingPortraitExt,
	messages: { fetchFailed: (status: number) => string; pickFirst: string },
): Promise<Blob> {
	if (recipe.stillMediaId) {
		const item = useProjectStore.getState().getMediaItem(recipe.stillMediaId);
		if (item?.blob) return item.blob;
	}
	if (recipe.stillUrl) {
		const res = await fetch(recipe.stillUrl, { credentials: "omit" });
		if (!res.ok) {
			throw new Error(messages.fetchFailed(res.status));
		}
		return await res.blob();
	}
	throw new Error(messages.pickFirst);
}

export interface TalkingPortraitInspectorSectionProps {
	clipId: string;
}

export const TalkingPortraitInspectorSection: React.FC<
	TalkingPortraitInspectorSectionProps
> = ({ clipId }) => {
	const t = useTranslations("inspectorSections.talkingPortraitInspectorSection");
	const recipe = useTalkingPortraitForClip(clipId);
	const job = useTalkingPortraitJob(clipId);
	const mediaItems = useProjectStore((s) => s.project.mediaLibrary.items);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const [webgpu, setWebgpu] = useState<boolean | null>(null);
	const [neural, setNeural] = useState<boolean | null>(null);
	const [probing, setProbing] = useState(false);
	const [preparing, setPreparing] = useState(false);
	const [previewUrl, setPreviewUrl] = useState<string | null>(null);

	/**
	 * Read through a ref so probing is not re-triggered per keystroke while the
	 * origin is being typed; the Re-check button is how a new one is tested.
	 */
	const modelBaseRef = useRef(recipe?.modelBaseUrl);
	modelBaseRef.current = recipe?.modelBaseUrl;

	useEffect(() => {
		let cancelled = false;
		void isWebGpuAvailable().then((ok) => {
			if (!cancelled) setWebgpu(ok);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	const probe = useCallback(async () => {
		setProbing(true);
		try {
			const res = await probeTalkingPortraitNeuralModels(modelBaseRef.current);
			setNeural(res.configured);
		} catch {
			setNeural(false);
		} finally {
			setProbing(false);
		}
	}, []);

	useEffect(() => {
		if (webgpu !== true) return;
		void probe();
	}, [webgpu, probe]);

	/**
	 * A library still has its pixels in an IndexedDB blob rather than at a URL,
	 * so the preview needs an object URL — revoked when the choice changes, or
	 * the panel would leak one per selection.
	 */
	const stillMediaId = recipe?.stillMediaId;
	const stillUrl = recipe?.stillUrl;
	useEffect(() => {
		const item = stillMediaId
			? mediaItems.find((m) => m.id === stillMediaId)
			: undefined;
		if (item?.thumbnailUrl) {
			setPreviewUrl(item.thumbnailUrl);
			return;
		}
		if (item?.blob) {
			const url = URL.createObjectURL(item.blob);
			setPreviewUrl(url);
			return () => URL.revokeObjectURL(url);
		}
		setPreviewUrl(stillUrl ?? null);
	}, [stillMediaId, stillUrl, mediaItems]);

	const images = useMemo(
		() =>
			mediaItems.filter((m) => m.type === "image" && m.blob && !m.isPending),
		[mediaItems],
	);

	const voiceId = recipe?.voiceId ?? "af_heart";

	const setVoiceId = useCallback(
		(value: string) =>
			patchTalkingPortrait(clipId, { voiceId: value, translation: "" }),
		[clipId],
	);
	const setExaggeration = useCallback(
		(value: number) => patchTalkingPortrait(clipId, { exaggeration: value }),
		[clipId],
	);

	const onPickFile = useCallback(
		(file: File | undefined) => {
			if (!file) return;
			void (async () => {
				const before = new Set(
					useProjectStore
						.getState()
						.project.mediaLibrary.items.map((i) => i.id),
				);
				const res = await useProjectStore.getState().importMedia(file);
				if (!res.success) {
					toast.error(t("importFailed"), res.error?.message);
					return;
				}
				const created = useProjectStore
					.getState()
					.project.mediaLibrary.items.find((i) => !before.has(i.id));
				if (!created) return;
				patchTalkingPortrait(clipId, {
					stillMediaId: created.id,
					stillUrl: undefined,
				});
				// The URL is what survives a reload: the still is uploaded as any
				// file from this computer is, and its URL kept once it lands, if
				// this still is still the one picked.
				const url = await persistImportedMedia(created.id, file);
				if (url && readAiRecipes().talkingPortraits[clipId]?.stillMediaId === created.id) {
					patchTalkingPortrait(clipId, { stillUrl: url });
				}
			})();
		},
		[clipId, t],
	);

	if (!recipe) return null;

	const words = recipe.script.trim()
		? recipe.script.trim().split(/\s+/).length
		: 0;
	const hasStill = Boolean(recipe.stillMediaId || recipe.stillUrl);
	const blocker =
		webgpu === false
			? t("blockerNoWebgpu")
			: !hasStill
				? t("blockerNoStill")
				: !recipe.script.trim()
					? t("blockerNoScript")
					: null;

	const generate = async () => {
		if (blocker) return;
		setPreparing(true);
		try {
			const image = await resolveStillBlob(recipe, {
				fetchFailed: (status) => t("fetchStillFailed", { status }),
				pickFirst: t("pickStillFirst"),
			});
			await startTalkingPortraitJob(clipId, { image, recipe });
		} catch (err) {
			patchTalkingPortrait(clipId, { status: "error" });
			toast.error(
				t("failed"),
				err instanceof Error ? err.message : String(err),
			);
		} finally {
			setPreparing(false);
		}
	};

	return (
		<div className="space-y-3">
			{webgpu === false && (
				<div className="flex gap-2.5 rounded-lg border border-amber-8/40 bg-amber-9/15 p-3 text-12px leading-relaxed text-amber-12">
					<AlertTriangle size={15} className="shrink-0 mt-0.5" />
					<div>
						<p className="font-semibold">{t("webgpuRequired")}</p>
						<p className="mt-0.5">
							{t("webgpuHint")}
						</p>
					</div>
				</div>
			)}

			{webgpu !== false && neural === false && (
				<div className="flex gap-2.5 rounded-lg border border-amber-8/40 bg-amber-9/15 p-3 text-12px leading-relaxed text-amber-12">
					<AlertTriangle size={15} className="shrink-0 mt-0.5" />
					<div className="min-w-0">
						<p className="font-semibold">{t("neuralUnavailable")}</p>
						<p className="mt-0.5">
							{t("neuralUnavailableBody")}
						</p>
					</div>
				</div>
			)}

			<div className="space-y-1.5">
				<div className="flex items-center justify-between">
					<span className={labelCls}>{t("portraitStill")}</span>
					<button
						type="button"
						onClick={() => fileInputRef.current?.click()}
						className="text-9px text-primary hover:underline flex items-center gap-0.5"
					>
						<Upload size={9} /> {t("upload")}
					</button>
				</div>
				{previewUrl && (
					// biome-ignore lint/performance/noImgElement: blob / remote URL
					<img
						src={previewUrl}
						alt=""
						className="w-full aspect-square rounded-lg border border-border object-cover"
					/>
				)}
				<select
					className={inputCls}
					value={recipe.stillMediaId ?? ""}
					onChange={(e) =>
						patchTalkingPortrait(clipId, {
							stillMediaId: e.target.value || undefined,
							stillUrl: e.target.value ? undefined : recipe.stillUrl,
						})
					}
				>
					<option value="">
						{images.length > 0
							? t("pickFromProject")
							: t("libraryEmpty")}
					</option>
					{images.map((m) => (
						<option key={m.id} value={m.id}>
							{m.name}
						</option>
					))}
				</select>
				<input
					className={inputCls}
					placeholder={t("stillUrlPlaceholder")}
					value={recipe.stillUrl ?? ""}
					onChange={(e) =>
						patchTalkingPortrait(clipId, {
							stillUrl: e.target.value.trim() || undefined,
							stillMediaId: e.target.value.trim()
								? undefined
								: recipe.stillMediaId,
						})
					}
				/>
				<input
					ref={fileInputRef}
					type="file"
					accept="image/*"
					className="hidden"
					onChange={(e) => {
						onPickFile(e.target.files?.[0]);
						e.target.value = "";
					}}
				/>
			</div>

			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className={labelCls}>{t("script")}</span>
					{words > 0 && (
						<button
							type="button"
							onClick={() =>
								patchTalkingPortrait(clipId, { script: "", translation: "" })
							}
							className="text-9px text-text-muted hover:text-text-secondary flex items-center gap-0.5"
						>
							<RotateCcw size={9} /> {t("clear")}
						</button>
					)}
				</div>
				<textarea
					className={`${inputCls} min-h-ui-64 resize-y`}
					placeholder={t("scriptPlaceholder")}
					value={recipe.script}
					onChange={(e) =>
						patchTalkingPortrait(clipId, {
							script: e.target.value,
							translation: "",
						})
					}
				/>
				<ScriptTranslationBox
					script={recipe.script}
					voiceId={voiceId}
					translation={recipe.translation ?? ""}
					onTranslationChange={(next) =>
						patchTalkingPortrait(clipId, { translation: next })
					}
				/>
				{words > 0 && (
					<p className="text-9px text-text-muted">
						{t("wordStats", {
							words,
							seconds: Math.max(1, Math.round(words / 2.5)),
						})}
					</p>
				)}
			</div>

			<VoiceSettingsControls
				voiceId={voiceId}
				exaggeration={recipe.exaggeration ?? 0.5}
				onVoiceIdChange={setVoiceId}
				onExaggerationChange={setExaggeration}
				hint={t("voiceHint")}
			/>

			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className={labelCls}>{t("speakingRate")}</span>
					<span className="text-10px text-text-muted">
						{(recipe.speed ?? 1).toFixed(2)}×
					</span>
				</div>
				<input
					type="range"
					min={0.5}
					max={2}
					step={0.05}
					value={recipe.speed ?? 1}
					onChange={(e) =>
						patchTalkingPortrait(clipId, { speed: Number(e.target.value) })
					}
					className="w-full h-1.5 accent-primary"
				/>
			</div>

			<div className="space-y-1">
				<span className={labelCls}>{t("renderSize")}</span>
				<div className="flex gap-1">
					{QUALITIES.map((q) => (
						<button
							key={q}
							type="button"
							onClick={() => patchTalkingPortrait(clipId, { quality: q })}
							className={`${chipCls} flex-1 ${
								(recipe.quality ?? "preview") === q
									? "border-primary/50 bg-primary/10 text-primary"
									: "border-border text-text-secondary hover:text-text-primary"
							}`}
						>
							{t(`qualities.${q}.label` as never)}
						</button>
					))}
				</div>
				<p className="text-9px text-text-muted leading-relaxed">
					{t(`qualities.${recipe.quality ?? "preview"}.hint` as never)}
				</p>
			</div>

			<div className="space-y-1">
				<span className={labelCls}>{t("frameRate")}</span>
				<select
					className={inputCls}
					value={recipe.fps ?? 12}
					onChange={(e) =>
						patchTalkingPortrait(clipId, { fps: Number(e.target.value) })
					}
				>
					{FRAME_RATES.map((fps) => (
						<option key={fps} value={fps}>
							{t("fpsOption", { fps })}
						</option>
					))}
				</select>
			</div>

			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className={labelCls}>{t("modelOrigin")}</span>
					<button
						type="button"
						onClick={() => void probe()}
						disabled={probing}
						className="text-9px text-primary hover:underline flex items-center gap-0.5 disabled:opacity-40"
					>
						<RefreshCw size={9} className={probing ? "animate-spin" : ""} />
						{t("recheck")}
					</button>
				</div>
				<input
					className={inputCls}
					placeholder={t("originPlaceholder")}
					value={recipe.modelBaseUrl ?? ""}
					onChange={(e) =>
						patchTalkingPortrait(clipId, {
							modelBaseUrl: e.target.value.trim() || undefined,
						})
					}
				/>
				<p className="text-9px text-text-muted">
					{neural === true
						? t("neuralReachable")
						: neural === null
							? t("checking")
							: t("noPack")}
				</p>
			</div>

			{recipe.renderedMode && !job && (
				<p className="text-9px text-text-muted">
					{t("onTimeline", {
						mode:
							recipe.renderedMode === "neural"
								? t("modeNeural")
								: t("modeLite"),
					})}
				</p>
			)}

			{blocker && (
				<p className="text-10px text-amber-11 flex items-start gap-1">
					<AlertTriangle size={10} className="mt-px shrink-0" />
					{blocker}
				</p>
			)}

			{job ? (
				<div className="space-y-1.5">
					<div className="h-1 rounded bg-background-tertiary overflow-hidden">
						<div
							className="h-full bg-primary transition-all"
							style={{ width: `${Math.min(100, Math.max(0, job.pct))}%` }}
						/>
					</div>
					<p className="text-9px text-text-muted flex items-center gap-1 truncate">
						<Loader2 size={9} className="animate-spin shrink-0" />
						{job.message}
					</p>
					<button
						type="button"
						onClick={() => abortTalkingPortraitJob(clipId)}
						className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-border text-10px text-text-secondary hover:text-text-primary"
					>
						<StopCircle size={11} /> {t("abort")}
					</button>
				</div>
			) : (
				<button
					type="button"
					disabled={Boolean(blocker) || preparing}
					onClick={() => void generate()}
					className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg bg-primary text-primary-foreground text-11px font-medium disabled:opacity-40"
				>
					{preparing ? (
						<Loader2 size={11} className="animate-spin" />
					) : (
						<UserRound size={11} />
					)}
					{recipe.status === "done" ? t("regenerate") : t("generate")}
				</button>
			)}

			<button
				type="button"
				onClick={() => {
					void deleteTalkingPortrait(clipId).catch((e: unknown) =>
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
		</div>
	);
};

export default TalkingPortraitInspectorSection;
