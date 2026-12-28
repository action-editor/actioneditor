"use client";

/**
 * TranscribeButton + InlineTranscriptViewer + EditableTranscriptViewer
 *
 * Features:
 * - Browser-based Whisper STT on any media URL
 * - Chunked transcription (~3-min segments) with progress saving & resume
 * - First-load model download notice
 * - Editable transcript with timestamp-aware editing
 * - Personal edit layer (user edits don't affect shared transcript)
 * - Overlap detection + highlighting
 * - beforeunload warning during transcription
 */

import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslations } from "use-intl";
import { desktopBridge } from "@/lib/desktop/bridge";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { browserFallbackAllowed, isMachineUnavailable, withBrowserAllowed } from "@/lib/desktop/machine-fallback";
import { desktopCaptionsReady } from "@/lib/desktop/native-transcribe";
import { reportDeviceActivity } from "@/lib/device/activity";
import {
	transcribeMediaUrl,
	transcribeMultiPart,
	type TranscribePartInput,
	type TranscribeProgress,
	type TranscriptWord,
	type TranscriptResult,
	type ChunkProgress,
} from "@/lib/transcript/browser";
import type { PageTranscribeResume } from "@/lib/transcript/page-resume";
import { transcribeStatusMessage } from "@/lib/transcript/status";
import { getEditorHost } from "@/packages/editor-host";
import { phoneNeedsCloud } from "@/lib/device/phone-local-ai";
import { localFailureGoesToCloud } from "@/lib/transcript/stt-model";
import { deleteTranscriptEdits, loadTranscriptEdits, saveTranscriptEdits } from "@/lib/transcript/edits-client";
import { normalizeTranscriptWords } from "@/lib/transcript/words";
import { offerCloudToGuest } from "@/lib/browser-ai/device-refused";
import { forgetDownloadDeclines } from "@/lib/browser-ai/download-consent";
import { speechModelFailure } from "@/lib/speech/model-errors";
import { beginLocalTranscribeHandoff, type LocalTranscribeHandoff } from "@/lib/transcript/handoff-client";
import { cloudFromCapabilities, routeGoesToCloudFirst } from "@/lib/browser-ai/run-on";
import { pickedTranscribeMachine } from "@/lib/transcript/machine-pick";
import type { LinkedSpace } from "@/lib/node-link/browser-spaces";
import { siteGpuShown } from "@/lib/site/site-gpu";
import { trialFree, trialLeft } from "@/lib/plan/trial-meter";
import { loadSiteCloudOffers, siteCloudForMe, siteCloudOfferKnown, useSiteCloudOffer } from "@/packages/actioneditor-editor/services/site-gpu-offer";
import { TranscribeRunOn } from "@/packages/actioneditor-editor/components/RunOnChoice";
import { useSettingsStore } from "@/packages/actioneditor-editor/stores/settings-store";
import { useUIStore } from "@/packages/actioneditor-editor/stores/ui-store";

// ─── Types ───────────────────────────────────────────────────────────────────

// The transcription core (fetch → decode → chunked Whisper → gap fill) lives in
// lib/transcript/browser.ts so the MCP `source_transcribe` tool shares it.
export type { TranscriptWord, TranscriptResult, ChunkProgress, TranscribePartInput };

export type TranscribePhase =
	| "idle"
	| "confirm-download"
	| "loading-model"
	| "fetching"
	| "extracting"
	| "transcribing"
	| "done"
	| "error"
	/** The local run failed; asking whether to spend a free cloud transcription on it. */
	| "trial-offer";

/**
 * One mounted button's press and its Stop, for a caller that presses it itself
 * (the previewer's "Make this file fully searchable"). `start` is the button's
 * own click; it resolves when that click's work has ended or is waiting on the
 * person (the download notice, the free-credit offer).
 */
export interface TranscribeActions {
	start: () => Promise<void>;
	cancel: () => void;
}

/** What such a caller hands a Transcribe control: where to put the actions, and where to hear how it goes. */
export interface TranscribeWiring {
	actions?: React.MutableRefObject<TranscribeActions | null>;
	/** The button's phase, and its error text while it shows one. */
	onPhase?: (phase: TranscribePhase, error: string | null) => void;
	/** A finished transcript's word count, before it is saved. */
	onResult?: (words: number) => void;
}

interface FetchProgress {
	loaded: number;
	total: number | null;
}

interface TranscribeButtonProps {
	url: string;
	mediaType: "video" | "audio";
	/**
	 * When the source was too large to upload in one piece it was split into
	 * overlapping parts (see lib/bulk-generate/source-parts.ts). Pass the ordered
	 * manifest and each part is transcribed then merged into ONE global-time
	 * transcript — otherwise `url` (part 1) would only cover the opening slice.
	 */
	parts?: TranscribePartInput[];
	/** Global duration across all parts, used to stamp the merged transcript. */
	totalDurationSec?: number | null;
	onComplete?: (result: TranscriptResult) => void;
	onError?: (error: string) => void;
	/** Called after each chunk (or part) completes for progress saving. */
	onChunkComplete?: (progress: ChunkProgress) => void;
	/**
	 * When set, a closed window releases this job so the cloud machine
	 * finishes from the chunks already saved.
	 */
	handoff?: { tool: string; args: Record<string, unknown> };
	/** Fired when a local failure released this job for the cloud to finish. */
	onCloudJob?: (jobId: string) => void;
	/** Fired when a run starts (true) and when it ends, however it ends (false). */
	onBusyChange?: (busy: boolean) => void;
	existingStatus?: "none" | "done" | "failed" | "processing";
	/** How far a run that stopped got, for the note beside Resume. The run itself carries on from loadResume. */
	completedChunks?: number;
	completedChunksTotal?: number;
	/**
	 * What a run that stopped had saved. Read at the press, not before: another
	 * tab or machine may have got further since the list was drawn.
	 */
	loadResume?: (signal: AbortSignal) => Promise<PageTranscribeResume | null>;
	label?: string;
	compact?: boolean;
	/** A phone: shown only while one of the person's machines is picked, as this browser cannot hold Whisper. */
	deviceOff?: boolean;
	/** Filled with this button's press and Stop while it is mounted (TranscribeActions). */
	actions?: TranscribeWiring["actions"];
	onPhase?: TranscribeWiring["onPhase"];
}

