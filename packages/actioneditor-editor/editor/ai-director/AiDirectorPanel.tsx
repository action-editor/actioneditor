/**
 * AiDirectorPanel — the conversational "AI Director" chat surface.
 *
 * Drives a {@link DirectorSession} that edits a LIVE editor session: the first
 * message builds a deck from the seeded source, later messages are interpreted
 * into editor ops and applied to the same global `project-store` the preview is
 * bound to (so edits show up live). Each assistant turn echoes a human summary of
 * what changed and offers an "Undo" affordance that calls the editor's real
 * `undo()` (covering both the action history and the property-level clip stack).
 *
 * Built as a self-contained editor panel so Phase 2 can dock it in the normal
 * editor with no rework.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { BrowserLLMEngine, type LLMStatus } from "@/lib/llm/engine";
import { DirectorModelMenu, directorStatusLabel, useDirectorModelChoice } from "./DirectorModelMenu";
import type { DirectorSession } from "@/lib/ai-director/session";
import type { StoredChatMessage } from "@/lib/ai-director/chat-store";
import type { VideoTemplateProgress } from "@/lib/video-template/types";
import { useProjectStore } from "../../stores/project-store";
import { useVoiceDictation } from "../../hooks/useVoiceDictation";
import { useSpokenReplies } from "../../hooks/useSpokenReplies";

interface ChatMessage {
	id: string;
	role: "user" | "assistant";
	text: string;
	/** Assistant turns that mutated the project can be undone. */
	undoable?: boolean;
	/** How many editor undo() calls revert this turn. */
	undoSteps?: number;
	pending?: boolean;
	/** Resumed from a prior session — the live undo stack no longer matches. */
	historical?: boolean;
	/** A proposed pipeline-default change awaiting Apply/Cancel. */
	pendingSetting?: { path: string; value: unknown; label: string };
	/** Set once a pipeline-setting change has been applied (offers Revert). */
	settingApplied?: boolean;
	settingPath?: string;
	settingPrev?: unknown;
	settingError?: string;
}

export interface AiDirectorPanelProps {
	session: DirectorSession;
	className?: string;
	/** Optional: render a Save/Generate action in the panel footer. */
	onSaveToReview?: () => void;
	saving?: boolean;
	/** Seed the transcript from a persisted/resumed chat. */
	initialMessages?: StoredChatMessage[];
	/**
	 * Called after each settled turn (and after undo) with the current
	 * transcript so the caller can persist it (composing session_state from the
	 * session it owns).
	 */
	onPersist?: (messages: StoredChatMessage[]) => void;
	/** Owner-only: render a "Share" control in the header. */
	canShare?: boolean;
	onShare?: () => void;
	/**
	 * Apply a pipeline-wide setting change (affects FUTURE clips). Provided only
	 * by surfaces that own pipeline settings (the inline studio). Returns the
	 * previous value so the chat can offer a one-click Revert. When omitted, the
	 * panel tells the user pipeline edits aren't available here.
	 */
	onApplyPipelineSettings?: (
		path: string,
		value: unknown,
	) => Promise<{ prev: unknown } | void> | { prev: unknown } | void;
}

const uid = () => Math.random().toString(36).slice(2, 10);

/** Serialize local chat state for persistence (drops transient `pending`). */
function toStored(messages: ChatMessage[]): StoredChatMessage[] {
	return messages
		.filter((m) => !m.pending)
		.map((m) => ({
			id: m.id,
			role: m.role,
			text: m.text,
			undoable: m.undoable,
			undoSteps: m.undoSteps,
			historical: m.historical,
		}));
}

