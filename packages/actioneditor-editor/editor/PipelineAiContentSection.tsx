"use client";

import {
	ArrowRight,
	ChevronDown,
	ChevronUp,
	GripVertical,
	Loader2,
	Pin,
	Plus,
	Share2,
	Trash2,
	X,
} from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useLocale, useTranslations } from "use-intl";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ReplayTakeControls } from "./ReplayTakeControls";
import { RunLater, scheduleToolCallLater } from "./RunLater";
import {
	assembleBlockedReason,
	assembleTimelineClips,
	currentSegments,
	hopDraftBlocker,
	hopGenerateOp,
	hopMotionKind,
	acceptBrowserStills,
	isHttpStillUrl,
	requestedStartForHop,
	sceneContinuesFromPrev,
	scenesToQueue,
	neighborStillUrls,
	runningGenerationJob,
	sceneStillSlot,
	stillSlotCleared,
} from "@/lib/ai-content/chain";
import {
	type AiContentLayout,
	assertChosenStills,
	hopStartStill,
} from "@/lib/ai-content/stills";
import {
	type SceneLine,
	emptyLine,
	emptySceneDraft,
	generateHopLines,
	liveSceneDraftFields,
	mergeStoryboardScenes,
	moveSceneOrder,
	lineToSpeak,
	oneLine,
	planSceneStills,
	sceneCardIsRunning,
	sceneFit,
	sceneOrderAfterMove,
	spillScriptAcrossScenes,
} from "@/lib/ai-content/storyboard";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import {
	jobLipSyncFailed,
	LIP_SYNC_FAILED_MESSAGE,
} from "@/lib/mcp/job-progress";
import { clampClipDuration, clipDurationForLine } from "@/lib/speech/placement";
import { SHARED_STORAGE_SOURCE_ID } from "@/lib/pipeline/selected-files";
import { toast } from "../stores/notification-store";
import { useAvatarsStore } from "../stores/avatars-store";
import { useObjectsStore } from "../stores/objects-store";
import { collageStillsToUrl } from "./ai-content-collage";
import { ComposeStillSection } from "./ComposeStillSection";
import { GenerateImageButton } from "./GenerateImageButton";
import {
	LibraryFileAttachButtons,
	type LibrarySourceHint,
} from "./LibraryFilePicker";
import type { SelectedFile } from "./PipelineSourcesTab";
import { cancelMcpJob } from "./cancel-mcp-job";
import { useMcpJobProgress } from "./use-mcp-job-progress";
import { ScriptTranslationBox } from "./inspector/ScriptTranslationBox";
import { VoiceSelect } from "./VoiceSelect";
import { StorylineShareModal } from "./StorylineShareModal";
import { FeatureLockBadge } from "./feature-lock";
import { useWorkRoute, WorkRunOn } from "../components/RunOnChoice";
import { keepFile, storylineFetch, storylinesKeptHereFor } from "../services/local-storylines";
import { MediaImg, MediaVideo } from "./LocalMediaElements";
import { getEditorHost } from "@/packages/editor-host";
import { SEED_MAX, seedFromText } from "@/lib/image/seed";
import { SeedField } from "./SeedField";
import { useGenerateVideoStore } from "../stores/generate-video-store";
import { canEditStoryline, type StorylineRole } from "@/lib/storyline/access";
import {
	hopFromStorylineScene,
	placeAiHopsOnTimeline,
} from "../services/ai-scene-actions";

type StorylineListItem = {
	id: string;
	name: string;
	role: StorylineRole;
	shared: boolean;
};

type StorylineOutput = {
	id: string;
	kind: string;
	url: string | null;
	clipUrls: string[];
	createdAt: string;
};

type SceneCard = {
	key: string;
	id?: string;
	sortOrder: number;
	motionPrompt: string;
	durationSec: number;
	lines: SceneLine[];
	startFrameUrl: string;
	endFrameUrl: string;
	clearedStart?: boolean;
	clearedEnd?: boolean;
	lastFrameUrl?: string | null;
	outputUrl?: string | null;
	status?: string | null;
	version?: number;
	jobId?: string | null;
	segmentId?: string | null;
};

type HydratedPack = {
	storyline: {
		id: string;
		name: string;
		layout?: AiContentLayout;
		selectedAvatars?: Record<string, string>;
		selected_avatars?: Record<string, string>;
		selectedObjects?: Record<string, string>;
		selected_objects?: Record<string, string>;
		role: StorylineRole;
		shared?: boolean;
	};
	role: StorylineRole;
	scenes: Array<{
		id: string;
		sortOrder: number;
		motionPrompt: string;
		durationSec: number;
		lines: SceneLine[];
		startFrameUrl?: string | null;
		endFrameUrl?: string | null;
		lastFrameUrl?: string | null;
		outputUrl?: string | null;
		status?: string | null;
		version?: number;
		jobId?: string | null;
		currentSegmentId?: string | null;
	}>;
	generationId: string | null;
	outputs?: StorylineOutput[];
};

function cardsFromPack(pack: HydratedPack, avatarId?: string): SceneCard[] {
	if (!pack.scenes.length) return [newCard(0, avatarId)];
	return pack.scenes.map((s) => {
		const lines = oneLine(s.lines?.length ? s.lines : [emptyLine(0, avatarId)]);
		return {
			key: s.id,
			id: s.id,
			sortOrder: s.sortOrder,
			motionPrompt: s.motionPrompt,
			durationSec: clipDurationForLine(lines[0]?.script, s.durationSec),
			lines,
			startFrameUrl: s.startFrameUrl ?? "",
			endFrameUrl: s.endFrameUrl ?? "",
			clearedStart: stillSlotCleared(s.startFrameUrl),
			clearedEnd: stillSlotCleared(s.endFrameUrl),
			lastFrameUrl: s.lastFrameUrl ?? null,
			outputUrl: s.outputUrl,
			status: s.status,
			version: s.version,
			jobId: s.jobId,
			segmentId: s.currentSegmentId,
		};
	});
}

/** User-edited fields, so a save that raced a keystroke can tell they diverged. */
function sceneDraftKey(card: SceneCard): string {
	return JSON.stringify({
		motionPrompt: card.motionPrompt,
		durationSec: card.durationSec,
		lines: card.lines.map((l) => ({
			script: l.script,
			avatarId: l.avatarId ?? "",
			voiceId: l.voiceId ?? "",
		})),
		start: sceneStillSlot(card.startFrameUrl, card.clearedStart),
		end: sceneStillSlot(card.endFrameUrl, card.clearedEnd),
	});
}

function sceneDraftsDiffer(a: SceneCard[], b: SceneCard[]): boolean {
	if (a.length !== b.length) return true;
	return a.some((card, i) => sceneDraftKey(card) !== sceneDraftKey(b[i]));
}

function cardsFromPut(prev: SceneCard[], live: HydratedPack["scenes"]): SceneCard[] {
	const byId = new Map(prev.filter((c) => c.id).map((c) => [c.id as string, c]));
	const byOrder = new Map(prev.map((c) => [c.sortOrder, c]));
	return live.map((s) => {
		const existing = (s.id && byId.get(s.id)) || byOrder.get(s.sortOrder);
		return {
			key: existing?.key ?? s.id,
			id: s.id,
			sortOrder: s.sortOrder,
			motionPrompt: existing?.motionPrompt ?? s.motionPrompt,
			durationSec: existing?.durationSec ?? s.durationSec,
			lines: existing?.lines ?? s.lines,
			startFrameUrl: s.startFrameUrl ?? existing?.startFrameUrl ?? "",
			endFrameUrl: s.endFrameUrl ?? existing?.endFrameUrl ?? "",
			clearedStart: stillSlotCleared(s.startFrameUrl, existing?.clearedStart),
			clearedEnd: stillSlotCleared(s.endFrameUrl, existing?.clearedEnd),
			lastFrameUrl: existing?.lastFrameUrl ?? s.lastFrameUrl ?? null,
			outputUrl: existing?.outputUrl ?? s.outputUrl,
			status: existing?.status ?? s.status,
			version: existing?.version ?? s.version,
			jobId: existing?.jobId ?? s.jobId,
		};
	});
}

/** A cleared slot travels as "" so the server keeps it cleared. */
function scenePayload(card: SceneCard) {
	return {
		id: card.id,
		sortOrder: card.sortOrder,
		motionPrompt: card.motionPrompt,
		durationSec: card.durationSec,
		lines: card.lines,
		startFrameUrl: sceneStillSlot(card.startFrameUrl, card.clearedStart),
		endFrameUrl: sceneStillSlot(card.endFrameUrl, card.clearedEnd),
	};
}

function cardHopStills(
	card: SceneCard,
	prev?: SceneCard,
	next?: SceneCard,
	chosenStill?: string | null,
): { startUrl: string; endUrl: string } {
	const neighbors = neighborStillUrls({
		previous: prev
			? {
					lastFrameUrl: prev.lastFrameUrl,
					startFrameUrl: prev.startFrameUrl,
				}
			: undefined,
		next: next ? { startFrameUrl: next.startFrameUrl } : undefined,
	});
	const authoredStart = card.startFrameUrl.trim();
	const authoredEnd = card.endFrameUrl.trim();
	const start = card.clearedStart
		? authoredStart
		: authoredStart ||
			neighbors.startFrameUrl ||
			(isHttpStillUrl(chosenStill) ? chosenStill.trim() : "");
	const end = card.clearedEnd
		? authoredEnd
		: authoredEnd || neighbors.endFrameUrl;
	return {
		startUrl: isHttpStillUrl(start) ? start : "",
		endUrl: isHttpStillUrl(end) ? end : "",
	};
}