// ─── Constants ───────────────────────────────────────────────────────────────

const MODEL_READY_KEY = "whisper_model_ready";

/** Each phase's button label: pipelineSources.transcribeButton.phases.<key>. */
const PHASE_LABELS: Record<TranscribePhase, "transcribe" | "loadingModel" | "fetching" | "extracting" | "transcribing" | "done" | "error"> = {
	idle: "transcribe",
	"confirm-download": "transcribe",
	"loading-model": "loadingModel",
	fetching: "fetching",
	extracting: "extracting",
	transcribing: "transcribing",
	done: "done",
	error: "error",
	"trial-offer": "transcribe",
};

/** The pending trial offer's message when the plan has no cloud transcription; compared, so English. */
const CLOUD_NOT_ON_PLAN = "Cloud transcription is not on your plan";

/** The Transcription route as stored now (Settings → AI Models, or a Run on choice). */
function transcribeRouteNow() {
	return useSettingsStore.getState().browserAi?.transcribeInBrowser;
}

/** Whether this account's plan has cloud processing, as the Run on choice reads it. */
function cloudContextNow() {
	const ui = useUIStore.getState();
	const guest = ui.sessionMode === "guest";
	const cloud = cloudFromCapabilities(guest, ui.capabilities);
	// Whether the site offers its cloud for transcription (lib/site/site-gpu.ts) and the free credits left for it.
	return { guest, cloud, cloudShown: siteGpuShown(siteCloudOfferKnown("transcribe"), cloud), creditsLeft: trialLeft("cloud_transcribe") };
}

// ─── TranscribeButton ────────────────────────────────────────────────────────

