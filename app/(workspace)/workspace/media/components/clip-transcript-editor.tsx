"use client";

import { useTranslations } from "use-intl";
import { useCallback, useState } from "react";

// ─── Clip Transcript Editor ──────────────────────────────────────────────────

export interface ClipWord {
	text: string;
	start: number;
	end: number;
	/** If true, this word was deleted (hidden but preserves timing gap). */
	deleted?: boolean;
}

/**
 * Inline word-level transcript editor for clip cards.
 *
 * Each word is rendered as an editable pill with its timestamp preserved.
 * - Edit: change the text without affecting timing
 * - Delete: marks the word as deleted, leaving a time gap
 * - Add: inserts a new word between existing ones using the gap time
 * - Extend: pull in the previous/next word from the source transcript
 * - Shrink: remove the first/last word and update clip boundaries
 *
 * Timing of adjacent words is NEVER affected by edits.
 *
 * Shared by the Clip Ideas panel (Generate column) and the Review card
 * (Review column) so both surfaces edit transcripts identically.
 */
export function ClipTranscriptEditor({
	words: initialWords,
	onChange,
	sourceWords,
	startWordIdx,
	endWordIdx,
	touchFriendly = false,
}: {
	words: ClipWord[];
	onChange: (updatedWords: ClipWord[], newText: string, newBounds?: { start_sec?: number; end_sec?: number; startWordIdx?: number; endWordIdx?: number }) => void;
	/** Full source transcript words — enables boundary extension. */
	sourceWords?: Array<{ text: string; start: number; end: number }>;
	/** Clip's start position in sourceWords (for extend-start). */
	startWordIdx?: number;
	/** Clip's end position in sourceWords, exclusive (for extend-end). */
	endWordIdx?: number;
	/**
	 * Mobile/touch mode: larger tap targets (~36–44px) and always-visible
	 * delete/insert controls (no hover on touch). Used by the Review card on
	 * phones; desktop keeps the compact hover-based layout.
	 */
	touchFriendly?: boolean;
}) {
	const t = useTranslations("editorMisc.clipTranscript");
	const [words, setWords] = useState<ClipWord[]>(initialWords);
	const [showDeleted, setShowDeleted] = useState(false);
	// Track the current boundary indices as they shift with extend/shrink
	const [curStartIdx, setCurStartIdx] = useState(startWordIdx ?? 0);
	const [curEndIdx, setCurEndIdx] = useState(endWordIdx ?? 0);

	const visibleWords = showDeleted ? words : words.filter((w) => !w.deleted);
	const deletedCount = words.filter((w) => w.deleted).length;
	const activeWordCount = words.filter((w) => !w.deleted).length;

	// Can we extend further in each direction?
	const canExtendStart = !!(sourceWords && curStartIdx > 0);
	const canExtendEnd = !!(sourceWords && curEndIdx < (sourceWords?.length ?? 0));
	// Minimum 3 active words to allow shrinking
	const canShrinkStart = activeWordCount > 3;
	const canShrinkEnd = activeWordCount > 3;

	// Touch-friendly sizing: larger tap targets + always-visible inline controls.
	const boundaryBtnCls = touchFriendly
		? "w-9 h-9 text-2"
		: "w-5 h-5 text-10px";
	// On touch there is no hover, so delete/insert must stay visible.
	const inlineCtrlVisibility = touchFriendly
		? "opacity-100"
		: "opacity-0 group-hover:opacity-100";
	const deleteBtnCls = touchFriendly ? "ml-1 px-1 text-2" : "ml-0.5";
	const insertBtnCls = touchFriendly ? "px-1.5 text-2" : "px-0.5 -mx-0.5";

	const emitChange = useCallback(
		(updated: ClipWord[], newBounds?: { start_sec?: number; end_sec?: number; startWordIdx?: number; endWordIdx?: number }) => {
			setWords(updated);
			const text = updated
				.filter((w) => !w.deleted && w.text.trim())
				.map((w) => w.text)
				.join(" ");
			onChange(updated, text, newBounds);
		},
		[onChange],
	);

	const handleEditWord = useCallback(
		(idx: number, newText: string) => {
			const updated = words.map((w, i) =>
				i === idx ? { ...w, text: newText } : w,
			);
			emitChange(updated);
		},
		[words, emitChange],
	);

	const handleDeleteWord = useCallback(
		(idx: number) => {
			const updated = words.map((w, i) =>
				i === idx ? { ...w, deleted: true } : w,
			);
			emitChange(updated);
		},
		[words, emitChange],
	);

	const handleRestoreWord = useCallback(
		(idx: number) => {
			const updated = words.map((w, i) =>
				i === idx ? { ...w, deleted: false } : w,
			);
			emitChange(updated);
		},
		[words, emitChange],
	);

	const handleInsertWord = useCallback(
		(afterIdx: number) => {
			// Insert in the original (full) array
			// Find the actual index in the full words array
			const visibleWord = visibleWords[afterIdx];
			const fullIdx = words.indexOf(visibleWord);
			if (fullIdx < 0) return;

			const prev = words[fullIdx];
			const next = words[fullIdx + 1];
			// New word occupies the gap between prev.end and next.start
			const newWord: ClipWord = {
				text: "",
				start: prev ? prev.end : 0,
				end: next ? next.start : prev ? prev.end + 0.1 : 0,
			};
			const updated = [...words];
			updated.splice(fullIdx + 1, 0, newWord);
			emitChange(updated);
		},
		[words, visibleWords, emitChange],
	);

	// ── Boundary Extension / Shrink ─────────────────────────────────────

	/** Extend clip start: prepend the previous word from sourceWords */
	const handleExtendStart = useCallback(() => {
		if (!sourceWords || curStartIdx <= 0) return;
		const prevIdx = curStartIdx - 1;
		const prevWord = sourceWords[prevIdx];
		const newWord: ClipWord = { text: prevWord.text, start: prevWord.start, end: prevWord.end };
		const updated = [newWord, ...words];
		const newStartIdx = prevIdx;
		setCurStartIdx(newStartIdx);
		emitChange(updated, {
			start_sec: prevWord.start,
			startWordIdx: newStartIdx,
		});
	}, [sourceWords, curStartIdx, words, emitChange]);

	/** Extend clip end: append the next word from sourceWords */
	const handleExtendEnd = useCallback(() => {
		if (!sourceWords || curEndIdx >= sourceWords.length) return;
		const nextWord = sourceWords[curEndIdx];
		const newWord: ClipWord = { text: nextWord.text, start: nextWord.start, end: nextWord.end };
		const updated = [...words, newWord];
		const newEndIdx = curEndIdx + 1;
		setCurEndIdx(newEndIdx);
		emitChange(updated, {
			end_sec: nextWord.end,
			endWordIdx: newEndIdx,
		});
	}, [sourceWords, curEndIdx, words, emitChange]);

	/** Shrink clip start: remove the first non-deleted word */
	const handleShrinkStart = useCallback(() => {
		if (activeWordCount <= 3) return;
		const firstActiveIdx = words.findIndex((w) => !w.deleted);
		if (firstActiveIdx < 0) return;
		const updated = words.filter((_, i) => i !== firstActiveIdx);
		const newFirst = updated.find((w) => !w.deleted);
		const newStartIdx = curStartIdx + 1;
		setCurStartIdx(newStartIdx);
		if (newFirst) {
			emitChange(updated, {
				start_sec: newFirst.start,
				startWordIdx: newStartIdx,
			});
		} else {
			emitChange(updated);
		}
	}, [words, activeWordCount, curStartIdx, emitChange]);

	/** Shrink clip end: remove the last non-deleted word */
	const handleShrinkEnd = useCallback(() => {
		if (activeWordCount <= 3) return;
		let lastActiveIdx = -1;
		for (let i = words.length - 1; i >= 0; i--) {
			if (!words[i].deleted) { lastActiveIdx = i; break; }
		}
		if (lastActiveIdx < 0) return;
		const updated = words.filter((_, i) => i !== lastActiveIdx);
		const newLast = [...updated].reverse().find((w) => !w.deleted);
		const newEndIdx = curEndIdx - 1;
		setCurEndIdx(newEndIdx);
		if (newLast) {
			emitChange(updated, {
				end_sec: newLast.end,
				endWordIdx: newEndIdx,
			});
		} else {
			emitChange(updated);
		}
	}, [words, activeWordCount, curEndIdx, emitChange]);

	/** Format seconds as compact timestamp (e.g. 1:23.4) */
	const fmtTs = (sec: number) => {
		const m = Math.floor(sec / 60);
		const s = sec % 60;
		return m > 0 ? `${m}:${s.toFixed(1).padStart(4, "0")}` : `${s.toFixed(1)}s`;
	};

	const hasBoundaryControls = !!(sourceWords && startWordIdx != null && endWordIdx != null);

	return (
		<div className="mt-1.5">
			<div className="flex items-center justify-between mb-1">
				<span className="text-1 text-gray-11">
					{t("heading", {
						count: visibleWords.filter((w) => !w.deleted).length,
					})}
				</span>
				{deletedCount > 0 && (
					<button
						type="button"
						onClick={() => setShowDeleted(!showDeleted)}
						className="text-1 text-gray-11 hover:text-gray-11 transition-colors"
					>
						{showDeleted
							? t("hideDeleted", { count: deletedCount })
							: t("showDeleted", { count: deletedCount })}
					</button>
				)}
			</div>
			<div className="flex items-stretch gap-1">
				{/* ── Left boundary controls (extend/shrink start) ── */}
				{hasBoundaryControls && (
					<div className="flex flex-col items-center justify-center gap-0.5 shrink-0">
						<button
							type="button"
							onClick={handleExtendStart}
							disabled={!canExtendStart}
							className={`${boundaryBtnCls} flex items-center justify-center rounded font-bold transition-colors border border-emerald-7 bg-emerald-2 text-emerald-11 hover:bg-emerald-3 disabled:opacity-30 disabled:cursor-not-allowed`}
							title={
								canExtendStart
									? t("addPrevious", { word: sourceWords?.[curStartIdx - 1]?.text ?? "" })
									: t("noneBefore")
							}
						>
							⊕
						</button>
						<button
							type="button"
							onClick={handleShrinkStart}
							disabled={!canShrinkStart}
							className={`${boundaryBtnCls} flex items-center justify-center rounded font-bold transition-colors border border-red-7 bg-red-2 text-red-11 hover:bg-red-3 disabled:opacity-30 disabled:cursor-not-allowed`}
							title={canShrinkStart ? t("removeFirst") : t("minimum")}
						>
							⊖
						</button>
					</div>
				)}

				{/* ── Word pills ── */}
				<div className="flex flex-wrap gap-[3px] items-end bg-gray-a2 rounded-md p-1.5 max-h-48 overflow-y-auto flex-1 min-w-0">
					{visibleWords.map((word, vi) => {
						const isDeleted = word.deleted;
						return (
							<span key={`${vi}-${word.start}`} className="inline-flex items-end group">
								<span className="inline-flex flex-col items-center">
									{/* Word pill */}
									<span
										className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-1 transition-colors ${
											isDeleted
												? "bg-red-a2 text-red-11 line-through border border-dashed border-red-a4"
												: "bg-gray-a6 text-gray-12 border border-gray-a3 hover:border-blue-a5 hover:bg-blue-a1"
										}`}
										title={`${word.start.toFixed(2)}s → ${word.end.toFixed(2)}s (${(word.end - word.start).toFixed(2)}s)`}
									>
										{isDeleted ? (
											<>
												<span className="opacity-50">{word.text}</span>
												<button
													type="button"
													onClick={() => handleRestoreWord(words.indexOf(word))}
													className="text-1 text-red-11 hover:text-green-11 ml-0.5 transition-colors"
													title={t("restore")}
												>
													↩
												</button>
											</>
										) : (
											<>
												<input
													type="text"
													value={word.text}
													onChange={(e) => handleEditWord(words.indexOf(word), e.target.value)}
													className="bg-transparent border-none outline-none text-1 text-gray-12 min-w-[1.5ch]"
													style={{ width: `${Math.max(1.5, word.text.length + 0.5)}ch` }}
												/>
												<button
													type="button"
													onClick={() => handleDeleteWord(words.indexOf(word))}
													className={`text-1 text-gray-11 hover:text-red-11 transition-all ${inlineCtrlVisibility} ${deleteBtnCls}`}
													title={t("deleteWord")}
												>
													×
												</button>
											</>
										)}
									</span>
									{/* Start timestamp below the word */}
									<span className="text-8px leading-none text-gray-11 font-mono mt-0.5 select-none">
										{fmtTs(word.start)}
									</span>
								</span>
								{/* Insert button between words — visible on hover */}
								{!isDeleted && vi < visibleWords.length - 1 && (
									<button
										type="button"
										onClick={() => handleInsertWord(vi)}
										className={`text-1 text-gray-11 hover:text-green-11 transition-all self-center ${inlineCtrlVisibility} ${insertBtnCls}`}
										title={t("insertWord")}
									>
										+
									</button>
								)}
							</span>
						);
					})}
				</div>

				{/* ── Right boundary controls (shrink/extend end) ── */}
				{hasBoundaryControls && (
					<div className="flex flex-col items-center justify-center gap-0.5 shrink-0">
						<button
							type="button"
							onClick={handleShrinkEnd}
							disabled={!canShrinkEnd}
							className={`${boundaryBtnCls} flex items-center justify-center rounded font-bold transition-colors border border-red-7 bg-red-2 text-red-11 hover:bg-red-3 disabled:opacity-30 disabled:cursor-not-allowed`}
							title={canShrinkEnd ? t("removeLast") : t("minimum")}
						>
							⊖
						</button>
						<button
							type="button"
							onClick={handleExtendEnd}
							disabled={!canExtendEnd}
							className={`${boundaryBtnCls} flex items-center justify-center rounded font-bold transition-colors border border-emerald-7 bg-emerald-2 text-emerald-11 hover:bg-emerald-3 disabled:opacity-30 disabled:cursor-not-allowed`}
							title={
								canExtendEnd
									? t("addNext", { word: sourceWords?.[curEndIdx]?.text ?? "" })
									: t("noneAfter")
							}
						>
							⊕
						</button>
					</div>
				)}
			</div>
		</div>
	);
}
