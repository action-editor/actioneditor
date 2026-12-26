"use client";

/**
 * AiSceneInspectorSection — the recipe behind the selected AI video.
 *
 * Selecting any hop opens the whole scene, because a scene is the unit you edit:
 * the cast and the chosen stills are shared, and hop N's start still is hop
 * N−1's last frame. Editing a field here writes straight to the `aiScenes`
 * recipe, which is also what the `editor_ai_scene` MCP op reads and writes, so
 * an agent and a person cannot drift apart.
 *
 * Duration is the one control that is deliberately two-way: it is the same
 * number as `clip.duration`, so typing here resizes the block and dragging the
 * block's edge updates the field.
 */

import {
	AlertTriangle,
	ChevronDown,
	ChevronUp,
	History,
	Loader2,
	Plus,
	Sparkles,
	StopCircle,
	Trash2,
	Wand2,
	X,
} from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { MIN_HOP_SEC, sceneHopMaxSec } from "@/lib/ai-scene/group";
import { ReplayTakeControls } from "../ReplayTakeControls";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import {
	jobLipSyncFailed,
	LIP_SYNC_FAILED_MESSAGE,
} from "@/lib/mcp/job-progress";
import {
	DEFAULT_LOCAL_MOTION,
	LOCAL_MOTION_FPS_CHOICES,
	LOCAL_MOTION_MAX_STRENGTH,
	localMotionMaxSec,
	localMotionPlan,
	resolveLocalMotion,
} from "@/lib/ai-scene/local-motion";
import type { AiSceneExt, AiSceneSegment } from "@/lib/editor/extensions";
import { landFinishedAiRecipes } from "../../services/ai-recipe-jobs";
import {
	addAiSceneHop,
	deleteAiScene,
	patchAiSceneMeta,
	patchAiSceneSegment,
	removeAiSceneHop,
	reorderAiSceneHops,
	setAiSceneHopDuration,
} from "../../services/ai-scene-actions";
import {
	generateAiSceneHop,
	hopBlocker,
	syncAiSceneFromGeneration,
} from "../../services/ai-scene-generate";
import {
	abortLocalSceneHopJob,
	useLocalSceneHopJob,
} from "../../services/ai-scene-local-jobs";
import { type AvatarPublic, useAvatarsStore } from "../../stores/avatars-store";
import { toast } from "../../stores/notification-store";
import { type ObjectPublic, useObjectsStore } from "../../stores/objects-store";
import { useUIStore } from "../../stores/ui-store";
import { useAiSceneForClip } from "../ai-scene-ext";
import { ComposeStillSection } from "../ComposeStillSection";
import { GenerateImageButton } from "../GenerateImageButton";
import { cancelMcpJob } from "../cancel-mcp-job";
import { useMcpJobProgress } from "../use-mcp-job-progress";
import { MediaImg } from "../LocalMediaElements";
import { VoiceSelect } from "../VoiceSelect";
import { ClonedVoicesSection } from "./ClonedVoicesSection";
import { StorylineField } from "./StorylineField";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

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
const AiHistoryPickerDialog = React.lazy(() =>
	import("../AiHistoryPickerDialog").then((m) => ({
		default: m.AiHistoryPickerDialog,
	})),
);

const labelCls =
	"text-9px font-medium uppercase tracking-wider text-text-muted";
const inputCls =
	"w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary placeholder:text-text-muted";
const chipCls =
	"px-2 py-1 rounded-lg border text-10px font-medium transition-colors";

/**
 * How the scene renders. The first two queue Wan on a cloud worker; Local is the
 * fallback for when there is no worker to queue on — or no patience for one.
 * Each id's label and hint are under
 * `inspectorSections.aiSceneInspectorSection.modes.<id>`.
 */
const MODES: Array<AiSceneExt["mode"]> = ["t2v", "i2v", "local"];

/**
 * Local mode's drift and frame rate, for the whole scene.
 *
 * Scene-level rather than per-segment because the drift is a look: two segments
 * of the same shot panning at different speeds reads as a mistake. The frame rate
 * is here for the same reason, and because it sets every segment's length cap.
 */