export function TranscribeButton({
	url,
	mediaType,
	parts,
	totalDurationSec,
	onComplete,
	onError,
	onChunkComplete,
	handoff,
	onCloudJob,
	onBusyChange,
	existingStatus = "none",
	completedChunks = 0,
	completedChunksTotal = 0,
	loadResume,
	label,
	compact = false,
	deviceOff = false,
	actions,
	onPhase,
}: TranscribeButtonProps) {
	const t = useTranslations("pipelineSources.transcribeButton");
	const [phase, setPhase] = useState<TranscribePhase>(
		existingStatus === "done" ? "done" : "idle",
	);
	const [error, setError] = useState<string | null>(null);
	const [chunkProgress, setChunkProgress] = useState({
		done: completedChunks,
		total: completedChunksTotal,
	});
	const [partProgress, setPartProgress] = useState({ index: 0, total: 0 });
	const [fetchProgress, setFetchProgress] = useState<FetchProgress>({ loaded: 0, total: null });
	const transcribingRef = useRef(false);
	// The run outlives an unmount (its saves carry on), so it reports its own end.
	const onBusyChangeRef = useRef(onBusyChange);
	onBusyChangeRef.current = onBusyChange;
	const abortRef = useRef<AbortController | null>(null);
	// The person agreed to Whisper's download on this button's own notice: the
	// shared question (lib/browser-ai/download-consent.ts) does not ask again.
	const downloadAgreedRef = useRef(false);
	const userCancelledRef = useRef(false);
	/** The failed run waiting on the user's answer to the free-credit offer. */
	const trialOfferRef = useRef<{ handoff: LocalTranscribeHandoff; message: string } | null>(null);
	const [trialOffer, setTrialOffer] = useState<{ remaining: number } | null>(null);
	// Where it runs, beside the button. Cloud is in the list where it could take this
	// file (a source the account keeps), and for a guest, whom it shows what an account adds.
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const showRunOn = Boolean(handoff) || guest;
	// Whether the site's cloud is open to this account at all: where it is not, nothing here names it.
	const capabilities = useUIStore((s) => s.capabilities);
	const cloudShown = siteGpuShown(useSiteCloudOffer("transcribe"), cloudFromCapabilities(guest, capabilities));
	// A signed-in person's file that only this computer has: no cloud in the list.
	const cloudOff = !showRunOn;
	/** The machine of the person's own this run is on, and what it is doing. */
	const [machineStep, setMachineStep] = useState<string | null>(null);
	const [onMachineRun, setOnMachineRun] = useState(false);
	/** The error is a chosen machine's: shown whole, since it says what to do next. */
	const [machineFailed, setMachineFailed] = useState(false);
	/** The machine said no: offer the browser for this one run. */
	const [machineRefused, setMachineRefused] = useState(false);

	// Sync phase when existingStatus changes after initial render
	// (e.g. parent fetches transcript status asynchronously)
	useEffect(() => {
		if (existingStatus === "done" && phase === "idle") {
			setPhase("done");
		}
	}, [existingStatus, phase]);

	// Report what this device is doing (shown in the editor's Devices panel).
	// Only the active work phases count as busy; everything else is idle. Labels
	// are deduped in reportDeviceActivity, so transitions between busy phases
	// don't churn. Clearing on unmount is handled separately below.
	useEffect(() => {
		const busy =
			phase === "loading-model" ||
			phase === "fetching" ||
			phase === "extracting" ||
			phase === "transcribing";
		reportDeviceActivity(busy ? `Transcribing ${mediaType === "audio" ? "audio" : "a video"}` : null);
	}, [phase, mediaType]);

	useEffect(() => () => reportDeviceActivity(null), []);

	// beforeunload warning while transcribing
	useEffect(() => {
		if (!transcribingRef.current) return;
		const handler = (e: BeforeUnloadEvent) => {
			e.preventDefault();
			e.returnValue = "";
		};
		window.addEventListener("beforeunload", handler);
		return () => window.removeEventListener("beforeunload", handler);
	}, [phase]);

	// The Stop here and the X on this transcription's row in the work list.
	const handleCancel = useCallback(() => {
		userCancelledRef.current = true;
		abortRef.current?.abort();
		abortRef.current = null;
		transcribingRef.current = false;
		setPhase("idle");
		setError(null);
		setFetchProgress({ loaded: 0, total: null });
		setPartProgress({ index: 0, total: 0 });
	}, []);

	/** "Run on" names one of the person's own machines: it runs there, or says why it could not. */
	const runOnOwnMachine = useCallback(
		async (space: LinkedSpace) => {
			const machine = space.name || t("yourMachine");
			const controller = new AbortController();
			abortRef.current = controller;
			userCancelledRef.current = false;
			transcribingRef.current = true;
			onBusyChangeRef.current?.(true);
			setError(null);
			setMachineRefused(false);
			setMachineFailed(false);
			setOnMachineRun(true);
			setMachineStep(null);
			setFetchProgress({ loaded: 0, total: null });
			setChunkProgress({ done: 0, total: 0 });
			setPartProgress({ index: 0, total: 0 });
			setPhase("fetching");
			try {
				const { transcribeOnMachine } = await import("@/packages/actioneditor-editor/services/peer-transcribe");
				const result = await transcribeOnMachine({
					space,
					url,
					mediaType,
					parts,
					totalDurationSec,
					signal: controller.signal,
					onCancel: handleCancel,
					onProgress: (p) => {
						if (controller.signal.aborted) return;
						setPartProgress({ index: p.part, total: p.parts });
						setPhase(p.phase === "fetching" || p.phase === "extracting" ? p.phase : "transcribing");
						setMachineStep(
							p.phase === "waking"
								? t("machineWaking", { machine })
								: p.phase === "sending"
									? t("machineSending", { machine })
									: p.phase === "transcribing"
										? t("machineTranscribing", { machine })
										: null,
						);
					},
				});
				if (controller.signal.aborted) return;
				setPhase("done");
				onComplete?.(result);
			} catch (err) {
				// Stopped here: handleCancel has put the button back.
				if (controller.signal.aborted) return;
				// Not onError: the rows hand a local failure to the cloud, and the person chose this machine.
				const silent = space.kind === "desktop" && err instanceof Error && err.name === "SpaceUnreachableError";
				const reason = silent ? t("machineNoAnswer") : (err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, "");
				setPhase("error");
				setMachineFailed(true);
				setError(t("machineFailed", { machine, reason }));
			} finally {
				if (abortRef.current === controller) {
					abortRef.current = null;
					transcribingRef.current = false;
				}
				setMachineStep(null);
				setOnMachineRun(false);
				onBusyChangeRef.current?.(false);
			}
		},
		[url, mediaType, parts, totalDurationSec, onComplete, handleCancel, t],
	);

	const handleTranscribe = useCallback(async () => {
		const busy =
			phase === "loading-model" ||
			phase === "fetching" ||
			phase === "extracting" ||
			phase === "transcribing";
		if (busy) return;
		const own = pickedTranscribeMachine();
		if (own) return runOnOwnMachine(own);
		setMachineFailed(false);

		// A guest on a phone whose browser cannot hold Whisper is told so, with the
		// cloud as an option, before anything downloads.
		if (!getEditorHost().compute.cloud && phoneNeedsCloud("whisper")) return;

		// "Run on: Cloud" (here or Settings → AI Models, Transcription): the cloud
		// takes it from the start, with nothing downloaded to this device.
		if (handoff && getEditorHost().compute.cloud) await loadSiteCloudOffers();
		if (handoff && getEditorHost().compute.cloud && routeGoesToCloudFirst(transcribeRouteNow(), cloudContextNow())) {
			setError(null);
			const cloud = await beginLocalTranscribeHandoff(handoff);
			if (!cloud) {
				setPhase("error");
				setError(t("cloudDidNotTake"));
				return;
			}
			const release = await cloud.releaseAfterFailure({ offerTrial: true });
			if (release.released) {
				onCloudJob?.(cloud.jobId);
				setPhase("idle");
				return;
			}
			if (release.trialOffer) {
				trialOfferRef.current = { handoff: cloud, message: CLOUD_NOT_ON_PLAN };
				setTrialOffer({ remaining: release.trialOffer.remaining });
				setPhase("trial-offer");
				return;
			}
			// No cloud plan: the upgrade prompt is open.
			setPhase("error");
			setError(t("cloudNeedsPaidPlan"));
			return;
		}

		// First-load model notice. Not in the desktop app when its own captions
		// program is ready: nothing downloads there, so there is nothing to confirm.
		// On a machine that may not hand captions to the browser, there is no browser
		// download to confirm: the machine runs it or says why.
		const machineOnly = Boolean(desktopBridge()?.stt) && !browserFallbackAllowed();
		// The Claude artifact carries Whisper inside it: nothing downloads, so there is nothing to confirm.
		if (isClaudeArtifact()) downloadAgreedRef.current = true;
		else if (!machineOnly && !localStorage.getItem(MODEL_READY_KEY) && !(await desktopCaptionsReady())) {
			if (phase !== "confirm-download") {
				setPhase("confirm-download");
				return;
			}
		}

		// A click asks again about a download it was told no to a moment ago.
		forgetDownloadDeclines();
		const download = downloadAgreedRef.current ? "granted" : "ask";

		// A single-part manifest is just a plain source — no merging needed.
		const partList = parts && parts.length > 1 ? parts : null;

		transcribingRef.current = true;
		onBusyChangeRef.current?.(true);
		setPhase("loading-model");
		setError(null);
		setMachineRefused(false);
		setFetchProgress({ loaded: 0, total: null });
		setPartProgress({ index: 0, total: partList ? partList.length : 0 });

		const controller = new AbortController();
		abortRef.current = controller;
		// A guest has no cloud job to hand off to; the work stays in this tab.
		const cloudHandoff: LocalTranscribeHandoff | null =
			handoff && getEditorHost().compute.cloud ? await beginLocalTranscribeHandoff(handoff) : null;
		const resume = (await loadResume?.(controller.signal).catch(() => null)) ?? null;
		// A split source counts parts and a whole file chunks: each takes only its own kind.
		const savedParts = partList && resume?.unit === "parts" ? resume : null;
		const savedChunks = !partList && resume?.unit === "chunks" ? resume : null;

		const applyProgress = (p: TranscribeProgress) => {
			switch (p.phase) {
				case "loading-model":
					setPhase("loading-model");
					break;
				case "fetching":
					setPhase("fetching");
					setFetchProgress({
						loaded: p.loadedBytes ?? 0,
						total: p.totalBytes ?? null,
					});
					break;
				case "extracting":
					setPhase("extracting");
					break;
				case "transcribing":
					setPhase("transcribing");
					if (typeof p.chunksTotal === "number") {
						setChunkProgress({ done: p.chunksDone ?? 0, total: p.chunksTotal });
					}
					break;
				case "gap-fill":
					setPhase("transcribing");
					break;
			}
		};

		try {
			const result = partList
				? await transcribeMultiPart(partList, {
						mediaType,
						signal: controller.signal,
						onCancel: handleCancel,
						download,
						totalDurationSec,
						resume: savedParts
							? {
									partsDone: savedParts.startChunk,
									partsTotal: savedParts.chunksTotal,
									words: savedParts.words,
									language: savedParts.language,
								}
							: null,
						onProgress: (mp) => {
							setPartProgress({ index: mp.partIndex, total: mp.partsTotal });
							applyProgress(mp.inner);
						},
						// Persist the merged-so-far transcript after each part so an
						// interrupted run doesn't lose completed parts.
						onPartComplete: (mergedSoFar, partIndex) => {
							onChunkComplete?.({
								chunksDone: partIndex + 1,
								chunksTotal: partList.length,
								partialWords: mergedSoFar.words,
								unit: "parts",
								language: mergedSoFar.language,
							});
						},
					})
				: await transcribeMediaUrl({
						url,
						mediaType,
						signal: controller.signal,
						onCancel: handleCancel,
						download,
						...(savedChunks
							? {
									startChunk: savedChunks.startChunk,
									partialWords: savedChunks.words,
									partialChunksTotal: savedChunks.chunksTotal,
									language: savedChunks.language,
								}
							: {}),
						onProgress: applyProgress,
						onChunkComplete: (cp) => {
							setChunkProgress({ done: cp.chunksDone, total: cp.chunksTotal });
							cloudHandoff?.pulse(cp.chunksDone, cp.chunksTotal);
							onChunkComplete?.(cp);
						},
					});

			abortRef.current = null;
			localStorage.setItem(MODEL_READY_KEY, "1");
			transcribingRef.current = false;
			cloudHandoff?.finish();
			setPhase("done");
			onComplete?.(result);
		} catch (err) {
			abortRef.current = null;
			const isAbort = err instanceof DOMException && err.name === "AbortError";
			// Whisper not loading is said as that, with why and what to do
			// (lib/speech/model-errors.ts); the sentences below add to it.
			const modelFailure = isAbort ? null : speechModelFailure(err);
			const msg = isAbort
				? "Media download timed out or was cancelled"
				: (modelFailure?.message.replace(/\.$/, "") ?? (err instanceof Error ? err.message : String(err)));
			// What the person reads: the same reason, in their language when it is ours.
			const shown = isAbort ? t("downloadTimedOut") : msg;
			transcribingRef.current = false;
			if (userCancelledRef.current) {
				userCancelledRef.current = false;
				cloudHandoff?.cancel();
				return;
			}
			if (isMachineUnavailable(err)) {
				// The desktop app or AWS editor could not run it, and the browser may not.
				cloudHandoff?.cancel();
				setMachineRefused(true);
				setPhase("error");
				setError(err.message);
				onError?.(err.message);
				return;
			}
			if (modelFailure?.reason === "declined") {
				// "Not now" to the download is an answer: no cloud, no sign-up offer.
				cloudHandoff?.cancel();
				setPhase("error");
				setError(modelFailure.message);
				onError?.(modelFailure.message);
				return;
			}
			// Offered or sent to the site's cloud only where the site has one open to this account.
			const cloudOpen = await siteCloudForMe("transcribe");
			if (cloudOpen && getEditorHost().identity.promptForAccount) {
				// No cloud for a guest: the reason first, and the account as an option after it.
				cloudHandoff?.cancel();
				offerCloudToGuest(t("couldNotRunOnDevice"));
				setPhase("error");
				setError(t("signUpToFinish", { reason: shown }));
				onError?.(msg);
				return;
			}
			if (cloudOpen && cloudHandoff && localFailureGoesToCloud(msg)) {
				const release = await cloudHandoff.releaseAfterFailure({ offerTrial: true });
				if (release.released) {
					onCloudJob?.(cloudHandoff.jobId);
					setPhase("idle");
					return;
				}
				if (release.trialOffer) {
					// Never spent silently: the job waits while the user decides.
					trialOfferRef.current = { handoff: cloudHandoff, message: msg };
					setTrialOffer({ remaining: release.trialOffer.remaining });
					setPhase("trial-offer");
					return;
				}
				// No cloud plan: the upgrade prompt is open; show why it stopped.
				setPhase("error");
				setError(t("cloudFinishNeedsPaidPlan", { reason: shown }));
				onError?.(msg);
				return;
			}
			cloudHandoff?.cancel();
			setPhase("error");
			setError(modelFailure?.message ?? shown);
			onError?.(modelFailure?.message ?? msg);
		} finally {
			onBusyChangeRef.current?.(false);
		}
	}, [
		url,
		mediaType,
		parts,
		totalDurationSec,
		phase,
		loadResume,
		onComplete,
		onError,
		onChunkComplete,
		handoff,
		onCloudJob,
		handleCancel,
		runOnOwnMachine,
		t,
	]);

	const confirmDownload = useCallback(() => {
		setPhase("idle");
		downloadAgreedRef.current = true;
		// The next handleTranscribe call will proceed past the check
		localStorage.setItem(MODEL_READY_KEY, "pending");
		setTimeout(() => handleTranscribe(), 50);
	}, [handleTranscribe]);

	// The press and the Stop, for a caller that runs this button as one step of its own.
	const startRef = useRef(handleTranscribe);
	startRef.current = handleTranscribe;
	const onPhaseRef = useRef(onPhase);
	onPhaseRef.current = onPhase;
	useEffect(() => {
		onPhaseRef.current?.(phase, error);
	}, [phase, error]);
	useEffect(() => {
		if (!actions) return;
		const mine: TranscribeActions = {
			start: () => Promise.resolve(startRef.current()),
			cancel: () => {
				// A free-credit offer left unanswered is a no.
				const offer = trialOfferRef.current;
				if (offer) {
					trialOfferRef.current = null;
					setTrialOffer(null);
					offer.handoff.cancel();
					setPhase("idle");
					return;
				}
				if (transcribingRef.current) handleCancel();
				else setPhase((now) => (now === "confirm-download" ? "idle" : now));
			},
		};
		actions.current = mine;
		return () => {
			if (actions.current === mine) actions.current = null;
		};
	}, [actions, handleCancel]);

	// ─── Render ────────────────────────────────────────────────────────────────

	if (existingStatus === "done" && phase === "done") {
		return (
			<span
				className={`inline-flex items-center gap-1 rounded font-medium ${
					compact ? "text-1 px-1.5 py-0.5" : "text-2 px-2 py-1"
				} bg-green-a3 text-green-11`}
			>
				<span className="text-10px">●</span> {t("transcribed")}
			</span>
		);
	}

	const answerTrialOffer = async (accept: boolean) => {
		const pending = trialOfferRef.current;
		trialOfferRef.current = null;
		setTrialOffer(null);
		if (!pending) return setPhase("idle");
		if (accept && (await pending.handoff.releaseAfterFailure({ useTrial: true })).released) {
			onCloudJob?.(pending.handoff.jobId);
			setPhase("idle");
			return;
		}
		if (!accept) pending.handoff.cancel();
		setPhase("error");
		setError(
			t("cloudFinishNeedsPaidPlan", {
				reason: pending.message === CLOUD_NOT_ON_PLAN ? t("cloudNotOnPlan") : pending.message,
			}),
		);
		onError?.(pending.message);
	};

	if (phase === "trial-offer" && trialOffer) {
		// Bought credits are not called free.
		const creditsFree = trialFree("cloud_transcribe");
		return (
			<span className="inline-flex flex-col gap-1" data-trial-offer="cloud_transcribe">
				<span className={`${compact ? "text-1" : "text-2"} text-gray-11`}>
					{trialOfferRef.current?.message === CLOUD_NOT_ON_PLAN
						? t(creditsFree ? "trialOfferPlan" : "creditOfferPlan", { remaining: trialOffer.remaining })
						: t(creditsFree ? "trialOfferDevice" : "creditOfferDevice", { remaining: trialOffer.remaining })}
				</span>
				<span className="inline-flex gap-1.5">
					<button
						type="button"
						onClick={() => void answerTrialOffer(true)}
						className={`rounded-md border px-2 py-0.5 ${compact ? "text-1" : "text-2"} bg-blue-a3 text-blue-11 border-blue-a5 hover:bg-blue-a4 transition-colors`}
					>
						{t(creditsFree ? "useFreeCredit" : "useCredit")}
					</button>
					<button
						type="button"
						onClick={() => void answerTrialOffer(false)}
						className={`rounded-md border px-2 py-0.5 ${compact ? "text-1" : "text-2"} bg-gray-a2 text-gray-11 border-gray-a4 hover:bg-gray-a3 transition-colors`}
					>
						{t("noThanks")}
					</button>
				</span>
			</span>
		);
	}

	// First-load confirmation
	if (phase === "confirm-download") {
		return (
			<span className="inline-flex flex-col gap-1">
				<span className={`${compact ? "text-1" : "text-2"} text-gray-11`}>
					{/* small.en: 88 + 150 MB of files for the processor, 336 + 223 MB for a graphics card (public/cfs-web/stt-model.js picks). */}
					{t("modelDownloadNotice")}
				</span>
				{showRunOn && (
					<span className="inline-flex items-center gap-1.5">
						<TranscribeRunOn cloudOff={cloudOff} />
						{cloudShown && (
							<span className={`${compact ? "text-1" : "text-2"} text-gray-11`}>
								{getEditorHost().identity.promptForAccount ? t("guestCloudInstead") : t("orPickCloud")}
							</span>
						)}
					</span>
				)}
				<span className="inline-flex gap-1.5">
					<button
						type="button"
						onClick={confirmDownload}
						className={`rounded-md border px-2 py-0.5 ${compact ? "text-1" : "text-2"} bg-blue-a3 text-blue-11 border-blue-a5 hover:bg-blue-a4 transition-colors`}
					>
						{t("continue")}
					</button>
					<button
						type="button"
						onClick={() => setPhase("idle")}
						className={`rounded-md border px-2 py-0.5 ${compact ? "text-1" : "text-2"} bg-gray-a2 text-gray-11 border-gray-a4 hover:bg-gray-a3 transition-colors`}
					>
						{t("cancel")}
					</button>
				</span>
			</span>
		);
	}

	const busy =
		phase === "loading-model" ||
		phase === "fetching" ||
		phase === "extracting" ||
		phase === "transcribing";
	const formatBytes = (bytes: number) => {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	};

	const fetchLabel =
		phase === "fetching" && fetchProgress.loaded > 0
			? fetchProgress.total
				? t("downloadingOf", {
						loaded: formatBytes(fetchProgress.loaded),
						total: formatBytes(fetchProgress.total),
						percent: Math.round((fetchProgress.loaded / fetchProgress.total) * 100),
					})
				: t("downloading", { loaded: formatBytes(fetchProgress.loaded) })
			: null;

	// For a split source, part progress is the meaningful unit — the inner chunk
	// counter restarts at every part and would look like it's going backwards.
	const partLabel =
		partProgress.total > 1 && busy
			? `${t("part", { index: partProgress.index + 1, total: partProgress.total })} · `
			: "";

	const baseLabel =
		(busy ? machineStep : null) ??
		fetchLabel ??
		(phase === "transcribing" && chunkProgress.total > 0
			? transcribeStatusMessage("Local Browser", chunkProgress.done, chunkProgress.total)
			: (label ?? t(`phases.${PHASE_LABELS[phase]}`)));

	const buttonLabel = `${partLabel}${baseLabel}`;

	// Resume prompt
	if (
		existingStatus === "processing" &&
		completedChunks > 0 &&
		completedChunksTotal > 0 &&
		phase === "idle"
	) {
		return (
			<span className="inline-flex flex-col gap-1">
				<span className={`${compact ? "text-1" : "text-2"} text-yellow-11`}>
					{t("interrupted", { done: completedChunks, total: completedChunksTotal })}
				</span>
				<button
					type="button"
					onClick={handleTranscribe}
					className={`rounded-md border px-2 py-0.5 ${compact ? "text-1" : "text-2"} bg-yellow-a3 text-yellow-11 border-yellow-a5 hover:bg-yellow-a4 transition-colors`}
				>
					{t("resume")}
				</button>
			</span>
		);
	}

	return (
		<span className="inline-flex flex-wrap items-center gap-1.5">
			<button
				type="button"
				onClick={handleTranscribe}
				disabled={busy}
				className={`inline-flex items-center gap-1.5 rounded-md border transition-colors ${
					compact ? "text-1 px-2 py-0.5" : "text-2 px-2.5 py-1"
				} ${
					phase === "done"
						? "bg-green-a3 text-green-11 border-green-a5"
						: phase === "error"
							? "bg-red-a3 text-red-11 border-red-a5 hover:bg-red-a4"
							: busy
								? "bg-blue-a3 text-blue-11 border-blue-a5"
								: "bg-gray-a2 text-gray-11 border-gray-a4 hover:bg-gray-a3 hover:text-gray-12"
				} disabled:opacity-70`}
			>
				{busy && <span className="animate-pulse">◔</span>}
				{buttonLabel}
			</button>
			{/* A run on another machine keeps nothing part way, so it can be stopped, not paused. */}
			{busy && !onMachineRun && (
				<button
					type="button"
					onClick={handleCancel}
					className={`rounded-md border px-1.5 py-0.5 ${compact ? "text-1" : "text-2"} bg-gray-a2 text-gray-11 border-gray-a4 hover:bg-gray-a3 transition-colors`}
					title={t("pauseTitle")}
				>
					{t("pause")}
				</button>
			)}
			{busy && (
				<button
					type="button"
					onClick={handleCancel}
					className={`rounded-md border px-1.5 py-0.5 ${compact ? "text-1" : "text-2"} bg-gray-a2 text-gray-11 border-gray-a4 hover:bg-red-a3 hover:text-red-11 hover:border-red-a5 transition-colors`}
					title={t("cancel")}
					aria-label={t("cancel")}
				>
					✕
				</button>
			)}
			{phase === "error" && error && (
				<span className={machineFailed ? "basis-full text-1 text-red-11 break-words" : "text-1 text-red-11 max-w-ui-160 truncate"} title={error}>
					{error}
				</span>
			)}
			{phase === "error" && machineRefused && (
				<button
					type="button"
					onClick={() => {
						// Past the browser's download notice: this button is the yes.
						downloadAgreedRef.current = true;
						if (!localStorage.getItem(MODEL_READY_KEY)) localStorage.setItem(MODEL_READY_KEY, "pending");
						void withBrowserAllowed(handleTranscribe);
					}}
					className={`rounded-md border px-1.5 py-0.5 ${compact ? "text-1" : "text-2"} bg-gray-a2 text-gray-11 border-gray-a4 hover:bg-gray-a3 transition-colors`}
					title={t("runInBrowserTitle")}
				>
					{t("runInBrowser")}
				</button>
			)}
			{phase !== "done" && <TranscribeRunOn disabled={busy} cloudOff={cloudOff} deviceOff={deviceOff} />}
		</span>
	);
}

