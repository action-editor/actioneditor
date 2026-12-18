"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Loader2, X, Link2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { ConfirmRemoveButton, RemovalUndoBar, removalRequest, useUndoableRemoval } from "../collaborator-removal";
import { EditorModalPortal } from "../editor-modal-portal";

type ShareRow = {
	id: string;
	user_id: string;
	role: string;
	user_name: string;
	user_email: string | null;
	created_at: string;
};

type InviteRow = {
	id: string;
	email: string;
	role: string;
	created_at: string;
};

type LinkInvite = {
	id: string;
	token: string;
	path: string;
	created_at: string;
};

export function ClonedVoiceShareModal({
	voiceUuid,
	voiceName,
	onClose,
}: {
	voiceUuid: string;
	voiceName: string;
	onClose: () => void;
}) {
	const t = useTranslations("inspectorSections.clonedVoiceShareModal");
	const [shares, setShares] = useState<ShareRow[]>([]);
	const [invites, setInvites] = useState<InviteRow[]>([]);
	const [links, setLinks] = useState<LinkInvite[]>([]);
	const [identifier, setIdentifier] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	const reload = useCallback(async () => {
		const [sharesRes, linksRes] = await Promise.all([
			fetch(`/api/cloned-voices/shares?voiceId=${encodeURIComponent(voiceUuid)}`, {
				credentials: "include",
			}),
			fetch(`/api/cloned-voices/invites?voiceId=${encodeURIComponent(voiceUuid)}`, {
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
	}, [voiceUuid]);

	useEffect(() => {
		void reload();
	}, [reload]);

	const addShare = async () => {
		const userIdentifier = identifier.trim();
		if (!userIdentifier) return;
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/cloned-voices/shares", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ voiceId: voiceUuid, userIdentifier }),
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
			const res = await fetch("/api/cloned-voices/invites", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ voiceId: voiceUuid }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || t("linkFailed"));
			await reload();
			const path = json.invite?.path as string | undefined;
			if (path) {
				const url = `${window.location.origin}${path}`;
				await navigator.clipboard.writeText(url).catch(() => {});
				setCopied(true);
				setTimeout(() => setCopied(false), 2000);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("linkFailed"));
		} finally {
			setBusy(false);
		}
	};

	const removal = useUndoableRemoval({
		onCommitted: () => void reload(),
		onError: (message) => {
			setError(message);
			void reload();
		},
	});

	const removeShare = (id: string, name: string) =>
		removal.schedule(`share:${id}`, name, removalRequest(`/api/cloned-voices/shares?id=${encodeURIComponent(id)}`));

	const revokeInvite = (inviteId: string, email: string) =>
		removal.schedule(
			`invite:${inviteId}`,
			t("inviteTo", { email }),
			removalRequest(`/api/cloned-voices/shares?inviteId=${encodeURIComponent(inviteId)}`),
		);

	const revokeLink = (id: string) =>
		removal.schedule(`link:${id}`, t("inviteLink"), removalRequest(`/api/cloned-voices/invites?id=${encodeURIComponent(id)}`));

	return (
		<EditorModalPortal>
			<div className="openreel-editor fixed inset-0 z-(--layer-modal) flex items-center justify-center bg-black/40 p-4">
				<div className="w-full max-w-md rounded-xl border border-border bg-background p-4 shadow-xl space-y-3">
					<div className="flex items-start justify-between gap-2">
						<div>
							<h3 className="text-2 font-semibold text-text-primary">{t("title")}</h3>
							<p className="text-11px text-text-muted">{voiceName}</p>
						</div>
						<button
							type="button"
							onClick={onClose}
							aria-label={t("close")}
							title={t("close")}
							className="p-1 rounded-md text-text-muted hover:text-text-primary"
						>
							<X size={16} />
						</button>
					</div>

					<div className="flex gap-1.5">
						<input
							value={identifier}
							onChange={(e) => setIdentifier(e.target.value)}
							placeholder={t("identifierPlaceholder")}
							className="flex-1 text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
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
						{copied ? t("linkCopied") : t("createLink")}
					</button>

					{error ? <p className="text-11px text-red-11">{error}</p> : null}
					<RemovalUndoBar
						removal={removal}
						className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background-secondary px-2 py-1.5 text-11px text-text-primary"
					/>

					<div className="space-y-1.5 max-h-48 overflow-y-auto">
						{shares.filter((s) => !removal.isPending(`share:${s.id}`)).map((s) => (
							<div
								key={s.id}
								className="flex items-center justify-between gap-2 text-11px px-2 py-1.5 rounded-lg bg-background-secondary"
							>
								<span className="truncate text-text-primary">
									{s.user_name}
									{s.user_email ? (
										<span className="text-text-muted"> · {s.user_email}</span>
									) : null}
								</span>
								<ConfirmRemoveButton
									title={t("remove", { name: s.user_name })}
									className="text-text-muted hover:text-red-11"
									iconSize={12}
									promptClassName="text-11px text-text-muted"
									onConfirm={() => removeShare(s.id, s.user_name)}
								/>
							</div>
						))}
						{invites.filter((i) => !removal.isPending(`invite:${i.id}`)).map((i) => (
							<div
								key={i.id}
								className="flex items-center justify-between gap-2 text-11px px-2 py-1.5 rounded-lg bg-background-secondary"
							>
								<span className="truncate text-text-muted">{t("pending", { email: i.email })}</span>
								<ConfirmRemoveButton
									title={t("revokeInviteTo", { email: i.email })}
									prompt={t("revokePrompt")}
									confirmText={t("revoke")}
									className="text-text-muted hover:text-red-11"
									iconSize={12}
									promptClassName="text-11px text-text-muted"
									onConfirm={() => revokeInvite(i.id, i.email)}
								/>
							</div>
						))}
						{links.filter((l) => !removal.isPending(`link:${l.id}`)).map((l) => (
							<div
								key={l.id}
								className="flex items-center justify-between gap-2 text-11px px-2 py-1.5 rounded-lg bg-background-secondary"
							>
								<span className="truncate text-text-muted">{t("link", { path: l.path })}</span>
								<ConfirmRemoveButton
									title={t("revokeLink")}
									prompt={t("revokePrompt")}
									confirmText={t("revoke")}
									className="text-text-muted hover:text-red-11"
									iconSize={12}
									promptClassName="text-11px text-text-muted"
									onConfirm={() => revokeLink(l.id)}
								/>
							</div>
						))}
						{shares.length === 0 && invites.length === 0 && links.length === 0 ? (
							<p className="text-11px text-text-muted">{t("empty")}</p>
						) : null}
					</div>
				</div>
			</div>
		</EditorModalPortal>
	);
}