const LocalMotionControls: React.FC<{
	sceneId: string;
	scene: AiSceneExt;
	/** The selected segment's length, to show what the budget makes of it. */
	hopDurationSec: number;
}> = ({ sceneId, scene, hopDurationSec }) => {
	const t = useTranslations("inspectorSections.aiSceneInspectorSection");
	const settings = scene.localMotion;
	const resolved = resolveLocalMotion(settings);
	const plan = localMotionPlan({ durationSec: hopDurationSec, settings });
	const patch = (next: Partial<NonNullable<AiSceneExt["localMotion"]>>) =>
		patchAiSceneMeta(sceneId, { localMotion: { ...resolved, ...next } });

	/**
	 * The cap moves with the rate, so a faster one can leave hops showing a
	 * length the render can no longer produce. Re-clamp them rather than let the
	 * duration field disagree with the clip that lands.
	 */
	const setFps = (fps: number) => {
		patch({ fps });
		for (const segment of scene.segments) {
			if (segment.durationSec > localMotionMaxSec(fps)) {
				setAiSceneHopDuration(sceneId, segment.clipId, segment.durationSec);
			}
		}
	};

	return (
		<div className="space-y-2 rounded-lg border border-border p-2">
			<span className={labelCls}>{t("localMotion.title")}</span>
			<div className="grid grid-cols-2 gap-2">
				<label className="block space-y-1">
					<span className="text-10px text-text-secondary">{t("localMotion.xStrength")}</span>
					<input
						type="range"
						min={0}
						max={LOCAL_MOTION_MAX_STRENGTH}
						value={resolved.strengthX}
						onChange={(e) => patch({ strengthX: Number(e.target.value) })}
						className="w-full h-1.5 accent-primary"
					/>
					<span className="text-9px text-text-muted">
						{t("localMotion.pixels", { value: resolved.strengthX })}
					</span>
				</label>
				<label className="block space-y-1">
					<span className="text-10px text-text-secondary">{t("localMotion.yStrength")}</span>
					<input
						type="range"
						min={0}
						max={LOCAL_MOTION_MAX_STRENGTH}
						value={resolved.strengthY}
						onChange={(e) => patch({ strengthY: Number(e.target.value) })}
						className="w-full h-1.5 accent-primary"
					/>
					<span className="text-9px text-text-muted">
						{t("localMotion.pixels", { value: resolved.strengthY })}
					</span>
				</label>
			</div>
			<label className="block space-y-1">
				<span className={labelCls}>{t("localMotion.frameRate")}</span>
				<select
					className={inputCls}
					value={resolved.fps}
					onChange={(e) => setFps(Number(e.target.value))}
				>
					{LOCAL_MOTION_FPS_CHOICES.map((fps) => (
						<option key={fps} value={fps}>
							{t("localMotion.fpsOption", { fps })}
						</option>
					))}
				</select>
			</label>
			<p className="text-9px text-text-muted leading-relaxed">
				{t("localMotion.explain")}{" "}
				{resolved.strengthX === 0 && resolved.strengthY === 0
					? t("localMotion.holds")
					: t("localMotion.selectedLength", {
							frames: plan.frames,
							seconds: plan.durationSec,
						})}{" "}
				{t("localMotion.budget")}
			</p>
			{(resolved.fps !== DEFAULT_LOCAL_MOTION.fps ||
				resolved.strengthX !== DEFAULT_LOCAL_MOTION.strengthX ||
				resolved.strengthY !== DEFAULT_LOCAL_MOTION.strengthY) && (
				<button
					type="button"
					onClick={() => patchAiSceneMeta(sceneId, { localMotion: undefined })}
					className="text-9px text-text-muted hover:text-text-secondary"
				>
					{t("localMotion.reset")}
				</button>
			)}
		</div>
	);
};

function avatarStills(avatar: AvatarPublic): string[] {
	return avatar.sourceImages.map((image) => image.url).filter(Boolean);
}

function objectStills(object: ObjectPublic): string[] {
	return object.photos.map((photo) => photo.url).filter(Boolean);
}