// ─── Inline Transcript Viewer (read-only, compact) ───────────────────────────

export function InlineTranscriptViewer({
	result,
	compact = false,
	sourceType,
	sourceId,
	editable = false,
	onSaveEdits,
}: {
	result: TranscriptResult;
	compact?: boolean;
	/** For loading personal edits. */
	sourceType?: string;
	sourceId?: string;
	/** Enable edit mode toggle. */
	editable?: boolean;
	/** Called when user saves their edits. */
	onSaveEdits?: (editedWords: TranscriptWord[]) => void;
}) {
	const t = useTranslations("pipelineSources.transcribeButton");
	const [expanded, setExpanded] = useState(false);
	const [editing, setEditing] = useState(false);
	const [userEdits, setUserEdits] = useState<TranscriptWord[] | null>(null);
	const [loadingEdits, setLoadingEdits] = useState(false);
	const checkedEdits = useRef(false);

	// Words as they read: each once, in time order, none running on over a
	// pause (lib/transcript/words.ts). What is stored is not changed.
	const displayWords = useMemo(() => normalizeTranscriptWords(userEdits ?? result.words ?? []), [userEdits, result.words]);
	const wordCount = displayWords.length;
	const hasEdits = userEdits !== null;

	// Load personal edits on mount
	useEffect(() => {
		if (!sourceType || !sourceId || checkedEdits.current) return;
		checkedEdits.current = true;
		setLoadingEdits(true);
		loadTranscriptEdits(sourceType, sourceId)
			.then((edited) => {
				if (edited) setUserEdits(edited as TranscriptWord[]);
			})
			.finally(() => setLoadingEdits(false));
	}, [sourceType, sourceId]);

	const handleSaveEdits = useCallback(
		async (editedWords: TranscriptWord[]) => {
			setUserEdits(editedWords);
			setEditing(false);
			onSaveEdits?.(editedWords);

			if (sourceType && sourceId) {
				await saveTranscriptEdits(sourceType, sourceId, editedWords);
			}
		},
		[sourceType, sourceId, onSaveEdits],
	);

	const handleRevert = useCallback(async () => {
		setUserEdits(null);
		setEditing(false);
		if (sourceType && sourceId) {
			await deleteTranscriptEdits(sourceType, sourceId);
		}
	}, [sourceType, sourceId]);

	return (
		<div className="mt-1.5 border border-gray-6 rounded-md overflow-hidden bg-gray-1">
			<button
				type="button"
				onClick={() => setExpanded(!expanded)}
				className="w-full flex items-center justify-between px-2.5 py-1.5 text-left hover:bg-gray-2 transition-colors"
			>
				<span className="flex items-center gap-1.5">
					<span
						className={`${compact ? "text-1" : "text-2"} text-gray-12 font-medium`}
					>
						{t("transcriptWords", { count: wordCount })}
					</span>
					{hasEdits && (
						<span className="text-1 px-1 py-0.5 rounded bg-violet-a3 text-violet-11 font-medium">
							{t("edited")}
						</span>
					)}
					{loadingEdits && (
						<span className="text-1 text-gray-11 animate-pulse">{t("loading")}</span>
					)}
				</span>
				<span className="flex items-center gap-1.5">
					{editable && expanded && !editing && (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								setEditing(true);
							}}
							className="text-1 px-1.5 py-0.5 rounded border border-gray-a4 text-gray-11 hover:bg-gray-a3 hover:text-gray-12 transition-colors"
						>
							✏️ {t("edit")}
						</button>
					)}
					<span className="text-2 text-gray-11">
						{expanded ? "▾" : "▸"}
					</span>
				</span>
			</button>

			{expanded && !editing && (
				<div className="border-t border-gray-6 px-2.5 py-2 max-h-48 overflow-y-auto">
					{displayWords.length > 0 ? (
						<p
							className={`${compact ? "text-1" : "text-2"} text-gray-11 leading-relaxed`}
						>
							{displayWords.map((w, i) => (
								<span
									key={i}
									className="hover:bg-yellow-a3 rounded px-0.5 cursor-default transition-colors"
									title={`${w.start.toFixed(2)}s → ${w.end.toFixed(2)}s (${(w.end - w.start).toFixed(2)}s)`}
								>
									{w.text}{" "}
								</span>
							))}
						</p>
					) : result.text ? (
						<p
							className={`${compact ? "text-1" : "text-2"} text-gray-11 leading-relaxed whitespace-pre-wrap`}
						>
							{result.text}
						</p>
					) : (
						<p className="text-2 text-gray-11 italic">No text content.</p>
					)}
					{hasEdits && (
						<div className="mt-2 pt-2 border-t border-gray-a3">
							<button
								type="button"
								onClick={handleRevert}
								className="text-1 text-red-11 hover:text-red-12 transition-colors"
							>
								{t("revert")}
							</button>
						</div>
					)}
				</div>
			)}

			{expanded && editing && (
				<div className="border-t border-gray-a4">
					<EditableTranscriptEditor
						words={[...displayWords]}
						onSave={handleSaveEdits}
						onDiscard={() => setEditing(false)}
						compact={compact}
					/>
				</div>
			)}
		</div>
	);
}

