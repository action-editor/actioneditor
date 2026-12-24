"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Loader2, X, Link2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { ConfirmRemoveButton, RemovalUndoBar, removalRequest, useUndoableRemoval } from "./collaborator-removal";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";

type ShareRow = {
	id: string;
	user_id: string;
	role: string;
	user_name: string;
	user_email: string | null;
	created_at: string;
};

type InviteRow = { id: string; email: string; role: string; created_at: string };
type LinkInvite = {
	id: string;
	token: string;
	path: string;
	role?: string;
	created_at: string;
};

export function StorylineShareModal({
	storylineId,
	storylineName,
	onClose,
	embedded = false,
}: {
	storylineId: string;
	storylineName: string;
	onClose: () => void;
	/** Expand in the parent card (Generate Video) instead of a second overlay. */
	embedded?: boolean;
}) {
	const t = useTranslations("editorPanelsB.storylineShareModal");
	const [shares, setShares] = useState<ShareRow[]>([]);
	const [invites, setInvites] = useState<InviteRow[]>([]);
	const [links, setLinks] = useState<LinkInvite[]>([]);
	const [identifier, setIdentifier] = useState("");
	const [role, setRole] = useState<"user" | "editor">("user");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	const reload = useCallback(async () => {
		const [sharesRes, linksRes] = await Promise.all([
			fetch(`/api/storylines/shares?storylineId=${encodeURIComponent(storylineId)}`, {
				credentials: "include",
			}),
			fetch(`/api/storylines/invites?storylineId=${encodeURIComponent(storylineId)}`, {
				credentials: "include",
			}),
		]);
		const sharesJson = await sharesRes.json();
		const linksJson = await linksRes.json();
		if (sharesRes.ok) {
			setShares(sharesJson.shares ?? []);
			setInvites(sharesJson.invites ?? []);
		}
		if (linksRes.ok) setLinks(linksJson.invites ?? []);
	}, [storylineId]);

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

	const addShare = async () => {
		const userIdentifier = identifier.trim();
		if (!userIdentifier) return;
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/storylines/shares", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ storylineId, userIdentifier, role }),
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
	};

	const mintLink = async () => {
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/storylines/invites", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ storylineId, role }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("linkFailed"));
			await reload();
			const path = json.invite?.path as string | undefined;
			if (path) {
				await navigator.clipboard.writeText(`${window.location.origin}${path}`).catch(() => {});
				setCopied(true);
				setTimeout(() => setCopied(false), 2000);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("linkFailed"));
		} finally {
			setBusy(false);
		}
	};

	const card = (
			<div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-background p-4 shadow-xl space-y-3">
				<div className="flex items-start justify-between gap-2">
					<div>
						<h3 className="text-2 font-semibold text-text-primary">{t("title")}</h3>
						<p className="text-11px text-text-muted">
							{t("subtitle", { name: storylineName })}
						</p>
					</div>
					<button type="button" onClick={onClose} aria-label={t("close")} className="p-1 rounded-md text-text-muted hover:text-text-primary">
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
					<select
						value={role}
						onChange={(e) =>
							setRole(e.target.value === "editor" ? "editor" : "user")
						}
						className="text-1 px-1.5 py-1.5 rounded-lg border border-border bg-background-secondary"
						title={t("accessLevel")}
					>
						<option value="user">{t("useOnly")}</option>
						<option value="editor">{t("editor")}</option>
					</select>
					<button
						type="button"
						disabled={busy || !identifier.trim()}
						onClick={() => void addShare()}
						className="text-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
					>
						{busy ? <Loader2 size={12} className="animate-spin" /> : t("add")}
					</button>
				</div>
				<button
					type="button"
					disabled={busy}
					onClick={() => void mintLink()}
					className="w-full flex items-center justify-center gap-1.5 text-1 px-3 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary"
				>
					<Link2 size={12} />
					{copied
						? t("linkCopied")
						: role === "editor"
							? t("createEditorLink")
							: t("createUseOnlyLink")}
				</button>
				{error ? <p className="text-11px text-red-11">{error}</p> : null}
				<RemovalUndoBar
					removal={removal}
					className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background-secondary px-2 py-1.5 text-11px text-text-primary"
				/>
				<div className="space-y-1.5 max-h-48 overflow-y-auto">
					{shares.filter((s) => !removal.isPending(`share:${s.id}`)).map((s) => (
						<div key={s.id} className="flex items-center justify-between gap-2 text-11px px-2 py-1.5 rounded-lg bg-background-secondary">
							<span className="truncate text-text-primary">
								{s.user_name}
								{s.user_email ? <span className="text-text-muted"> · {s.user_email}</span> : null}
							</span>
							<div className="flex items-center gap-1 shrink-0">
								<select
									value={s.role === "editor" ? "editor" : "user"}
									disabled={busy}
									onChange={(e) => {
										const next = e.target.value === "editor" ? "editor" : "user";
										void fetch("/api/storylines/shares", {
											method: "POST",
											credentials: "include",
											headers: { "Content-Type": "application/json" },
											body: JSON.stringify({
												storylineId,
												userIdentifier: s.user_id,
												role: next,
											}),
										}).then(() => reload());
									}}
									className="text-10px px-1 py-0.5 rounded border border-border bg-background"
								>
									<option value="user">{t("useOnly")}</option>
									<option value="editor">{t("editor")}</option>
								</select>
								<ConfirmRemoveButton
									title={t("removeTitle", { name: s.user_name })}
									className="text-text-muted hover:text-red-11"
									iconSize={12}
									promptClassName="text-11px text-text-muted"
									onConfirm={() => removal.schedule(`share:${s.id}`, s.user_name, removalRequest(`/api/storylines/shares?id=${encodeURIComponent(s.id)}`))}
								/>
							</div>
						</div>
					))}
					{invites.filter((i) => !removal.isPending(`invite:${i.id}`)).map((i) => (
						<div key={i.id} className="flex items-center justify-between gap-2 text-11px px-2 py-1.5 rounded-lg bg-background-secondary">
							<span className="truncate text-text-muted">
								{t("pending", { email: i.email })}
								<span> · {i.role === "editor" ? t("roleEditor") : t("roleUseOnly")}</span>
							</span>
							<ConfirmRemoveButton
								title={t("revokeInviteTitle", { email: i.email })}
								prompt={t("revokePrompt")}
								confirmText={t("revoke")}
								className="text-text-muted hover:text-red-11"
								iconSize={12}
								promptClassName="text-11px text-text-muted"
								onConfirm={() => removal.schedule(`invite:${i.id}`, t("inviteLabel", { email: i.email }), removalRequest(`/api/storylines/shares?inviteId=${encodeURIComponent(i.id)}`))}
							/>
						</div>
					))}
					{links.filter((l) => !removal.isPending(`link:${l.id}`)).map((l) => (
						<div key={l.id} className="flex items-center justify-between gap-2 text-11px px-2 py-1.5 rounded-lg bg-background-secondary">
							<span className="truncate text-text-muted">
								{t("linkRow", { role: l.role === "editor" ? t("roleEditor") : t("roleUseOnly"), path: l.path })}
							</span>
							<ConfirmRemoveButton
								title={t("revokeLinkTitle")}
								prompt={t("revokePrompt")}
								confirmText={t("revoke")}
								className="text-text-muted hover:text-red-11"
								iconSize={12}
								promptClassName="text-11px text-text-muted"
								onConfirm={() => removal.schedule(`link:${l.id}`, t("linkLabel"), removalRequest(`/api/storylines/invites?id=${encodeURIComponent(l.id)}`))}
							/>
						</div>
					))}
					{shares.length === 0 && invites.length === 0 && links.length === 0 ? (
						<p className="text-11px text-text-muted">{t("empty")}</p>
					) : null}
				</div>
			</div>
	);

	if (embedded) return card;

	return (
		<EditorModalPortal>
			<div className={EDITOR_MODAL_OVERLAY_CLASS}>{card}</div>
		</EditorModalPortal>
	);
}
