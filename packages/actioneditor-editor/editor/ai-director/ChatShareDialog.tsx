/**
 * ChatShareDialog — owner-only UI to share an AI Director chat with specific
 * collaborators (viewer / editor) or revoke access. Chats are private by
 * default; adding a collaborator flips the chat to "shared" server-side.
 */

import React, { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { listShares, shareChat, unshareChat, type ChatShare } from "@/lib/ai-director/chat-store";
import { EditorModalPortal } from "../editor-modal-portal";

export interface ChatShareDialogProps {
	chatId: string;
	onClose: () => void;
}

export const ChatShareDialog: React.FC<ChatShareDialogProps> = ({ chatId, onClose }) => {
	const t = useTranslations("director.share");
	const [shares, setShares] = useState<ChatShare[]>([]);
	const [identifier, setIdentifier] = useState("");
	const [role, setRole] = useState<"viewer" | "editor">("viewer");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);

	const refresh = useCallback(async () => {
		try {
			setShares(await listShares(chatId));
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [chatId]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const add = useCallback(async () => {
		const id = identifier.trim();
		if (!id) return;
		setBusy(true);
		setError(null);
		try {
			await shareChat(chatId, id, role);
			setIdentifier("");
			await refresh();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}, [chatId, identifier, role, refresh]);

	const remove = useCallback(
		async (userId: string) => {
			setBusy(true);
			try {
				await unshareChat(chatId, userId);
				await refresh();
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setBusy(false);
			}
		},
		[chatId, refresh],
	);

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
					className="w-full max-w-md rounded-lg bg-gray-1 p-4 shadow-xl"
					onClick={(e) => e.stopPropagation()}
				>
					<div className="mb-3 flex items-center justify-between">
						<h3 className="text-2 font-semibold text-gray-12">{t("title")}</h3>
						<button type="button" onClick={onClose} aria-label={t("close")} title={t("close")} className="text-gray-11 hover:text-gray-11">
							✕
						</button>
					</div>

					<p className="mb-2 text-12px text-gray-11">{t("intro")}</p>

					<div className="flex items-center gap-2">
						<input
							type="text"
							value={identifier}
							onChange={(e) => setIdentifier(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") add();
							}}
							placeholder={t("emailPlaceholder")}
							className="flex-1 rounded-md border border-gray-6 px-2.5 py-1.5 text-2 outline-none focus:border-fuchsia-8"
						/>
						<select
							value={role}
							onChange={(e) => setRole(e.target.value as "viewer" | "editor")}
							className="rounded-md border border-gray-6 bg-gray-1 px-2 py-1.5 text-2"
						>
							<option value="viewer">{t("viewer")}</option>
							<option value="editor">{t("editor")}</option>
						</select>
						<button
							type="button"
							onClick={add}
							disabled={busy || !identifier.trim()}
							className="rounded-md bg-fuchsia-9 px-3 py-1.5 text-2 font-medium text-white hover:bg-fuchsia-10 disabled:opacity-40"
						>
							{t("add")}
						</button>
					</div>

					{error && <p className="mt-2 text-12px text-red-11">{error}</p>}

					<div className="mt-3 max-h-56 overflow-auto">
						{loading ? (
							<p className="text-12px text-gray-11">{t("loading")}</p>
						) : shares.length === 0 ? (
							<p className="text-12px text-gray-11">{t("empty")}</p>
						) : (
							<ul className="space-y-1">
								{shares.map((s) => (
									<li
										key={s.user_id}
										className="flex items-center justify-between rounded border border-gray-6 px-2 py-1.5"
									>
										<div className="min-w-0">
											<span className="block truncate text-13px text-gray-11">{s.user_name}</span>
											<span className="text-11px text-gray-11">
												{t.has(`roles.${s.role}` as never) ? t(`roles.${s.role}` as never) : s.role}
											</span>
										</div>
										<button
											type="button"
											onClick={() => remove(s.user_id)}
											disabled={busy}
											className="text-12px text-red-11 hover:underline disabled:opacity-40"
										>
											{t("remove")}
										</button>
									</li>
								))}
							</ul>
						)}
					</div>
				</div>
			</div>
		</EditorModalPortal>
	);
};

export default ChatShareDialog;