// ─── Editable Transcript Editor ──────────────────────────────────────────────

function EditableTranscriptEditor({
	words: initialWords,
	onSave,
	onDiscard,
	compact = false,
}: {
	words: TranscriptWord[];
	onSave: (words: TranscriptWord[]) => void;
	onDiscard: () => void;
	compact?: boolean;
}) {
	const t = useTranslations("pipelineSources.transcribeButton");
	const [words, setWords] = useState<TranscriptWord[]>(initialWords);
	const [editingTimestampIdx, setEditingTimestampIdx] = useState<number | null>(null);
	const [timestampConfirmIdx, setTimestampConfirmIdx] = useState<number | null>(null);

	// Detect overlaps
	const overlaps = detectOverlaps(words);

	const updateWordText = (idx: number, text: string) => {
		setWords((prev) => prev.map((w, i) => (i === idx ? { ...w, text } : w)));
	};

	const deleteWord = (idx: number) => {
		setWords((prev) => prev.filter((_, i) => i !== idx));
	};

	const insertWord = (afterIdx: number) => {
		setWords((prev) => {
			const before = prev[afterIdx];
			const after = prev[afterIdx + 1];
			const newWord: TranscriptWord = {
				text: "",
				start: before ? before.end : 0,
				end: after ? after.start : (before ? before.end : 0),
			};
			const copy = [...prev];
			copy.splice(afterIdx + 1, 0, newWord);
			return copy;
		});
	};

	const insertWordAtStart = () => {
		setWords((prev) => {
			const first = prev[0];
			const newWord: TranscriptWord = {
				text: "",
				start: 0,
				end: first ? first.start : 0,
			};
			return [newWord, ...prev];
		});
	};

	const confirmTimestampEdit = (idx: number) => {
		setTimestampConfirmIdx(idx);
	};

	const startTimestampEdit = (idx: number) => {
		setEditingTimestampIdx(idx);
		setTimestampConfirmIdx(null);
	};

	const updateTimestamp = (idx: number, field: "start" | "end", value: number) => {
		setWords((prev) =>
			prev.map((w, i) => (i === idx ? { ...w, [field]: value } : w)),
		);
	};

	return (
		<div className="px-2.5 py-2">
			{/* Overlap warning */}
			{overlaps.length > 0 && (
				<div className="mb-2 px-2 py-1.5 rounded bg-yellow-a2 border border-yellow-a4 text-1 text-yellow-11">
					⚠ {overlaps.length} overlap{overlaps.length > 1 ? "s" : ""} detected
					— check highlighted words
				</div>
			)}

			{/* Word pills */}
			<div className="flex flex-wrap gap-1 items-start">
				{/* Insert at start */}
				<button
					type="button"
					onClick={insertWordAtStart}
					className="text-1 px-1 py-0.5 rounded border border-dashed border-gray-a5 text-gray-11 hover:text-gray-11 hover:border-gray-a6 transition-colors self-center"
					title={t("insertAtStart")}
				>
					+
				</button>

				{words.map((w, i) => {
					const isOverlap = overlaps.includes(i);
					const isZeroDuration = Math.abs(w.end - w.start) < 0.01;
					const isEditingTs = editingTimestampIdx === i;
					const isConfirmingTs = timestampConfirmIdx === i;

					return (
						<span key={i} className="inline-flex flex-col items-center gap-0.5">
							<span
								className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 ${
									isOverlap
										? "border-yellow-a6 bg-yellow-a2"
										: isZeroDuration
											? "border-orange-a5 bg-orange-a1"
											: "border-gray-a4 bg-gray-a1"
								}`}
							>
								<input
									type="text"
									value={w.text}
									onChange={(e) => updateWordText(i, e.target.value)}
									className={`bg-transparent border-none outline-none ${
										compact ? "text-1" : "text-2"
									} text-gray-12 min-w-[2ch] w-[${Math.max(2, w.text.length)}ch]`}
									style={{ width: `${Math.max(2, w.text.length + 1)}ch` }}
								/>
								<button
									type="button"
									onClick={() => deleteWord(i)}
									className="text-1 text-gray-11 hover:text-red-11 transition-colors ml-0.5"
									title={t("deleteWord")}
								>
									×
								</button>
							</span>

							{/* Timestamp row */}
							{isConfirmingTs ? (
								<span className="inline-flex flex-col items-center gap-0.5">
									<span className="text-1 text-yellow-11">
										{t("editTimestamps")}
									</span>
									<span className="inline-flex gap-1">
										<button
											type="button"
											onClick={() => startTimestampEdit(i)}
											className="text-1 text-blue-11 hover:text-blue-12"
										>
											{t("yes")}
										</button>
										<button
											type="button"
											onClick={() => setTimestampConfirmIdx(null)}
											className="text-1 text-gray-11 hover:text-gray-12"
										>
											{t("no")}
										</button>
									</span>
								</span>
							) : isEditingTs ? (
								<span className="inline-flex items-center gap-0.5 text-1">
									<input
										type="number"
										step="0.01"
										value={w.start.toFixed(2)}
										onChange={(e) =>
											updateTimestamp(i, "start", parseFloat(e.target.value) || 0)
										}
										className="w-12 bg-gray-a2 border border-gray-a4 rounded px-0.5 text-1 text-gray-12 text-center"
									/>
									<span className="text-gray-11">→</span>
									<input
										type="number"
										step="0.01"
										value={w.end.toFixed(2)}
										onChange={(e) =>
											updateTimestamp(i, "end", parseFloat(e.target.value) || 0)
										}
										className="w-12 bg-gray-a2 border border-gray-a4 rounded px-0.5 text-1 text-gray-12 text-center"
									/>
									<button
										type="button"
										onClick={() => setEditingTimestampIdx(null)}
										className="text-1 text-blue-11"
									>
										✓
									</button>
								</span>
							) : (
								<button
									type="button"
									onClick={() => confirmTimestampEdit(i)}
									className={`text-1 ${
										isOverlap ? "text-yellow-11" : "text-gray-11"
									} hover:text-gray-11 transition-colors cursor-pointer`}
									title={`${t("wordSpan", { start: w.start.toFixed(2), end: w.end.toFixed(2), duration: (w.end - w.start).toFixed(2) })}${isOverlap ? ` ⚠ ${t("overlaps")}` : ""}`}
								>
									{w.start.toFixed(1)}-{w.end.toFixed(1)}s
								</button>
							)}

							{/* Insert after this word */}
							{i < words.length - 1 && (
								<button
									type="button"
									onClick={() => insertWord(i)}
									className="text-1 px-0.5 text-gray-11 hover:text-gray-12 transition-colors"
									title={t("insertAfter")}
								>
									+
								</button>
							)}
						</span>
					);
				})}

				{/* Insert at end */}
				{words.length > 0 && (
					<button
						type="button"
						onClick={() => insertWord(words.length - 1)}
						className="text-1 px-1 py-0.5 rounded border border-dashed border-gray-a5 text-gray-11 hover:text-gray-11 hover:border-gray-a6 transition-colors self-center"
						title={t("insertAtEnd")}
					>
						+
					</button>
				)}
			</div>

			{/* Action buttons */}
			<div className="flex items-center gap-2 mt-3 pt-2 border-t border-gray-a3">
				<button
					type="button"
					onClick={() => onSave(words)}
					className="text-2 px-2.5 py-1 rounded-md bg-blue-a3 text-blue-11 border border-blue-a5 hover:bg-blue-a4 transition-colors"
				>
					{t("saveEdits")}
				</button>
				<button
					type="button"
					onClick={onDiscard}
					className="text-2 px-2.5 py-1 rounded-md bg-gray-a2 text-gray-11 border border-gray-a4 hover:bg-gray-a3 transition-colors"
				>
					{t("discard")}
				</button>
			</div>
		</div>
	);
}

// ─── Overlap Detection ───────────────────────────────────────────────────────

function detectOverlaps(words: TranscriptWord[]): number[] {
	const overlapping: number[] = [];
	for (let i = 1; i < words.length; i++) {
		// Allow small float tolerance (5ms)
		if (words[i].start < words[i - 1].end - 0.005) {
			overlapping.push(i);
		}
	}
	return overlapping;
}