function HopStillSlot({
	label,
	url,
	disabled,
	placeholder,
	onOpen,
	onPick,
	onClear,
}: {
	label: string;
	url: string;
	disabled: boolean;
	placeholder?: string;
	onOpen: () => void;
	onPick: () => void;
	onClear: () => void;
}) {
	const t = useTranslations("generate.aiContent.slot");
	return (
		<div className="flex-1 min-w-0 space-y-0.5">
			<p className="text-10px text-text-muted">{label}</p>
			<div className="relative">
				<button
					type="button"
					disabled={disabled}
					onClick={onOpen}
					className="block w-full rounded border border-border overflow-hidden bg-background-tertiary disabled:opacity-60"
					title={url ? t("open", { label }) : t("choose", { label })}
				>
					{url ? (
						<MediaImg
							src={url}
							alt={label}
							className="w-full aspect-video object-cover bg-black"
						/>
					) : (
						<div className="w-full aspect-video border-dashed flex items-center justify-center px-1">
							{placeholder ? (
								<span className="text-9px text-text-muted text-center leading-tight">
									{placeholder}
								</span>
							) : null}
						</div>
					)}
				</button>
				{url && !disabled ? (
					<button
						type="button"
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							onClear();
						}}
						className="absolute top-1 right-1 h-5 w-5 rounded bg-black/70 text-white flex items-center justify-center"
						title={t("remove", { label })}
						aria-label={t("remove", { label })}
					>
						<X size={11} />
					</button>
				) : null}
				{url && !disabled ? (
					<button
						type="button"
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							onPick();
						}}
						className="absolute bottom-1 right-1 text-9px px-1 py-0.5 rounded bg-black/70 text-white"
					>
						{t("change")}
					</button>
				) : null}
			</div>
		</div>
	);
}

function newCard(sortOrder: number, avatarId?: string): SceneCard {
	const draft = emptySceneDraft(avatarId);
	return {
		key: `scene-${sortOrder}-${Date.now()}`,
		sortOrder,
		...draft,
		startFrameUrl: "",
		endFrameUrl: "",
	};
}

