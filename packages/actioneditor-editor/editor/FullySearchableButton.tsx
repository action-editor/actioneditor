"use client";

import { Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TranscribeActions, TranscribePhase, TranscribeWiring } from "@/components/transcribe-button";
import { downloadConsentDeclined, forgetDownloadDeclines } from "@/lib/browser-ai/download-consent";
import { useWorkLabels } from "@/lib/i18n/use-work-labels";
import { upgradeOffersForFeature } from "@/lib/plan/upgrade-offers";
import {
	runFullySearchable,
	type SearchableOutcome,
	type SearchableProgress,
	type SearchableResult,
	type SearchableStepFns,
	type SearchableStepId,
	type SearchableStepStatus,
	summarizeFullySearchable,
} from "@/lib/source/fully-searchable";
import { visionPasses, visionProgress } from "@/lib/source/vision/passes";
import type { VisionFileStatus, VisionPasses } from "@/lib/source/vision/types";
import { LOCAL_PROVIDER } from "../services/local-vision";
import { abortLocalVisionJob, useLocalVisionJob } from "../services/local-vision-jobs";
import { type CardsFile, cardsWriteDoing, cardsWriteNote, meaningRunNote, meaningWaitLine, readCards, unreadCardCount } from "./CardsExplorer";
import { speakersFileFor, type VisionEnqueueFile } from "./use-source-vision";
import { useVisionIndexAsk } from "./VisionIndexControl";
import { askFindSpeakers } from "./VisionReframe";

/**
 * The previewer's Transcribe for this file, as the dialog holds it: where the
 * transcript stands, the cloud job it is following, and its own Transcribe
 * control, which this button mounts and presses for its first step.
 */
export interface SearchableTranscribe {
	/** "unknown" while the transcript is still being read. "hidden": this file is offered no Transcribe. */
	status: SearchableStepStatus | "unknown";
	cloud: { phase: "idle" | "starting" | "running" | "error"; message?: string };
	/** The same control the previewer shows for this file, wired so its press can be made from here. */
	render: (wiring: TranscribeWiring) => React.ReactNode;
	/** True while this button has that control mounted, so the previewer does not show a second one. */
	onActive: (active: boolean) => void;
}

const ABORTED = Symbol("aborted");

type Verdict<T> = { settle: T; holdMs?: number };

/**
 * Wait on what the screen already knows. `snapshot` is this render's reading
 * of the file (the statuses the previewer's own hooks keep fresh); a waiter's
 * test runs after every render, and resolves when it gives a verdict. A
 * verdict with `holdMs` must still stand that much later, which rides out the
 * moment between a press and the first status that shows it. Nothing here
 * asks a server anything.
 */
function useWaiters<S>(snapshot: S) {
	const latest = useRef(snapshot);
	latest.current = snapshot;
	const checks = useRef(new Set<() => void>());
	useEffect(() => {
		for (const check of [...checks.current]) check();
	});
	const recheck = useCallback(() => {
		for (const check of [...checks.current]) check();
	}, []);
	const waitFor = useCallback(
		<T,>(test: (s: S) => Verdict<T> | undefined, signal: AbortSignal): Promise<T | typeof ABORTED> =>
			new Promise((resolve) => {
				let timer: ReturnType<typeof setTimeout> | null = null;
				let heldMs = 0;
				const clear = () => {
					if (timer !== null) clearTimeout(timer);
					timer = null;
					heldMs = 0;
				};
				const finish = (value: T | typeof ABORTED) => {
					clear();
					checks.current.delete(check);
					signal.removeEventListener("abort", onAbort);
					resolve(value);
				};
				const onAbort = () => finish(ABORTED);
				const check = () => {
					if (signal.aborted) return finish(ABORTED);
					const verdict = test(latest.current);
					if (!verdict) return clear();
					if (!verdict.holdMs) return finish(verdict.settle);
					if (timer !== null && heldMs === verdict.holdMs) return;
					clear();
					heldMs = verdict.holdMs;
					timer = setTimeout(() => {
						timer = null;
						heldMs = 0;
						if (signal.aborted) return finish(ABORTED);
						const still = test(latest.current);
						if (still) finish(still.settle);
					}, verdict.holdMs);
				};
				signal.addEventListener("abort", onAbort);
				checks.current.add(check);
				check();
			}),
		[],
	);
	return { waitFor, recheck, read: () => latest.current };
}

