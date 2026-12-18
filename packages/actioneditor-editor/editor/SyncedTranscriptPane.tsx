"use client";

import { Check, Copy, Loader2, Pencil, X } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	activeWordIndex,
	type TimedWord,
} from "@/lib/bulk-generate/source-parts";
import { type VisionSelection, wordIndexesInRange } from "@/lib/source/vision/details-shape";
import { type SpeakerLine, speakerLines as buildSpeakerLines, voiceCount } from "@/lib/source/vision/speaker-lines";
import type { SpeakerTurn } from "@/lib/source/vision/speaker-shots";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";

export type { TimedWord as SyncedTranscriptWord };

function insertAfter(words: TimedWord[], afterIdx: number): TimedWord[] {
	const before = words[afterIdx];
	const after = words[afterIdx + 1];
	const next: TimedWord = {
		text: "",
		start: before ? before.end : 0,
		end: after ? after.start : before ? before.end : 0,
	};
	const copy = [...words];
	copy.splice(afterIdx + 1, 0, next);
	return copy;
}

const DOUBLE_CLICK_MS = 450;

/** First double-click marks a start. The next one highlights through that word. */
export function selectionAfterDoubleClick(
	anchor: number | null,
	awaitingEnd: boolean,
	index: number,
): { anchor: number; focus: number; awaitingEnd: boolean } {
	if (awaitingEnd && anchor != null) {
		return { anchor, focus: index, awaitingEnd: false };
	}
	return { anchor: index, focus: index, awaitingEnd: true };
}

function transcriptPlainText(
	words: TimedWord[],
	fallbackText?: string,
): string {
	if (words.length > 0) return joinCaptionWords(words.map((w) => w.text));
	return (fallbackText ?? "").trim();
}

async function copyPlainText(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		const input = document.createElement("textarea");
		input.value = text;
		input.setAttribute("readonly", "");
		input.style.position = "fixed";
		input.style.left = "-9999px";
		document.body.appendChild(input);
		input.select();
		document.execCommand("copy");
		document.body.removeChild(input);
	}
}

/**
 * Scrolls only the pane. scrollIntoView also moves every scrollable ancestor,
 * which pushes the dialog's title and video out of view.
 */
function centerInScroller(scroller: HTMLElement, el: Element): void {
	const box = el.getBoundingClientRect();
	const frame = scroller.getBoundingClientRect();
	const top = scroller.scrollTop + box.top - frame.top - (scroller.clientHeight - box.height) / 2;
	scroller.scrollTo({ top, behavior: "smooth" });
}

/** One color per voice, so a reader can follow a speaker down the pane. */
const SPEAKER_TONES = ["text-sky-11", "text-amber-11", "text-emerald-11", "text-rose-11", "text-violet-11", "text-lime-11"];

/** Ring colors matching SPEAKER_TONES. */
const SPEAKER_RINGS = ["ring-sky-9", "ring-amber-9", "ring-emerald-9", "ring-rose-9", "ring-violet-9", "ring-lime-9"];

/** A voice's head shot, drawn from its bitmap (a tainted one cannot become a data URL). */
function VoiceThumb({ bitmap, voice }: { bitmap: ImageBitmap; voice: number }) {
	const ref = useRef<HTMLCanvasElement | null>(null);
	useEffect(() => {
		const ctx = ref.current?.getContext("2d");
		if (!ctx) return;
		try {
			ctx.clearRect(0, 0, bitmap.width, bitmap.height);
			ctx.drawImage(bitmap, 0, 0);
		} catch {
			// A bitmap closed after a file change: the next render brings the new one.
		}
	}, [bitmap]);
	return (
		<canvas
			ref={ref}
			width={bitmap.width}
			height={bitmap.height}
			className={`mr-1.5 inline-block h-5 w-5 select-none rounded-full align-middle ring-1 ${SPEAKER_RINGS[voice % SPEAKER_RINGS.length]}`}
		/>
	);
}

function speakerTone(voice: number | null): string {
	return voice == null ? "text-text-muted" : SPEAKER_TONES[voice % SPEAKER_TONES.length];
}

function insertAtStart(words: TimedWord[], rangeStartSec: number): TimedWord[] {
	const first = words[0];
	return [
		{
			text: "",
			start: first ? first.start : rangeStartSec,
			end: first ? first.start : rangeStartSec,
		},
		...words,
	];
}