export const AiDirectorPanel: React.FC<AiDirectorPanelProps> = ({
	session,
	className,
	onSaveToReview,
	saving,
	initialMessages,
	onPersist,
	canShare,
	onShare,
	onApplyPipelineSettings,
}) => {
	const t = useTranslations("director.panel");
	const [messages, setMessages] = useState<ChatMessage[]>(() => {
		if (initialMessages && initialMessages.length > 0) {
			// Resumed: prior assistant turns can no longer be undone (the live
			// undo stack started fresh this session), so mark them historical.
			return initialMessages.map((m) => ({
				...m,
				pending: false,
				historical: true,
				undoable: false,
			}));
		}
		return [{ id: uid(), role: "assistant", text: t("greeting") }];
	});
	const [input, setInput] = useState("");
	const [running, setRunning] = useState(false);
	const [progress, setProgress] = useState<VideoTemplateProgress | null>(null);
	const [llmStatus, setLlmStatus] = useState<LLMStatus>("unloaded");
	const modelChoice = useDirectorModelChoice();

	const abortRef = useRef<AbortController | null>(null);
	const listRef = useRef<HTMLDivElement | null>(null);

	// Talk-to-the-editor: reuse the shared in-browser Whisper STT pipeline.
	const dictation = useVoiceDictation({
		onResult: (text) => setInput((cur) => (cur ? `${cur} ${text}` : text)),
		onError: (err) => console.warn("[ai-director] voice input failed:", err),
	});

	// Spoken updates: read assistant replies aloud with the chosen Kokoro voice.
	// With none chosen (or the stock af_heart), a voice of the reply's language.
	const ttsSettings = session.config.settings;
	const [speakReplies, setSpeakReplies] = useState(!!ttsSettings.aiDirectorSpeakUpdates);
	const speech = useSpokenReplies({
		enabled: speakReplies,
		voiceId: ttsSettings.aiDirectorVoiceId || undefined,
		speed: ttsSettings.speechSpeed ?? 1.0,
		exaggeration: ttsSettings.aiDirectorVoiceExaggeration,
	});

	// ── LLM engine status (the director degrades to heuristics without it) ──
	useEffect(() => {
		const engine = BrowserLLMEngine.getInstance();
		setLlmStatus(engine.status);
		return engine.subscribe(setLlmStatus);
	}, []);

	// ── Autoscroll on new messages ──
	useEffect(() => {
		const el = listRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [messages]);

	// ── Persist transcript after each settled turn (and after undo) ──
	const onPersistRef = useRef(onPersist);
	onPersistRef.current = onPersist;
	useEffect(() => {
		if (!onPersistRef.current) return;
		if (running) return; // skip transient "Working…" states
		if (messages.some((m) => m.pending)) return;
		onPersistRef.current(toStored(messages));
	}, [messages, running]);

	const appendMessage = useCallback((m: ChatMessage) => {
		setMessages((prev) => [...prev, m]);
	}, []);

	const send = useCallback(
		async (raw: string) => {
			const text = raw.trim();
			if (!text || running) return;
			setInput("");
			speech.stop(); // interrupt any in-progress spoken reply
			appendMessage({ id: uid(), role: "user", text });
			setRunning(true);
			setProgress(null);
			const controller = new AbortController();
			abortRef.current = controller;

			const pendingId = uid();
			appendMessage({ id: pendingId, role: "assistant", text: t("working"), pending: true });

			try {
				const res = await session.runTurn(text, {
					signal: controller.signal,
					onProgress: setProgress,
				});
				if (res.reply) speech.speak(res.reply);
				const ps = res.pendingPipelineSetting;
				setMessages((prev) =>
					prev.map((m) =>
						m.id === pendingId
							? ps
								? onApplyPipelineSettings
									? {
											id: m.id,
											role: "assistant",
											text: res.reply,
											pendingSetting: ps,
										}
									: {
											id: m.id,
											role: "assistant",
											text: `${res.reply}\n${t("pipelineUnavailable")}`,
										}
								: {
										id: m.id,
										role: "assistant",
										text: res.reply,
										undoable: res.changed && res.undoSteps > 0,
										undoSteps: res.undoSteps,
									}
							: m,
					),
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				setMessages((prev) =>
					prev.map((m) =>
						m.id === pendingId
							? { id: m.id, role: "assistant", text: t("somethingWrong", { error: msg }) }
							: m,
					),
				);
			} finally {
				setRunning(false);
				setProgress(null);
				abortRef.current = null;
			}
		},
		[running, session, appendMessage, speech, onApplyPipelineSettings, t],
	);

	const stop = useCallback(() => {
		abortRef.current?.abort();
		speech.stop();
	}, [speech]);

	const applySetting = useCallback(
		async (messageId: string, path: string, value: unknown) => {
			if (!onApplyPipelineSettings) return;
			try {
				const r = await onApplyPipelineSettings(path, value);
				const previous = r && typeof r === "object" ? (r as { prev: unknown }).prev : undefined;
				setMessages((cur) =>
					cur.map((m) =>
						m.id === messageId
							? {
									...m,
									pendingSetting: undefined,
									settingApplied: true,
									settingPath: path,
									settingPrev: previous,
									text: `${m.text}\n${t("applied")}`,
								}
							: m,
					),
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				setMessages((cur) =>
					cur.map((m) => (m.id === messageId ? { ...m, settingError: msg } : m)),
				);
			}
		},
		[onApplyPipelineSettings, t],
	);

	const cancelSetting = useCallback((messageId: string) => {
		setMessages((cur) =>
			cur.map((m) =>
				m.id === messageId
					? { ...m, pendingSetting: undefined, text: `${m.text}\n${t("cancelled")}` }
					: m,
			),
		);
	}, [t]);

	const revertSetting = useCallback(
		async (messageId: string, path: string, prev: unknown) => {
			if (!onApplyPipelineSettings) return;
			try {
				await onApplyPipelineSettings(path, prev);
				setMessages((cur) =>
					cur.map((m) =>
						m.id === messageId
							? { ...m, settingApplied: false, text: `${m.text}\n${t("reverted")}` }
							: m,
					),
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				setMessages((cur) =>
					cur.map((m) => (m.id === messageId ? { ...m, settingError: msg } : m)),
				);
			}
		},
		[onApplyPipelineSettings, t],
	);

	const undoTurn = useCallback(async (messageId: string, steps: number) => {
		try {
			const n = Math.max(1, steps || 1);
			for (let i = 0; i < n; i++) {
				await useProjectStore.getState().undo();
			}
		} catch (err) {
			console.warn("[ai-director] undo failed:", err);
		}
		setMessages((prev) =>
			prev.map((m) => (m.id === messageId ? { ...m, undoable: false, text: `${m.text}\n${t("undone")}` } : m)),
		);
	}, [t]);

	const statusLabel = directorStatusLabel(modelChoice, llmStatus);

	return (
		<div className={`flex h-full flex-col bg-gray-1 text-gray-12 ${className ?? ""}`}>
			{/* Header / status */}
			<div className="flex items-center justify-between border-b border-gray-6 px-3 py-2">
				<div className="flex items-center gap-2">
					<span className="text-2 font-semibold">{t("title")}</span>
					<span
						className={`inline-block h-2 w-2 rounded-full ${
							modelChoice === "builtin" || llmStatus === "ready"
								? "bg-emerald-9"
								: llmStatus === "loading"
									? "bg-amber-9 animate-pulse"
									: "bg-gray-8"
						}`}
					/>
					<span className="text-11px text-gray-11">{statusLabel}</span>
				</div>
				<div className="flex items-center gap-1.5">
					{canShare && onShare && (
						<button
							type="button"
							onClick={onShare}
							title={t("shareTitle")}
							className="rounded bg-gray-3 px-2 py-1 text-11px font-medium text-gray-12 hover:bg-gray-4"
						>
							{t("share")}
						</button>
					)}
					<DirectorModelMenu variant="editor" />
					<button
						type="button"
						onClick={() => setSpeakReplies((v) => !v)}
						title={speakReplies ? t("muteReplies") : t("speakReplies")}
						aria-label={speakReplies ? t("muteReplies") : t("speakReplies")}
						className={`rounded px-2 py-1 text-13px leading-none ${
							speakReplies
								? `bg-fuchsia-9 text-white ${speech.speaking ? "animate-pulse" : ""}`
								: "bg-gray-3 text-gray-11 hover:bg-gray-4"
						}`}
					>
						{speakReplies ? "🔊" : "🔇"}
					</button>
				</div>
			</div>

			{/* Messages */}
			<div ref={listRef} className="flex-1 space-y-3 overflow-y-auto px-3 py-3">
				{messages.map((m) => (
					<div
						key={m.id}
						className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
					>
						<div
							className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-2 ${
								m.role === "user"
									? "bg-fuchsia-9 text-white"
									: m.pending
										? "bg-gray-3 text-gray-11"
										: "bg-gray-3 text-gray-12"
							}`}
						>
							{m.text}
						</div>
						{m.role === "assistant" && m.undoable && !m.historical && (
							<button
								type="button"
								onClick={() => undoTurn(m.id, m.undoSteps ?? 1)}
								className="mt-1 text-11px text-gray-11 underline hover:text-gray-12"
							>
								{t("undoThis")}
							</button>
						)}
						{m.role === "assistant" && m.pendingSetting && !m.historical && (
							<div className="mt-1.5 flex items-center gap-2">
								<button
									type="button"
									onClick={() =>
										applySetting(m.id, m.pendingSetting!.path, m.pendingSetting!.value)
									}
									className="rounded bg-emerald-9 px-2 py-1 text-11px font-semibold text-white hover:bg-emerald-10"
								>
									{t("apply")}
								</button>
								<button
									type="button"
									onClick={() => cancelSetting(m.id)}
									className="rounded bg-gray-4 px-2 py-1 text-11px font-medium text-gray-12 hover:bg-gray-5"
								>
									{t("cancel")}
								</button>
							</div>
						)}
						{m.role === "assistant" && m.settingApplied && !m.historical && (
							<button
								type="button"
								onClick={() => revertSetting(m.id, m.settingPath ?? "", m.settingPrev)}
								className="mt-1 text-11px text-gray-11 underline hover:text-gray-12"
							>
								{t("revert")}
							</button>
						)}
						{m.role === "assistant" && m.settingError && (
							<span className="mt-1 text-11px text-red-11">{m.settingError}</span>
						)}
					</div>
				))}
				{progress && running && (
					<div className="text-11px text-gray-11">
						{progress.message}
						{typeof progress.progress === "number" && progress.progress > 0
							? ` · ${Math.round(progress.progress)}%`
							: ""}
					</div>
				)}
			</div>

			{/* Composer */}
			<div className="border-t border-gray-6 p-2">
				<div className="flex items-end gap-2">
					<textarea
						value={input}
						onChange={(e) => setInput(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								send(input);
							}
						}}
						rows={2}
						placeholder={
							dictation.recording
								? t("listening")
								: dictation.transcribing
									? t("transcribing")
									: session.hasDeck
										? t("tellChange")
										: t("describeVideo")
						}
						className="flex-1 resize-none rounded-lg border border-gray-6 bg-gray-2 px-3 py-2 text-2 outline-none focus:border-fuchsia-8"
					/>
					{dictation.supported && (
						<button
							type="button"
							onClick={dictation.toggle}
							disabled={dictation.transcribing}
							title={dictation.recording ? t("stopTranscribe") : t("talkToEditor")}
							aria-label={dictation.recording ? t("stopTranscribe") : t("talkToEditor")}
							className={`rounded-lg px-2 py-2 text-2 disabled:opacity-50 ${
								dictation.recording
									? "bg-red-9 text-white animate-pulse"
									: "bg-gray-3 hover:bg-gray-4"
							}`}
						>
							{dictation.recording ? "■" : dictation.transcribing ? "…" : "🎤"}
						</button>
					)}
					{running ? (
						<button
							type="button"
							onClick={stop}
							className="rounded-lg bg-gray-4 px-3 py-2 text-2 font-medium hover:bg-gray-5"
						>
							{t("stop")}
						</button>
					) : (
						<button
							type="button"
							onClick={() => send(input)}
							disabled={!input.trim()}
							className="rounded-lg bg-fuchsia-9 px-3 py-2 text-2 font-medium text-white hover:bg-fuchsia-10 disabled:opacity-40"
						>
							{t("send")}
						</button>
					)}
				</div>
				{onSaveToReview && (
					<button
						type="button"
						onClick={onSaveToReview}
						disabled={!session.hasDeck || running || saving}
						className="mt-2 w-full rounded-lg bg-emerald-9 px-3 py-2 text-2 font-semibold text-white hover:bg-emerald-10 disabled:opacity-40"
					>
						{saving ? t("savingToReview") : t("generateSave")}
					</button>
				)}
			</div>
		</div>
	);
};

export default AiDirectorPanel;