/** The index passes without who is talking, which is its own step here. */
function indexStanding(status: VisionFileStatus | null | undefined) {
	const { speakers: _speakers, ...own } = visionPasses(status);
	return visionProgress(own);
}

/** True when these words are a model download the person answered "Not now" to: an answer, not a failure. */
/** The words for a step a plan would unlock: on a site that sells none, where it can run instead. */
function upgradeReason(): "upgrade" | "siteRunsNone" {
	return upgradeOffersForFeature("cloud_compute").length > 0 ? "upgrade" : "siteRunsNone";
}

function saidNoToDownload(text: string | null | undefined): boolean {
	return Boolean(text) && downloadConsentDeclined(new Error(text ?? "")) === true;
}

/** The passes each step waits on, for the line that says a job is still waiting for a machine. */
const WAIT_PASSES: Partial<Record<SearchableStepId, ReadonlyArray<keyof VisionPasses>>> = {
	index: ["index", "segments", "captions"],
	speakers: ["speakers"],
};

const BUSY: readonly TranscribePhase[] = ["loading-model", "fetching", "extracting", "transcribing"];

interface Snapshot {
	transcript: SearchableStepStatus | "unknown";
	cloud: SearchableTranscribe["cloud"];
	/** The mounted Transcribe control's phase, its error text, and a finished transcript's word count. */
	phase: TranscribePhase;
	phaseError: string | null;
	words: number | null;
	index: "todo" | "running" | "done";
	/** True once any index pass has saved something. */
	indexSome: boolean;
	/** The passes still missing, in words, and why the index stopped. */
	indexNote: string | null;
	/** The index stopped at a model download answered "Not now": that sentence. */
	indexDeclined: string | null;
	speakers: string;
}

type RunState = {
	running: boolean;
	stopping: boolean;
	progress: SearchableProgress | null;
	detail: string | null;
	results: SearchableResult[] | null;
};

const IDLE: RunState = { running: false, stopping: false, progress: null, detail: null, results: null };

/**
 * "Make this file fully searchable": one press runs, for this file and in
 * order, what the previewer's five single buttons run (Transcribe, Index this
 * video, Find who is talking, Write them now, Make searchable by meaning),
 * leaving out each step that is already done or is not offered here. Every
 * step is the single button's own press: the Transcribe control itself is
 * mounted and pressed, the index and who-is-talking presses are the ones their
 * buttons call (useVisionIndexAsk, askFindSpeakers), and the cards steps call
 * the same services (writeFileCards, makeFileMeaning). So each runs where its
 * button runs it, asks what its button asks, and is refused where its button
 * is refused. The order and the skipping are lib/source/fully-searchable.ts.
 *
 * Nothing starts it but the press. A step that fails or is refused is written
 * down and the next one runs. Stop ends the running step by that step's own
 * cancel where it has one, and the sequence with it.
 */
