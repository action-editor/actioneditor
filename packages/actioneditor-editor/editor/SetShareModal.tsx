"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Loader2, X, Link2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { ConfirmRemoveButton, RemovalUndoBar, removalRequest, useUndoableRemoval } from "./collaborator-removal";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";

export function SetShareModal({
	setId,
	setName,
	onClose,
}: {
	setId: string;
	setName: string;
	onClose: () => void;
}) {
	const t = useTranslations("editorPanelsB.setShareModal");
	const [shares, setShares] = useState<
		Array<{ id: string; user_name: string; user_email: string | null }>
	>([]);
	const [identifier, setIdentifier] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	const reload = useCallback(async () => {
		const res = await fetch(`/api/sets/shares?setId=${encodeURIComponent(setId)}`, {
			credentials: "include",
		});
		const json = await res.json();
		if (res.ok) setShares(json.shares ?? []);
	}, [setId]);

	useEffect(() => {
		void reload();
	}, [reload]);

	const removal = useUndoableRemoval({
		onCommitted: () => void reload(),
		onError: (message) => {
			setError(message);
			void reload();
		},
	});

	return (
		<EditorModalPortal>
			<div className={EDITOR_MODAL_OVERLAY_CLASS}>
				<div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-background p-4 shadow-xl space-y-3">
					<div className="flex items-start justify-between gap-2">
						<div>
							<h3 className="text-2 font-semibold text-text-primary">{t("title")}</h3>
							<p className="text-11px text-text-muted">{setName}</p>
						</div>
						<button type="button" onClick={onClose} aria-label={t("close")} className="p-1 rounded-md text-text-muted">
							<X size={16} />
						</button>
					</div>
					<div className="flex gap-1.5">
						<input
							value={identifier}
							onChange={(e) => setIdentifier(e.target.value)}
							placeholder={t("emailPlaceholder")}
							className="flex-1 text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
						<button
							type="button"
							disabled={busy || !identifier.trim()}
							onClick={async () => {
								setBusy(true);
								setError(null);
								try {
									const res = await fetch("/api/sets/shares", {
										method: "POST",
										credentials: "include",
										headers: { "Content-Type": "application/json" },
										body: JSON.stringify({ setId, userIdentifier: identifier.trim() }),
									});
									const json = await res.json();
									if (!res.ok) throw new Error(json.error || t("shareFailed"));
									setIdentifier("");
									await reload();
								} catch (e) {
									setError(e instanceof Error ? e.message : t("shareFailed"));
								} finally {
									setBusy(false);
								}
							}}
							className="text-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
						>
							{busy ? <Loader2 size={12} className="animate-spin" /> : t("add")}
						</button>
					</div>
					<button
						type="button"
						disabled={busy}
						onClick={async () => {
							setBusy(true);
							try {
								const res = await fetch("/api/sets/invites", {
									method: "POST",
									credentials: "include",
									headers: { "Content-Type": "application/json" },
									body: JSON.stringify({ setId }),
								});
								const json = await res.json();
								if (!res.ok) throw new Error(json.error || t("failed"));
								if (json.invite?.path) {
									await navigator.clipboard
										.writeText(`${window.location.origin}${json.invite.path}`)
										.catch(() => {});
									setCopied(true);
									setTimeout(() => setCopied(false), 2000);
								}
							} catch (e) {
								setError(e instanceof Error ? e.message : t("failed"));
							} finally {
								setBusy(false);
							}
						}}
						className="w-full flex items-center justify-center gap-1.5 text-1 px-3 py-1.5 rounded-lg border border-border"
					>
						<Link2 size={12} />
						{copied ? t("linkCopied") : t("createLink")}
					</button>
					{error ? <p className="text-11px text-red-11">{error}</p> : null}
					<RemovalUndoBar
						removal={removal}
						className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background-secondary px-2 py-1.5 text-11px text-text-primary"
					/>
					{shares.filter((s) => !removal.isPending(`share:${s.id}`)).map((s) => (
						<div
							key={s.id}
							className="flex items-center justify-between text-11px px-2 py-1.5 rounded-lg bg-background-secondary"
						>
							<span className="truncate">{s.user_name}</span>
							<ConfirmRemoveButton
								title={t("removeTitle", { name: s.user_name })}
								className="text-text-muted hover:text-red-11"
								iconSize={12}
								promptClassName="text-11px text-text-muted"
								onConfirm={() => removal.schedule(`share:${s.id}`, s.user_name, removalRequest(`/api/sets/shares?id=${encodeURIComponent(s.id)}`))}
							/>
						</div>
					))}
				</div>
			</div>
		</EditorModalPortal>
	);
}
