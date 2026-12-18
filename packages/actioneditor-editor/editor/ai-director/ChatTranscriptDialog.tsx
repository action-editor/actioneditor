/**
 * ChatTranscriptDialog — read-only view of an AI Director conversation, opened
 * from a Review clip's "View conversation". Access is enforced server-side: the
 * load fails with 403 for users without owner/share access, in which case we
 * show a friendly notice rather than the transcript.
 */

import React, { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { loadChat, type StoredChatMessage } from "@/lib/ai-director/chat-store";
import { EditorModalPortal } from "../editor-modal-portal";

export interface ChatTranscriptDialogProps {
	chatId: string;
	onClose: () => void;
}

export const ChatTranscriptDialog: React.FC<ChatTranscriptDialogProps> = ({ chatId, onClose }) => {
	const t = useTranslations("director.transcript");
	const [messages, setMessages] = useState<StoredChatMessage[] | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const chat = await loadChat(chatId);
				if (!cancelled) setMessages(chat.messages ?? []);
			} catch (err) {
				if (!cancelled) {
					const msg = err instanceof Error ? err.message : String(err);
					setError(
						msg.startsWith("403") || msg.startsWith("404")
							? t("noAccess")
							: msg,
					);
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [chatId, t]);

	// Escape closes the dialog, the keyboard twin of a click on the backdrop.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	return (
		<EditorModalPortal>
			{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: backdrop click closes; Escape closes via the keydown listener on document */}
			<div className="openreel-editor fixed inset-0 z-(--layer-modal) flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
				{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: stops clicks inside the card reaching the backdrop's close; not a control */}
				<div
					className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-lg bg-gray-1 shadow-xl"
					onClick={(e) => e.stopPropagation()}
				>
					<div className="flex items-center justify-between border-b border-gray-6 px-4 py-2">
						<h3 className="text-2 font-semibold text-gray-12">{t("title")}</h3>
						<button type="button" onClick={onClose} aria-label={t("close")} title={t("close")} className="text-gray-11 hover:text-gray-11">
							✕
						</button>
					</div>
					<div className="flex-1 space-y-2 overflow-auto p-3">
						{error && <p className="text-12px text-gray-11">{error}</p>}
						{!error && !messages && <p className="text-12px text-gray-11">{t("loading")}</p>}
						{messages?.map((m) => (
							<div key={m.id} className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
								<div
									className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-13px ${
										m.role === "user"
											? "bg-fuchsia-9 text-white"
											: "bg-gray-2 text-gray-12"
									}`}
								>
									{m.text}
								</div>
							</div>
						))}
						{messages && messages.length === 0 && (
							<p className="text-12px text-gray-11">{t("empty")}</p>
						)}
					</div>
				</div>
			</div>
		</EditorModalPortal>
	);
};

export default ChatTranscriptDialog;