/** A still slot: shows the current image and the ways to replace it. */
const StillSlot: React.FC<{
	label: string;
	/** The "Use as …" action on a generated still. */
	useLabel: string;
	url?: string;
	suggestions: string[];
	disabled?: boolean;
	onChange: (url: string | undefined) => void;
}> = ({ label, useLabel, url, suggestions, disabled, onChange }) => {
	const t = useTranslations("inspectorSections.aiSceneInspectorSection");
	return (
	<div className="space-y-1">
		<div className="flex items-center justify-between">
			<span className={labelCls}>{label}</span>
			{url ? (
				<button
					type="button"
					disabled={disabled}
					onClick={() => onChange("")}
					className="text-9px text-text-muted hover:text-red-11 flex items-center gap-0.5"
				>
					<X size={9} /> {t("still.clear")}
				</button>
			) : null}
		</div>
		<div className="flex items-start gap-2">
			<div className="w-12 h-16 shrink-0 rounded-md border border-border bg-background-tertiary overflow-hidden flex items-center justify-center">
				{url ? (
					<MediaImg src={url} alt={label} className="w-full h-full object-cover" />
				) : (
					<span className="text-8px text-text-muted text-center px-1">
						{t("still.none")}
					</span>
				)}
			</div>
			<div className="flex-1 min-w-0 space-y-1">
				<input
					className={inputCls}
					placeholder="https://…"
					value={url ?? ""}
					disabled={disabled}
					onChange={(e) => onChange(e.target.value.trim())}
				/>
				<GenerateImageButton
					label={t("still.generate")}
					useAction={{
						label: useLabel,
						onUse: (still) => onChange(still.url),
					}}
					className="w-full flex items-center justify-center gap-1 px-2 py-1 rounded-lg border border-border bg-background hover:bg-background-elevated text-10px text-text-primary"
				/>
				{suggestions.length > 0 && (
					<div className="flex flex-wrap gap-1">
						{suggestions.slice(0, 6).map((suggestion) => (
							<button
								key={suggestion}
								type="button"
								disabled={disabled}
								onClick={() => onChange(suggestion)}
								title={suggestion}
								className={`w-7 h-7 rounded border overflow-hidden ${
									url === suggestion ? "border-primary" : "border-border"
								}`}
							>
								<MediaImg
									src={suggestion}
									alt=""
									className="w-full h-full object-cover"
								/>
							</button>
						))}
					</div>
				)}
			</div>
		</div>
	</div>
	);
};

/** Pick which cast members are in the scene and which still each one uses. */
const CastPicker: React.FC<{
	title: string;
	entries: Array<{ id: string; name: string; stills: string[] }>;
	selected: Record<string, string>;
	onToggle: (id: string, still: string | null) => void;
	onNew: () => void;
	onEdit: (id: string) => void;
}> = ({ title, entries, selected, onToggle, onNew, onEdit }) => {
	const t = useTranslations("inspectorSections.aiSceneInspectorSection");
	return (
	<div className="space-y-1.5">
		<div className="flex items-center justify-between">
			<span className={labelCls}>{title}</span>
			<button
				type="button"
				onClick={onNew}
				className="text-9px text-primary hover:underline flex items-center gap-0.5"
			>
				<Plus size={9} /> {t("cast.new")}
			</button>
		</div>
		{entries.length === 0 ? (
			<p className="text-10px text-text-muted">
				{t("cast.empty")}
			</p>
		) : (
			<div className="space-y-1">
				{entries.map((entry) => {
					const chosen = selected[entry.id];
					const isOn = typeof chosen === "string";
					return (
						<div
							key={entry.id}
							className={`rounded-lg border p-1.5 ${
								isOn ? "border-primary/50 bg-primary/5" : "border-border"
							}`}
						>
							<div className="flex items-center gap-1.5">
								<button
									type="button"
									onClick={() =>
										onToggle(entry.id, isOn ? null : (entry.stills[0] ?? ""))
									}
									className={`${chipCls} ${
										isOn
											? "border-primary/50 text-primary"
											: "border-border text-text-secondary hover:text-text-primary"
									}`}
								>
									{isOn ? t("cast.inScene") : t("cast.add")}
								</button>
								<span className="flex-1 min-w-0 text-11px text-text-primary truncate">
									{entry.name}
								</span>
								<button
									type="button"
									onClick={() => onEdit(entry.id)}
									className="text-9px text-text-muted hover:text-text-primary"
								>
									{t("cast.edit")}
								</button>
							</div>
							{isOn && (
								<div className="flex flex-wrap gap-1 mt-1.5">
									{entry.stills.length === 0 ? (
										<span className="text-9px text-amber-11">
											{t("cast.noStills")}
										</span>
									) : (
										entry.stills.map((still) => (
											<button
												key={still}
												type="button"
												onClick={() => onToggle(entry.id, still)}
												title={still}
												className={`w-8 h-8 rounded border overflow-hidden ${
													chosen === still ? "border-primary" : "border-border"
												}`}
											>
												<MediaImg
													src={still}
													alt=""
													className="w-full h-full object-cover"
												/>
											</button>
										))
									)}
								</div>
							)}
						</div>
					);
				})}
			</div>
		)}
	</div>
	);
};