export function PipelineAiContentSection({
	pipelineId,
	onAddSource,
	sourceFiles,
}: {
	/**
	 * Optional because this also runs in the editor's Generate Video modal, which
	 * has no pipeline unless one happens to be selected. Storylines are
	 * user-scoped; a pipeline only enables pinning and files the run under it.
	 */
	pipelineId?: string | null;
	onAddSource?: (file: SelectedFile) => void;
	sourceFiles?: LibrarySourceHint[];
}) {
	const t = useTranslations("generate.aiContent");
	const tImageSeed = useTranslations("generate.image.seed");
	const locale = useLocale();
	/**
	 * A guest's storylines are kept in this browser and their scenes run only on their own
	 * compute (services/local-storylines.ts): stills kept here (`local://`) count as stills.
	 * So are an account's on a pipeline kept on this device, which the server never sees.
	 */
	const guest = !getEditorHost().libraries.account;
	const keptHere = storylinesKeptHereFor(pipelineId);
	if (keptHere) acceptBrowserStills(true);
	const avatars = useAvatarsStore((s) => s.avatars);
	const objects = useObjectsStore((s) => s.objects);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	const fetchObjects = useObjectsStore((s) => s.fetchObjects);

	const [selectedAvatars, setSelectedAvatars] = useState<
		Record<string, string>
	>({});
	const [selectedObjects, setSelectedObjects] = useState<
		Record<string, string>
	>({});
	const [layout, setLayout] = useState<AiContentLayout>("shared_scene");
	// Sampler tier, not resolution — every tier renders at the same 832x480 cap.
	const [quality, setQuality] = useState<"draft" | "standard" | "final">(
		"standard",
	);
	// Blank: each take draws its own seed (sceneSeed). A number: every scene sent now draws with it.
	const seedText = useGenerateVideoStore((s) => s.seedText);
	const setSeedText = useGenerateVideoStore((s) => s.setSeedText);
	const { seed: typedSeed, wrong: seedWrong } = seedFromText(seedText);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [generationId, setGenerationId] = useState<string | null>(null);
	const [storylineId, setStorylineId] = useState<string | null>(null);
	const [storylineName, setStorylineName] = useState("Untitled storyline");
	const [storylineRole, setStorylineRole] = useState<StorylineRole>("owner");
	const [storylines, setStorylines] = useState<StorylineListItem[]>([]);
	const [pinnedStorylineId, setPinnedStorylineId] = useState<string | null>(null);
	const [outputs, setOutputs] = useState<StorylineOutput[]>([]);
	const [shareOpen, setShareOpen] = useState(false);
	const [jobId, setJobId] = useState<string | null>(null);
	const [runningScene, setRunningScene] = useState<{
		key: string;
		id?: string;
		sortOrder: number;
	} | null>(null);
	const [scenes, setScenes] = useState<SceneCard[]>(() => [newCard(0)]);
	const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
	const [previewUrl, setPreviewUrl] = useState<string | null>(null);
	const [picking, setPicking] = useState<{
		key: string;
		slot: "start" | "end";
	} | null>(null);
	const [composeBusy, setComposeBusy] = useState(false);
	const jobProgress = useMcpJobProgress(jobId);
	/**
	 * A scene running in this page on the person's own compute ("Run on": their Hugging Face, GPU
	 * machine or this computer). The server keeps the take; this page makes the clip and reports it.
	 */
	const [tabRun, setTabRun] = useState<{ caption: string; stop: AbortController } | null>(null);
	const hopBusy = Boolean(
		tabRun || (jobId && !jobProgress.job?.done && !jobProgress.job?.failed),
	);
	// A talking scene and a silent one are two rows of "Where work runs".
	const videoRoute = useWorkRoute("video", "i2v");
	const talkingRoute = useWorkRoute("talking", "talking_scene");
	const sceneTalks = (card: SceneCard) => Boolean(oneLine(card.lines)[0]?.script?.trim());
	const sceneOnSite = (card: SceneCard) =>
		(sceneTalks(card) ? talkingRoute : videoRoute).runner === "site";
	const addedUrlsRef = useRef<Set<string>>(new Set());
	const packEpochRef = useRef(0);
	const skipSaveRef = useRef(true);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const scenesRef = useRef(scenes);
	scenesRef.current = scenes;
	/**
	 * The debounced save that has not run yet, so unmounting can still send it.
	 *
	 * This panel now also lives in a modal, where closing unmounts it — without
	 * this, typing and immediately closing loses the edit to the cleared timer.
	 */
	const pendingSaveRef = useRef<(() => Promise<void>) | null>(null);
	const preloadedStartRef = useRef("");
	const removedSceneIdsRef = useRef<Set<string>>(new Set());
	const cancelledJobIdsRef = useRef<Set<string>>(new Set());

	const editable = !storylineId || canEditStoryline(storylineRole);

	const beginPackSwitch = () => {
		packEpochRef.current += 1;
		skipSaveRef.current = true;
		if (saveTimerRef.current) {
			clearTimeout(saveTimerRef.current);
			saveTimerRef.current = null;
		}
		pendingSaveRef.current = null;
		setJobId(null);
		setRunningScene(null);
		setPreviewUrl(null);
		setPicking(null);
		addedUrlsRef.current = new Set();
		removedSceneIdsRef.current = new Set();
	};

	const attachRunningJob = (
		rows: Parameters<typeof runningGenerationJob>[0],
	) => {
		const running = runningGenerationJob(rows);
		if (!running) return false;
		if (cancelledJobIdsRef.current.has(running.jobId)) return false;
		setJobId(running.jobId);
		setRunningScene({
			key: running.sceneId ?? `hop-${running.sortOrder}`,
			id: running.sceneId,
			sortOrder: running.sortOrder,
		});
		return true;
	};

	const applyPack = (pack: HydratedPack) => {
		skipSaveRef.current = true;
		const avatars = pack.storyline.selectedAvatars ?? pack.storyline.selected_avatars ?? {};
		const objects = pack.storyline.selectedObjects ?? pack.storyline.selected_objects ?? {};
		setStorylineId(pack.storyline.id);
		setStorylineName(pack.storyline.name);
		setStorylineRole(pack.role);
		setSelectedAvatars(avatars);
		setSelectedObjects(objects);
		if (pack.storyline.layout === "alternate" || pack.storyline.layout === "shared_scene") {
			setLayout(pack.storyline.layout);
		}
		setScenes(cardsFromPack(pack));
		setGenerationId(pack.generationId);
		setOutputs(pack.outputs ?? []);
		attachRunningJob(
			pack.scenes.map((s) => ({
				status: s.status,
				jobId: s.jobId,
				sortOrder: s.sortOrder,
				sceneId: s.id,
			})),
		);
	};

	const refreshStorylineList = async () => {
		const res = await storylineFetch(
			pipelineId
				? `/api/storylines?pipelineId=${encodeURIComponent(pipelineId)}`
				: "/api/storylines",
			{ credentials: "include" },
		);
		if (!res.ok) return null;
		const json = (await res.json()) as {
			storylines?: StorylineListItem[];
			pinnedStorylineId?: string | null;
		};
		setStorylines(json.storylines ?? []);
		setPinnedStorylineId(json.pinnedStorylineId ?? null);
		return json;
	};

	const loadStoryline = async (id: string) => {
		beginPackSwitch();
		const epoch = packEpochRef.current;
		const res = await storylineFetch(`/api/storylines/${encodeURIComponent(id)}`, {
			credentials: "include",
		});
		const json = (await res.json()) as HydratedPack & { error?: string };
		if (!res.ok) throw new Error(json.error || t("errors.loadStoryline"));
		if (epoch !== packEpochRef.current) return;
		applyPack(json);
	};

	useEffect(() => {
		void fetchAvatars();
		void fetchObjects();
	}, [fetchAvatars, fetchObjects]);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const list = await refreshStorylineList();
			if (cancelled || !list) return;
			const openId = list.pinnedStorylineId ?? list.storylines?.[0]?.id;
			// Work kept here is saved as it is typed: the first storyline is made here.
			if (!openId && keptHere) {
				await createStoryline();
				return;
			}
			if (openId) {
				try {
					await loadStoryline(openId);
				} catch (e) {
					if (!cancelled) {
						setError(e instanceof Error ? e.message : t("errors.loadStoryline"));
					}
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [pipelineId]);

	useEffect(() => {
		if (!generationId) return;
		let cancelled = false;
		let interval: ReturnType<typeof setInterval> | null = null;
		const epoch = packEpochRef.current;
		const gen = generationId;
		const pull = async () => {
			const res = await storylineFetch(`/api/ai-content/generations/${gen}`, {
				credentials: "include",
			});
			if (!res.ok || cancelled || epoch !== packEpochRef.current) return;
			if (pendingSaveRef.current) return;
			const pack = (await res.json()) as {
				segments?: Array<{
					sort_order: number;
					version: number;
					output_url?: string | null;
					duration_sec?: number | null;
					start_frame_url?: string | null;
					end_frame_url?: string | null;
					last_frame_url?: string | null;
					motion_prompt?: string | null;
					script?: string | null;
					lines?: unknown;
					status?: string | null;
					storyline_scene_id?: string | null;
					job_id?: string | null;
					id?: string;
				}>;
			};
			if (cancelled || epoch !== packEpochRef.current) return;
			if (pendingSaveRef.current) return;
			const live = currentSegments(pack.segments ?? []).filter((s) => {
				const sid =
					typeof s.storyline_scene_id === "string" ? s.storyline_scene_id : "";
				return !sid || !removedSceneIdsRef.current.has(sid);
			});
			setScenes((prev) => {
				const merged = mergeStoryboardScenes(prev, live, (s, existing) => {
					const { motionPrompt, lines, durationSec } = liveSceneDraftFields(
						existing,
						s,
					);
					const sceneId =
						existing?.id ||
						(typeof s.storyline_scene_id === "string"
							? s.storyline_scene_id
							: undefined);
					return {
						key: existing?.key ?? sceneId ?? `seg-${s.sort_order}-v${s.version}`,
						id: sceneId,
						sortOrder: existing?.sortOrder ?? s.sort_order,
						motionPrompt,
						durationSec,
						lines,
						startFrameUrl: existing?.clearedStart
							? ""
							: s.start_frame_url || existing?.startFrameUrl || "",
						endFrameUrl: existing?.clearedEnd
							? ""
							: s.end_frame_url || existing?.endFrameUrl || "",
						clearedStart: existing?.clearedStart,
						clearedEnd: existing?.clearedEnd,
						lastFrameUrl: s.last_frame_url ?? existing?.lastFrameUrl ?? null,
						outputUrl: s.output_url ?? existing?.outputUrl,
						status: s.status ?? existing?.status,
						version: s.version,
						jobId:
							typeof s.job_id === "string"
								? s.job_id
								: existing?.jobId,
						segmentId:
							typeof s.id === "string" ? s.id : existing?.segmentId,
					};
				});
				return merged
					.map((card, i, all) => {
						const prevLast = all[i - 1]?.lastFrameUrl;
						if (!isHttpStillUrl(prevLast) || card.clearedStart) return card;
						const authored = card.startFrameUrl.trim();
						if (authored && authored !== prevLast) return card;
						return { ...card, startFrameUrl: prevLast.trim(), clearedStart: false };
					})
					.filter(
						(card) => !card.id || !removedSceneIdsRef.current.has(card.id),
					);
			});
			attachRunningJob(live);
			if (jobProgress.job?.done || jobProgress.job?.failed) {
				setRunningScene(null);
			}
			if (
				!live.some((s) => s.status === "running") &&
				(jobProgress.job?.done || jobProgress.job?.failed || !jobId) &&
				interval
			) {
				clearInterval(interval);
				interval = null;
			}
		};
		void pull();
		interval = setInterval(() => void pull(), 4000);
		return () => {
			cancelled = true;
			if (interval) clearInterval(interval);
		};
	}, [generationId, jobId, jobProgress.job?.done, jobProgress.job?.failed]);

	useEffect(() => {
		if (!storylineId || !editable) return;
		if (skipSaveRef.current) {
			skipSaveRef.current = false;
			return;
		}
		if (busy || hopBusy) return;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		const save = async () => {
			const snapshot = scenesRef.current;
			try {
				await storylineFetch(`/api/storylines/${encodeURIComponent(storylineId)}`, {
					method: "PATCH",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						name: storylineName,
						layout,
						selectedAvatars,
						selectedObjects,
					}),
				});
				const res = await storylineFetch(
					`/api/storylines/${encodeURIComponent(storylineId)}/scenes`,
					{
						method: "PUT",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ scenes: snapshot.map(scenePayload) }),
					},
				);
				const json = (await res.json()) as HydratedPack & { error?: string };
				if (res.ok && json.scenes) {
					const dirty = sceneDraftsDiffer(scenesRef.current, snapshot);
					skipSaveRef.current = !dirty;
					setScenes((prev) => cardsFromPut(prev, json.scenes));
				}
			} catch {
				/* keep local cards */
			}
			if (pendingSaveRef.current === save) pendingSaveRef.current = null;
		};
		pendingSaveRef.current = save;
		saveTimerRef.current = setTimeout(() => {
			void save();
		}, 800);
		return () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		};
	}, [
		storylineId,
		editable,
		storylineName,
		layout,
		selectedAvatars,
		selectedObjects,
		scenes,
		busy,
		hopBusy,
		composeBusy,
	]);

	useEffect(() => {
		return () => {
			const pending = pendingSaveRef.current;
			pendingSaveRef.current = null;
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
			if (pending) void pending();
		};
	}, []);

	useEffect(() => {
		if (!onAddSource) return;
		for (const s of scenes) {
			if (!s.outputUrl || addedUrlsRef.current.has(s.outputUrl)) continue;
			if (!/^https?:\/\//i.test(s.outputUrl)) continue;
			addedUrlsRef.current.add(s.outputUrl);
			onAddSource({
				fileId: `ai-content-${generationId ?? "gen"}-${s.sortOrder}-v${s.version ?? 1}`,
				sourceId: SHARED_STORAGE_SOURCE_ID,
				provider: "SharedStorage",
				name: `AI content scene ${s.sortOrder + 1}`,
				url: s.outputUrl,
				contentType: "video/mp4",
			});
		}
	}, [scenes, onAddSource, generationId]);

	const avatarInputs = useMemo(
		() =>
			Object.entries(selectedAvatars)
				.filter(([, url]) => url !== undefined)
				.map(([avatarId, imageUrl]) => ({ avatarId, imageUrl })),
		[selectedAvatars],
	);
	const objectInputs = useMemo(
		() =>
			Object.entries(selectedObjects)
				.filter(([, url]) => url !== undefined)
				.map(([objectId, imageUrl]) => ({ objectId, imageUrl })),
		[selectedObjects],
	);
	const firstAvatarId = avatarInputs[0]?.avatarId;
	const firstAvatarStill = isHttpStillUrl(avatarInputs[0]?.imageUrl)
		? avatarInputs[0].imageUrl.trim()
		: "";

	const libraryStills = useMemo(() => {
		const seen = new Set<string>();
		const out: Array<{ url: string; name: string }> = [];
		const add = (url?: string, name?: string) => {
			if (!isHttpStillUrl(url) || seen.has(url)) return;
			seen.add(url);
			out.push({ url, name: name || t("stillFallbackName") });
		};
		for (const a of avatars) {
			if (!(a.id in selectedAvatars)) continue;
			add(selectedAvatars[a.id], a.name);
			for (const img of a.sourceImages) add(img.url, img.name || a.name);
		}
		for (const o of objects) {
			if (!(o.id in selectedObjects)) continue;
			add(selectedObjects[o.id], o.name);
			for (const img of o.photos) {
				if (img.kind === "model") continue;
				add(img.url, img.name || o.name);
			}
		}
		return out;
	}, [avatars, objects, selectedAvatars, selectedObjects, t]);

	useEffect(() => {
		if (!firstAvatarStill) return;
		setScenes((prev) => {
			const first = prev[0];
			if (!first) return prev;
			if (first.clearedStart) return prev;
			const current = first.startFrameUrl.trim();
			const canWrite = !current || current === preloadedStartRef.current;
			if (!canWrite) return prev;
			preloadedStartRef.current = firstAvatarStill;
			if (current === firstAvatarStill && !first.clearedStart) return prev;
			return prev.map((c, i) =>
				i === 0
					? { ...c, startFrameUrl: firstAvatarStill, clearedStart: false }
					: c,
			);
		});
	}, [firstAvatarStill]);

	const canAssemble = Boolean(
		generationId &&
			!busy &&
			!composeBusy &&
			!assembleBlockedReason(
				scenes.map((s) => ({
					status: s.status,
					output_url: s.outputUrl,
				})),
			),
	);

	const patchCard = (key: string, patch: Partial<SceneCard>) => {
		setScenes((prev) =>
			prev.map((c) => (c.key === key ? { ...c, ...patch } : c)),
		);
	};

	const applyHopStill = (url: string) => {
		if (!picking || !isHttpStillUrl(url)) return;
		const next = url.trim();
		patchCard(
			picking.key,
			picking.slot === "start"
				? { startFrameUrl: next, clearedStart: false }
				: { endFrameUrl: next, clearedEnd: false },
		);
		setPicking(null);
	};

	const startImageFor = async (card: SceneCard) => {
		const plan = planSceneStills({
			avatars: avatarInputs,
			objects: objectInputs,
			layout: avatarInputs.length >= 2 ? layout : undefined,
			lines: card.lines,
		});
		assertChosenStills(plan);
		if (plan.mode === "collage") {
			return collageStillsToUrl(plan.stills, plan.tileLayout);
		}
		if (plan.mode === "i2v") return plan.stills[0] ?? null;
		return null;
	};

	const persistSelection = async () => {
		if (!storylineId) return;
		const selected = Object.fromEntries(
			Object.entries(selectedAvatars).filter(
				([, url]) => typeof url === "string" && url.trim().length > 0,
			),
		);
		const objects = Object.fromEntries(
			Object.entries(selectedObjects).filter(
				([, url]) => typeof url === "string" && url.trim().length > 0,
			),
		);
		await storylineFetch(`/api/storylines/${encodeURIComponent(storylineId)}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: storylineName,
				layout,
				selectedAvatars: selected,
				selectedObjects: objects,
			}),
		});
	};

	const persistScenes = async (cards: SceneCard[]) => {
		if (!storylineId) return cards;
		const res = await storylineFetch(
			`/api/storylines/${encodeURIComponent(storylineId)}/scenes`,
			{
				method: "PUT",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ scenes: cards.map(scenePayload) }),
			},
		);
		const json = (await res.json()) as HydratedPack & { error?: string };
		if (!res.ok) throw new Error(json.error || t("errors.saveScenes"));
		if (!json.scenes) return cards;
		skipSaveRef.current = true;
		const next = cardsFromPut(cards, json.scenes);
		setScenes(next);
		return next;
	};

	/** The scenes one Generate sends, with what is still missing named. */
	const queueFor = (
		card: SceneCard,
		throughLast: boolean,
	): { spilled: SceneCard[]; batch: SceneCard[] } | { error: string } => {
		const idx = scenes.findIndex((s) => s.key === card.key);
		const spilled = spillScriptAcrossScenes(scenes, idx < 0 ? 0 : idx, {
			newScene: (sortOrder, avatarId) => newCard(sortOrder, avatarId),
		});
		const target = throughLast
			? Math.max(...spilled.map((s) => s.sortOrder), card.sortOrder)
			: card.sortOrder;
		const queued = scenesToQueue(spilled, target);
		const batch = queued.length ? queued : [spilled[idx < 0 ? 0 : idx] ?? card];
		for (const nextCard of batch) {
			const fit = sceneFit(nextCard, { avatarCount: avatarInputs.length });
			if (fit.blockers.length) {
				return { error: fit.blockers[0] };
			}
			if (!nextCard.motionPrompt.trim()) {
				return { error: t("scene.addMotionPrompt") };
			}
			const at = spilled.findIndex((s) => s.key === nextCard.key);
			const hopPreview = cardHopStills(
				nextCard,
				spilled[at - 1],
				spilled[at + 1],
				nextCard.sortOrder === 0 ? avatarInputs[0]?.imageUrl : undefined,
			);
			const stillBlocker = hopDraftBlocker({
				startUrl: hopPreview.startUrl,
				endUrl: hopPreview.endUrl,
				continuesFromPrev: sceneContinuesFromPrev(nextCard),
			});
			if (stillBlocker) {
				return { error: stillBlocker };
			}
		}
		return { spilled, batch };
	};

	/**
	 * One scene's request: the body /api/ai-content/generate (first) or the
	 * generation's PATCH (expand / regenerate) takes. Run later keeps the same
	 * bodies and the server sends them in order (ai_content_generate_scenes).
	 */
	const hopRequestFor = async (
		nextCard: SceneCard,
		original: SceneCard,
		working: SceneCard[],
		genId: string | null,
	): Promise<{ mode: "first" | "expand" | "regenerate"; body: Record<string, unknown> }> => {
		const hopLines = generateHopLines({
			original: original.lines,
			capped: nextCard.lines,
			hasStoryline: Boolean(storylineId),
		});
		const mode = !genId
			? "first"
			: hopGenerateOp(nextCard) === "regenerate"
				? "regenerate"
				: "expand";
		const at = working.findIndex((s) => s.key === nextCard.key);
		const liveStills = cardHopStills(
			nextCard,
			working[at - 1],
			working[at + 1],
			nextCard.sortOrder === 0 ? avatarInputs[0]?.imageUrl : undefined,
		);
		const continues = sceneContinuesFromPrev(nextCard);
		const liveBlocker = hopDraftBlocker({
			startUrl: liveStills.startUrl,
			endUrl: liveStills.endUrl,
			continuesFromPrev: continues,
		});
		if (liveBlocker) throw new Error(liveBlocker);
		let startFrameUrl = requestedStartForHop(
			nextCard,
			liveStills.startUrl,
		);
		const endFrameUrl = liveStills.endUrl;
		let startImageUrl: string | undefined;
		const liveKind = hopMotionKind({
			startUrl: startFrameUrl ?? liveStills.startUrl,
			endUrl: endFrameUrl,
		});
		if (liveKind === "i2v") {
			const chosenStill = await startImageFor(nextCard);
			const stills = hopStartStill({
				chosenStill,
				sceneStartFrameUrl: nextCard.startFrameUrl,
				mode,
				sortOrder: nextCard.sortOrder,
			});
			if (startFrameUrl === undefined && isHttpStillUrl(stills.startFrameUrl)) {
				startFrameUrl = stills.startFrameUrl;
			}
			startImageUrl =
				stills.startImageUrl ||
				(typeof startFrameUrl === "string" && startFrameUrl
					? startFrameUrl
					: undefined);
		}
		const body = {
			motionPrompt: nextCard.motionPrompt,
			lines: hopLines,
			script: oneLine(nextCard.lines)[0]?.script ?? "",
			speakerAvatarId: hopLines[0]?.avatarId,
			avatars: avatarInputs,
			durationSec: clipDurationForLine(
				oneLine(nextCard.lines)[0]?.script,
				nextCard.durationSec,
			),
			...(startFrameUrl !== undefined ? { startFrameUrl } : {}),
			endFrameUrl,
			...(startImageUrl ? { startImageUrl } : {}),
			storylineId: storylineId ?? undefined,
			storylineSceneId: nextCard.id,
			quality,
			...(typedSeed ? { seed: typedSeed } : {}),
		};
		return { mode, body };
	};

	/**
	 * Runs a take the server prepared for this page (`runIn: "tab"` → result.status "tab") on the
	 * person's own compute and reports its clip. A scene their runner cannot take (an end still on
	 * Hugging Face, two speakers, a clip carried on from the last scene) fails with why, instead of
	 * going to the cloud GPU they did not pick.
	 */
	const runSceneInTab = async (
		generation: string | null,
		json: { segmentId?: unknown; result?: unknown },
	) => {
		const tab = json.result as { status?: unknown; tool?: unknown; args?: unknown } | undefined;
		const segmentId = typeof json.segmentId === "string" ? json.segmentId : "";
		if (!generation || !segmentId || tab?.status !== "tab" || typeof tab.tool !== "string") return;
		const args = (tab.args ?? {}) as Record<string, unknown>;
		const finish = (body: Record<string, unknown>) =>
			storylineFetch(`/api/ai-content/generations/${generation}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ op: "finish", segmentId, ...body }),
			}).then(async (res) => {
				if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || t("errors.failed"));
			});
		const stop = new AbortController();
		setTabRun({ caption: t("scene.tabStarting"), stop });
		try {
			const ops = await import("../services/mcp-editor-ops");
			if (!(await ops.machineTakesTool(tab.tool, args))) {
				// Say what stops it: no start still (only this computer's Local AI makes a clip from
				// words), or something Hugging Face cannot take; the cloud GPU only where it is offered.
				const noStart = !String(args.image ?? "").trim() && !args.videoUrl && !args.continueFrom;
				throw new Error(
					t(noStart ? "scene.tabNeedsStart" : keptHere ? "scene.tabCannotHere" : "scene.tabCannot"),
				);
			}
			const { buildImageRenderContext } = await import("../services/mcp-relay-handlers");
			const ran = await ops.runToolOnMachine(
				buildImageRenderContext(),
				tab.tool,
				args,
				(p) => {
					if (p.message) setTabRun((cur) => (cur ? { ...cur, caption: p.message as string } : cur));
				},
				stop.signal,
			);
			if (stop.signal.aborted) throw new Error(t("scene.tabCancelled"));
			await finish({
				outputUrl: typeof ran.url === "string" ? ran.url : null,
				lastFrameUrl: typeof ran.lastFrameUrl === "string" ? ran.lastFrameUrl : null,
			});
		} catch (e) {
			await finish({ failed: true }).catch(() => undefined);
			throw e;
		} finally {
			setTabRun(null);
		}
	};

	const runScenes = async (card: SceneCard, throughLast: boolean) => {
		if (seedWrong) {
			setError(tImageSeed("wrong", { max: String(SEED_MAX) }));
			return;
		}
		const queued = queueFor(card, throughLast);
		if ("error" in queued) {
			setError(queued.error);
			return;
		}
		const { spilled, batch } = queued;
		if (spilled !== scenes) {
			skipSaveRef.current = true;
			setScenes(spilled);
		}
		setBusy(true);
		setError(null);
		const first = batch[0];
		setRunningScene({
			key: first.key,
			id: first.id,
			sortOrder: first.sortOrder,
		});
		try {
			let working = spilled;
			if (storylineId) {
				await persistSelection();
				working = await persistScenes(spilled);
			}
			let genId = generationId;
			for (const original of batch) {
				let nextCard =
					working.find((s) => s.key === original.key) ??
					working.find((s) => s.id && s.id === original.id) ??
					working.find((s) => s.sortOrder === original.sortOrder) ??
					original;
				setRunningScene({
					key: nextCard.key,
					id: nextCard.id,
					sortOrder: nextCard.sortOrder,
				});
				const { body: hopBody } = await hopRequestFor(nextCard, original, working, genId);
				// A storyline kept here has no cloud GPU: its scenes run only on the person's own compute.
				const own = keptHere || !sceneOnSite(nextCard);
				if (keptHere && sceneOnSite(nextCard)) {
					throw new Error(t(guest ? "scene.tabNone" : "scene.tabNoneDevice"));
				}
				const body = own ? { ...hopBody, runIn: "tab" } : hopBody;
				const markRunning = (json: {
					storylineSceneId?: unknown;
					sortOrder?: unknown;
				}) => {
					const id =
						typeof json.storylineSceneId === "string"
							? json.storylineSceneId
							: nextCard.id;
					setRunningScene({
						key: id ?? nextCard.key,
						id,
						sortOrder:
							typeof json.sortOrder === "number"
								? json.sortOrder
								: nextCard.sortOrder,
					});
				};
				if (!genId) {
					const res = await storylineFetch("/api/ai-content/generate", {
						method: "POST",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							...(pipelineId ? { pipelineId } : {}),
							objects: objectInputs,
							layout: avatarInputs.length >= 2 ? layout : undefined,
							...body,
						}),
					});
					const json = await res.json();
					if (!res.ok) throw new Error(json.error || t("errors.generateFailed"));
					genId =
						typeof json.generationId === "string" ? json.generationId : null;
					setGenerationId(genId);
					const sid =
						typeof json.storylineId === "string" ? json.storylineId : storylineId;
					if (sid) {
						await loadStoryline(sid);
						await refreshStorylineList();
						if (sid === storylineId) {
							working = scenesRef.current;
						}
					}
					if (json.jobId) setJobId(json.jobId);
					markRunning(json);
					addedUrlsRef.current = new Set();
					if (own) await runSceneInTab(genId, json);
					continue;
				}
				const op = hopGenerateOp(nextCard);
				const res = await storylineFetch(`/api/ai-content/generations/${genId}`, {
					method: "PATCH",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						op,
						sortOrder: nextCard.sortOrder,
						...body,
					}),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error || t("errors.failed"));
				if (json.jobId) setJobId(json.jobId);
				markRunning(json);
				if (own) await runSceneInTab(genId, json);
			}
			if (storylineId) await loadStoryline(storylineId);
		} catch (e) {
			setRunningScene(null);
			setError(e instanceof Error ? e.message : t("errors.failed"));
		} finally {
			setBusy(false);
		}
	};

	const runScene = (card: SceneCard) => runScenes(card, false);

	/**
	 * Run later for Generate remaining scenes: the same per-scene requests,
	 * kept as one ai_content_generate_scenes call that the server makes at `at`
	 * and sends in order.
	 */
	const scheduleScenes = async (card: SceneCard, at: Date): Promise<string> => {
		const queued = queueFor(card, true);
		if ("error" in queued) throw new Error(queued.error);
		const { spilled, batch } = queued;
		let working = spilled;
		if (storylineId) {
			await persistSelection();
			working = await persistScenes(spilled);
		} else if (spilled !== scenes) {
			skipSaveRef.current = true;
			setScenes(spilled);
		}
		const requests: Record<string, unknown>[] = [];
		// Only truthiness matters to hopRequestFor: after the first scene there is a generation.
		let genId: string | null = generationId;
		for (const original of batch) {
			const nextCard =
				working.find((s) => s.key === original.key) ??
				working.find((s) => s.id && s.id === original.id) ??
				working.find((s) => s.sortOrder === original.sortOrder) ??
				original;
			const { mode, body } = await hopRequestFor(nextCard, original, working, genId);
			const kept = Object.fromEntries(
				Object.entries(body).filter(([, v]) => v !== undefined && v !== null),
			);
			requests.push({ op: mode, sortOrder: nextCard.sortOrder, ...kept });
			genId ??= "after-first";
		}
		await scheduleToolCallLater(
			"ai_content_generate_scenes",
			{
				...(generationId ? { generationId } : {}),
				...(pipelineId ? { pipelineId } : {}),
				objects: objectInputs,
				...(avatarInputs.length >= 2 ? { layout } : {}),
				scenes: requests,
			},
			at,
		);
		return t("scheduled", {
			count: requests.length,
			when: at.toLocaleString(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }),
		});
	};

	const moveScene = async (fromIndex: number, toIndex: number) => {
		if (busy || hopBusy) return;
		if (
			fromIndex === toIndex ||
			fromIndex < 0 ||
			toIndex < 0 ||
			fromIndex >= scenes.length ||
			toIndex >= scenes.length
		) {
			return;
		}
		const current = scenes;
		const order = sceneOrderAfterMove(
			current.map((s) => s.sortOrder),
			fromIndex,
			toIndex,
		);
		const next = moveSceneOrder(current, fromIndex, toIndex);
		const movedKey = current[fromIndex]?.key;
		if (generationId) {
			setBusy(true);
			setError(null);
			try {
				const res = await storylineFetch(
					`/api/ai-content/generations/${generationId}`,
					{
						method: "PATCH",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ op: "reorder", order }),
					},
				);
				const json = (await res.json()) as { error?: string };
				if (!res.ok) throw new Error(json.error || t("errors.reorderFailed"));
				setScenes(next);
				setRunningScene((rs) => {
					if (!rs) return rs;
					const running =
						next.find((c) => (rs.id && c.id === rs.id) || c.key === rs.key) ??
						next.find((c) => c.key === movedKey);
					if (!running) return rs;
					return {
						key: running.key,
						id: running.id,
						sortOrder: running.sortOrder,
					};
				});
			} catch (e) {
				setError(e instanceof Error ? e.message : t("errors.reorderFailed"));
			} finally {
				setBusy(false);
			}
			return;
		}
		setScenes(next);
	};

	const insertSceneAt = async (index: number) => {
		if (busy || hopBusy) return;
		const card = newCard(index, firstAvatarId);
		const nextScenes = [
			...scenes.slice(0, index),
			card,
			...scenes.slice(index),
		].map((c, i) => ({ ...c, sortOrder: i }));
		if (storylineId) {
			setBusy(true);
			setError(null);
			try {
				await persistScenes(nextScenes);
			} catch (e) {
				setError(e instanceof Error ? e.message : t("errors.addScene"));
			} finally {
				setBusy(false);
			}
			return;
		}
		setScenes(nextScenes);
	};

	const removeScene = async (card: SceneCard) => {
		if (scenes.length <= 1) return;
		if (card.id) removedSceneIdsRef.current.add(card.id);
		const nextScenes = scenes
			.filter((c) => c.key !== card.key)
			.map((c, i) => ({ ...c, sortOrder: i }));
		setScenes(nextScenes);
		// Even a card with no take of its own goes through the server, so the
		// hops after it move down with the cards.
		if (!generationId) {
			if (storylineId) void persistScenes(nextScenes);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await storylineFetch(`/api/ai-content/generations/${generationId}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ op: "delete", sortOrder: card.sortOrder }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("errors.deleteFailed"));
			if (storylineId) await persistScenes(nextScenes);
		} catch (e) {
			if (card.id) removedSceneIdsRef.current.delete(card.id);
			setScenes(scenes);
			setError(e instanceof Error ? e.message : t("errors.deleteFailed"));
		} finally {
			setBusy(false);
		}
	};

	const createStoryline = async () => {
		beginPackSwitch();
		setBusy(true);
		setError(null);
		try {
			const res = await storylineFetch("/api/storylines", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "Untitled storyline",
					layout,
					selectedAvatars,
					selectedObjects,
					...(pipelineId ? { pipelineId } : {}),
				}),
			});
			const json = (await res.json()) as HydratedPack & { error?: string };
			if (!res.ok) throw new Error(json.error || t("errors.createStoryline"));
			applyPack(json);
			await refreshStorylineList();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.createStoryline"));
		} finally {
			setBusy(false);
		}
	};

	const pinStoryline = async () => {
		if (!storylineId || !pipelineId) return;
		setBusy(true);
		setError(null);
		try {
			const res = await storylineFetch(`/api/storylines/${encodeURIComponent(storylineId)}/pin`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pipelineId }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("errors.pin"));
			setPinnedStorylineId(storylineId);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.pin"));
		} finally {
			setBusy(false);
		}
	};

	const resetToDraft = () => {
		beginPackSwitch();
		setStorylineId(null);
		setStorylineName("Untitled storyline");
		setStorylineRole("owner");
		setGenerationId(null);
		setOutputs([]);
		setScenes([newCard(0, firstAvatarId)]);
		setJobId(null);
		setRunningScene(null);
	};

	const cancelRunningJob = () => {
		tabRun?.stop.abort();
		const id = jobId;
		const scene = runningScene;
		if (id) cancelledJobIdsRef.current.add(id);
		setJobId(null);
		setRunningScene(null);
		if (scene) {
			setScenes((prev) =>
				prev.map((c) =>
					sceneCardIsRunning(c, scene)
						? { ...c, status: "idle", jobId: undefined }
						: c,
				),
			);
		}
		if (id) void cancelMcpJob(id).catch(() => undefined);
	};

	const deleteStorylineById = async (id: string) => {
		const row = storylines.find((s) => s.id === id);
		if (!row || row.role !== "owner") return;
		if (
			!(await askConfirm(
				t("storyline.confirmDelete", { name: row.name }),
				"delete",
			))
		) {
			return;
		}
		// Drop the in-flight autosave first — a PUT after DELETE would recreate
		// the same named chip from the still-mounted scenes.
		beginPackSwitch();
		const wasCurrent = storylineId === id;
		setStorylines((prev) => prev.filter((s) => s.id !== id));
		if (wasCurrent) resetToDraft();
		setBusy(true);
		setError(null);
		try {
			const res = await storylineFetch(`/api/storylines/${encodeURIComponent(id)}`, {
				method: "DELETE",
				credentials: "include",
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("errors.deleteFailed"));
			const list = await refreshStorylineList();
			if (list?.storylines?.some((s) => s.id === id)) {
				throw new Error(t("errors.stillOnServer"));
			}
			if (wasCurrent) {
				const nextId = list?.storylines?.[0]?.id;
				if (nextId) await loadStoryline(nextId);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.deleteFailed"));
			await refreshStorylineList();
			if (wasCurrent) {
				try {
					await loadStoryline(id);
				} catch {
					/* list refresh already ran */
				}
			}
		} finally {
			setBusy(false);
		}
	};

	const forkCurrent = async () => {
		if (!storylineId) return;
		beginPackSwitch();
		setBusy(true);
		setError(null);
		try {
			const res = await storylineFetch(`/api/storylines/${encodeURIComponent(storylineId)}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ op: "fork", ...(pipelineId ? { pipelineId } : {}) }),
			});
			const json = (await res.json()) as HydratedPack & { error?: string };
			if (!res.ok) throw new Error(json.error || t("errors.copy"));
			applyPack(json);
			await refreshStorylineList();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.copy"));
		} finally {
			setBusy(false);
		}
	};

	const placeOnTimeline = async (onlyKey?: string) => {
		const chosen = onlyKey
			? scenes.filter((scene) => scene.key === onlyKey)
			: scenes;
		if (chosen.length === 0) {
			toast.error(t("toast.nothingToPlace"), t("toast.generateFirst"));
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const blocked = assembleBlockedReason(
				chosen.map((s) => ({ status: s.status, output_url: s.outputUrl })),
			);
			if (blocked) throw new Error(blocked);
			const hops = [...chosen]
				.sort((a, b) => a.sortOrder - b.sortOrder)
				.map(hopFromStorylineScene)
				.filter((hop): hop is NonNullable<typeof hop> => hop !== null);
			if (hops.length === 0) throw new Error(t("errors.noFinishedClips"));
			await placeAiHopsOnTimeline({
				hops,
				selectedAvatars,
				selectedObjects,
				layout,
				sourceStorylineId: storylineId ?? undefined,
				sourceGenerationId: generationId ?? undefined,
			});
			const clips = assembleTimelineClips(
				chosen.map((s) => ({
					sort_order: s.sortOrder,
					status: s.status,
					output_url: s.outputUrl,
					duration_sec: s.durationSec,
				})),
			);
			if (storylineId && generationId) {
				const outRes = await storylineFetch(
					`/api/storylines/${encodeURIComponent(storylineId)}/outputs`,
					{
						method: "POST",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							kind: "joined",
							clipUrls: clips.map((c) => c.url),
							generationId,
						}),
					},
				);
				const outJson = await outRes.json();
				if (outRes.ok && outJson.output) {
					setOutputs((prev) => [outJson.output as StorylineOutput, ...prev]);
				}
			}
			toast.success(
				t("toast.placed"),
				hops.length === 1
					? t("toast.placedOne")
					: t("toast.placedMany", { count: hops.length }),
			);
		} catch (e) {
			const message =
				e instanceof Error ? e.message : t("toast.couldNotPlace");
			setError(message);
			toast.error(t("toast.couldNotPlace"), message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div data-tour="generate-video-storyline" className="space-y-2">
			{previewUrl ? (
				<div className="rounded-xl border border-border bg-black overflow-hidden">
					<div className="flex items-center justify-between px-2 py-1 bg-background-secondary">
						<p className="text-11px text-text-secondary">{t("sceneStill")}</p>
						<button
							type="button"
							onClick={() => setPreviewUrl(null)}
							className="p-1 text-text-muted hover:text-text-primary"
							title={t("close")}
						>
							<X size={12} />
						</button>
					</div>
					<MediaImg
						src={previewUrl}
						alt={t("sceneStill")}
						className="max-h-80 w-full object-contain"
					/>
				</div>
			) : null}
			<h4 className="text-11px font-semibold text-text-primary uppercase tracking-wider">
				{t("title")}
			</h4>
			<p className="text-10px text-text-muted">
				{t("intro")}
			</p>
			<div className="rounded-lg border border-border bg-background-tertiary p-3 space-y-3">
				<div className="space-y-1.5">
					<p className="text-11px font-medium text-text-secondary">{t("storyline.heading")}</p>
					<div className="flex flex-wrap items-center gap-1">
						{!storylineId ? (
							<span className="inline-flex items-center px-1.5 py-0.5 rounded-full border border-border text-10px text-text-muted">
								{t("storyline.unsavedDraft")}
							</span>
						) : null}
						{storylines.map((s) => (
							<span
								key={s.id}
								className={`inline-flex items-center gap-0.5 max-w-full rounded-full border text-10px ${
									s.id === storylineId
										? "border-primary bg-primary/10 text-primary"
										: "border-border bg-background text-text-secondary"
								}`}
							>
								<button
									type="button"
									disabled={busy}
									onClick={() =>
										void loadStoryline(s.id).catch((err) =>
											setError(
												err instanceof Error ? err.message : t("errors.loadFailed"),
											),
										)
									}
									className="px-1.5 py-0.5 truncate max-w-[12rem] disabled:opacity-40"
									title={
										s.id === pinnedStorylineId
											? t("storyline.pinnedTitle", { name: s.name })
											: s.name
									}
								>
									{s.name}
									{s.shared ? ` ${t("storyline.shared")}` : ""}
									{s.id === pinnedStorylineId ? ` · ${t("storyline.pinned")}` : ""}
								</button>
								{s.role === "owner" ? (
									<button
										type="button"
										disabled={busy}
										onClick={() => void deleteStorylineById(s.id)}
										className="pr-1 text-text-muted hover:text-red-11 disabled:opacity-40"
										title={t("storyline.deleteNamed", { name: s.name })}
										aria-label={t("storyline.deleteNamed", { name: s.name })}
									>
										<X size={10} />
									</button>
								) : null}
							</span>
						))}
						<button
							type="button"
							disabled={busy}
							onClick={() => void createStoryline()}
							className="text-10px px-1.5 py-0.5 rounded-full border border-border"
							title={t("storyline.newStoryline")}
						>
							<Plus size={11} />
						</button>
					</div>
					{storylineId ? (
						<div className="flex items-center gap-1">
							<input
								value={storylineName}
								disabled={!editable}
								autoComplete="off"
								onChange={(e) => setStorylineName(e.target.value)}
								className="flex-1 text-10px px-1.5 py-0.5 rounded border border-border bg-background disabled:opacity-60"
							/>
							{/* Pinning names a storyline as *the* one for a pipeline, so it
							    has nothing to say when the panel is open without one. */}
							{pipelineId && !keptHere ? (
								<button
									type="button"
									disabled={busy}
									onClick={() => void pinStoryline()}
									className={`text-10px px-1.5 py-0.5 rounded border border-border ${
										pinnedStorylineId === storylineId ? "text-primary" : ""
									}`}
									title={t("storyline.pinToPipeline")}
								>
									<Pin size={11} />
								</button>
							) : null}
							{keptHere ? null : storylineRole === "owner" ? (
								<button
									type="button"
									onClick={() => setShareOpen(true)}
									className="text-10px px-1.5 py-0.5 rounded border border-border"
									title={t("storyline.share")}
								>
									<Share2 size={11} />
								</button>
							) : (
								<button
									type="button"
									disabled={busy}
									onClick={() => void forkCurrent()}
									className="text-10px px-1.5 py-0.5 rounded border border-border"
								>
									{t("storyline.makeMyCopy")}
								</button>
							)}
						</div>
					) : null}
					{!editable ? (
						<p className="text-10px text-text-muted">
							{t("storyline.sharedViewOnly")}
						</p>
					) : null}
				</div>
				<div>
					<p className="text-11px font-medium text-text-secondary mb-1">
						{t("cast.avatars")}
					</p>
					{avatars.map((a) => {
						const on = a.id in selectedAvatars;
						const chosen = selectedAvatars[a.id] ?? "";
						const inLibrary = a.sourceImages.some((img) => img.url === chosen);
						return (
							<div key={a.id} className="flex items-center gap-2 mb-1">
								<input
									type="checkbox"
									checked={on}
									onChange={(e) => {
										setSelectedAvatars((prev) => {
											const next = { ...prev };
											if (e.target.checked) next[a.id] = "";
											else delete next[a.id];
											return next;
										});
									}}
								/>
								<span className="text-11px flex-1 truncate">{a.name}</span>
								{on ? (
									<>
										{chosen ? (
											<MediaImg
												src={chosen}
												alt=""
												className="h-8 w-8 rounded border border-border object-cover shrink-0"
											/>
										) : null}
										<select
											value={chosen}
											onChange={(e) =>
												setSelectedAvatars((prev) => ({
													...prev,
													[a.id]: e.target.value,
												}))
											}
											className="text-10px max-w-[10rem] px-1 py-0.5 rounded border border-border bg-background"
										>
											<option value="">{t("cast.chooseStill")}</option>
											{!inLibrary && chosen ? (
												<option value={chosen}>{t("cast.currentStill")}</option>
											) : null}
											{a.sourceImages.map((img) => (
												<option key={img.url} value={img.url}>
													{img.name || img.url.slice(-24)}
												</option>
											))}
										</select>
									</>
								) : null}
							</div>
						);
					})}
				</div>
				<div>
					<p className="text-11px font-medium text-text-secondary mb-1">
						{t("cast.objects")}
					</p>
					{objects.map((o) => {
						const on = o.id in selectedObjects;
						return (
							<div key={o.id} className="flex items-center gap-2 mb-1">
								<input
									type="checkbox"
									checked={on}
									onChange={(e) => {
										setSelectedObjects((prev) => {
											const next = { ...prev };
											if (e.target.checked) next[o.id] = "";
											else delete next[o.id];
											return next;
										});
									}}
								/>
								<span className="text-11px flex-1 truncate">{o.name}</span>
								{on ? (
									<select
										value={selectedObjects[o.id] ?? ""}
										onChange={(e) =>
											setSelectedObjects((prev) => ({
												...prev,
												[o.id]: e.target.value,
											}))
										}
										className="text-10px max-w-[10rem] px-1 py-0.5 rounded border border-border bg-background"
									>
										<option value="">{t("cast.chooseStill")}</option>
										{o.photos
											.filter((img) => img.kind !== "model")
											.map((img) => (
												<option key={img.url} value={img.url}>
													{img.kind === "glb_frame" ? t("cast.glbFramePrefix") : ""}
													{img.name || img.url.slice(-24)}
												</option>
											))}
									</select>
								) : null}
							</div>
						);
					})}
				</div>
				{avatarInputs.length >= 2 ? (
					<div className="flex gap-3 text-11px">
						<label className="flex items-center gap-1">
							<input
								type="radio"
								checked={layout === "shared_scene"}
								onChange={() => setLayout("shared_scene")}
							/>
							{t("cast.sharedScene")}
						</label>
						<label className="flex items-center gap-1">
							<input
								type="radio"
								checked={layout === "alternate"}
								onChange={() => setLayout("alternate")}
							/>
							{t("cast.oneAvatarPerScene")}
						</label>
					</div>
				) : null}
				<label className="flex items-center gap-2 text-11px text-text-secondary">
					{t("quality.label")}
					<select
						value={quality}
						disabled={!editable || busy || hopBusy}
						onChange={(e) =>
							setQuality(e.target.value as "draft" | "standard" | "final")
						}
						className="text-11px px-2 py-1 rounded-lg border border-border bg-background disabled:opacity-60"
					>
						<option value="draft">{t("quality.draft")}</option>
						<option value="standard">{t("quality.standard")}</option>
						<option value="final">{t("quality.final")}</option>
					</select>
				</label>
				<p className="text-10px text-text-muted">
					{t("quality.hint")}
				</p>
				<div className="space-y-1">
					<label htmlFor="storyline-seed" className="text-11px text-text-secondary">
						{tImageSeed("title")}
					</label>
					<SeedField id="storyline-seed" value={seedText} onChange={setSeedText} hint={t("seedHint")} />
				</div>

				<ComposeStillSection
					editable={editable}
					disabled={busy || hopBusy}
					libraryStills={libraryStills}
					suggestedUrls={[
						...avatarInputs.map((a) => a.imageUrl),
						...objectInputs.map((o) => o.imageUrl),
					]}
					sourceFiles={sourceFiles}
					onBusyChange={setComposeBusy}
					onPreview={setPreviewUrl}
					onError={(message) => setError(message || null)}
					onUseAsSceneStart={(url) => {
						if (!isHttpStillUrl(url)) return;
						preloadedStartRef.current = url.trim();
						setScenes((prev) =>
							prev.map((c, i) =>
								i === 0
									? { ...c, startFrameUrl: url.trim(), clearedStart: false }
									: c,
							),
						);
					}}
				/>

				{scenes.map((card, index) => {
					const fit = sceneFit(card, { avatarCount: avatarInputs.length });
					const line = oneLine(card.lines)[0] ?? emptyLine(0, firstAvatarId);
					const clipSec = clipDurationForLine(line.script, card.durationSec);
					const hopStills = cardHopStills(
						card,
						scenes[index - 1],
						scenes[index + 1],
						index === 0 ? avatarInputs[0]?.imageUrl : undefined,
					);
					const motionKind = hopMotionKind(hopStills);
					const continues = sceneContinuesFromPrev(card);
					const stillBlocker = hopDraftBlocker({
						startUrl: hopStills.startUrl,
						endUrl: hopStills.endUrl,
						continuesFromPrev: continues,
					});
					const thisRunning =
						hopBusy && sceneCardIsRunning(card, runningScene);
					const canRun =
						editable &&
						!busy &&
						!thisRunning &&
						!composeBusy &&
						card.motionPrompt.trim().length > 0 &&
						!fit.blockers.length &&
						!stillBlocker;
					const queueCount = scenesToQueue(scenes, card.sortOrder).length;
					const reorderLocked = busy || hopBusy || composeBusy || scenes.length <= 1;
					return (
						<div key={card.key} className="space-y-2">
						{index > 0 ? (
							<button
								type="button"
								disabled={busy || hopBusy || composeBusy}
								onClick={() => void insertSceneAt(index)}
								className="w-full text-10px px-2 py-1 rounded border border-dashed border-border flex items-center justify-center gap-1 text-text-muted disabled:opacity-40"
							>
								<Plus size={11} />
								{t("scene.insertBetween", { before: index, after: index + 1 })}
							</button>
						) : null}
						{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: drop target for dragging a scene card; from the keyboard the card's Move up / Move down buttons reorder it */}
						<div
							onDragOver={(e) => {
								if (reorderLocked) return;
								e.preventDefault();
								e.dataTransfer.dropEffect = "move";
								setDragOverIndex(index);
							}}
							onDragLeave={() => {
								setDragOverIndex((i) => (i === index ? null : i));
							}}
							onDrop={(e) => {
								e.preventDefault();
								setDragOverIndex(null);
								const from = Number(e.dataTransfer.getData("text/plain"));
								if (Number.isInteger(from)) void moveScene(from, index);
							}}
							className={`space-y-2 rounded-lg border bg-background p-2 ${
								dragOverIndex === index
									? "border-primary"
									: "border-border"
							}`}
						>
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-1 min-w-0">
									<span
										draggable={!reorderLocked}
										onDragStart={(e) => {
											if (reorderLocked) {
												e.preventDefault();
												return;
											}
											e.dataTransfer.setData("text/plain", String(index));
											e.dataTransfer.effectAllowed = "move";
										}}
										onDragEnd={() => setDragOverIndex(null)}
										className={`text-text-muted px-0.5 py-0.5 rounded ${
											reorderLocked
												? "opacity-40"
												: "cursor-grab active:cursor-grabbing"
										}`}
										title={t("scene.dragToReorder")}
										aria-label={t("scene.dragScene", { number: index + 1 })}
										role="button"
										tabIndex={reorderLocked ? -1 : 0}
									>
										<GripVertical size={12} />
									</span>
									<p className="text-11px font-medium text-text-secondary truncate">
										{t("scene.title", { number: index + 1 })}
										{card.status === "running" || thisRunning
											? t("scene.generating")
											: ""}
										{card.status === "failed" ? t("scene.failed") : ""}
									</p>
								</div>
								<div className="flex items-center gap-1 shrink-0">
									<button
										type="button"
										disabled={reorderLocked || index === 0}
										onClick={() => void moveScene(index, index - 1)}
										className="text-10px px-1 py-0.5 rounded border border-border disabled:opacity-40"
										title={t("scene.moveUp")}
										aria-label={t("scene.moveUpNumbered", { number: index + 1 })}
									>
										<ChevronUp size={11} />
									</button>
									<button
										type="button"
										disabled={reorderLocked || index === scenes.length - 1}
										onClick={() => void moveScene(index, index + 1)}
										className="text-10px px-1 py-0.5 rounded border border-border disabled:opacity-40"
										title={t("scene.moveDown")}
										aria-label={t("scene.moveDownNumbered", { number: index + 1 })}
									>
										<ChevronDown size={11} />
									</button>
									<button
										type="button"
										disabled={busy || scenes.length <= 1 || thisRunning}
										onClick={() => void removeScene(card)}
										className="text-10px px-1.5 py-0.5 rounded border border-border disabled:opacity-40"
										title={
											thisRunning
												? t("scene.waitBeforeDelete")
												: t("scene.delete")
										}
									>
										<Trash2 size={11} />
									</button>
								</div>
							</div>
							<label className="block text-11px text-text-secondary">
								{t("scene.motionPrompt")}
								<textarea
									value={card.motionPrompt}
									onChange={(e) =>
										patchCard(card.key, { motionPrompt: e.target.value })
									}
									autoComplete="off"
									rows={2}
									className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background"
								/>
								{!card.motionPrompt.trim() ? (
									<p className="mt-1 text-10px text-red-11">
										{t("scene.addMotionPrompt")}
									</p>
								) : null}
							</label>
							<label className="block text-11px text-text-secondary">
								{t("scene.clipLength")}
								<input
									type="number"
									min={1}
									max={5}
									step={0.5}
									value={
										line.script.trim()
											? clipSec
											: clampClipDuration(card.durationSec)
									}
									disabled={Boolean(line.script.trim())}
									onChange={(e) => {
										const raw = e.target.value;
										if (raw === "") return;
										patchCard(card.key, {
											durationSec: clampClipDuration(raw),
										});
									}}
									className="mt-1 w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background disabled:opacity-60"
								/>
								{line.script.trim() ? (
									<p className="mt-1 text-10px text-text-muted">
										{t("scene.followsLine", { seconds: clipSec })}
									</p>
								) : null}
							</label>
							<p className="text-10px font-medium text-text-secondary">
								{t("scene.narration")}
							</p>
							{(() => {
								const patchLine = (next: typeof line) =>
									patchCard(card.key, {
										lines: [{ ...next, startSec: 0 }],
										durationSec: clipDurationForLine(
											lineToSpeak(next),
											card.durationSec,
										),
									});
								return (
									<div className="space-y-1 rounded border border-border/70 p-1.5">
										<select
											value={line.avatarId ?? ""}
											onChange={(e) => {
												const avatarId = e.target.value || undefined;
												const voice =
													avatars.find((a) => a.id === avatarId)?.voiceId ??
													line.voiceId;
												patchLine({
													...line,
													avatarId,
													voiceId: voice || line.voiceId,
													translation: "",
												});
											}}
											className="text-10px w-full px-1 py-0.5 rounded border border-border bg-background"
										>
											<option value="">{t("scene.whoSpeaks")}</option>
											{avatars
												.filter((a) => a.id in selectedAvatars)
												.map((a) => (
													<option key={a.id} value={a.id}>
														{a.name}
													</option>
												))}
										</select>
										<textarea
											value={line.script}
											onChange={(e) =>
												patchLine({
													...line,
													script: e.target.value,
													translation: "",
												})
											}
											autoComplete="off"
											rows={2}
											placeholder={t("scene.narrationPlaceholder")}
											className="w-full text-1 px-2 py-1 rounded border border-border bg-background"
										/>
										<ScriptTranslationBox
											script={line.script}
											voiceId={line.voiceId ?? ""}
											translation={line.translation ?? ""}
											onTranslationChange={(next) =>
												patchLine({ ...line, translation: next })
											}
										/>
										<VoiceSelect
											value={line.voiceId ?? ""}
											onChange={(voiceId) =>
												patchLine({ ...line, voiceId, translation: "" })
											}
											noneLabel={t("scene.defaultVoice")}
										/>
									</div>
								);
							})()}
							<div className="space-y-1">
								{index > 0 ? (
									<label className="flex items-start gap-1.5 text-10px text-text-secondary">
										<input
											type="checkbox"
											className="mt-0.5"
											checked={continues}
											disabled={!editable}
											onChange={(e) =>
												patchCard(card.key, {
													startFrameUrl: "",
													clearedStart: !e.target.checked,
												})
											}
										/>
										<span>
											{t("scene.continueFromLast")}
										</span>
									</label>
								) : null}
								<div className="flex items-center gap-1.5">
									<HopStillSlot
										label={t("scene.startImage")}
										url={hopStills.startUrl}
										placeholder={
											continues && !hopStills.startUrl
												? t("scene.lastFrameOf", { number: index })
												: undefined
										}
										disabled={!editable}
										onOpen={() =>
											hopStills.startUrl
												? setPreviewUrl(hopStills.startUrl)
												: setPicking({ key: card.key, slot: "start" })
										}
										onPick={() =>
											setPicking({ key: card.key, slot: "start" })
										}
										onClear={() =>
											patchCard(card.key, {
												startFrameUrl: "",
												clearedStart: true,
											})
										}
									/>
									<ArrowRight
										size={12}
										className="shrink-0 text-text-muted mt-3"
										aria-hidden
									/>
									<HopStillSlot
										label={t("scene.endImage")}
										url={hopStills.endUrl}
										disabled={!editable}
										onOpen={() =>
											hopStills.endUrl
												? setPreviewUrl(hopStills.endUrl)
												: setPicking({ key: card.key, slot: "end" })
										}
										onPick={() =>
											setPicking({ key: card.key, slot: "end" })
										}
										onClear={() =>
											patchCard(card.key, {
												endFrameUrl: "",
												clearedEnd: true,
											})
										}
									/>
								</div>
								<div className="flex items-center gap-1.5">
									<GenerateImageButton
										label={t("scene.generateStart")}
										useAction={{
											label: t("scene.useAsStart"),
											onUse: (still) =>
												patchCard(card.key, {
													startFrameUrl: still.url,
													clearedStart: false,
												}),
										}}
									/>
									<GenerateImageButton
										label={t("scene.generateEnd")}
										useAction={{
											label: t("scene.useAsEnd"),
											onUse: (still) =>
												patchCard(card.key, {
													endFrameUrl: still.url,
													clearedEnd: false,
												}),
										}}
									/>
								</div>
								{picking?.key === card.key ? (
									<div className="rounded border border-border bg-background-secondary p-1.5 space-y-1">
										<p className="text-10px text-text-muted">
											{picking.slot === "start"
												? t("scene.chooseStartImage")
												: t("scene.chooseEndImage")}
										</p>
										{libraryStills.length ? (
											<div className="grid grid-cols-4 gap-1">
												{libraryStills.map((img) => (
													<button
														key={img.url}
														type="button"
														title={img.name}
														onClick={() => applyHopStill(img.url)}
														className="rounded border border-border overflow-hidden bg-black"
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
										<LibraryFileAttachButtons
											title={
												picking.slot === "start"
													? t("scene.chooseStartImageTitle")
													: t("scene.chooseEndImageTitle")
											}
											accept={["image"]}
											multiple={false}
											localAccept="image/*"
											embedded
											sourceFiles={sourceFiles}
											pickedUrls={
												picking.slot === "start"
													? hopStills.startUrl
														? [hopStills.startUrl]
														: []
													: hopStills.endUrl
														? [hopStills.endUrl]
														: []
											}
											disabled={!editable}
											onLibrary={(files) => {
												const url = files[0]?.url;
												if (url) applyHopStill(url);
											}}
											onLocal={(files) => {
												const file = files[0];
												if (!file) return;
												// An account's storage, or for a guest this browser (local-storylines.ts).
												void keepFile(file, file.name, file.type || "image/jpeg")
													.then((url) => {
														if (!url) {
															setError(t("errors.uploadNoUrl"));
															return;
														}
														applyHopStill(url);
													})
													.catch((e) =>
														setError(
															e instanceof Error
																? e.message
																: t("errors.upload"),
														),
													);
											}}
										/>
										<button
											type="button"
											onClick={() => setPicking(null)}
											className="text-10px text-text-muted"
										>
											{t("scene.cancel")}
										</button>
									</div>
								) : null}
								{stillBlocker ? (
									<p className="text-10px text-red-11">{stillBlocker}</p>
								) : continues && !hopStills.startUrl ? (
									<p className="text-10px text-text-muted">
										{t("scene.startsFromLast", { number: index })}
									</p>
								) : motionKind === "t2v" ? (
									<p className="text-10px text-text-muted">
										{t("scene.textToVideo")}
									</p>
								) : null}
							</div>
							{fit.blockers.map((w) => (
								<p key={w} className="text-10px text-red-11">
									{w}
								</p>
							))}
							{fit.notes.map((w) => (
								<p key={w} className="text-10px text-text-muted">
									{w}
								</p>
							))}
							<div className="flex justify-end">
								{sceneTalks(card) ? (
									<WorkRunOn kind="talking" machineKind="talking_scene" task="talking scenes" disabled={busy} />
								) : (
									<WorkRunOn kind="video" machineKind="i2v" task="image-to-video" disabled={busy} />
								)}
							</div>
							<button
								type="button"
								disabled={!canRun}
								onClick={() => void runScene(card)}
								className={`w-full text-1 px-3 py-1.5 rounded-lg ${
									canRun
										? "bg-primary text-primary-foreground"
										: "bg-background-tertiary text-text-muted border border-border cursor-not-allowed"
								}`}
							>
								{busy && sceneCardIsRunning(card, runningScene) ? (
									<Loader2 size={12} className="animate-spin mx-auto" />
								) : card.outputUrl ? (
									motionKind === "t2v"
										? t("scene.regenerateT2v")
										: t("scene.regenerate")
								) : queueCount > 1 ? (
									t("scene.generateInOrder", { count: queueCount })
								) : motionKind === "t2v" && !continues ? (
									t("scene.generateT2v")
								) : (
									t("scene.generate")
								)}
								{busy && sceneCardIsRunning(card, runningScene) || !sceneOnSite(card) ? null : (
									<span className="ml-1"><FeatureLockBadge feature="comfy" bucket="comfy_generation" /></span>
								)}
							</button>
							{thisRunning ? (
								<div className="space-y-1">
									<div
										className="text-10px text-text-muted tabular-nums"
										title={tabRun ? tabRun.caption : jobProgress.label}
									>
										{tabRun ? tabRun.caption : jobProgress.caption}
									</div>
									<div className="h-1.5 rounded-full bg-background-tertiary overflow-hidden border border-border">
										<div
											className="h-full bg-primary transition-[width] duration-700 ease-out"
											style={{ width: `${jobProgress.percent}%` }}
										/>
									</div>
									<button
										type="button"
										onClick={cancelRunningJob}
										className="w-full text-11px px-2 py-1 rounded-lg border border-border text-text-secondary hover:text-text-primary"
									>
										{t("scene.cancel")}
									</button>
								</div>
							) : null}
							{card.outputUrl ? (
								<MediaVideo
									src={card.outputUrl}
									controls
									className="w-full rounded border border-border bg-black"
								/>
							) : null}
							{card.outputUrl && card.segmentId && !keptHere ? (
								<ReplayTakeControls
									source={{ segmentId: card.segmentId }}
									onStarted={(id) => setJobId(id)}
								/>
							) : null}
							<button
								type="button"
								disabled={
									!card.outputUrl || thisRunning || (busy && !hopBusy)
								}
								onClick={() => void placeOnTimeline(card.key)}
								title={
									card.outputUrl
										? t("scene.placeTitle")
										: t("scene.generateFirst")
								}
								className={`w-full text-10px px-2 py-1 rounded border border-border ${
									card.outputUrl && !thisRunning && !(busy && !hopBusy)
										? "text-text-primary hover:bg-background-elevated"
										: "text-text-muted opacity-40 cursor-not-allowed"
								}`}
							>
								{t("scene.place")}
							</button>
						</div>
						</div>
					);
				})}

				{(() => {
					const remaining = scenesToQueue(
						scenes,
						Math.max(...scenes.map((s) => s.sortOrder), 0),
					);
					const remainingReady = remaining.filter((s) => {
						const i = scenes.findIndex((c) => c.key === s.key);
						const stills = cardHopStills(
							s,
							scenes[i - 1],
							scenes[i + 1],
							i === 0 ? avatarInputs[0]?.imageUrl : undefined,
						);
						return !hopDraftBlocker({
							startUrl: stills.startUrl,
							endUrl: stills.endUrl,
							continuesFromPrev: sceneContinuesFromPrev(s),
						});
					});
					if (remainingReady.length < 1) return null;
					return (
						<div className="space-y-1">
							{remainingReady.length >= 2 ? (
								<button
									type="button"
									disabled={!editable || busy || composeBusy}
									onClick={() => void runScenes(remainingReady[0], true)}
									className="w-full text-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-40"
								>
									{t("footer.generateRemaining", { count: remainingReady.length })}
								</button>
							) : null}
							{keptHere ? null : <RunLater
								className="flex justify-end"
								label={t("footer.generateLater", { count: remainingReady.length })}
								disabled={!editable || busy || composeBusy || hopBusy}
								schedule={(at) => scheduleScenes(remainingReady[0], at)}
							/>}
						</div>
					);
				})()}
				<button
					type="button"
					disabled={busy || composeBusy}
					onClick={() =>
						setScenes((prev) => [
							...prev,
							newCard(prev.length, firstAvatarId),
						])
					}
					className="w-full text-11px px-2 py-1.5 rounded border border-dashed border-border flex items-center justify-center gap-1"
				>
					<Plus size={12} />
					{t("footer.addScene")}
				</button>
				<p className="text-10px text-text-muted">
					{t("footer.hint")}
				</p>
				{generationId ? (
					<button
						type="button"
						disabled={!canAssemble}
						onClick={() => void placeOnTimeline()}
						className={`w-full text-10px px-2 py-1 rounded border border-border ${
							canAssemble
								? "text-text-primary hover:bg-background-elevated"
								: "text-text-muted opacity-40 cursor-not-allowed"
						}`}
					>
						{t("footer.placeAll")}
					</button>
				) : null}
				{outputs.length ? (
					<div className="space-y-1">
						<p className="text-10px font-medium text-text-secondary">
							{t("footer.combinedOutputs")}
						</p>
						{outputs.slice(0, 4).map((o) => (
							<div key={o.id} className="text-10px text-text-muted truncate">
								{t.has(`footer.outputKinds.${o.kind}` as never)
									? t(`footer.outputKinds.${o.kind}` as never)
									: o.kind}
								{o.url ? (
									<a
										href={o.url}
										target="_blank"
										rel="noreferrer"
										className="ml-1 text-primary"
									>
										{o.url}
									</a>
								) : o.clipUrls.length ? (
									<span> · {t("footer.clipCount", { count: o.clipUrls.length })}</span>
								) : null}
							</div>
						))}
					</div>
				) : null}
				{shareOpen && storylineId ? (
					<StorylineShareModal
						embedded
						storylineId={storylineId}
						storylineName={storylineName}
						onClose={() => setShareOpen(false)}
					/>
				) : null}
				{jobProgress.job?.failed &&
				!isMcpJobCancelled(jobProgress.job.error) ? (
					<p className="text-11px text-red-11">
						{jobProgress.job.error || t("errors.generateFailed")}
					</p>
				) : null}
				{jobLipSyncFailed(jobProgress.job) ? (
					<p className="text-11px text-amber-11">{LIP_SYNC_FAILED_MESSAGE}</p>
				) : null}
				{error ? <p className="text-11px text-red-11">{error}</p> : null}
			</div>
		</div>
	);
}
