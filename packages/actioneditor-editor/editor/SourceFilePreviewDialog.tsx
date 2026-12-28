"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Eye, Loader2, Pencil, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { toast } from "../stores/notification-store";
import { shownFileName } from "./library-file-kind";
import { editorTakesLocalFiles, SourceAddToTimelineButton, sourceFileRef } from "./SourceAddToTimelineButton";
import {
	findPartForFile,
	isMultiPart,
	logicalSourceName,
	parseManifest,
	playableParts,
	replaceWordsInRange,
	resolveTranscriptOwnerId,
	type SourcePart,
	type TimedWord,
	wordsForPart,
} from "@/lib/bulk-generate/source-parts";
import {
	adjacentSourcePreview,
	canEditSourceInDocument,
	logicalPreviewKey,
	openSourceInDocumentEditor,
	previewKindForSourceFile,
	sourcePreviewIndex,
	sourcePreviewKey,
	type SourcePreviewFile,
} from "./source-file-preview";
import { ReplayTakeControls } from "./ReplayTakeControls";
import {
	delimiterForSheetFile,
	parseDelimitedPreview,
	parseXlsxPreview,
	type SheetPreviewGrid,
} from "./source-sheet-preview";
import { transcriptHasWordTimings } from "@/lib/pipeline/agent/existing-transcripts";
import { isLocalPipelineId } from "@/lib/editor/session";
import { failedWithWords, readUnfinished, stoppedHere, type TranscriptGrowth } from "@/lib/transcript/page-resume";
import { normalizeTranscriptWords } from "@/lib/transcript/words";
import {
	deleteTranscriptEdits,
	loadTranscriptEdits,
	saveTranscriptEdits,
	type TranscriptEditSourceType,
	transcriptEditSourceType,
} from "@/lib/transcript/edits-client";
import { SyncedTranscriptPane } from "./SyncedTranscriptPane";
import { LocalTranscribeControl } from "./LocalTranscribeControl";
import { PreviewTranscribeControl } from "./PreviewTranscribeControl";
import { useLocalTranscribeJob } from "../services/local-transcribe-jobs";
import { SourceObjectOverlay } from "./SourceObjectOverlay";
import { hasSavedBoxes, rowsAt, type VisionSelection } from "@/lib/source/vision/details-shape";
import { AUTO_CHOICE, DEFAULT_REFRAME, type ReframeState } from "@/lib/source/vision/reframe-options";
import { useReframeTrack, VisionReframeOverlay } from "./VisionReframe";
import { useVoiceThumbs } from "./use-voice-thumbs";
import { useVisionDetails } from "./use-vision-details";
import { readVisionBoxToggles, saveVisionBoxToggles, VisionBoxOverlay, type VisionBoxToggles } from "./VisionBoxOverlay";
import { type VisionClipRange, VisionWorkbench } from "./VisionWorkbench";
import type { SearchableTranscribe } from "./FullySearchableButton";
import type { TranscribeWiring } from "@/components/transcribe-button";
import { ImageTemplatePanel } from "./ImageTemplatePanel";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";

export type { SourcePreviewFile, SourcePreviewKind, SourcePreviewSession } from "./source-file-preview";
export {
	adjacentSourcePreview,
	canEditSourceInDocument,
	canPreviewSourceFile,
	documentEditorOpenHref,
	openSourceInDocumentEditor,
	openSourcePreview,
	previewableSourceFiles,
	previewKindForSourceFile,
	sourcePreviewIndex,
	sourcePreviewKey,
} from "./source-file-preview";

function fittedFrame(
	stage: { w: number; h: number },
	aspect: number | null,
): { width: number; height: number } | null {
	if (stage.w < 8 || stage.h < 8 || !aspect || aspect <= 0) return null;
	let height = stage.h;
	let width = height * aspect;
	if (width > stage.w) {
		width = stage.w;
		height = width / aspect;
	}
	return { width: Math.floor(width), height: Math.floor(height) };
}

