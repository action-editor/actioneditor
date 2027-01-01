/**
 * AiVideoChatInline — the AI chat studio embedded inline (no overlay), sized to
 * fit a narrow column such as the "Create with AI chat" collapsible section under
 * Generation Settings.
 *
 * Beyond the live preview + chat (shared via {@link useDirectorStudio}), this
 * surface owns chat *persistence*: it creates/resumes a private per-user chat
 * keyed to (pipeline, user), autosaves a draft template once a deck is built so
 * the deck is resumable, exposes a History picker (New chat / resume recent /
 * shared-with-me), links the chat to the finalized Review clip, and renders the
 * owner-only Share dialog. It also wires pipeline-default ("future clips")
 * setting changes back up to the pipeline config.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Preview } from "../Preview";
import { AiDirectorPanel } from "./AiDirectorPanel";
import { useDirectorStudio } from "./useDirectorStudio";
import type { DirectorSessionConfig } from "@/lib/ai-director/session";
import type { GenerateVideoTemplateResult } from "@/lib/video-template/generate-video-template";
import {
	createChat,
	loadChat,
	listChats,
	saveChat,
	makeDebouncedSaver,
	type ChatRecord,
	type ChatSummary,
	type StoredChatMessage,
} from "@/lib/ai-director/chat-store";
import { loadTemplateIntoStore } from "@/lib/ai-director/load-template-into-store";
import { editorOnScreen } from "@/packages/actioneditor-editor/editor/host-open-template";
import { ChatShareDialog } from "./ChatShareDialog";
import { getEditorHost } from "@/packages/editor-host";

export interface AiVideoChatInlineProps extends DirectorSessionConfig {
	/** Called after a successful "Save to Review". */
	onSaved?: (result: GenerateVideoTemplateResult) => void;
	/** Optional: open the same chat in the full-screen studio. */
	onExpandFullscreen?: () => void;
	/**
	 * Apply a pipeline-wide ("future clips") setting change. Provided by the
	 * pipeline UI which owns the full generation settings + the debounced
	 * PATCH /api/pipeline-configs. Returns the previous value for Revert.
	 */
	onApplyPipelineSettings?: (
		path: string,
		value: unknown,
	) => Promise<{ prev: unknown } | void> | { prev: unknown } | void;
}

function deriveTitle(messages: StoredChatMessage[], fallback: string): string {
	const firstUser = messages.find((m) => m.role === "user")?.text?.trim();
	const base = firstUser || fallback || "AI chat";
	return base.length > 60 ? `${base.slice(0, 57)}…` : base;
}