export function FullySearchableButton({
	file,
	indexFile,
	status,
	speakersStatus,
	transcribe,
	refreshStatus,
	refreshDetails,
	onCardsChanged,
}: {
	/** The file as the Cards view reads it. */
	file: CardsFile;
	/** The file as the index control asks for it. */
	indexFile: VisionEnqueueFile;
	status: VisionFileStatus | null;
	/** Where who-is-talking stands, as the Reframe tab reads it. */
	speakersStatus: string | undefined;
	transcribe?: SearchableTranscribe;
	refreshStatus: () => void;
	refreshDetails: () => void;
	/** A cards step saved something: the Cards view reads it again. */
	onCardsChanged?: () => void;
}) {
	const t = useTranslations("editorPanelsB.visionWorkbench.fullySearchable");
	const tv = useTranslations("workProgress.vision");
	const tc = useTranslations("editorPanelsA.cardsExplorer");
	const labels = useWorkLabels();
	const [run, setRun] = useState<RunState>(IDLE);
	const [controlShown, setControlShown] = useState(false);
	const [phase, setPhase] = useState<{ phase: TranscribePhase; error: string | null }>({ phase: "idle", error: null });
	const [words, setWords] = useState<number | null>(null);
	const actions = useRef<TranscribeActions | null>(null);
	/** Aborts when the run ends for any reason: Stop, another file, the previewer closing. */
	const runCtl = useRef<AbortController | null>(null);
	/** Aborts only on Stop: what a step's own cancel listens to. Work that outlives the previewer today still does. */
	const stopCtl = useRef<AbortController | null>(null);

	const isLocal = indexFile.provider === LOCAL_PROVIDER;
	// The press as the index control would make it now: a step reached late in the sequence reads today's status, not the press's.
	const { ask } = useVisionIndexAsk(indexFile, status);
	const askIndex = useRef(ask);
	askIndex.current = ask;
	const speakersFile = speakersFileFor(indexFile);
	const localJob = useLocalVisionJob(isLocal ? indexFile.fileId : null);

	const standing = indexStanding(status);
	const missing = standing.rows.filter((row) => row.state !== "done");
	const stopError = status?.error ? labels.message(status.error) : null;
	const indexDeclined = saidNoToDownload(status?.error) ? stopError : null;
	const indexNote =
		[
			missing
				.map((row) => tv("summaryItem", { pass: tv(`passes.${row.key}` as never), state: tv(`states.${row.state}` as never) }))
				.join(tv("summarySeparator")),
			stopError,
		]
			.filter(Boolean)
			.join(tv("summarySeparator")) || null;

	const snapshot: Snapshot = {
		transcript: transcribe?.status ?? "hidden",
		cloud: transcribe?.cloud ?? { phase: "idle" },
		phase: phase.phase,
		phaseError: phase.error,
		words,
		index: standing.phase === "done" ? "done" : standing.phase === "running" ? "running" : "todo",
		indexSome: standing.doneCount > 0,
		indexNote,
		indexDeclined,
		speakers: speakersStatus ?? "none",
	};
	const { waitFor, recheck, read } = useWaiters(snapshot);

	// Another file, or the previewer closing, ends the sequence. A step's own work goes on or stops as it does from its own button.
	useEffect(
		() => () => {
			runCtl.current?.abort();
		},
		[],
	);

	// The button and its Stop take each other's place: the keyboard's focus goes with them, and is left alone if it has moved on.
	const mainButton = useRef<HTMLButtonElement>(null);
	const stopButton = useRef<HTMLButtonElement>(null);
	const hadRun = useRef(false);
	useEffect(() => {
		if (run.running) {
			hadRun.current = true;
			stopButton.current?.focus();
		} else if (hadRun.current) {
			hadRun.current = false;
			const at = document.activeElement;
			if (!at || at === document.body) mainButton.current?.focus();
		}
	}, [run.running]);

	const wiring = useMemo<TranscribeWiring>(
		() => ({
			actions,
			onPhase: (next, error) => setPhase({ phase: next, error }),
			onResult: (count) => setWords(count),
		}),
		[],
	);

	const setDetail = (detail: string | null) => setRun((was) => (was.running ? { ...was, detail } : was));

	// ── Step 1: the previewer's own Transcribe control, mounted here and pressed ──
	const runTranscribe = async (signal: AbortSignal, action: "run" | "wait"): Promise<SearchableOutcome> => {
		if (!transcribe) return { status: "failed", reason: "notStarted" };
		setPhase({ phase: "idle", error: null });
		setWords(null);
		// The press has come back; until then an idle button says nothing.
		let returned = action === "wait";
		let lastActive: TranscribePhase | null = null;
		let sawOutside = false;
		// A cloud job's error counts once this step has seen the job alive: one left on screen from an earlier try does not.
		let cloudLive = false;
		const onStop = () => actions.current?.cancel();
		stopCtl.current?.signal.addEventListener("abort", onStop, { once: true });
		if (action === "run") {
			setControlShown(true);
			transcribe.onActive(true);
		}
		try {
			if (action === "run") {
				const ready = await waitFor<"done" | "handle" | "none">(
					(s) => (s.transcript === "done" ? { settle: "done" } : actions.current ? { settle: "handle" } : { settle: "none", holdMs: 8000 }),
					signal,
				);
				if (ready === ABORTED) return { status: "stopped" };
				if (ready === "done") return { status: "done" };
				if (ready === "none") return { status: "failed", reason: "notStarted" };
				void (actions.current?.start() ?? Promise.resolve())
					.catch(() => {})
					.finally(() => {
						returned = true;
						recheck();
					});
			}
			const out = await waitFor<SearchableOutcome>((s) => {
				if (s.transcript === "done") return { settle: { status: "done" } };
				const cloudGoing = s.cloud.phase === "starting" || s.cloud.phase === "running";
				if (cloudGoing) cloudLive = true;
				if (s.cloud.phase === "error" && cloudLive) return { settle: { status: "failed", detail: s.cloud.message } };
				if (s.phase === "error") return { settle: { status: "failed", detail: s.phaseError ?? undefined }, holdMs: 300 };
				// Working, or waiting on the person: the download notice, the free-credit offer.
				if (s.phase === "confirm-download" || s.phase === "trial-offer" || BUSY.includes(s.phase)) {
					lastActive = s.phase;
					return undefined;
				}
				if (s.phase === "done") {
					if (s.words === 0) return { settle: { status: "done", reason: "noSpeech" } };
					// Its words are being saved; the previewer reads them back in a moment.
					return { settle: { status: "failed", reason: "notSaved" }, holdMs: 30_000 };
				}
				// Idle. A job on the cloud, or a run another button started, is followed to its end.
				if (s.transcript === "unknown") return undefined;
				if (cloudGoing || s.transcript === "running") {
					sawOutside = true;
					return undefined;
				}
				if (!returned) return undefined;
				const settle: SearchableOutcome =
					lastActive === "confirm-download" || lastActive === "trial-offer"
						? { status: "declined" }
						: lastActive
							? { status: "stopped" }
							: { status: "failed", reason: sawOutside ? "notFinished" : "notStarted" };
				return { settle, holdMs: 1000 };
			}, signal);
			// Stopped while a cloud machine has the job: there is no cancel for that here, so it carries on.
			if (out === ABORTED) {
				// Finished in the moment Stop was pressed: said as it is.
				if (read().transcript === "done") return { status: "done" };
				return read().cloud.phase === "running" ? { status: "stopped", stillRunning: true } : { status: "stopped" };
			}
			return out;
		} finally {
			stopCtl.current?.signal.removeEventListener("abort", onStop);
			setControlShown(false);
			transcribe.onActive(false);
		}
	};

	// ── Step 2: the index control's own press ──
	const runIndex = async (signal: AbortSignal, action: "run" | "wait"): Promise<SearchableOutcome> => {
		// The work list's cancel, for an index in this tab. A box's job has none here.
		const onStop = () => {
			if (isLocal) abortLocalVisionJob(indexFile.fileId);
		};
		stopCtl.current?.signal.addEventListener("abort", onStop, { once: true });
		try {
			// A local run that has ended reads true at once; a box's job shows as running first.
			let seen = action === "wait";
			if (action === "run") {
				const out = await askIndex.current();
				refreshStatus();
				if (out.refused) return { status: "declined", reason: "signup" };
				if (out.asked === "upgrade") return { status: "declined", reason: upgradeReason() };
				if (out.asked === "nothing") return { status: "done", reason: "alreadyDone" };
				if (out.message) return { status: saidNoToDownload(out.message) ? "declined" : "failed", detail: labels.message(out.message) };
				if (out.settled) {
					await Promise.race([out.settled, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
					if (signal.aborted) return { status: "stopped" };
					seen = true;
				} else if (out.asked !== "started") return { status: "failed", reason: "notStarted" };
			}
			const end = await waitFor<SearchableOutcome>((s) => {
				if (s.index === "running") {
					seen = true;
					return undefined;
				}
				if (s.index === "done") return { settle: { status: "done" } };
				// "Not now" to a model's download is the person's answer: said as that, not as passes that failed.
				const settle: SearchableOutcome = s.indexDeclined
					? { status: s.indexSome ? "partial" : "declined", detail: s.indexDeclined }
					: { status: s.indexSome ? "partial" : "failed", detail: s.indexNote ?? undefined };
				return { settle, holdMs: seen ? 2500 : 30_000 };
			}, signal);
			if (end === ABORTED) return isLocal ? { status: "stopped" } : { status: "stopped", stillRunning: true };
			refreshDetails();
			return end;
		} finally {
			stopCtl.current?.signal.removeEventListener("abort", onStop);
		}
	};

	// ── Step 3: the Reframe tab's "Find who is talking" press ──
	const runSpeakers = async (signal: AbortSignal, action: "run" | "wait"): Promise<SearchableOutcome> => {
		if (!speakersFile) return { status: "failed", reason: "notStarted" };
		let seen = action === "wait";
		if (action === "run") {
			const out = await askFindSpeakers(speakersFile, { onProgress: (p) => setDetail(p.message), signal: stopCtl.current?.signal });
			setDetail(null);
			refreshStatus();
			refreshDetails();
			if (out.local) {
				if (out.local.ok) return out.local.voices === 0 ? { status: "done", reason: "noSpeech" } : { status: "done" };
				return signal.aborted ? { status: "stopped" } : { status: "failed", detail: out.local.message };
			}
			if (out.asked === "upgrade") return { status: "declined", reason: upgradeReason() };
			if (out.asked === "nothing") return { status: "done", reason: "alreadyDone" };
			if (out.message) return { status: "failed", detail: labels.message(out.message) };
			if (out.asked !== "started") return { status: "failed", reason: "notStarted" };
		}
		const end = await waitFor<SearchableOutcome>((s) => {
			if (s.speakers === "running") {
				seen = true;
				return undefined;
			}
			if (s.speakers === "done") return { settle: { status: "done" } };
			if (s.speakers === "skipped") return { settle: { status: "done", reason: "noSpeech" } };
			const settle: SearchableOutcome = { status: "failed", ...(s.speakers === "failed" ? {} : { reason: "notStarted" }) };
			return { settle, holdMs: seen ? 2500 : 30_000 };
		}, signal);
		if (end === ABORTED) return { status: "stopped", stillRunning: true };
		refreshDetails();
		return end;
	};

	// ── Steps 4 and 5: the Cards view's two buttons call these same services ──
	const checkSummaries = async (): Promise<SearchableStepStatus> => {
		let cards: NonNullable<Awaited<ReturnType<typeof readCards>>["cards"]>;
		try {
			cards = (await readCards(file)).cards ?? [];
		} catch (err) {
			const code = err instanceof Error ? err.message : "";
			throw new Error(code === "notOnDevice" || code === "readFailed" ? tc(`errors.${code}`) : code || tc("errors.readFailed"));
		}
		if (unreadCardCount(cards) > 0) return "todo";
		return cards.some((c) => c.kind === "speech" && (c.text ?? "").trim()) ? "done" : "noCards";
	};
	const runSummaries = async (signal: AbortSignal): Promise<SearchableOutcome> => {
		const { writeFileCards } = await import("../services/cards-work");
		try {
			const out = await writeFileCards(file, {
				signal,
				onProgress: (progress) => setDetail(cardsWriteDoing(tc, progress)),
				onStatus: (text) => setDetail(text),
			});
			if (out.stopped) return { status: "stopped" };
			const note = cardsWriteNote(tc, out) ?? undefined;
			return { status: out.unread > 0 ? "partial" : "done", detail: note };
		} catch (err) {
			if (signal.aborted) return { status: "stopped" };
			if (downloadConsentDeclined(err) === true) return { status: "declined", detail: (err as Error).message };
			return { status: "failed", detail: err instanceof Error && err.message ? err.message : tc("writeFailed") };
		} finally {
			onCardsChanged?.();
		}
	};
	const checkMeaning = async (): Promise<SearchableStepStatus> => {
		const { readMeaningState } = await import("../services/cards-meaning");
		const state = await readMeaningState(file, runCtl.current?.signal);
		if (!state.on) return "hidden";
		if (state.waiting > 0) return "todo";
		return state.cards > 0 ? "done" : "noCards";
	};
	const runMeaning = async (signal: AbortSignal): Promise<SearchableOutcome> => {
		const { makeFileMeaning } = await import("../services/cards-meaning");
		try {
			const out = await makeFileMeaning(file, {
				signal,
				onProgress: (done, total) => setDetail(done > 0 ? tc("meaning.making", { done, total }) : tc("meaning.gettingReady")),
				onModelProgress: (model) => setDetail(meaningWaitLine(tc, model)),
			});
			if (out.stopped) return { status: "stopped" };
			return { status: out.notInSearch || out.waiting > 0 ? "partial" : "done", detail: meaningRunNote(tc, out) };
		} catch (err) {
			if (signal.aborted) return { status: "stopped" };
			if (downloadConsentDeclined(err) === true) return { status: "declined", detail: (err as Error).message };
			return { status: "failed", detail: err instanceof Error && err.message ? err.message : tc("meaning.failed") };
		} finally {
			onCardsChanged?.();
		}
	};

	const start = async () => {
		if (run.running) return;
		// A press is a new request: a model download refused a moment ago is asked about again.
		forgetDownloadDeclines();
		const ctl = new AbortController();
		runCtl.current = ctl;
		stopCtl.current = new AbortController();
		setRun({ ...IDLE, running: true });
		const steps: Record<SearchableStepId, SearchableStepFns> = {
			transcribe: {
				// Read once the previewer knows; a lookup that never answers is treated as no transcript.
				check: async () => {
					const known = await waitFor<SearchableStepStatus>(
						(s) => (s.transcript === "unknown" ? { settle: "todo", holdMs: 20_000 } : { settle: s.transcript }),
						ctl.signal,
					);
					return known === ABORTED ? "todo" : known;
				},
				run: runTranscribe,
			},
			index: { check: () => read().index, run: runIndex },
			speakers: {
				check: () => {
					if (!speakersFile) return "hidden";
					const now = read().speakers;
					return now === "done" ? "done" : now === "skipped" ? "noSpeech" : now === "running" ? "running" : "todo";
				},
				run: runSpeakers,
			},
			summaries: { check: checkSummaries, run: runSummaries },
			meaning: { check: checkMeaning, run: runMeaning },
		};
		const results = await runFullySearchable(steps, {
			signal: ctl.signal,
			onProgress: (progress) => setRun((was) => (was.running ? { ...was, progress, detail: null } : was)),
		});
		if (runCtl.current !== ctl) return;
		runCtl.current = null;
		stopCtl.current = null;
		setRun({ ...IDLE, results });
	};

	const stop = () => {
		setRun((was) => (was.running ? { ...was, stopping: true } : was));
		// The step's own cancel first, then the sequence.
		stopCtl.current?.abort();
		runCtl.current?.abort();
	};

	const reasonText = (reason: string | undefined): string | null =>
		reason && t.has(`reason.${reason}` as never) ? t(`reason.${reason}` as never) : null;

	const lineFor = (r: SearchableResult): string => {
		const step = t(`steps.${r.id}`);
		let outcome: string;
		let extra: Array<string | null | undefined> = [];
		if (r.status === "skipped") outcome = t(`skipped.${r.reason}`);
		else if (r.status === "notReached") outcome = t("outcome.notReached");
		else {
			outcome =
				r.status === "done"
					? r.reason === "alreadyDone"
						? t("outcome.already")
						: r.reason === "noSpeech"
							? t("outcome.noSpeech")
							: t("outcome.done")
					: r.status === "stopped"
						? r.stillRunning
							? t("outcome.stillRunning")
							: t("outcome.stopped")
						: t(`outcome.${r.status}`);
			extra = [r.status === "done" ? null : reasonText(r.reason), r.detail];
		}
		return [t("line", { step, outcome }), ...extra].filter(Boolean).join(" ");
	};

	const p = run.progress;
	const doing = !p
		? t("checking", { step: 1, total: 5 })
		: p.action === "check"
			? t("checking", { step: p.step, total: p.total })
			: t("stepOf", { step: p.step, total: p.total, doing: t(`doing.${p.id}`) });
	// A local index says which still or caption it is on, as its own control does.
	const indexDetail =
		p?.id === "index" && p.action !== "check" && localJob
			? `${labels.message(localJob.message)}${localJob.pct !== null ? ` · ${localJob.pct}%` : ""}`
			: null;
	// A job sent to another machine that none has taken yet: said here as the job queue says it, so the wait has a reason.
	const waits = !isLocal && p && p.action !== "check" ? status?.waitingOn : undefined;
	const waitDetail =
		(waits && p ? (WAIT_PASSES[p.id] ?? []) : [])
			.filter((pass) => waits?.[pass])
			.map((pass) => t("waitingOnMachine", { pass: tv(`passes.${pass}` as never), machine: labels.label(waits?.[pass] ?? "") }))
			.join(" ") || null;
	const detail = run.detail ?? indexDetail ?? waitDetail;
	const summary = run.results ? summarizeFullySearchable(run.results) : null;
	const small = "rounded-md border border-border px-1.5 py-0.5 text-text-secondary hover:text-text-primary disabled:opacity-60";

	return (
		<div className="border-t border-border bg-background-secondary px-4 py-1.5 text-10px text-text-muted" data-fully-searchable>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				{run.running ? (
					<>
						<Loader2 size={11} className="animate-spin" aria-hidden="true" />
						<button type="button" ref={stopButton} onClick={stop} disabled={run.stopping} className={small}>
							{run.stopping ? t("stopping") : t("stop")}
						</button>
					</>
				) : (
					<button
						type="button"
						ref={mainButton}
						title={t("title")}
						onClick={() => void start()}
						className="rounded-md border border-primary/40 bg-primary/20 px-2 py-0.5 text-primary hover:bg-primary/30"
					>
						{t("button")}
					</button>
				)}
				{/* One region for the step that is running and, at the end, what happened: read out as it changes. */}
				<div aria-live="polite" className="min-w-0 flex-1">
					{run.running ? (
						<p className="text-text-secondary">{doing}</p>
					) : summary && run.results ? (
						<>
							<p className="text-text-secondary">{t(`headline.${summary.headline}`)}</p>
							<ul className="mt-0.5 space-y-0.5">
								{run.results.map((r) => (
									<li key={r.id}>{lineFor(r)}</li>
								))}
							</ul>
						</>
					) : null}
				</div>
			</div>
			{run.running && detail ? <p className="mt-1">{detail}</p> : null}
			{/* The Transcribe control itself, for its download notice, its Run on choice, its progress and its offers. */}
			{controlShown && transcribe ? <div className="mt-1">{transcribe.render(wiring)}</div> : null}
		</div>
	);
}