function useStageSize(active: boolean) {
	const stageRef = useRef<HTMLDivElement>(null);
	const [stage, setStage] = useState({ w: 0, h: 0 });
	useEffect(() => {
		const el = stageRef.current;
		if (!active || !el) return;
		const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [active]);
	return { stageRef, stage };
}

async function resolvePreviewUrl(file: SourcePreviewFile, noUrlMessage: string): Promise<string> {
	const direct = file.url?.trim();
	if (direct) return direct;
	throw new Error(noUrlMessage);
}

function editSourceType(file: SourcePreviewFile): TranscriptEditSourceType {
	return transcriptEditSourceType(file.provider);
}

function joinedText(words: TimedWord[]): string {
	return joinCaptionWords(words.map((w) => w.text));
}

export function useSourcePreviewHotkeys(
	enabled: boolean,
	onPrev: () => void,
	onNext: () => void,
): void {
	useEffect(() => {
		if (!enabled) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
			const t = e.target;
			if (t instanceof HTMLElement) {
				const tag = t.tagName;
				if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
				if (t.isContentEditable) return;
			}
			e.preventDefault();
			e.stopPropagation();
			if (e.key === "ArrowLeft") onPrev();
			else onNext();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [enabled, onPrev, onNext]);
}

export function SourcePreviewChevrons({
	onPrev,
	onNext,
}: {
	onPrev: () => void;
	onNext: () => void;
}) {
	const t = useTranslations("editorPanelsB.sourceFilePreviewDialog");
	return (
		<>
			<button
				type="button"
				title={t("previous")}
				aria-label={t("previous")}
				onClick={(e) => {
					e.stopPropagation();
					onPrev();
				}}
				className="absolute left-2 top-1/2 -translate-y-1/2 z-10 flex items-center justify-center w-9 h-9 rounded-full bg-black/55 text-white hover:bg-black/75 transition-colors"
			>
				<ChevronLeft size={20} />
			</button>
			<button
				type="button"
				title={t("next")}
				aria-label={t("next")}
				onClick={(e) => {
					e.stopPropagation();
					onNext();
				}}
				className="absolute right-2 top-1/2 -translate-y-1/2 z-10 flex items-center justify-center w-9 h-9 rounded-full bg-black/55 text-white hover:bg-black/75 transition-colors"
			>
				<ChevronRight size={20} />
			</button>
		</>
	);
}

interface SourceFilePreviewDialogProps {
	file: SourcePreviewFile | null;
	onClose: () => void;
	/** Previewable files in the same folder or list. */
	siblings?: SourcePreviewFile[];
	onSelect?: (file: SourcePreviewFile) => void;
	/** Render inside a parent overlay (e.g. the library picker) instead of a portal Dialog. */
	embedded?: boolean;
	/** Words the page already has for this file. Shown immediately, then refreshed from the server. */
	seedTranscript?: {
		text: string;
		words: Array<{ text: string; start: number; end: number }>;
	} | null;
	pipelineId?: string;
	/** Start the opened video or audio here (seconds on the source clock), once it loads. */
	startSec?: number;
	/** The playhead as it moves, seconds on the source clock, for the file playing. */
	onTimeChange?: (file: SourcePreviewFile, sec: number) => void;
	/** Open another file from `sec`: a related card in another file on this computer (the Cards view). */
	onOpenAt?: (file: SourcePreviewFile, sec: number) => void;
}

/** Files read with their words in one transcript lookup: the opened file and its parts. */
const TRANSCRIPT_FULL_IDS = 12;
/** A transcript lookup that has not answered by now is shown as failed, with Retry. */
const TRANSCRIPT_LOOKUP_TIMEOUT_MS = 25_000;

type TranscriptMeta = {
	model: string;
	language: string;
	duration_sec: number | null;
};

/**
 * In-page preview box for a source file — same Dialog shell as Social Accounts
 * and API Keys / MCP. Plays video/audio, shows a still, or opens text/PDF.
 */
export const SourceFilePreviewDialog: React.FC<SourceFilePreviewDialogProps> = ({
	file,
	onClose,
	siblings: siblingsProp,
	onSelect,
	embedded = false,
	seedTranscript = null,
	pipelineId,
	startSec,
	onTimeChange,
	onOpenAt,
}) => {
	const t = useTranslations("editorPanelsB.sourceFilePreviewDialog");
	const tSources = useTranslations("pipelineSources");
	const [url, setUrl] = useState<string | null>(null);
	const [textBody, setTextBody] = useState<string | null>(null);
	const [sheetTabs, setSheetTabs] = useState<SheetPreviewGrid[] | null>(null);
	const [sheetTab, setSheetTab] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [partIndex, setPartIndex] = useState(0);
	const [parts, setParts] = useState<SourcePart[] | null>(null);
	const [ownerFileId, setOwnerFileId] = useState<string | null>(null);
	const [words, setWords] = useState<TimedWord[]>([]);
	const [fallbackText, setFallbackText] = useState("");
	const [sharedWords, setSharedWords] = useState<TimedWord[]>([]);
	const [meta, setMeta] = useState<TranscriptMeta | null>(null);
	const [hasEdits, setHasEdits] = useState(false);
	const [transcriptLoading, setTranscriptLoading] = useState(false);
	// "" until the lookup answers; then the saved status ("none" when no row).
	const [transcriptStatus, setTranscriptStatus] = useState("");
	/**
	 * Words saved by a run that has not finished: how far it got, and whether
	 * words are still arriving from somewhere else (this file's row grew lately).
	 */
	const [unfinished, setUnfinished] = useState<{ done: number; total: number; growing: boolean } | null>(null);
	const growth = useRef<TranscriptGrowth | null>(null);
	/** The file a run started from this previewer is on. Its row is not read again meanwhile: that would take the button away under it. */
	const runningHere = useRef<string | null>(null);
	const [transcriptError, setTranscriptError] = useState<string | null>(null);
	const [transcriptReload, setTranscriptReload] = useState(0);
	// The player's own length: the timeline's clock until an index or a transcript has measured the file.
	const [mediaDurationSec, setMediaDurationSec] = useState<number | null>(null);
	const [transcribe, setTranscribe] = useState<{ phase: "idle" | "starting" | "running" | "error"; message?: string }>({
		phase: "idle",
	});
	// "Make this file fully searchable" has this file's Transcribe control mounted for its first step.
	const [sequenceTranscribing, setSequenceTranscribing] = useState(false);
	const [saving, setSaving] = useState(false);
	const [applying, setApplying] = useState(false);
	const [localTime, setLocalTime] = useState(0);
	const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
	const [overlayVideo, setOverlayVideo] = useState<HTMLVideoElement | null>(null);
	const [mediaAspect, setMediaAspect] = useState<number | null>(null);
	const [naturalSize, setNaturalSize] = useState({ w: 0, h: 0 });
	const lastTick = useRef(0);
	const [selection, setSelection] = useState<VisionSelection | null>(null);
	const [boxToggles, setBoxToggles] = useState<VisionBoxToggles>(readVisionBoxToggles);
	const [reframe, setReframe] = useState<ReframeState>(DEFAULT_REFRAME);
	const changeBoxToggles = useCallback((next: VisionBoxToggles) => {
		setBoxToggles(next);
		saveVisionBoxToggles(next);
	}, []);
	const playUntilRef = useRef<number | null>(null);
	// A seek waiting for the opened file's media to load; taken once.
	const pendingSeekRef = useRef<number | null>(null);
	useEffect(() => {
		pendingSeekRef.current =
			file && typeof startSec === "number" && Number.isFinite(startSec) && startSec > 0
				? startSec
				: null;
	}, [file, startSec]);

	const kind = file
		? previewKindForSourceFile(file.name, file.contentType, file.url)
		: null;
	const { stageRef, stage } = useStageSize(
		Boolean(url) && !loading && (kind === "video" || kind === "image"),
	);
	const frame = useMemo(() => fittedFrame(stage, mediaAspect), [stage, mediaAspect]);
	const previewKey = file ? `${sourcePreviewKey(file)}:${partIndex}` : "";
	useEffect(() => {
		setMediaAspect(null);
	}, [previewKey]);
	const siblings = siblingsProp ?? [];
	const index = file ? sourcePreviewIndex(file, siblings) : -1;
	const canNav = Boolean(onSelect && siblings.length > 1 && index >= 0);

	const go = useCallback(
		(delta: -1 | 1) => {
			if (!file || !onSelect) return;
			const next = adjacentSourcePreview(file, siblings, delta);
			if (next) onSelect(next);
		},
		[file, onSelect, siblings],
	);
	const goPrev = useCallback(() => go(-1), [go]);
	const goNext = useCallback(() => go(1), [go]);
	useSourcePreviewHotkeys(canNav, goPrev, goNext);

	const logicalKey = file ? logicalPreviewKey(file) : "";
	const playable = parts ? playableParts(parts) : [];
	const siblingsCoverParts =
		playable.length > 1 &&
		playable.every(
			(p) => !p.fileId || siblings.some((s) => s.fileId && s.fileId === p.fileId),
		);
	const partFromFile = file && playable.length ? findPartForFile(playable, file) : undefined;
	const activePart =
		playable.length > 1
			? siblingsCoverParts
				? (partFromFile ?? playable[0])
				: (playable[partIndex] ?? playable[0])
			: playable[0] ?? null;
	const timeOffsetSec = activePart?.startSec ?? 0;
	const displayWords =
		activePart && playable.length > 1
			? wordsForPart(words, activePart)
			: words;

	// What the vision index saved. A split source indexes each part as its own
	// file, on that part's own clock, so this follows the part that is playing.
	const visionFileId = kind === "video" && !embedded ? (activePart?.fileId || file?.fileId || "") : "";
	const visionProvider = file?.provider ?? "";
	const visionSourceId = file?.sourceId;
	const visionRef = useMemo(
		() =>
			visionFileId && visionProvider
				? { provider: visionProvider, fileId: visionFileId, ...(visionSourceId ? { sourceId: visionSourceId } : {}) }
				: null,
		[visionFileId, visionProvider, visionSourceId],
	);
	const visionDetails = useVisionDetails(visionRef);
	const overviewTurns = visionDetails.overview?.turns;
	const speakerTurns = useMemo(
		() => (overviewTurns ?? []).map(([voice, start, end]) => ({ voice, start, end })),
		[overviewTurns],
	);
	const visionActive = visionRef != null && !visionDetails.unavailable;
	const visionSnapshot = useMemo(
		() => rowsAt(visionDetails.rowsNear, localTime, visionDetails.overview?.stepSec),
		[localTime, visionDetails.overview?.stepSec, visionDetails.rowsNear],
	);
	const boxFrame =
		visionDetails.overview?.frame ?? (naturalSize.w > 0 ? { width: naturalSize.w, height: naturalSize.h } : null);
	const voiceThumbs = useVoiceThumbs(
		url,
		visionDetails.overview?.voiceFaces,
		boxFrame,
		visionActive && kind === "video" && speakerTurns.length > 0,
	);
	const reframeTrack = useReframeTrack(reframe.choice, visionDetails.rowsNear, boxFrame?.width ?? 0);
	// Until someone picks, the window finds its own subject and moves with it.
	useEffect(() => {
		if (reframe.on && reframe.choice == null) setReframe((now) => (now.choice == null ? { ...now, choice: AUTO_CHOICE } : now));
	}, [reframe.on, reframe.choice]);
	useEffect(() => {
		setReframe((now) => ({ ...now, choice: null }));
	}, [visionFileId]);
	const savedBoxes = visionActive && hasSavedBoxes(visionDetails.overview);
	// The tab's own detection is for a file with nothing saved; it waits to hear whether there is.
	const liveBoxes = boxToggles.on && !savedBoxes && !(visionActive && visionDetails.overview == null && visionDetails.loading);

	useEffect(() => {
		setSelection(null);
		playUntilRef.current = null;
		setPartIndex(0);
		setLocalTime(0);
		setTextBody(null);
		setSheetTabs(null);
		setSheetTab(0);
		setParts(null);
		setOwnerFileId(null);
		setWords([]);
		setFallbackText("");
		setSharedWords([]);
		setMeta(null);
		setHasEdits(false);
		setTranscriptStatus("");
		setUnfinished(null);
		growth.current = null;
		runningHere.current = null;
		setTranscriptError(null);
		setTranscribe({ phase: "idle" });
		setSequenceTranscribing(false);
	}, [logicalKey]);

	// A transcription of this local file running in this tab (here or in the Sources row).
	const localTranscribeJob = useLocalTranscribeJob(file?.provider === "Local" ? (file.fileId ?? null) : null);

	useEffect(() => {
		// Read like the server's copy below, so the two compare by length.
		const seedWords = normalizeTranscriptWords(seedTranscript?.words ?? []);
		if (seedWords.length === 0) return;
		setWords((current) => (seedWords.length >= current.length ? seedWords : current));
		setSharedWords((current) => (seedWords.length >= current.length ? seedWords : current));
		if (seedTranscript?.text) setFallbackText(seedTranscript.text);
	}, [seedTranscript]);

	useEffect(() => {
		if (!file) {
			setUrl(null);
			setTextBody(null);
			setSheetTabs(null);
			setError(null);
			setLoading(false);
			return;
		}
		const part = playable.length > 1 ? activePart : null;
		const target: SourcePreviewFile = part
			? {
					...file,
					fileId: part.fileId || file.fileId,
					url: part.url || (part === playable[0] ? file.url : undefined),
				}
			: file;
		let cancelled = false;
		setLoading(true);
		setError(null);
		setUrl(null);
		setTextBody(null);
		setSheetTabs(null);
		setSheetTab(0);
		setLocalTime(0);
		const openedKind = previewKindForSourceFile(
			target.name,
			target.contentType,
			target.url,
		);
		resolvePreviewUrl(target, t("noPreviewUrl"))
			.then(async (resolved) => {
				if (cancelled) return;
				setUrl(resolved);
				if (openedKind === "text") {
					const res = await fetch(resolved, { credentials: "omit" });
					if (!res.ok) throw new Error(t("couldNotReadFile", { status: res.status }));
					const body = await res.text();
					if (!cancelled) setTextBody(body);
				} else if (openedKind === "sheet") {
					const res = await fetch(resolved, { credentials: "omit" });
					if (!res.ok) throw new Error(t("couldNotReadFile", { status: res.status }));
					const ext = (target.name.split(".").pop() || "").toLowerCase();
					if (ext === "xlsx" || ext === "xls") {
						const tabs = await parseXlsxPreview(await res.arrayBuffer());
						if (!cancelled) setSheetTabs(tabs);
					} else {
						const body = await res.text();
						if (!cancelled) {
							setSheetTabs([
								parseDelimitedPreview(
									body,
									delimiterForSheetFile(target.name),
									target.name,
								),
							]);
						}
					}
				}
			})
			.catch((e) => {
				if (!cancelled) {
					setError(e instanceof Error ? e.message : t("couldNotLoadPreview"));
				}
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [file, partIndex, parts, activePart?.fileId, activePart?.url]);

	useEffect(() => {
		if (
			embedded ||
			!file?.provider ||
			!file.fileId ||
			kind === "image" ||
			kind === "text" ||
			kind === "pdf" ||
			kind === "sheet"
		) {
			setTranscriptLoading(false);
			return;
		}
		let cancelled = false;
		let timer = 0;
		const openedAt = Date.now();
		setTranscriptLoading(true);
		setTranscriptError(null);
		const provider = file.provider;
		// A file on this computer: its transcript lives in this browser, so the
		// server is never asked (a guest's call there opens the sign-up prompt,
		// and the follow-up polls would open it again every few seconds). The
		// record is read again whenever a local record changes, which is how a
		// transcription that finishes while the preview is open arrives.
		if (provider === "Local") {
			const localId = file.fileId;
			let stop = () => {};
			let lastKey = "";
			void import("../services/local-sources")
				.then(async ({ readLocalSource, localTranscriptWords, localTranscriptText, subscribeLocalSources }) => {
					const read = async () => {
						const row = await readLocalSource(localId);
						if (cancelled) return;
						const saved = (row?.transcript ?? null) as {
							model?: string;
							language?: string;
							duration_sec?: number | null;
						} | null;
						// A transcription still running: the words so far, chunk by chunk.
						const partial = row && !row.transcript && row.transcriptPartial?.words.length ? row.transcriptPartial : null;
						// Words as they read: each once, in time order (lib/transcript/words.ts).
						const base = partial
							? normalizeTranscriptWords(partial.words as TimedWord[])
							: normalizeTranscriptWords(localTranscriptWords(row ? { transcript: row.transcript, transcriptEdits: null } : null));
						const shown = (partial ? base : normalizeTranscriptWords(localTranscriptWords(row))) as TimedWord[];
						const edited = Array.isArray(row?.transcriptEdits) && row.transcriptEdits.length > 0;
						// Vision and card saves change the same record: only a changed
						// transcript may replace words someone is editing here.
						const key = `${base.length}:${shown.length}:${edited}:${shown[0]?.start}:${shown[shown.length - 1]?.end}`;
						if (key === lastKey) return;
						lastKey = key;
						setSharedWords(base as TimedWord[]);
						setWords(shown);
						setHasEdits(edited);
						setFallbackText(partial ? (partial.text ?? "") : localTranscriptText(row));
						setMeta(
							saved
								? {
										model: saved.model ?? "whisper",
										language: saved.language ?? "en",
										duration_sec: saved.duration_sec ?? null,
									}
								: null,
						);
						setTranscriptStatus(partial ? "processing" : shown.length > 0 ? "done" : "none");
						setParts(null);
						setOwnerFileId(localId);
					};
					await read();
					if (cancelled) return;
					stop = subscribeLocalSources(() => void read().catch(() => {}));
				})
				.catch(() => {
					if (!cancelled) setTranscriptError(t("couldNotLoadTranscript"));
				})
				.finally(() => {
					if (!cancelled) setTranscriptLoading(false);
				});
			return () => {
				cancelled = true;
				stop();
			};
		}
		const sourceId = file.sourceId;
		const sourceType = editSourceType(file);
		const opened = { fileId: file.fileId, name: file.name };
		const sibs = siblings.map((s) => ({ fileId: s.fileId, name: s.name }));
		// The lookup takes 100 ids. In a folder of hundreds the opened file goes
		// first, then the files that share its name (the parts of a split
		// upload and their parent), so a big folder never costs it its transcript.
		const logical = logicalSourceName(opened.name);
		const kin = sibs.filter((s) => logicalSourceName(s.name) === logical);
		const rest = sibs.filter((s) => logicalSourceName(s.name) !== logical);
		const ids = [
			...new Set(
				[opened.fileId, ...kin.map((s) => s.fileId), ...rest.map((s) => s.fileId)].filter(
					(id): id is string => Boolean(id),
				),
			),
		].slice(0, 100);
		// Only the opened file and the files that share its name are read with
		// their words; the rest of the folder answers with status and parts. A
		// folder of long videos is otherwise megabytes of word timings per look.
		const fullIds = [
			...new Set([opened.fileId, ...kin.map((s) => s.fileId)].filter((id): id is string => Boolean(id))),
		].slice(0, TRANSCRIPT_FULL_IDS);

		type TranscriptItems = Record<
			string,
			{
				transcript_status?: string;
				transcript_updated_at?: string | null;
				transcript_chunks_done?: number;
				transcript_chunks_total?: number;
				transcript_json?: {
					model?: string;
					language?: string;
					text?: string;
					words?: TimedWord[];
					duration_sec?: number | null;
				};
				parts_json?: unknown;
			}
		>;
		// The server's clock as it last answered: a row's age is told by it, not by this computer's.
		let serverNow = Number.NaN;
		const lookup = async (fileIds: string[], full: string[] | null): Promise<TranscriptItems> => {
			const qs = new URLSearchParams({ provider, fileIds: fileIds.join(",") });
			if (full) qs.set("full", full.join(","));
			if (sourceId) qs.set("sourceId", sourceId);
			const res = await fetch(`/api/external-transcripts?${qs}`, {
				credentials: "same-origin",
				signal: AbortSignal.timeout(TRANSCRIPT_LOOKUP_TIMEOUT_MS),
			});
			serverNow = Date.parse(res.headers.get("date") ?? "");
			// Signed out or not allowed reads as no transcript; only a server failure is an error.
			if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
			return ((await res.json()) as { items?: TranscriptItems }).items ?? {};
		};

		let first = true;
		// After the first look only the file that holds the transcript is asked about.
		let pollIds: string[] | null = null;
		const load = async () => {
			if (!first && runningHere.current === logicalKey) {
				timer = window.setTimeout(() => {
					if (!cancelled) void load();
				}, 3000);
				return;
			}
			try {
				const items = await lookup(pollIds ?? ids, pollIds ? null : fullIds);
				const ownerId = resolveTranscriptOwnerId(opened, items, sibs);
				let item = ownerId ? items[ownerId] : undefined;
				// The transcript sits on a file outside the opened one's name group.
				if (ownerId && !pollIds && !fullIds.includes(ownerId) && item?.transcript_status === "done") {
					const owned = await lookup([ownerId], null);
					if (owned[ownerId]) {
						items[ownerId] = owned[ownerId];
						item = owned[ownerId];
					}
				}
				pollIds = [...new Set([...(ownerId ? [ownerId] : []), ...fullIds])];
				if (cancelled) return;
				const manifest = parseManifest(item?.parts_json);
				const allParts = isMultiPart(manifest) ? manifest.parts : null;
				if (first) {
					setParts(allParts);
					setOwnerFileId(ownerId);
					if (allParts && opened.fileId) {
						const play = playableParts(allParts);
						const matched = findPartForFile(play, opened);
						const idx = matched ? play.indexOf(matched) : 0;
						if (idx >= 0) setPartIndex(idx);
					}
				}
				const json = item && (transcriptHasWordTimings(item) || failedWithWords(item)) ? item.transcript_json : null;
				// Words as they read: each once, in time order, none running on over a
				// pause (lib/transcript/words.ts). What is stored is not changed.
				const shared = normalizeTranscriptWords(json?.words ?? []);
				const text = json?.text ?? "";
				setSharedWords(shared);
				setFallbackText(text);
				setMeta(
					json
						? {
								model: json.model ?? "whisper",
								language: json.language ?? "en",
								duration_sec: json.duration_sec ?? null,
							}
						: null,
				);

				let overlay: TimedWord[] | null = null;
				const editId = ownerId ?? opened.fileId;
				if (first && editId) {
					overlay = (await loadTranscriptEdits(sourceType, editId)) as TimedWord[] | null;
					// A personal copy was saved from the stored words, seams and all.
					if (overlay) overlay = normalizeTranscriptWords(overlay);
				}
				if (cancelled) return;
				const status = item?.transcript_status ?? "";
				setTranscriptStatus(status || "none");
				setTranscriptError(null);
				const age = (Number.isNaN(serverNow) ? Date.now() : serverNow) - Date.parse(item?.transcript_updated_at ?? "");
				const read = readUnfinished(
					{
						status,
						words: shared.length,
						chunksDone: item?.transcript_chunks_done,
						chunksTotal: item?.transcript_chunks_total,
						ageMs: Number.isFinite(age) ? age : null,
						stopped: stoppedHere(provider, ownerId ?? opened.fileId ?? "", item?.transcript_chunks_done),
					},
					growth.current,
					Date.now(),
				);
				growth.current = read.growth;
				setUnfinished(read.unfinished);
				const stillComing =
					status === "processing" ||
					(status === "" && Date.now() - openedAt < 2 * 60_000);
				if (stillComing) {
					timer = window.setTimeout(() => {
						if (!cancelled) void load();
					}, 3000);
				}
				first = false;
				if (overlay) {
					setWords(overlay);
					setHasEdits(true);
				} else if (shared.length > 0) {
					setWords(shared);
					setHasEdits(false);
				} else if ((seedTranscript?.words.length ?? 0) > 0) {
					setWords(normalizeTranscriptWords(seedTranscript?.words ?? []));
					setFallbackText(seedTranscript?.text ?? "");
					setHasEdits(false);
				} else {
					setWords([]);
					setHasEdits(false);
				}
			} catch {
				if (cancelled) return;
				if (!first) {
					// A poll that failed: what is shown stays, and it asks again.
					timer = window.setTimeout(() => {
						if (!cancelled) void load();
					}, 6000);
					return;
				}
				setTranscriptError(t("couldNotLoadTranscript"));
				const seeded = normalizeTranscriptWords(seedTranscript?.words ?? []);
				setWords(seeded);
				setFallbackText(seeded.length ? (seedTranscript?.text ?? "") : "");
				setParts(null);
				setOwnerFileId(null);
			} finally {
				if (!cancelled) setTranscriptLoading(false);
			}
		};
		void load();

		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
		// logicalKey: paging part 2 of the same source must not drop the transcript.
	}, [embedded, kind, logicalKey, transcriptReload]);

	// The cloud's way to transcribe a file that has no transcript (a phone, or
	// Run on: Cloud; PreviewTranscribeControl has the others). The lookup above then follows the row until its words arrive.
	const transcribeTarget = ownerFileId ?? file?.fileId ?? "";
	const transcribeUrl = url ?? file?.url ?? "";
	const transcribeProvider = file?.provider ?? "";
	const transcribeName = file?.name ?? "";
	const startTranscribe = useCallback(async () => {
		if (!transcribeProvider || !transcribeTarget || !transcribeUrl) return;
		if (kind !== "video" && kind !== "audio") return;
		setTranscribe({ phase: "starting" });
		try {
			const res = await fetch("/api/source-transcribe/offload", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					provider: transcribeProvider,
					fileId: transcribeTarget,
					url: transcribeUrl,
					mediaType: kind,
					name: transcribeName,
					...(pipelineId ? { pipelineId } : {}),
				}),
			});
			const data = (await res.json().catch(() => null)) as {
				available?: boolean;
				status?: string;
				jobId?: string;
				error?: string;
				message?: string;
			} | null;
			if (!res.ok) throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
			if (data?.available === false) throw new Error(t("cloudTranscriptionUnavailable"));
			if (data?.status === "done") {
				setTranscribe({ phase: "idle" });
				setTranscriptReload((n) => n + 1);
				return;
			}
			if (!data?.jobId) throw new Error(t("transcriptionDidNotStart"));
			setTranscribe({ phase: "running", message: data.jobId });
		} catch (e) {
			setTranscribe({ phase: "error", message: e instanceof Error ? e.message : t("couldNotStartTranscription") });
		}
	}, [kind, pipelineId, transcribeName, transcribeProvider, transcribeTarget, transcribeUrl]);

	const transcribeJobId = transcribe.phase === "running" ? (transcribe.message ?? "") : "";
	useEffect(() => {
		if (!transcribeJobId) return;
		let cancelled = false;
		let timer = 0;
		let jobId = transcribeJobId;
		const poll = async () => {
			try {
				const res = await fetch(`/api/source-transcribe/offload?jobId=${encodeURIComponent(jobId)}`, {
					credentials: "same-origin",
					signal: AbortSignal.timeout(TRANSCRIPT_LOOKUP_TIMEOUT_MS),
				});
				const job = (await res.json()) as { jobId?: string; status?: string; error?: string };
				if (cancelled) return;
				// The server follows a retry and names the job it is reporting.
				if (job.jobId) jobId = job.jobId;
				if (res.status === 404 || job.status === "error") {
					setTranscribe({ phase: "error", message: job.error || t("transcriptionFailed") });
					return;
				}
				if (job.status === "done") {
					setTranscribe({ phase: "idle" });
					setTranscriptReload((n) => n + 1);
					return;
				}
				if (job.status === "paused") {
					setTranscribe({ phase: "error", message: t("transcriptionPaused") });
					return;
				}
			} catch {
				// A missed poll: ask again.
			}
			if (!cancelled) timer = window.setTimeout(poll, 5000);
		};
		timer = window.setTimeout(poll, 4000);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [transcribeJobId]);

	const onTimeUpdate = useCallback(() => {
		const now = performance.now();
		if (now - lastTick.current < 80) return;
		lastTick.current = now;
		setLocalTime(mediaRef.current?.currentTime ?? 0);
	}, []);

	const seekLocal = useCallback((localSec: number) => {
		const el = mediaRef.current;
		if (el) el.currentTime = localSec;
		setLocalTime(localSec);
	}, []);

	const seekFromVision = useCallback(
		(localSec: number) => {
			playUntilRef.current = null;
			seekLocal(localSec);
		},
		[seekLocal],
	);

	/** A related card in another file on this computer: that file opens here, from the card. */
	const openElsewhere = useCallback(
		(other: { provider: string; fileId: string }, sec: number) => {
			if (!onOpenAt || other.provider !== "Local") return;
			void import("../services/local-card-index")
				.then(({ localPreviewFile }) => localPreviewFile(other.fileId))
				.then((next) => {
					if (next) onOpenAt(next, sec);
				})
				.catch(() => undefined);
		},
		[onOpenAt],
	);

	/** Play one range and stop at its end. */
	const playRange = useCallback(
		(t0: number, t1: number) => {
			seekLocal(t0);
			playUntilRef.current = t1;
			void mediaRef.current?.play().catch(() => undefined);
		},
		[seekLocal],
	);

	const persistId = ownerFileId ?? file?.fileId;

	const persistPersonal = useCallback(
		async (next: TimedWord[]) => {
			if (!file || !persistId) return;
			setSaving(true);
			try {
				await saveTranscriptEdits(editSourceType(file), persistId, next);
				setHasEdits(true);
			} finally {
				setSaving(false);
			}
		},
		[file, persistId],
	);

	const revertEdits = useCallback(async () => {
		if (!file || !persistId) return;
		await deleteTranscriptEdits(editSourceType(file), persistId);
		setWords(sharedWords);
		setHasEdits(false);
	}, [file, persistId, sharedWords]);

	const applyEveryone = useCallback(async () => {
		if (!file?.provider || !persistId) return;
		setApplying(true);
		try {
			const transcript = {
				model: meta?.model ?? "whisper",
				language: meta?.language ?? "en",
				text: joinedText(words),
				words,
				duration_sec: meta?.duration_sec ?? null,
			};
			// A file from This computer: the edited words become its transcript here.
			if (file.provider === "Local") {
				const { setLocalSourceTranscript, setLocalSourceTranscriptEdits } = await import(
					"../services/local-sources"
				);
				await setLocalSourceTranscript(persistId, transcript);
				await setLocalSourceTranscriptEdits(persistId, null);
				setSharedWords(words);
				setFallbackText(transcript.text);
				setHasEdits(false);
				return;
			}
			await fetch("/api/external-transcripts", {
				method: "PATCH",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					provider: file.provider,
					providerFileId: persistId,
					sourceId: file.sourceId,
					filename: file.name,
					contentType: file.contentType,
					status: "done",
					transcript,
				}),
			});
			await deleteTranscriptEdits(editSourceType(file), persistId);
			setSharedWords(words);
			setFallbackText(transcript.text);
			setHasEdits(false);
		} finally {
			setApplying(false);
		}
	}, [file, persistId, meta, words]);

	if (!file) return null;

	// The parent hears the playhead on the source clock: a split source plays
	// one part at a time, each from its own zero.
	const handleTimeUpdate = (event: React.SyntheticEvent<HTMLMediaElement>) => {
		onTimeUpdate();
		onTimeChange?.(file, event.currentTarget.currentTime + timeOffsetSec);
		const until = playUntilRef.current;
		if (until != null && event.currentTarget.currentTime >= until) {
			playUntilRef.current = null;
			event.currentTarget.pause();
		}
	};
	const seekToPending = (el: HTMLMediaElement) => {
		const sec = pendingSeekRef.current;
		if (sec === null) return;
		pendingSeekRef.current = null;
		const local = sec - timeOffsetSec;
		if (!(local > 0)) return;
		// Past this media's end (a time in another part of a split source) is not
		// a place in it; it plays from its start.
		if (Number.isFinite(el.duration) && el.duration > 0 && local >= el.duration) {
			return;
		}
		el.currentTime = local;
		setLocalTime(local);
	};

	const mediaKey = `${sourcePreviewKey(file)}:part:${activePart?.fileId ?? partIndex}`;

	// Every clip from this preview goes through here, one idea per range.
	// A pipeline saved in this browser clips here, with no server: the same idea
	// groups, each with templates saved on this device (services/local-pipeline-clips.ts).
	const clipLocally = !!pipelineId && isLocalPipelineId(pipelineId);
	const clipRanges =
		pipelineId && file.fileId && clipLocally
			? async (ranges: Array<VisionClipRange & { fullVideo?: boolean }>) => {
					const sourceUrl = url ?? file.url;
					if (!sourceUrl) throw new Error(t("fileNotLoadedYet"));
					const { clipToLocalPipeline } = await import("../services/local-pipeline-clips");
					const out = await clipToLocalPipeline({
						pipelineId: pipelineId ?? "",
						file: { fileId: file.fileId ?? "", name: file.name ?? "Video", provider: file.provider },
						sourceUrl,
						ranges,
						words,
						durationSec: meta?.duration_sec ?? mediaDurationSec ?? undefined,
					});
					if (out.failed.length && !out.templates) throw new Error(out.failed[0].error);
					if (out.failed.length) toast.warning(t("someSizesNotMade"), out.failed.map((f) => f.title).join(", "));
				}
		: pipelineId && file.fileId
			? async (ranges: Array<VisionClipRange & { fullVideo?: boolean }>) => {
					const res = await fetch("/api/pipeline-apply-clip-ideas", {
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							pipelineId,
							force: true,
							ideas: ranges.map((range) => ({
								fileId: file.fileId,
								provider: file.provider,
								sourceName: file.name,
								sourceUrl: url ?? file.url,
								sourceId: file.sourceId,
								startSec: range.startSec,
								endSec: range.endSec,
								text: range.text,
								title: range.fullVideo ? file.name : (range.title ?? range.text.slice(0, 80)),
													isFullVideo: range.fullVideo === true,
							})),
						}),
					});
					const body = (await res.json().catch(() => ({}))) as {
						error?: string;
					};
					if (!res.ok) throw new Error(body.error || t("couldNotClip"));
				}
			: undefined;

	// The open template's timeline, when this preview sits inside the editor.
	const editorPage = typeof window !== "undefined" && /\/media\/editor\/[^/]+/.test(window.location.pathname);
	// A file on This computer goes in as the library's own add does, linked to
	// its file and with its bytes filed once (services/local-source-timeline.ts),
	// at the playhead; a guest's editor takes it too. It used to go in by its
	// `blob:` URL, which no save keeps.
	const localFileId = file.provider === "Local" && file.fileId ? file.fileId : null;
	const addRangeToTimeline =
		localFileId && editorTakesLocalFiles()
			? async (range: VisionClipRange) => {
					const { addSourceFileToTimeline } = await import("../services/source-timeline-add");
					const added = await addSourceFileToTimeline(
						{ provider: "Local", fileId: localFileId, name: file.name },
						{
							trimStart: range.startSec,
							duration: range.endSec - range.startSec,
						},
					);
					if (!added.ok) throw new Error(added.error);
					if (added.warning) toast.warning(t("addedNotStored"), added.warning);
				}
			: (url ?? file.url) && editorPage
				? async (range: VisionClipRange) => {
						const [ops, { useProjectStore }, { keepAddedMediaLasting }] = await Promise.all([
							import("../services/mcp-editor-ops"),
							import("../stores/project-store"),
							import("../services/source-timeline-add"),
						]);
						// A link that expires is kept by a copy, as a drop keeps it.
						// persistId can name the file holding the transcript; the copy is of the file played.
						await keepAddedMediaLasting(
							{
								kind: "video",
								src: url ?? file.url,
								start: useProjectStore.getState().project.timeline.duration ?? 0,
								trimStart: range.startSec,
								duration: range.endSec - range.startSec,
								provider: file.provider,
								sourceFileId: persistId,
							},
							(args) => ops.editorAddMedia(args),
						);
					}
				: undefined;
	// A file only this browser holds has its own control (localTranscribe below).
	const canTranscribe =
		(kind === "video" || kind === "audio") &&
		Boolean(file.provider && file.fileId) &&
		file.provider !== "Local" &&
		/^https?:/i.test(transcribeUrl);
	const showTranscript =
		!embedded &&
		kind !== "image" &&
		kind !== "text" &&
		kind !== "pdf" &&
		kind !== "sheet" &&
		(transcriptLoading ||
			words.length > 0 ||
			!!fallbackText ||
			canTranscribe ||
			!!transcriptError ||
			// A local file being transcribed: the column opens at the press, not at the first chunk.
			localTranscribeJob != null);
	// Transcribe for a file on this computer runs here, in this tab; it sits in
	// the vision index row (or above the transcript when there is no vision).
	const localCanTranscribe =
		file.provider === "Local" && Boolean(file.fileId) && (kind === "video" || kind === "audio") && /^(blob:|https?:)/i.test(transcribeUrl);
	// `wiring`: "Make this file fully searchable" mounting this same control to press it (FullySearchableButton.tsx).
	const localTranscribeControl = (wiring?: TranscribeWiring) => (
		<LocalTranscribeControl fileId={file.fileId ?? ""} url={transcribeUrl} mediaType={kind === "audio" ? "audio" : "video"} wiring={wiring} />
	);
	const localTranscribe =
		localCanTranscribe &&
		// Words so far (a run going, or one cut short) keep it: it shows the count or a resume.
		transcriptStatus !== "done" &&
		!transcriptLoading
			? localTranscribeControl()
			: null;
	const previewTranscribeControl = (wiring?: TranscribeWiring) =>
		kind === "video" || kind === "audio" ? (
			<PreviewTranscribeControl
				key={`${transcribeProvider}:${transcribeTarget}`}
				provider={transcribeProvider}
				fileId={transcribeTarget}
				sourceId={file.sourceId}
				name={transcribeName}
				mediaType={kind}
				url={transcribeUrl}
				parts={parts}
				onSaved={() => setTranscriptReload((n) => n + 1)}
				onRun={(run) => {
					if (run === "started") runningHere.current = logicalKey;
					else if (run === "ended") {
						if (runningHere.current === logicalKey) runningHere.current = null;
						// Its own words are not another machine's still arriving.
						growth.current = null;
					} else setTranscriptReload((n) => n + 1);
				}}
				stoppedAt={unfinished && unfinished.total > 0 ? unfinished : null}
				onCloudJob={(jobId) => setTranscribe({ phase: "running", message: jobId })}
				onCloud={() => void startTranscribe()}
				wiring={wiring}
			/>
		) : null;

	// Where the transcript stands, for "Make this file fully searchable": done when the control above would not be offered for want of words.
	const isLocalFile = file.provider === "Local";
	const cloudHasIt = transcribe.phase === "starting" || transcribe.phase === "running";
	const transcriptReady = isLocalFile ? transcriptStatus === "done" : !unfinished && (words.length > 0 || !!fallbackText);
	const transcriptRunning = isLocalFile
		? localTranscribeJob != null
		: cloudHasIt || (unfinished ? unfinished.growing : transcriptStatus === "processing");
	// Words of a run that stopped: Resume sits where a local file's does, beside them.
	const stoppedTranscribe =
		canTranscribe && unfinished && !unfinished.growing && !cloudHasIt && !transcriptLoading && words.length > 0
			? previewTranscribeControl()
			: null;
	// Words still arriving from another machine or tab: said beside them, with no button that would do the work twice.
	const arriving =
		!isLocalFile && unfinished?.growing && words.length > 0 ? (
			<span role="status" className="text-11px text-text-secondary">
				{tSources("sourcesTab.transcriber.transcribing")}
			</span>
		) : null;
	const rowTranscribe = localTranscribe ?? stoppedTranscribe ?? arriving;
	const transcribeStep: SearchableTranscribe = {
		status: transcriptReady
			? "done"
			: transcriptLoading || transcriptStatus === ""
				? "unknown"
				: transcriptRunning
					? "running"
					: (isLocalFile ? localCanTranscribe : canTranscribe)
						? "todo"
						: "hidden",
		cloud: transcribe,
		render: (wiring) => (isLocalFile ? localTranscribeControl(wiring) : previewTranscribeControl(wiring)),
		onActive: setSequenceTranscribing,
	};

	const header = (
		<div
			className={`${visionActive ? "sticky top-0 bg-background-secondary" : "relative"} z-20 flex items-center justify-between px-5 py-4 border-b border-border shrink-0 min-w-0 w-full`}
		>
			<div className="flex items-center gap-2 min-w-0 flex-1">
				<Eye size={16} className="text-primary shrink-0" />
				{embedded ? (
					<p className="text-2 font-bold text-text-primary tracking-tight truncate" title={file.name}>
						{shownFileName(file.name)}
					</p>
				) : (
					<DialogTitle className="text-2 font-bold text-text-primary tracking-tight truncate" title={file.name}>
						{shownFileName(file.name)}
					</DialogTitle>
				)}
				{canNav ? (
					<span className="text-11px text-text-muted tabular-nums shrink-0">
						{index + 1} / {siblings.length}
					</span>
				) : null}
			</div>
			{kind === "image" && pipelineId && url ? (
				<ImageTemplatePanel
					pipelineId={pipelineId}
					imageUrl={url}
					imageName={file.name}
					width={naturalSize.w}
					height={naturalSize.h}
				/>
			) : null}
			{/* The whole file, whatever its source, as the row's own button adds it. */}
			{!embedded ? (
				<SourceAddToTimelineButton
					file={sourceFileRef(file.provider, file.sourceId, {
						id: file.fileId ?? "",
						name: file.name,
						url: file.url,
						contentType: file.contentType,
					})}
					variant="label"
				/>
			) : null}
			{canEditSourceInDocument(file) ? (
				<button
					type="button"
					onClick={() => {
						openSourceInDocumentEditor(file);
					}}
					title={t("editInDocumentEditor")}
					className="flex items-center gap-1.5 px-2.5 h-8 mr-1 rounded-lg text-1 font-medium text-text-primary hover:bg-background-elevated transition-colors shrink-0"
				>
					<Pencil size={13} />
					{t("edit")}
				</button>
			) : null}
			<button
				type="button"
				data-tour="source-file-preview-close"
				onClick={onClose}
				title={t("close")}
				className="flex items-center justify-center w-8 h-8 rounded-lg text-text-muted hover:text-text-primary hover:bg-background-elevated transition-colors shrink-0"
			>
				<X size={16} />
			</button>
		</div>
	);

	// The dialog sizes to its content, and the player is taken out of flow
	// (absolute). Without a floor the stage height is 0 and a split part is a
	// black strip under the title — the part buttons still render below it.
	const mediaStage = kind === "video" || kind === "image";
	const body = (
		<div
			className={`relative p-4 flex-1 flex items-center justify-center min-w-0 w-full overflow-hidden ${
				!embedded && mediaStage ? (visionActive ? "min-h-[max(200px,28vh)]" : "min-h-[max(240px,40vh)]") : "min-h-0"
			} ${
				kind === "text" || kind === "pdf" || kind === "sheet"
					? "bg-background-secondary"
					: "bg-black"
			}`}
		>
			{canNav ? <SourcePreviewChevrons onPrev={goPrev} onNext={goNext} /> : null}
			{loading && (
				<div className="flex items-center gap-2 text-2 text-gray-11 py-12">
					<Loader2 size={16} className="animate-spin" />
					{t("loadingPreview")}
				</div>
			)}
			{!loading && error && (
				<p className="text-2 text-red-11 py-12 px-4 text-center">{error}</p>
			)}
			{!loading && url && kind === "video" && (
				<div ref={stageRef} className="absolute inset-4 min-h-0 min-w-0 overflow-hidden">
					<div
						className="absolute max-h-full max-w-full"
						style={
							frame
								? {
										width: frame.width,
										height: frame.height,
										left: "50%",
										top: "50%",
										transform: "translate(-50%, -50%)",
									}
								: { inset: 0 }
						}
					>
						{/* eslint-disable-next-line jsx-a11y/media-has-caption */}
						<video
							key={mediaKey}
							ref={(el) => {
								mediaRef.current = el;
								setOverlayVideo(el);
							}}
							src={url}
							controls
							autoPlay
							onLoadedMetadata={(event) => {
								const video = event.currentTarget;
								if (video.videoWidth > 0 && video.videoHeight > 0) {
									setMediaAspect(video.videoWidth / video.videoHeight);
									setNaturalSize({ w: video.videoWidth, h: video.videoHeight });
								}
								setMediaDurationSec(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null);
								seekToPending(video);
							}}
							onTimeUpdate={handleTimeUpdate}
							className="h-full w-full rounded-md object-contain bg-black"
						/>
						<SourceObjectOverlay video={overlayVideo} active={liveBoxes} />
						{savedBoxes ? (
							<VisionBoxOverlay
								video={overlayVideo}
								rows={visionDetails.rowsNear}
								stepSec={visionDetails.overview?.stepSec}
								frame={boxFrame}
								textFrame={visionDetails.overview?.textFrame}
								toggles={boxToggles}
							/>
						) : null}
						{visionActive ? (
							<VisionReframeOverlay video={overlayVideo} frame={boxFrame} reframe={reframe} track={reframeTrack} />
						) : null}
					</div>
				</div>
			)}
			{!loading && url && kind === "audio" && (
				// eslint-disable-next-line jsx-a11y/media-has-caption
				<audio
					key={mediaKey}
					ref={mediaRef as React.RefObject<HTMLAudioElement>}
					src={url}
					controls
					autoPlay
					onLoadedMetadata={(event) => seekToPending(event.currentTarget)}
					onTimeUpdate={handleTimeUpdate}
					className="w-full"
				/>
			)}
			{!loading && url && kind === "image" && (
				<div ref={stageRef} className="absolute inset-4 flex min-h-0 min-w-0 items-center justify-center overflow-hidden">
					{/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: onLoad only measures the image's natural size for the frame; not a user interaction */}
					<img
						key={mediaKey}
						src={url}
						alt={file.name}
						onLoad={(event) => {
							const img = event.currentTarget;
							if (img.naturalWidth > 0 && img.naturalHeight > 0) {
								setMediaAspect(img.naturalWidth / img.naturalHeight);
								setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
							}
						}}
						className="max-h-full max-w-full rounded-md object-contain bg-black"
						style={
							frame
								? { width: frame.width, height: frame.height, maxWidth: "100%", maxHeight: "100%" }
								: { maxHeight: "100%", maxWidth: "100%" }
						}
					/>
				</div>
			)}
			{!loading && url && kind === "pdf" && (
				<iframe
					key={mediaKey}
					title={file.name}
					src={url}
					className="w-full h-full min-h-0 rounded-md bg-white"
				/>
			)}
			{!loading && kind === "text" && textBody != null && (
				<pre className="w-full h-full min-h-0 overflow-auto text-13px leading-relaxed text-text-primary whitespace-pre-wrap break-words font-sans bg-background-elevated rounded-md p-4 text-left">
					{textBody}
				</pre>
			)}
			{!loading && kind === "sheet" && sheetTabs && (
				<div className="w-full h-full min-h-0 flex flex-col text-left">
					{sheetTabs.length > 1 ? (
						<div className="flex gap-1 mb-2 flex-wrap shrink-0">
							{sheetTabs.map((tab, i) => (
								<button
									key={`${tab.name}-${i}`}
									type="button"
									onClick={() => setSheetTab(i)}
									className={`text-10px px-2 py-0.5 rounded-md border ${
										i === sheetTab
											? "bg-primary/20 text-primary border-primary/40"
											: "border-border text-text-muted hover:text-text-primary"
									}`}
								>
									{tab.name}
								</button>
							))}
						</div>
					) : null}
					<div className="overflow-auto rounded-md border border-border bg-background-elevated">
						<table className="text-11px text-text-primary border-collapse min-w-full">
							<tbody>
								{(sheetTabs[sheetTab]?.rows ?? []).map((row, ri) => (
									<tr key={ri} className={ri === 0 ? "bg-background-tertiary" : undefined}>
										{row.map((cell, ci) => (
											<td
												key={ci}
												className="border border-border px-2 py-0.5 whitespace-nowrap max-w-[16rem] truncate"
											>
												{cell}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
						{(sheetTabs[sheetTab]?.rows.length ?? 0) === 0 ? (
							<p className="text-11px text-text-muted px-3 py-6">{t("emptySheet")}</p>
						) : null}
					</div>
				</div>
			)}
		</div>
	);

	const partSwitcher =
		!embedded && playable.length > 1 && !siblingsCoverParts ? (
			<div className="flex items-center gap-1.5 px-4 py-2 border-t border-border bg-background-secondary">
				<span className="text-10px text-text-muted">{t("part")}</span>
				{playable.map((_, i) => (
					<button
						key={playable[i].fileId || i}
						type="button"
						onClick={() => setPartIndex(i)}
						className={`text-10px min-w-[1.5rem] px-1.5 py-0.5 rounded-md border tabular-nums ${
							i === partIndex
								? "bg-primary/20 text-primary border-primary/40"
								: "border-border text-text-muted hover:text-text-primary hover:bg-background-elevated"
						}`}
					>
						{i + 1}
					</button>
				))}
				<span className="text-10px text-text-muted">{t("ofParts", { count: playable.length })}</span>
			</div>
		) : null;

	const pane = showTranscript ? (
		<SyncedTranscriptPane
			words={displayWords}
			fallbackText={
				displayWords.length > 0 || playable.length > 1 ? undefined : fallbackText
			}
			globalCurrentTime={localTime + timeOffsetSec}
			timeOffsetSec={timeOffsetSec}
			loading={transcriptLoading}
			loadError={transcriptError}
			onRetryLoad={() => setTranscriptReload((n) => n + 1)}
			transcribing={
				transcribe.phase === "starting" ||
				transcribe.phase === "running" ||
				transcriptStatus === "processing" ||
				localTranscribeJob != null ||
				sequenceTranscribing
			}
			transcribeError={transcribe.phase === "error" ? (transcribe.message ?? null) : null}
			transcribeControl={
				canTranscribe && words.length === 0 && !fallbackText && (kind === "video" || kind === "audio")
					? (previewTranscribeControl() ?? undefined)
					: undefined
			}
			hasEdits={hasEdits}
			saving={saving}
			applying={applying}
			onSeek={seekLocal}
			durationSec={meta?.duration_sec}
			onClipSelection={
				clipRanges
					? (range) => clipRanges([range])
					: undefined
			}
			fill={visionActive}
			selectionRange={visionActive ? selection : undefined}
			onSelectionChange={visionActive ? setSelection : undefined}
			speakerTurns={visionActive ? speakerTurns : undefined}
			speakerThumbs={visionActive ? voiceThumbs : undefined}
			onChangeWords={(slice) => {
				if (activePart && parts && parts.length > 1) {
					setWords(
						replaceWordsInRange(
							words,
							activePart.startSec,
							activePart.endSec,
							slice,
						),
					);
				} else {
					setWords(slice);
				}
			}}
			onSave={() => persistPersonal(words)}
			onRevert={() => revertEdits()}
			onApply={() => applyEveryone()}
			onEditingChange={(editing) => {
				if (editing) mediaRef.current?.pause();
			}}
		/>
	) : null;

	const replay =
		file && (kind === "image" || kind === "video") && (url || file.url) ? (
			<ReplayTakeControls
				source={{ url: url ?? file.url }}
				className="px-4 py-2 border-t border-border bg-background-secondary"
			/>
		) : null;

	const below =
		visionActive && visionRef ? (
			<div className="shrink-0">
				{replay}
				{partSwitcher}
				<VisionWorkbench
					file={{
						provider: visionRef.provider,
						fileId: visionRef.fileId,
						sourceId: visionRef.sourceId,
						name: file.name,
						url: url ?? file.url,
						contentType: file.contentType,
					}}
					details={visionDetails}
					snapshot={visionSnapshot}
					mediaDurationSec={mediaDurationSec}
					timeSec={localTime}
					timeOffsetSec={timeOffsetSec}
					onSeek={seekFromVision}
					onPlayRange={playRange}
					words={displayWords}
					selection={selection}
					onSelectionChange={setSelection}
					transcript={pane}
					rowControl={sequenceTranscribing ? null : rowTranscribe}
					transcribeStep={transcribeStep}
					clipRanges={clipRanges}
					addToTimeline={addRangeToTimeline}
					toggles={boxToggles}
					onTogglesChange={changeBoxToggles}
					video={overlayVideo}
					frame={boxFrame}
					sourceSize={{ width: naturalSize.w, height: naturalSize.h }}
					reframe={reframe}
					onReframeChange={setReframe}
					reframeTrack={reframeTrack}
					onOpenFile={onOpenAt ? openElsewhere : undefined}
				/>
			</div>
		) : (
			<div className="shrink-0 max-h-[46vh] overflow-y-auto">
				{replay}
				{partSwitcher}
				{rowTranscribe ? <div className="border-t border-border px-5 py-2">{rowTranscribe}</div> : null}
				{pane}
			</div>
		);

	if (embedded) {
		return (
			<div className="absolute inset-0 z-10 flex min-h-0 min-w-0 max-w-full flex-col bg-background-secondary overflow-hidden">
				{header}
				{body}
				{replay ? <div className="shrink-0">{replay}</div> : null}
			</div>
		);
	}

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			{/* The scrollbar's room is kept free: one appearing as a selection starts rewraps the transcript under the pointer. */}
			<DialogContent
				data-tour="source-file-preview"
				className={`${
					visionActive
						? "max-w-6xl top-[2dvh] max-h-[96dvh] md:top-[10vh] md:max-h-[90vh] overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]"
						: "max-w-3xl top-[10vh] max-h-[90vh] overflow-hidden"
				} min-w-0 p-0 gap-0 translate-y-0 bg-background-secondary border-border rounded-2xl flex flex-col`}
				hideCloseButton
			>
				{header}
				{body}
				{below}
			</DialogContent>
		</Dialog>
	);
};

export default SourceFilePreviewDialog;