export const AiVideoChatInline: React.FC<AiVideoChatInlineProps> = (props) => {
	const { onSaved, onExpandFullscreen, onApplyPipelineSettings, ...config } = props;
	const t = useTranslations("director.inline");
	const locale = useLocale();
	// Chats are listed and saved only for an account, never a guest.
	const persistEnabled = getEditorHost().storage.account;

	// `null` id = a fresh "New chat"; a record = resume that chat.
	const [selectionId, setSelectionId] = useState<string | null>(null);
	const [resume, setResume] = useState<ChatRecord | null>(null);
	const [chats, setChats] = useState<ChatSummary[]>([]);
	const [picking, setPicking] = useState(false);
	const bootstrappedRef = useRef(false);

	const refreshChats = useCallback(async () => {
		if (!persistEnabled) return;
		try {
			const list = await listChats({
				pipelineId: config.pipelineId ?? null,
			});
			setChats(list);
			return list;
		} catch (err) {
			console.warn("[ai-director] list chats failed:", err);
			return [];
		}
	}, [persistEnabled, config.pipelineId]);

	// On first mount, load the chat list and auto-resume the most recent owned
	// draft for this pipeline (so reopening continues where you left off).
	useEffect(() => {
		if (!persistEnabled || bootstrappedRef.current) return;
		bootstrappedRef.current = true;
		(async () => {
			const list = (await refreshChats()) ?? [];
			const recentDraft = list.find(
				(c) => !c.shared_role && c.status === "draft",
			);
			if (recentDraft) {
				try {
					const full = await loadChat(recentDraft.id);
					setResume(full);
					setSelectionId(full.id);
				} catch {
					/* fall through to a fresh chat */
				}
			}
		})();
	}, [persistEnabled, refreshChats]);

	const selectChat = useCallback(async (id: string | null) => {
		setPicking(false);
		if (id === null) {
			setResume(null);
			setSelectionId(null);
			return;
		}
		try {
			const full = await loadChat(id);
			setResume(full);
			setSelectionId(id);
		} catch (err) {
			console.warn("[ai-director] resume chat failed:", err);
		}
	}, []);

	const handleChatEnsured = useCallback(
		(rec: ChatRecord) => {
			setSelectionId(rec.id);
			void refreshChats();
		},
		[refreshChats],
	);

	if (!persistEnabled) {
		return (
			<InlineStudioBody
				config={config as InlineStudioConfig}
				onSaved={onSaved}
				onExpandFullscreen={onExpandFullscreen}
				onApplyPipelineSettings={onApplyPipelineSettings}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-2">
			{/* History picker */}
			<div className="relative flex items-center justify-between">
				<button
					type="button"
					onClick={() => setPicking((v) => !v)}
					className="rounded border border-gray-6 bg-gray-1 px-2 py-1 text-11px font-medium text-gray-11 hover:bg-gray-2"
				>
					{resume ? resume.title : t("newChat")} ▾
				</button>
				<button
					type="button"
					onClick={() => selectChat(null)}
					className="text-11px font-medium text-fuchsia-11 hover:underline"
				>
					+ {t("newChat")}
				</button>
				{picking && (
					<div className="absolute left-0 top-7 z-20 max-h-60 w-64 overflow-auto rounded-md border border-gray-6 bg-gray-1 p-1 shadow-lg">
						<button
							type="button"
							onClick={() => selectChat(null)}
							className="block w-full rounded px-2 py-1 text-left text-12px text-gray-11 hover:bg-gray-3"
						>
							＋ {t("newChat")}
						</button>
						{chats.length === 0 && (
							<p className="px-2 py-1 text-11px text-gray-11">{t("noSavedChats")}</p>
						)}
						{chats.map((c) => (
							<button
								key={c.id}
								type="button"
								onClick={() => selectChat(c.id)}
								className={`block w-full rounded px-2 py-1 text-left text-12px hover:bg-gray-3 ${
									c.id === selectionId ? "bg-fuchsia-2 text-fuchsia-11" : "text-gray-11"
								}`}
							>
								<span className="block truncate">{c.title}</span>
								<span className="text-10px text-gray-11">
									{c.shared_role
										? t("sharedRole", { role: t(`roles.${c.shared_role}` as never) })
										: t.has(`status.${c.status}` as never)
											? t(`status.${c.status}` as never)
											: c.status}
									{" · "}
									{new Date(c.updated_at).toLocaleDateString(locale)}
								</span>
							</button>
						))}
					</div>
				)}
			</div>

			{/* Keyed so switching chats starts a clean session + reload. */}
			<InlineStudioBody
				key={selectionId ?? "new"}
				config={config as InlineStudioConfig}
				onSaved={onSaved}
				onExpandFullscreen={onExpandFullscreen}
				onApplyPipelineSettings={onApplyPipelineSettings}
				resume={resume}
				onChatEnsured={handleChatEnsured}
			/>
		</div>
	);
};

// ─── Inner studio body (one DirectorSession per mount) ─────────────────────────

type InlineStudioConfig = DirectorSessionConfig;

interface InlineStudioBodyProps {
	config: InlineStudioConfig;
	onSaved?: (result: GenerateVideoTemplateResult) => void;
	onExpandFullscreen?: () => void;
	onApplyPipelineSettings?: AiVideoChatInlineProps["onApplyPipelineSettings"];
	/** When resuming, the persisted chat to hydrate from. */
	resume?: ChatRecord | null;
	/** Called once a chat row exists (created lazily) so the picker can refresh. */
	onChatEnsured?: (rec: ChatRecord) => void;
}

const InlineStudioBody: React.FC<InlineStudioBodyProps> = ({
	config,
	onSaved,
	onExpandFullscreen,
	onApplyPipelineSettings,
	resume,
	onChatEnsured,
}) => {
	// Link the finalized clip back to the chat when a save completes. Routed
	// through a ref so the callback can reference state defined below.
	const savedHandlerRef = useRef<(r: GenerateVideoTemplateResult) => void>(() => {});
	const studio = useDirectorStudio(config, (r) => savedHandlerRef.current(r));
	const { session, engineReady, engineError, saving, saveProgress, saveResult } = studio;
	const t = useTranslations("director.inline");

	// Chats are listed and saved only for an account, never a guest.
	const persistEnabled = getEditorHost().storage.account;
	const isOwner = !resume || !resume.shared_role;
	const canEdit = !resume || resume.shared_role !== "viewer";

	const chatIdRef = useRef<string | null>(resume?.id ?? null);
	const saverRef = useRef<ReturnType<typeof makeDebouncedSaver> | null>(
		resume?.id ? makeDebouncedSaver(resume.id) : null,
	);
	const templateSavedRef = useRef<boolean>(!!resume?.template_id);
	const [shareOpen, setShareOpen] = useState(false);
	const [deckLoading, setDeckLoading] = useState(false);

	// Resume: hydrate session state and reload the deck (if a template exists).
	useEffect(() => {
		if (!resume) return;
		session.chatId = resume.id;
		session.hydrateSessionState(resume.session_state);
		if (resume.template_id) {
			setDeckLoading(true);
			(async () => {
				try {
					await editorOnScreen()?.saveBeforeLeaving();
					await loadTemplateIntoStore({ templateId: resume.template_id!, context: config.context });
					// Keep the undo steps saved with the template: the next save
					// would otherwise replace them with only this session's.
					const { restoreSavedEditHistory } = await import(
						"../../services/editor-session-load"
					);
					await restoreSavedEditHistory();
				} catch (err) {
					console.warn("[ai-director] deck reload failed:", err);
				} finally {
					setDeckLoading(false);
				}
			})();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const ensureChat = useCallback(
		async (messages: StoredChatMessage[]): Promise<string | null> => {
			if (!persistEnabled || !canEdit) return chatIdRef.current;
			if (chatIdRef.current) return chatIdRef.current;
			try {
				const rec = await createChat({
					pipelineId: config.pipelineId ?? null,
					title: deriveTitle(messages, config.topic),
					messages,
					sessionState: session.getSessionState(),
				});
				chatIdRef.current = rec.id;
				session.chatId = rec.id;
				saverRef.current = makeDebouncedSaver(rec.id);
				onChatEnsured?.(rec);
				return rec.id;
			} catch (err) {
				console.warn("[ai-director] create chat failed:", err);
				return null;
			}
		},
		[persistEnabled, canEdit, config.pipelineId, config.topic, session, onChatEnsured],
	);

	// Autosave a draft template once a deck exists so the deck is resumable.
	const maybeSaveDraftTemplate = useCallback(async () => {
		if (templateSavedRef.current) return;
		if (!chatIdRef.current || !session.hasDeck) return;
		templateSavedRef.current = true; // guard before await (avoid double-save)
		try {
			const { saveProjectAsTemplate } = await import("@/lib/editor/automation");
			const templateId = await saveProjectAsTemplate(
				config.context,
				`AI chat — ${config.topic}`,
			);
			await saveChat(chatIdRef.current, { templateId });
		} catch (err) {
			templateSavedRef.current = false; // allow a later retry
			console.warn("[ai-director] autosave draft template failed:", err);
		}
	}, [session, config.context, config.topic]);

	const handlePersist = useCallback(
		(messages: StoredChatMessage[]) => {
			if (!persistEnabled || !canEdit) return;
			void (async () => {
				const id = await ensureChat(messages);
				if (!id) return;
				saverRef.current?.({
					messages,
					sessionState: session.getSessionState(),
					title: deriveTitle(messages, config.topic),
				});
				void maybeSaveDraftTemplate();
			})();
		},
		[persistEnabled, canEdit, ensureChat, session, config.topic, maybeSaveDraftTemplate],
	);

	// Link the finalized clip back to the chat (queue_id + status=saved).
	savedHandlerRef.current = (result: GenerateVideoTemplateResult) => {
		if (result.ok && chatIdRef.current) {
			void saveChat(chatIdRef.current, {
				status: "saved",
				queueId: result.queueItemId ?? null,
				templateId: result.templateId ?? null,
			}).catch((err) => console.warn("[ai-director] link clip failed:", err));
		}
		onSaved?.(result);
	};

	// Pipeline-default ("future clips") apply: forward to the pipeline UI, keep
	// the session's settings snapshot in sync, and record for resume/revert.
	const applyPipelineSettings = useCallback(
		async (path: string, value: unknown): Promise<{ prev: unknown } | void> => {
			if (!onApplyPipelineSettings) return;
			const r = await onApplyPipelineSettings(path, value);
			const prev = r && typeof r === "object" ? (r as { prev: unknown }).prev : undefined;
			if (path.startsWith("videoTemplate.")) {
				const key = path.slice("videoTemplate.".length);
				session.updateSettings({ [key]: value } as never);
			}
			session.recordPipelineEdit({ path, prev, next: value, appliedAt: new Date().toISOString() });
			return { prev };
		},
		[onApplyPipelineSettings, session],
	);

	const initialMessages = useMemo(() => resume?.messages, [resume]);

	return (
		<div className="flex flex-col gap-2 rounded-lg border border-gray-6 bg-gray-1 p-2">
			{/* Compact live preview */}
			<div className="relative flex h-ui-220 w-full items-center justify-center overflow-hidden rounded-md border border-gray-6 bg-gray-2">
				{engineReady ? (
					<Preview />
				) : (
					<div className="px-3 text-center text-1 text-gray-11">
						{engineError ? t("editorFailed", { error: engineError }) : t("startingEditor")}
					</div>
				)}
				{deckLoading && (
					<div className="absolute inset-0 flex items-center justify-center bg-black/50 text-1 text-gray-12">
						{t("loadingDeck")}
					</div>
				)}
				{onExpandFullscreen && (
					<button
						type="button"
						onClick={onExpandFullscreen}
						title={t("openFullScreen")}
						className="absolute right-1.5 top-1.5 rounded bg-black/60 px-2 py-1 text-11px font-medium text-gray-12 hover:bg-black/80"
					>
						⤢ {t("fullScreen")}
					</button>
				)}
			</div>

			{/* Save progress / result */}
			{(saveProgress || saveResult) && (
				<div className="px-1 text-11px">
					{saving && saveProgress && (
						<span className="text-gray-11">
							{saveProgress.message}
							{saveProgress.progress ? ` · ${Math.round(saveProgress.progress)}%` : ""}
						</span>
					)}
					{!saving && saveResult && (
						<span className={saveResult.ok ? "text-emerald-11" : "text-red-11"}>
							{saveResult.message}
						</span>
					)}
				</div>
			)}

			{/* Chat */}
			<div className="h-ui-380 overflow-hidden rounded-md border border-gray-8">
				<AiDirectorPanel
					session={session}
					onSaveToReview={canEdit ? studio.handleSave : undefined}
					saving={saving}
					initialMessages={initialMessages}
					onPersist={persistEnabled ? handlePersist : undefined}
					canShare={persistEnabled && isOwner && !!chatIdRef.current}
					onShare={() => setShareOpen(true)}
					onApplyPipelineSettings={onApplyPipelineSettings ? applyPipelineSettings : undefined}
				/>
			</div>

			{shareOpen && chatIdRef.current && (
				<ChatShareDialog chatId={chatIdRef.current} onClose={() => setShareOpen(false)} />
			)}
		</div>
	);
};

export default AiVideoChatInline;