/** One hop's editor. */
const SegmentEditor: React.FC<{
	sceneId: string;
	scene: AiSceneExt;
	segment: AiSceneSegment;
	index: number;
	isSelected: boolean;
	suggestions: string[];
	avatars: AvatarPublic[];
	onSelect: () => void;
	onGenerated: () => void;
}> = ({
	sceneId,
	scene,
	segment,
	index,
	isSelected,
	suggestions,
	avatars,
	onSelect,
	onGenerated,
}) => {
	const t = useTranslations("inspectorSections.aiSceneInspectorSection");
	const select = useUIStore((s) => s.select);
	const [busy, setBusy] = useState(false);
	const [jobId, setJobId] = useState<string | null>(segment.jobId ?? null);
	const progress = useMcpJobProgress(jobId, { typicalMs: 4 * 60_000 });
	// A part that waited for the one before it names its job once that has started.
	useEffect(() => {
		if (segment.status === "pending" && segment.jobId) setJobId(segment.jobId);
	}, [segment.status, segment.jobId]);
	const cancelCloud = () => {
		const id = jobId;
		setJobId(null);
		if (id) void cancelMcpJob(id).catch(() => undefined);
	};
	const localJob = useLocalSceneHopJob(segment.clipId);
	const isLocal = scene.mode === "local";
	const cap = sceneHopMaxSec(scene);
	const blocker = hopBlocker(scene, segment, { hopIndex: index });
	/** What the frame budget turns this hop's requested duration into. */
	const localPlan = isLocal
		? localMotionPlan({
				durationSec: segment.durationSec,
				settings: scene.localMotion,
			})
		: null;

	useEffect(() => {
		if (!jobId) return;
		if (!progress.job?.done && !progress.job?.failed) return;
		const cancelled = isMcpJobCancelled(progress.job?.error);
		setJobId(null);
		if (cancelled) return;
		void (async () => {
			try {
				await syncAiSceneFromGeneration(sceneId);
				// What the generation does not say, the job does: that it failed, or a video written down nowhere else.
				await landFinishedAiRecipes();
				onGenerated();
			} catch (e) {
				toast.error(
					t("toast.loadFinishedFailed"),
					e instanceof Error ? e.message : String(e),
				);
			}
		})();
	}, [jobId, progress.job?.done, progress.job?.failed, progress.job?.error, sceneId, onGenerated, t]);

	const patch = useCallback(
		(next: Partial<AiSceneSegment>) =>
			patchAiSceneSegment(sceneId, segment.clipId, next),
		[sceneId, segment.clipId],
	);

	const generate = useCallback(
		async (regenerate: boolean) => {
			setBusy(true);
			try {
				// A click asks again about a download it was told no to a moment ago.
				const { forgetDownloadDeclines } = await import("@/lib/browser-ai/download-consent");
				forgetDownloadDeclines();
				const { jobId: id } = await generateAiSceneHop({
					sceneId,
					clipId: segment.clipId,
					regenerate,
				});
				setJobId(id);
				if (!id) {
					await syncAiSceneFromGeneration(sceneId);
					onGenerated();
				}
			} catch (e) {
				toast.error(
					t("toast.generateFailed"),
					e instanceof Error ? e.message : String(e),
				);
			} finally {
				setBusy(false);
			}
		},
		[sceneId, segment.clipId, onGenerated, t],
	);

	const running = Boolean(jobId) || Boolean(localJob) || busy;
	// A local hop has no output URL — its bytes only exist in this project — so
	// "already rendered" has to come off the status too.
	const hasOutput = Boolean(segment.outputUrl) || segment.status === "done";

	return (
		<div
			className={`rounded-lg border p-2 space-y-2 ${
				isSelected ? "border-fuchsia-8/60 bg-fuchsia-9/5" : "border-border"
			}`}
		>
			<div className="flex items-center gap-1.5">
				<button
					type="button"
					onClick={onSelect}
					className="text-10px font-semibold text-text-primary hover:text-primary"
				>
					{t("segment.title", { number: index + 1 })}
				</button>
				{segment.status === "error" && (
					<span className="text-9px text-red-11">{t("segment.failed")}</span>
				)}
				<div className="flex-1" />
				<button
					type="button"
					title={t("segment.moveEarlier")}
					disabled={index === 0}
					onClick={() => {
						const order = [...scene.clipIds];
						[order[index - 1], order[index]] = [order[index], order[index - 1]];
						reorderAiSceneHops(sceneId, order);
					}}
					className="p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
				>
					<ChevronUp size={12} />
				</button>
				<button
					type="button"
					title={t("segment.moveLater")}
					disabled={index === scene.clipIds.length - 1}
					onClick={() => {
						const order = [...scene.clipIds];
						[order[index], order[index + 1]] = [order[index + 1], order[index]];
						reorderAiSceneHops(sceneId, order);
					}}
					className="p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
				>
					<ChevronDown size={12} />
				</button>
				<button
					type="button"
					title={t("segment.insertAfter")}
					onClick={() => {
						void addAiSceneHop(sceneId, { index: index + 1 })
							.then(({ clipId: created }) =>
								select({ type: "clip", id: created }),
							)
							.catch((e: unknown) =>
								toast.error(
									t("toast.addFailed"),
									e instanceof Error ? e.message : String(e),
								),
							);
					}}
					className="p-0.5 text-text-muted hover:text-primary"
				>
					<Plus size={12} />
				</button>
				<button
					type="button"
					title={t("segment.delete")}
					onClick={() => void removeAiSceneHop(sceneId, segment.clipId)}
					className="p-0.5 text-text-muted hover:text-red-11"
				>
					<Trash2 size={12} />
				</button>
			</div>

			<label className="block space-y-1">
				<span className={labelCls}>{t("segment.motionPrompt")}</span>
				<textarea
					className={`${inputCls} min-h-ui-48 resize-y`}
					placeholder={t("segment.motionPromptPlaceholder")}
					value={segment.motionPrompt}
					onChange={(e) => patch({ motionPrompt: e.target.value })}
				/>
			</label>

			<div className="grid grid-cols-2 gap-2">
				<label className="block space-y-1">
					<span className={labelCls}>{t("segment.duration")}</span>
					<input
						type="number"
						min={MIN_HOP_SEC}
						max={cap}
						step={0.5}
						className={inputCls}
						value={segment.durationSec}
						onChange={(e) =>
							setAiSceneHopDuration(
								sceneId,
								segment.clipId,
								Number(e.target.value),
							)
						}
					/>
					<span className="text-9px text-text-muted">
						{localPlan
							? t("segment.localPlan", {
									frames: localPlan.frames,
									fps: localPlan.fps,
									seconds: localPlan.durationSec,
									cap,
								})
							: t("segment.cap", { cap })}
					</span>
				</label>
				<label className="block space-y-1">
					<span className={labelCls}>{t("segment.speaker")}</span>
					<select
						className={inputCls}
						value={segment.speakerAvatarId ?? ""}
						onChange={(e) =>
							patch({ speakerAvatarId: e.target.value || undefined })
						}
					>
						<option value="">{t("segment.noSpeaker")}</option>
						{avatars.map((avatar) => (
							<option key={avatar.id} value={avatar.id}>
								{avatar.name}
							</option>
						))}
					</select>
				</label>
			</div>

			<label className="block space-y-1">
				<span className={labelCls}>{t("segment.narration")}</span>
				<textarea
					className={`${inputCls} min-h-ui-40 resize-y`}
					placeholder={t("segment.narrationPlaceholder")}
					value={segment.script ?? ""}
					onChange={(e) => patch({ script: e.target.value })}
				/>
			</label>

			{segment.script?.trim() && !isLocal ? (
				<div className="space-y-1">
					<span className={labelCls}>{t("segment.voice")}</span>
					<VoiceSelect
						value={segment.voiceId ?? ""}
						onChange={(voiceId) => patch({ voiceId: voiceId || undefined })}
						noneLabel={t("segment.voiceDefault")}
					/>
				</div>
			) : null}

			{isLocal && segment.script?.trim() ? (
				<p className="text-9px text-text-muted">
					{t("segment.localNoLipSync")}
				</p>
			) : null}

			{index > 0 && !isLocal ? (
				<label className="flex items-start gap-1.5 text-10px text-text-secondary">
					<input
						type="checkbox"
						className="mt-0.5"
						checked={segment.chainFromPrev !== false && !segment.startFrameUrl?.trim()}
						onChange={(e) =>
							patch({
								chainFromPrev: e.target.checked,
								...(e.target.checked ? { startFrameUrl: "" } : {}),
							})
						}
					/>
					<span>
						{t("segment.chain")}
					</span>
				</label>
			) : null}
			<StillSlot
				label={t("still.start")}
				useLabel={t("still.useAsStart")}
				url={segment.startFrameUrl}
				suggestions={suggestions}
				disabled={
					index > 0 &&
					segment.chainFromPrev !== false &&
					!segment.startFrameUrl?.trim()
				}
				onChange={(url) =>
					patch({
						startFrameUrl: url,
						chainFromPrev: url ? false : segment.chainFromPrev,
					})
				}
			/>
			{/* Local motion moves over one still; there is nothing to land on. */}
			{!isLocal && (
				<StillSlot
					label={t("still.end")}
					useLabel={t("still.useAsEnd")}
					url={segment.endFrameUrl}
					suggestions={suggestions}
					onChange={(url) => patch({ endFrameUrl: url })}
				/>
			)}

			{isLocal && segment.localRenderMode && !localJob ? (
				<p className="text-9px text-text-muted">
					{t("segment.onTimeline", {
						mode:
							segment.localRenderMode === "diffusion"
								? t("segment.renderDiffusion")
								: t("segment.renderGeometric"),
					})}
				</p>
			) : null}

			{blocker && (
				<p className="text-10px text-amber-11 flex items-start gap-1">
					<AlertTriangle size={10} className="mt-px shrink-0" />
					{blocker}
				</p>
			)}

			{localJob ? (
				<div className="space-y-1.5">
					<div className="h-1 rounded bg-background-tertiary overflow-hidden">
						<div
							className="h-full bg-primary transition-all"
							style={{ width: `${Math.min(100, Math.max(0, localJob.pct))}%` }}
						/>
					</div>
					<p className="text-9px text-text-muted flex items-center gap-1 truncate">
						<Loader2 size={9} className="animate-spin shrink-0" />
						{localJob.message}
					</p>
					<button
						type="button"
						onClick={() => abortLocalSceneHopJob(segment.clipId)}
						className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-border text-10px text-text-secondary hover:text-text-primary"
					>
						<StopCircle size={11} /> {t("segment.abort")}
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
						onClick={cancelCloud}
						className="w-full flex items-center justify-center px-2 py-1.5 rounded-lg border border-border text-10px text-text-secondary hover:text-text-primary"
					>
						{t("segment.cancel")}
					</button>
				</div>
			) : (
				<>
					<button
						type="button"
						disabled={running || Boolean(blocker)}
						onClick={() => void generate(hasOutput)}
						className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg bg-primary text-primary-foreground text-11px font-medium disabled:opacity-40"
					>
						{running ? (
							<Loader2 size={11} className="animate-spin" />
						) : (
							<Sparkles size={11} />
						)}
						{hasOutput ? t("segment.regenerate") : t("segment.generate")}
					</button>
					{hasOutput && segment.segmentId && !segment.localRenderMode ? (
						<ReplayTakeControls
							source={{ segmentId: segment.segmentId }}
							onStarted={(id) => setJobId(id)}
						/>
					) : null}
				</>
			)}
			{jobLipSyncFailed(progress.job) ? (
				<p className="text-10px text-amber-11">{LIP_SYNC_FAILED_MESSAGE}</p>
			) : null}
		</div>
	);
};