export function SyncedTranscriptPane({
	words,
	fallbackText,
	globalCurrentTime,
	timeOffsetSec,
	loading = false,
	loadError = null,
	onRetryLoad,
	transcribing = false,
	transcribeError = null,
	transcribeControl,
	hasEdits = false,
	saving = false,
	applying = false,
	onSeek,
	onChangeWords,
	onSave,
	onRevert,
	onApply,
	onEditingChange,
	onClipSelection,
	durationSec,
	fill = false,
	selectionRange = null,
	onSelectionChange,
	speakerTurns,
	speakerThumbs,
}: {
	words: TimedWord[];
	fallbackText?: string;
	/** Playback position in GLOBAL source seconds. */
	globalCurrentTime: number;
	/** Active part's `startSec` (0 when the source is not split). */
	timeOffsetSec: number;
	loading?: boolean;
	/** The lookup failed or timed out: shown with Retry instead of an endless spinner. */
	loadError?: string | null;
	onRetryLoad?: () => void;
	/** A transcription for this file is running. */
	transcribing?: boolean;
	transcribeError?: string | null;
	/** The Transcribe button and where it runs. Offered when the file has no transcript. */
	transcribeControl?: React.ReactNode;
	hasEdits?: boolean;
	saving?: boolean;
	applying?: boolean;
	onSeek: (localSec: number) => void;
	onChangeWords: (next: TimedWord[]) => void;
	onSave: () => void | Promise<void>;
	onRevert: () => void | Promise<void>;
	onApply: () => void | Promise<void>;
	onEditingChange?: (editing: boolean) => void;
	onClipSelection?: (range: {
		startSec: number;
		endSec: number;
		text: string;
		fullVideo?: boolean;
	}) => void | Promise<void>;
	/** Full source length, when known, so Clip all covers the video. */
	durationSec?: number | null;
	/** Fill a column beside something else, rather than sitting under the player. */
	fill?: boolean;
	/** A selection set somewhere else, in GLOBAL source seconds: its words highlight. */
	selectionRange?: VisionSelection | null;
	/** The words picked here, as a time range, or null when cleared. */
	onSelectionChange?: (range: VisionSelection | null) => void;
	/** Who is talking, on the indexed file's own clock: with two voices or more, lines are labelled by speaker. */
	speakerTurns?: readonly SpeakerTurn[] | null;
	/** A head shot per voice (use-voice-thumbs.ts), drawn beside that voice's label. */
	speakerThumbs?: ReadonlyMap<number, ImageBitmap> | null;
}) {
	const t = useTranslations("editorPanelsB.syncedTranscriptPane");
	const [editing, setEditing] = useState(false);
	const [anchor, setAnchor] = useState<number | null>(null);
	const [focus, setFocus] = useState<number | null>(null);
	const [dragging, setDragging] = useState(false);
	const [clipping, setClipping] = useState(false);
	const [clipNote, setClipNote] = useState<string | null>(null);
	const [awaitingEnd, setAwaitingEnd] = useState(false);
	useEffect(() => {
		if (anchor == null) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") clearSelection();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [anchor, focus]);
	useEffect(() => {
		if (!dragging) return;
		const stop = () => setDragging(false);
		window.addEventListener("mouseup", stop);
		return () => window.removeEventListener("mouseup", stop);
	}, [dragging]);
	// The note stands where the pane's title is, so it gives it back.
	useEffect(() => {
		if (!clipNote) return;
		const timer = window.setTimeout(() => setClipNote(null), 6000);
		return () => window.clearTimeout(timer);
	}, [clipNote]);
	const [copied, setCopied] = useState(false);
	const copiedTimer = useRef(0);
	const activeRef = useRef<HTMLButtonElement | null>(null);
	const scrollerRef = useRef<HTMLDivElement | null>(null);
	const scrollingSelf = useRef(false);
	const userScrollUntil = useRef(0);
	const lastTapRef = useRef<{ i: number; t: number } | null>(null);
	const seekTimer = useRef(0);
	const dragOrigin = useRef<number | null>(null);

	const sel =
		anchor != null && focus != null
			? { from: Math.min(anchor, focus), to: Math.max(anchor, focus) }
			: null;
	const selectedWords = sel ? words.slice(sel.from, sel.to + 1) : [];
	const selectedText = joinCaptionWords(selectedWords.map((w) => w.text));
	const copyText = transcriptPlainText(words, fallbackText);
	const picking = !editing && sel != null && selectedText !== "";
	const notice = editing ? null : awaitingEnd ? t("doubleClickLastWord") : clipNote;
	const clearSelection = () => {
		setAnchor(null);
		setFocus(null);
		setDragging(false);
		setAwaitingEnd(false);
		lastTapRef.current = null;
		window.clearTimeout(seekTimer.current);
		if (externalKey.current != null) {
			externalKey.current = null;
			onSelectionChange?.(null);
		}
	};
	// A range from the timeline or the vision list highlights its words. Setting
	// them here is not the user picking words, so the effect below stays quiet.
	const externalKey = useRef<string | null>(null);
	const reportedPick = useRef(false);
	const rangeOrigin = selectionRange?.origin ?? null;
	const rangeStart = selectionRange?.startSec ?? null;
	const rangeEnd = selectionRange?.endSec ?? null;
	const scrollUntilRange = useRef("");
	const hadRange = useRef(false);
	useEffect(() => {
		if (rangeStart == null || rangeEnd == null) {
			// Cleared from outside. Without the props this never fires, so a pane on
			// its own keeps its selection when the words change.
			if (hadRange.current) {
				hadRange.current = false;
				externalKey.current = null;
				reportedPick.current = false;
				setAnchor(null);
				setFocus(null);
				setAwaitingEnd(false);
			}
			return;
		}
		hadRange.current = true;
		if (rangeOrigin === "transcript") return;
		const found = wordIndexesInRange(words, rangeStart, rangeEnd);
		externalKey.current = found ? `${found.from}:${found.to}` : "none";
		setAnchor(found?.from ?? null);
		setFocus(found?.to ?? null);
		setAwaitingEnd(false);
		const key = `${rangeOrigin}:${found?.from}`;
		if (found && key !== scrollUntilRange.current) {
			scrollUntilRange.current = key;
			userScrollUntil.current = Date.now() + 4000;
			const scroller = scrollerRef.current;
			const word = scroller?.querySelector(`[data-word-index="${found.from}"]`);
			if (scroller && word) centerInScroller(scroller, word);
		}
	}, [rangeOrigin, rangeStart, rangeEnd, words]);

	const selectionChangeRef = useRef(onSelectionChange);
	selectionChangeRef.current = onSelectionChange;
	const selFrom = sel?.from ?? null;
	const selTo = sel?.to ?? null;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the words are read at the moment the picked indexes change.
	useEffect(() => {
		const report = selectionChangeRef.current;
		if (!report) return;
		if (selFrom == null || selTo == null) {
			if (externalKey.current != null) return;
			if (reportedPick.current) {
				reportedPick.current = false;
				report(null);
			}
			return;
		}
		if (externalKey.current === `${selFrom}:${selTo}`) return;
		externalKey.current = null;
		const picked = words.slice(selFrom, selTo + 1);
		const first = picked[0];
		const last = picked[picked.length - 1];
		if (!first || !last) return;
		reportedPick.current = true;
		report({
			startSec: first.start,
			endSec: last.end,
			origin: "transcript",
			text: joinCaptionWords(picked.map((w) => w.text)),
		});
	}, [selFrom, selTo]);

	const applyDoubleClick = (index: number) => {
		window.clearTimeout(seekTimer.current);
		lastTapRef.current = null;
		setDragging(false);
		const next = selectionAfterDoubleClick(anchor, awaitingEnd, index);
		setAnchor(next.anchor);
		setFocus(next.focus);
		setAwaitingEnd(next.awaitingEnd);
	};
	const runClip = (range: {
		startSec: number;
		endSec: number;
		text: string;
		fullVideo?: boolean;
	}) => {
		if (!onClipSelection) return;
		setClipping(true);
		setClipNote(null);
		void Promise.resolve(onClipSelection(range))
			.then(() => setClipNote(range.fullVideo ? t("fullVideoAdded") : t("clipAdded")))
			.catch((e) => setClipNote(e instanceof Error ? e.message : t("couldNotClip")))
			.finally(() => setClipping(false));
	};
	const handleCopy = useCallback(async () => {
		if (!copyText) return;
		try {
			await copyPlainText(copyText);
			setCopied(true);
			window.clearTimeout(copiedTimer.current);
			copiedTimer.current = window.setTimeout(() => setCopied(false), 2000);
		} catch {
			/* clipboard unavailable */
		}
	}, [copyText]);

	useEffect(
		() => () => {
			window.clearTimeout(copiedTimer.current);
			window.clearTimeout(seekTimer.current);
		},
		[],
	);

	const setEdit = useCallback(
		(next: boolean) => {
			setEditing(next);
			onEditingChange?.(next);
		},
		[onEditingChange],
	);

	const activeIdx = editing ? -1 : activeWordIndex(words, globalCurrentTime);
	const speakerLines = useMemo<SpeakerLine[] | null>(
		() => (speakerTurns && voiceCount(speakerTurns) >= 2 ? buildSpeakerLines(words, speakerTurns, timeOffsetSec) : null),
		[words, speakerTurns, timeOffsetSec],
	);

	useEffect(() => {
		if (editing || activeIdx < 0) return;
		// The words stay put while they are being picked.
		if (dragging || awaitingEnd) return;
		if (Date.now() < userScrollUntil.current) return;
		const el = activeRef.current;
		if (!el) return;
		scrollingSelf.current = true;
		if (scrollerRef.current) centerInScroller(scrollerRef.current, el);
		const timer = window.setTimeout(() => {
			scrollingSelf.current = false;
		}, 350);
		return () => window.clearTimeout(timer);
	}, [activeIdx, editing, dragging, awaitingEnd]);

	const onPaneScroll = () => {
		if (scrollingSelf.current) return;
		userScrollUntil.current = Date.now() + 1600;
	};

	if (loading) {
		return (
			<div className="flex items-center gap-2 px-5 py-3 text-1 text-text-muted border-t border-border">
				<Loader2 size={14} className="animate-spin" />
				{t("loadingTranscript")}
			</div>
		);
	}

	const empty = words.length === 0 && !fallbackText;
	if (empty) {
		const strip = "flex flex-wrap items-center gap-2 px-5 py-3 text-1 text-text-muted border-t border-border";
		const button =
			"rounded-md border border-primary/40 px-2 py-0.5 text-11px text-text-primary hover:bg-primary/10";
		if (loadError) {
			return (
				<div className={strip}>
					{loadError}
					{onRetryLoad ? (
						<button type="button" onClick={onRetryLoad} className={button}>
							{t("retry")}
						</button>
					) : null}
				</div>
			);
		}
		if (transcribing) {
			return (
				<div className={strip}>
					<Loader2 size={14} className="animate-spin" />
					{t("transcribing")}
				</div>
			);
		}
		if (!transcribeControl) return null;
		return (
			<div className={strip}>
				{transcribeError ?? t("noTranscriptForFile")}
				{transcribeControl}
			</div>
		);
	}

	const renderWord = (w: TimedWord, i: number) => {
		const active = i === activeIdx;
		const chosen = sel != null && i >= sel.from && i <= sel.to;
		return (
			<button
				key={`${w.start}:${i}`}
				type="button"
				ref={active ? activeRef : undefined}
				data-word-index={i}
				onMouseDown={(e) => {
					// Following the playback may not move the word before a second click lands.
					userScrollUntil.current = Math.max(userScrollUntil.current, Date.now() + 1600);
					if (e.detail >= 2) return;
					if (e.shiftKey && anchor != null) {
						setFocus(i);
						setAwaitingEnd(false);
						return;
					}
					dragOrigin.current = i;
					setDragging(true);
				}}
				onMouseEnter={() => {
					if (!dragging) return;
					const origin = dragOrigin.current;
					if (origin == null || origin === i) return;
					setAwaitingEnd(false);
					setAnchor(origin);
					setFocus(i);
				}}
				onMouseUp={() => setDragging(false)}
				onClick={() => {
					const now = Date.now();
					const prev = lastTapRef.current;
					if (prev && prev.i === i && now - prev.t < DOUBLE_CLICK_MS) {
						applyDoubleClick(i);
						return;
					}
					lastTapRef.current = { i, t: now };
					if (
						anchor != null &&
						focus != null &&
						anchor !== focus &&
						!awaitingEnd
					) {
						return;
					}
					window.clearTimeout(seekTimer.current);
					const start = w.start;
					seekTimer.current = window.setTimeout(() => {
						onSeek(Math.max(0, start - timeOffsetSec));
					}, DOUBLE_CLICK_MS);
				}}
				className={`touch-manipulation rounded px-0.5 text-left ${
					chosen
						? "bg-amber-9/40 text-text-primary"
						: active
							? "bg-primary/25 text-text-primary"
							: "hover:bg-background-elevated"
				}`}
				title={`${w.start.toFixed(1)}s`}
			>
				{w.text}{" "}
			</button>
		);
	};

	return (
		<div
			data-tour="source-transcript"
			className={
				fill
					? "flex h-full min-h-0 flex-col bg-background-secondary"
					: "border-t border-border flex flex-col min-h-ui-160 max-h-[32vh] bg-background-secondary"
			}
		>
			<div className="flex min-h-9 items-center justify-between gap-2 px-4 py-2 shrink-0">
				<div className="flex items-center gap-2 min-w-0">
					<p className="text-11px font-medium text-text-primary truncate" title={notice ?? undefined} aria-live="polite">
						{notice ?? (
							<>
								{t("transcript")}
								{words.length > 0 ? ` · ${t("wordCount", { count: words.length })}` : ""}
							</>
						)}
					</p>
					{hasEdits && (
						<span className="text-10px px-1.5 py-0.5 rounded bg-violet-9/20 text-violet-11 font-medium">
							{t("edited")}
						</span>
					)}
				</div>
				{/* The selection's buttons take the place of the pane's own. As a row over the
				    words they pushed every word down the moment a selection started. */}
				{picking ? (
					<div className="flex items-center gap-1.5 shrink-0">
						<button
							type="button"
							onClick={() => void copyPlainText(selectedText)}
							className="rounded-md border border-border px-2 py-0.5 text-10px text-text-secondary hover:text-text-primary"
						>
							{t("copy")}
						</button>
						{onClipSelection && (
							<button
								type="button"
								data-tour="transcript-clip"
								disabled={clipping}
								onClick={() => {
									const start = selectedWords[0];
									const end = selectedWords[selectedWords.length - 1];
									if (!start || !end) return;
									// A range from elsewhere keeps its own edges, which may run past the words.
									const fromRange = selectionRange && selectionRange.origin !== "transcript";
									runClip({
										startSec: fromRange ? selectionRange.startSec : start.start,
										endSec: fromRange ? selectionRange.endSec : end.end,
										text: selectedText,
									});
								}}
								className="rounded-md border border-primary/40 bg-primary/15 px-2 py-0.5 text-10px text-text-primary disabled:opacity-60"
							>
								{clipping ? t("clipping") : t("clip")}
							</button>
						)}
						<button
							type="button"
							onClick={clearSelection}
							className="rounded-md border border-border px-2 py-0.5 text-10px text-text-muted hover:text-text-primary"
						>
							{t("clear")}
						</button>
					</div>
				) : (
				<div className="flex items-center gap-1.5 shrink-0">
					<button
						type="button"
						disabled={!copyText}
						onClick={() => {
							void handleCopy();
						}}
						className="inline-flex items-center gap-1 text-10px px-2 py-0.5 rounded-md border border-border text-text-secondary hover:text-text-primary hover:bg-background-elevated disabled:opacity-50"
						title={t("copyTranscriptText")}
					>
						{copied ? <Check size={10} /> : <Copy size={10} />}
						{copied ? t("copied") : t("copyAll")}
					</button>
					{onClipSelection && words.length > 0 && (
						<button
							type="button"
							data-tour="transcript-clip-all"
							disabled={clipping}
							onClick={() => {
								const last = words[words.length - 1];
								const end =
									typeof durationSec === "number" && durationSec > (last?.end ?? 0)
										? durationSec
										: (last?.end ?? 0);
								runClip({
									startSec: 0,
									endSec: end,
									text: copyText,
									fullVideo: true,
								});
							}}
							className="text-10px px-2 py-0.5 rounded-md border border-primary/40 text-text-primary hover:bg-primary/10 disabled:opacity-60"
							title={t("clipAllTitle")}
						>
							{clipping ? t("clipping") : t("clipAll")}
						</button>
					)}
					{editing ? (
						<>
							<button
								type="button"
								disabled={saving || applying}
								onClick={() => {
									void Promise.resolve(onSave()).then(() => setEdit(false));
								}}
								className="text-10px px-2 py-0.5 rounded-md border border-primary/40 text-primary hover:bg-primary/10 disabled:opacity-60"
							>
								{saving ? t("saving") : t("save")}
							</button>
							<button
								type="button"
								disabled={saving || applying}
								onClick={() => {
									void Promise.resolve(onApply()).then(() => setEdit(false));
								}}
								className="text-10px px-2 py-0.5 rounded-md border border-border text-text-secondary hover:text-text-primary hover:bg-background-elevated disabled:opacity-60"
								title={t("applyForEveryoneTitle")}
							>
								{applying ? t("applying") : t("applyForEveryone")}
							</button>
							{hasEdits && (
								<button
									type="button"
									disabled={saving || applying}
									onClick={() => {
										void Promise.resolve(onRevert()).then(() => setEdit(false));
									}}
									className="text-10px px-2 py-0.5 rounded-md text-red-11 hover:bg-red-10/10 disabled:opacity-60"
								>
									{t("revert")}
								</button>
							)}
							<button
								type="button"
								onClick={() => setEdit(false)}
								className="p-1 rounded text-text-muted hover:text-text-primary"
								title={t("doneEditing")}
							>
								<X size={12} />
							</button>
						</>
					) : (
						<button
							type="button"
							onClick={() => setEdit(true)}
							className="inline-flex items-center gap-1 text-10px px-2 py-0.5 rounded-md border border-border text-text-secondary hover:text-text-primary hover:bg-background-elevated"
						>
							<Pencil size={10} />
							{t("edit")}
						</button>
					)}
				</div>
				)}
			</div>

			<div
				ref={scrollerRef}
				data-tour="source-transcript-words"
				onScroll={onPaneScroll}
				className="flex-1 min-h-0 overflow-y-auto px-4 pb-3"
			>
				{editing ? (
					<div className="flex flex-wrap gap-1 items-start">
						<button
							type="button"
							onClick={() => onChangeWords(insertAtStart(words, timeOffsetSec))}
							className="text-10px px-1 py-0.5 rounded border border-dashed border-border text-text-muted hover:text-text-primary"
							title={t("insertWordAtStart")}
						>
							+
						</button>
						{words.map((w, i) => (
							<span
								key={`${w.start}:${i}`}
								className="inline-flex items-center"
							>
								<span className="inline-flex items-center rounded border border-border bg-background-tertiary px-1 py-0.5">
									<input
										type="text"
										value={w.text}
										onChange={(e) => {
											const text = e.target.value;
											onChangeWords(
												words.map((word, idx) =>
													idx === i ? { ...word, text } : word,
												),
											);
										}}
										className="bg-transparent border-none outline-none text-11px text-text-primary min-w-[2ch]"
										style={{ width: `${Math.max(2, w.text.length + 1)}ch` }}
									/>
									<button
										type="button"
										onClick={() =>
											onChangeWords(words.filter((_, idx) => idx !== i))
										}
										className="text-10px text-text-muted hover:text-red-11 ml-0.5"
										title={t("deleteWord")}
									>
										×
									</button>
								</span>
								<button
									type="button"
									onClick={() => onChangeWords(insertAfter(words, i))}
									className="text-10px px-0.5 text-text-muted hover:text-text-primary"
									title={t("insertWordAfter")}
								>
									+
								</button>
							</span>
						))}
					</div>
				) : words.length > 0 ? (
					<p className="touch-manipulation select-none text-12px text-text-secondary leading-relaxed">
						{speakerLines
							? speakerLines.map((line) => (
									<span key={`line:${line.from}`} className="mb-1.5 block">
										{line.voice != null && speakerThumbs?.get(line.voice) ? (
											<VoiceThumb bitmap={speakerThumbs.get(line.voice) as ImageBitmap} voice={line.voice} />
										) : null}
										<span
											className={`mr-1 select-none text-10px font-semibold uppercase tracking-wide ${speakerTone(line.voice)}`}
										>
											{line.voice == null ? t("speaker") : t("speakerNumber", { number: line.voice + 1 })}
										</span>
										{words.slice(line.from, line.to + 1).map((w, k) => renderWord(w, line.from + k))}
									</span>
								))
							: words.map((w, i) => renderWord(w, i))}
					</p>
				) : (
					<p className="text-12px text-text-muted italic">
						{fallbackText || t("noTranscriptForPart")}
					</p>
				)}
			</div>
		</div>
	);
}