export interface AiSceneInspectorSectionProps {
	/** The selected hop. Its whole scene opens. */
	clipId: string;
}

export const AiSceneInspectorSection: React.FC<
	AiSceneInspectorSectionProps
> = ({ clipId }) => {
	const t = useTranslations("inspectorSections.aiSceneInspectorSection");
	const owner = useAiSceneForClip(clipId);
	const select = useUIStore((s) => s.select);
	const avatars = useAvatarsStore((s) => s.avatars);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	const objects = useObjectsStore((s) => s.objects);
	const fetchObjects = useObjectsStore((s) => s.fetchObjects);
	const [editingAvatar, setEditingAvatar] = useState<
		AvatarPublic | null | false
	>(false);
	const [editingObject, setEditingObject] = useState<
		ObjectPublic | null | false
	>(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [composeError, setComposeError] = useState("");
	const [refreshKey, setRefreshKey] = useState(0);

	useEffect(() => {
		void fetchAvatars();
		void fetchObjects();
	}, [fetchAvatars, fetchObjects]);

	const scene = owner?.scene;
	const sceneId = owner?.sceneId;

	/** Every still the scene already knows about, offered as one-click picks. */
	const suggestions = useMemo(() => {
		if (!scene) return [];
		const urls = new Set<string>();
		for (const url of Object.values(scene.selectedAvatars ?? {})) {
			if (url) urls.add(url);
		}
		for (const url of Object.values(scene.selectedObjects ?? {})) {
			if (url) urls.add(url);
		}
		for (const segment of scene.segments) {
			if (segment.lastFrameUrl) urls.add(segment.lastFrameUrl);
			if (segment.startFrameUrl) urls.add(segment.startFrameUrl);
		}
		return [...urls];
	}, [scene]);

	const onGenerated = useCallback(() => setRefreshKey((k) => k + 1), []);

	if (!owner || !scene || !sceneId) return null;

	const avatarCount = Object.keys(scene.selectedAvatars ?? {}).length;
	const selectedSegment =
		scene.segments.find((s) => s.clipId === clipId) ?? scene.segments[0];

	const toggleAvatar = (id: string, still: string | null) => {
		const next = { ...(scene.selectedAvatars ?? {}) };
		if (still === null) delete next[id];
		else next[id] = still;
		patchAiSceneMeta(sceneId, {
			selectedAvatars: next,
			...(scene.avatarId && !next[scene.avatarId]
				? { avatarId: Object.keys(next)[0] }
				: {}),
		});
	};

	const toggleObject = (id: string, still: string | null) => {
		const next = { ...(scene.selectedObjects ?? {}) };
		if (still === null) delete next[id];
		else next[id] = still;
		patchAiSceneMeta(sceneId, { selectedObjects: next });
	};

	return (
		<div className="space-y-3" key={refreshKey}>
			<p className="text-9px text-text-muted leading-relaxed">
				{t("intro", { count: scene.segments.length })}
			</p>

			<StorylineField sceneId={sceneId} scene={scene} />

			<div className="space-y-1">
				<div className="flex items-center gap-1.5 flex-wrap">
					<span className={labelCls}>{t("mode")}</span>
					{/* Text and image to video need a cloud worker or GPU, which the Claude artifact cannot reach. */}
					{MODES.filter((mode) => !isClaudeArtifact() || mode === "local" || mode === scene.mode).map((mode) => (
						<button
							key={mode}
							type="button"
							onClick={() => patchAiSceneMeta(sceneId, { mode })}
							className={`${chipCls} ${
								scene.mode === mode
									? "border-primary/50 bg-primary/10 text-primary"
									: "border-border text-text-secondary hover:text-text-primary"
							}`}
						>
							{t(`modes.${mode}.label` as never)}
						</button>
					))}
				</div>
				<p className="text-9px text-text-muted leading-relaxed">
					{MODES.includes(scene.mode)
						? t(`modes.${scene.mode}.hint` as never)
						: null}
				</p>
			</div>

			{scene.mode === "local" && (
				<LocalMotionControls
					sceneId={sceneId}
					scene={scene}
					hopDurationSec={selectedSegment?.durationSec ?? 0}
				/>
			)}

			{avatarCount >= 2 && scene.mode !== "local" && (
				<label className="block space-y-1">
					<span className={labelCls}>{t("layout")}</span>
					<select
						className={inputCls}
						value={scene.layout ?? "shared_scene"}
						onChange={(e) =>
							patchAiSceneMeta(sceneId, {
								layout: e.target.value as "shared_scene" | "alternate",
							})
						}
					>
						<option value="shared_scene">{t("layoutShared")}</option>
						<option value="alternate">{t("layoutAlternate")}</option>
					</select>
				</label>
			)}

			<CastPicker
				title={t("cast.avatars")}
				entries={avatars.map((avatar) => ({
					id: avatar.id,
					name: avatar.name,
					stills: avatarStills(avatar),
				}))}
				selected={scene.selectedAvatars ?? {}}
				onToggle={toggleAvatar}
				onNew={() => setEditingAvatar(null)}
				onEdit={(id) =>
					setEditingAvatar(avatars.find((a) => a.id === id) ?? null)
				}
			/>

			<CastPicker
				title={t("cast.objects")}
				entries={objects.map((object) => ({
					id: object.id,
					name: object.name,
					stills: objectStills(object),
				}))}
				selected={scene.selectedObjects ?? {}}
				onToggle={toggleObject}
				onNew={() => setEditingObject(null)}
				onEdit={(id) =>
					setEditingObject(objects.find((o) => o.id === id) ?? null)
				}
			/>

			{/* Nothing speaks in local mode, so the voice picker would be inert. */}
			{scene.mode !== "local" && (
				<div className="space-y-1">
					<span className={labelCls}>{t("defaultVoice")}</span>
					<VoiceSelect
						value={scene.voiceId ?? ""}
						onChange={(voiceId) =>
							patchAiSceneMeta(sceneId, { voiceId: voiceId || undefined })
						}
						noneLabel={t("avatarDefault")}
					/>
					<ClonedVoicesSection
						layout="compact"
						selectedVoice={scene.voiceId}
						onSelectVoice={(voiceId) => patchAiSceneMeta(sceneId, { voiceId })}
					/>
				</div>
			)}

			<div className="space-y-1">
				<span className={labelCls}>{t("composeStill")}</span>
				<ComposeStillSection
					editable
					disabled={false}
					libraryStills={suggestions.map((url) => ({
						url,
						name: t("sceneStill"),
					}))}
					suggestedUrls={suggestions}
					onUseAsSceneStart={(url) => {
						if (selectedSegment) {
							patchAiSceneSegment(sceneId, selectedSegment.clipId, {
								startFrameUrl: url,
							});
							toast.success(t("toast.startStillSet"), t("toast.startStillSetBody"));
						}
					}}
					onPreview={() => {}}
					onError={setComposeError}
					onBusyChange={() => {}}
				/>
				{composeError ? (
					<p className="text-10px text-red-11">{composeError}</p>
				) : null}
			</div>

			<div className="space-y-2">
				<span className={labelCls}>{t("segments")}</span>
				{scene.segments.map((segment, index) => (
					<SegmentEditor
						key={segment.clipId}
						sceneId={sceneId}
						scene={scene}
						segment={segment}
						index={index}
						isSelected={segment.clipId === clipId}
						suggestions={suggestions}
						avatars={avatars}
						onSelect={() => select({ type: "clip", id: segment.clipId })}
						onGenerated={onGenerated}
					/>
				))}
			</div>

			<div className="grid grid-cols-2 gap-1.5">
				<button
					type="button"
					onClick={() => {
						void addAiSceneHop(sceneId)
							.then(({ clipId: created }) =>
								select({ type: "clip", id: created }),
							)
							.catch((e: unknown) =>
								toast.error(
									t("toast.addFailed"),
									e instanceof Error ? e.message : String(e),
								),
							);
					}}
					className="flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border border-primary/40 text-primary text-11px font-medium hover:bg-primary/10"
				>
					<Plus size={11} /> {t("addSegment")}
				</button>
				<button
					type="button"
					onClick={() => setHistoryOpen(true)}
					className="flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border border-border text-text-secondary text-11px hover:text-text-primary"
				>
					<History size={11} /> {t("useExisting")}
				</button>
			</div>

			<button
				type="button"
				onClick={() => {
					void deleteAiScene(sceneId);
				}}
				className="w-full flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border border-border text-10px text-text-muted hover:text-red-11 hover:border-red-8/40"
			>
				<Trash2 size={10} /> {t("deleteScene")}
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
			{historyOpen && (
				<React.Suspense fallback={null}>
					<AiHistoryPickerDialog
						sceneId={sceneId}
						startTime={0}
						onClose={() => setHistoryOpen(false)}
						onPlaced={(placed) => {
							setHistoryOpen(false);
							if (placed) select({ type: "clip", id: placed });
						}}
					/>
				</React.Suspense>
			)}
		</div>
	);
};

/** Shown on a plain video clip so it can gain a recipe. */
export const ConvertToAiSceneButton: React.FC<{ clipId: string }> = ({
	clipId,
}) => {
	const t = useTranslations("inspectorSections.aiSceneInspectorSection");
	const select = useUIStore((s) => s.select);
	return (
		<button
			type="button"
			onClick={() => {
				void import("../../services/ai-scene-actions").then((m) => {
					const sceneId = m.convertClipToAiScene(clipId);
					if (sceneId) {
						select({ type: "clip", id: clipId });
						toast.success(
							t("toast.nowAiScene"),
							t("toast.nowAiSceneBody"),
						);
					}
				});
			}}
			className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-fuchsia-8/40 text-fuchsia-11 text-11px font-medium hover:bg-fuchsia-10/10"
		>
			<Wand2 size={11} /> {t("convert")}
		</button>
	);
};
