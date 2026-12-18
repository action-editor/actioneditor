"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Link2, Loader2, UserPlus } from "lucide-react";
import { useTranslations } from "use-intl";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { PipelineTeamShareRow } from "./PipelineTeamShareRow";
import {
	ConfirmRemoveButton,
	type RemovalCommit,
	RemovalUndoBar,
	removalRequest,
	useUndoableRemoval,
} from "./collaborator-removal";

type ShareRole = "editor" | "viewer";

interface PersonRow {
	id: string;
	userId?: string;
	name: string;
	email?: string | null;
	role: string;
	pending?: boolean;
}

interface LinkRow {
	id: string;
	path: string;
	role: string;
}

interface SearchHit {
	/** What Add takes: the account id. */
	id: string;
	name: string;
	username: string | null;
	email: string | null;
}

/**
 * Names a source file across providers. A file, unlike a project or pipeline,
 * has no row of its own until it is shared — it is listed live from
 * HighLevel — so the whole reference travels with the request and the server
 * catalogs it on the way through.
 */
export interface ShareFileRef {
	provider: string;
	sourceId: string;
	fileId: string;
	name: string;
	contentType?: string | null;
	sizeBytes?: number | null;
}

export function EntityShareDialog({
	open,
	onOpenChange,
	kind,
	entityId,
	entityName,
	currentUserId,
	isOwner,
	fileRef,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	kind: "pipeline" | "file" | "inspiration_library" | "product_lab_offer";
	entityId: string;
	entityName: string;
	currentUserId?: string | null;
	isOwner: boolean;
	/** Required when kind is "file". */
	fileRef?: ShareFileRef;
}) {
	const t = useTranslations("editorPanelsA.entityShareDialog");
	/** A role as the server names it ("editor"), in the reader's language. */
	const roleLabel = (value: string) => (t.has(`roles.${value}` as never) ? t(`roles.${value}` as never) : value);
	const [people, setPeople] = useState<PersonRow[]>([]);
	const [pending, setPending] = useState<PersonRow[]>([]);
	const [links, setLinks] = useState<LinkRow[]>([]);
	const [loading, setLoading] = useState(true);
	const [identifier, setIdentifier] = useState("");
	const [role, setRole] = useState<ShareRole>("editor");
	const [linkRole, setLinkRole] = useState<ShareRole>("editor");
	const [submitting, setSubmitting] = useState(false);
	const [creatingLink, setCreatingLink] = useState(false);
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const [origin, setOrigin] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [hits, setHits] = useState<SearchHit[]>([]);
	const [searching, setSearching] = useState(false);

	useEffect(() => {
		if (typeof window !== "undefined") setOrigin(window.location.origin);
	}, []);

	const grantCopy =
		kind === "file"
				? t("grant.file")
				: kind === "inspiration_library"
					? t("grant.inspirationLibrary")
					: kind === "product_lab_offer"
					? t("grant.productLabOffer")
					: t("grant.pipeline");

	/** Query string identifying the file for the share endpoints. */
	const fileQuery = useMemo(() => {
		if (!fileRef) return "";
		return new URLSearchParams({
			provider: fileRef.provider,
			sourceId: fileRef.sourceId,
			fileId: fileRef.fileId,
		}).toString();
	}, [fileRef]);

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			if (kind === "file") {
				if (!fileQuery) throw new Error(t("errors.missingFile"));
				const res = await fetch(`/api/media/shares?${fileQuery}`, {
					credentials: "include",
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.loadFailed"));
				setPeople(
					((json.shares ?? []) as Array<{
						id: string;
						user_id: string;
						user_name: string;
						user_email: string | null;
						role: string;
					}>).map((s) => ({
						id: s.id,
						userId: s.user_id,
						name: s.user_name,
						email: s.user_email,
						role: s.role,
					})),
				);
				setPending(
					((json.invites ?? []) as Array<{ id: string; email: string; role: string }>).map(
						(inv) => ({
							id: inv.id,
							name: inv.email,
							email: inv.email,
							role: inv.role,
							pending: true,
						}),
					),
				);
				// No open invite links for a file: an unauthenticated link would
				// outlive the grant that produced it, which is the thing serving
				// bytes through our own endpoint exists to prevent.
				setLinks([]);
			} else if (kind === "inspiration_library") {
				const res = await fetch(`/api/inspiration/libraries/${entityId}/shares`, {
					credentials: "include",
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.loadFailed"));
				setPeople(
					((json.shares ?? []) as Array<{
						id: string;
						userId: string;
						name: string;
						email: string | null;
						role: string;
					}>).map((s) => ({
						id: s.id,
						userId: s.userId,
						name: s.name,
						email: s.email,
						role: s.role,
					})),
				);
				setPending(
					((json.invites ?? []) as Array<{ id: string; email?: string | null; role: string }>).map(
						(inv) => ({
							id: inv.id,
							name: inv.email || t("invite"),
							email: inv.email,
							role: inv.role,
							pending: true,
						}),
					),
				);
				setLinks(
					((json.invites ?? []) as Array<{ id: string; path?: string; token?: string; role: string }>).map(
						(inv) => ({
							id: inv.id,
							path: inv.path ?? (inv.token ? `/inspiration-invite/${inv.token}` : ""),
							role: inv.role,
						}),
					),
				);
			} else if (kind === "product_lab_offer") {
				const [sharesRes, linksRes] = await Promise.all([
					fetch(`/api/product-lab/offers/${encodeURIComponent(entityId)}/shares`, {
						credentials: "include",
					}),
					fetch(`/api/product-lab/offers/${encodeURIComponent(entityId)}/invites`, {
						credentials: "include",
					}),
				]);
				const sharesJson = await sharesRes.json();
				if (!sharesRes.ok) throw new Error(sharesJson.error ?? t("errors.loadFailed"));
				setPeople(
					((sharesJson.shares ?? []) as Array<{
						id: string;
						userId?: string;
						user_id?: string;
						name?: string;
						user_name?: string;
						email?: string | null;
						user_email?: string | null;
						role: string;
					}>).map((s) => ({
						id: s.id,
						userId: s.userId ?? s.user_id,
						name: s.name ?? s.user_name ?? t("unknown"),
						email: s.email ?? s.user_email ?? null,
						role: s.role,
					})),
				);
				setPending(
					((sharesJson.invites ?? []) as Array<{ id: string; email?: string; role: string }>).map(
						(inv) => ({
							id: inv.id,
							name: inv.email || t("invite"),
							email: inv.email,
							role: inv.role,
							pending: true,
						}),
					),
				);
				const linksJson = await linksRes.json();
				if (linksRes.ok) {
					setLinks(
						((linksJson.invites ?? []) as Array<{ id: string; path: string; role: string }>).map(
							(inv) => ({
								id: inv.id,
								path: inv.path,
								role: inv.role,
							}),
						),
					);
				}
			} else {
				const [sharesRes, linksRes] = await Promise.all([
					fetch(`/api/pipeline-configs/shares?pipelineId=${encodeURIComponent(entityId)}`, {
						credentials: "include",
					}),
					fetch(`/api/pipeline-configs/invites?pipelineId=${encodeURIComponent(entityId)}`, {
						credentials: "include",
					}),
				]);
				const sharesJson = await sharesRes.json();
				if (!sharesRes.ok) throw new Error(sharesJson.error ?? t("errors.loadFailed"));
				setPeople(
					((sharesJson.shares ?? []) as Array<{
						id: string;
						user_id: string;
						user_name: string;
						user_email: string | null;
						role: string;
					}>).map((s) => ({
						id: s.id,
						userId: s.user_id,
						name: s.user_name,
						email: s.user_email,
						role: s.role,
					})),
				);
				setPending(
					((sharesJson.invites ?? []) as Array<{ id: string; email: string; role: string }>).map((inv) => ({
						id: inv.id,
						name: inv.email,
						email: inv.email,
						role: inv.role,
						pending: true,
					})),
				);
				const linksJson = await linksRes.json();
				if (linksRes.ok) {
					setLinks(
						((linksJson.invites ?? []) as Array<{ id: string; path: string; role: string }>).map((inv) => ({
							id: inv.id,
							path: inv.path,
							role: inv.role,
						})),
					);
				}
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.loadFailed"));
		} finally {
			setLoading(false);
		}
	}, [kind, entityId, fileQuery, t]);

	useEffect(() => {
		if (open) void load();
	}, [open, load]);

	useEffect(() => {
		if (!open || !identifier.trim()) {
			setHits([]);
			return;
		}
		const q = identifier.trim();
		const t = window.setTimeout(async () => {
			setSearching(true);
			try {
				const params = new URLSearchParams({ q });
				if (kind === "pipeline") params.set("pipelineId", entityId);
				if (kind === "product_lab_offer") params.set("offerId", entityId);
				const res = await fetch(`/api/user/experience-members?${params}`, { credentials: "include" });
				const json = await res.json();
				setHits(res.ok ? (json.members ?? []) : []);
			} catch {
				setHits([]);
			} finally {
				setSearching(false);
			}
		}, 250);
		return () => window.clearTimeout(t);
	}, [open, identifier, kind, entityId]);

	const addShare = async (value?: string) => {
		const trimmed = (value ?? identifier).trim();
		if (!trimmed) return;
		setSubmitting(true);
		setError(null);
		try {
			if (kind === "file") {
				if (!fileRef) throw new Error(t("errors.missingFile"));
				const res = await fetch("/api/media/shares", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ ...fileRef, userIdentifier: trimmed, role }),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.shareFailed"));
			} else if (kind === "inspiration_library") {
				const res = await fetch(`/api/inspiration/libraries/${entityId}/shares`, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ identifier: trimmed, role }),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.shareFailed"));
			} else if (kind === "product_lab_offer") {
				const res = await fetch(`/api/product-lab/offers/${entityId}/shares`, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ userIdentifier: trimmed, role }),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.shareFailed"));
			} else {
				const res = await fetch("/api/pipeline-configs/shares", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ pipelineId: entityId, userIdentifier: trimmed, role }),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.shareFailed"));
			}
			setIdentifier("");
			setHits([]);
			await load();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.shareFailed"));
		} finally {
			setSubmitting(false);
		}
	};

	const createLink = async () => {
		setCreatingLink(true);
		setError(null);
		try {
			if (kind === "inspiration_library") {
				const res = await fetch(`/api/inspiration/libraries/${entityId}/shares`, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ link: true, role: linkRole }),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.linkFailed"));
			} else if (kind === "product_lab_offer") {
				const res = await fetch(`/api/product-lab/offers/${entityId}/invites`, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ role: linkRole }),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.linkFailed"));
			} else {
				const res = await fetch("/api/pipeline-configs/invites", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ pipelineId: entityId, role: linkRole }),
				});
				const json = await res.json();
				if (!res.ok) throw new Error(json.error ?? t("errors.linkFailed"));
			}
			await load();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.linkFailed"));
		} finally {
			setCreatingLink(false);
		}
	};

	const removal = useUndoableRemoval({
		onCommitted: () => void load(),
		onError: (message) => {
			setError(message);
			void load();
		},
	});

	/** The request that removes a person or revokes a pending invite, or null when there is none. */
	const removeRequestFor = (row: PersonRow): RemovalCommit | null => {
		if (kind === "file") {
			const param = row.pending ? "inviteId" : "id";
			return removalRequest(`/api/media/shares?${param}=${encodeURIComponent(row.id)}`);
		}
		if (kind === "inspiration_library") {
			const param = row.pending ? "inviteId" : "shareId";
			return removalRequest(`/api/inspiration/libraries/${entityId}/shares?${param}=${encodeURIComponent(row.id)}`);
		}
		if (kind === "product_lab_offer") {
			const param = row.pending ? "inviteId" : "id";
			return removalRequest(`/api/product-lab/offers/${entityId}/shares?${param}=${encodeURIComponent(row.id)}`);
		}
		const param = row.pending ? "inviteId" : "id";
		return removalRequest(`/api/pipeline-configs/shares?${param}=${encodeURIComponent(row.id)}`);
	};

	const removePerson = (row: PersonRow) => {
		const commit = removeRequestFor(row);
		if (!commit) return;
		setError(null);
		removal.schedule(
			`${row.pending ? "invite" : "person"}:${row.id}`,
			row.pending ? t("removal.invite", { name: row.name }) : row.name,
			commit,
		);
	};

	const revokeLink = (id: string) => {
		const url =
			kind === "inspiration_library"
					? `/api/inspiration/libraries/${entityId}/shares?inviteId=${encodeURIComponent(id)}`
					: kind === "product_lab_offer"
						? `/api/product-lab/offers/${entityId}/invites?id=${encodeURIComponent(id)}`
						: `/api/pipeline-configs/invites?id=${encodeURIComponent(id)}`;
		setError(null);
		removal.schedule(`link:${id}`, t("removal.link"), removalRequest(url));
	};

	const copyLink = async (link: LinkRow) => {
		try {
			await navigator.clipboard.writeText(`${origin}${link.path}`);
			setCopiedId(link.id);
			setTimeout(() => setCopiedId((cur) => (cur === link.id ? null : cur)), 1500);
		} catch {
			/* clipboard unavailable */
		}
	};

	const shownPeople = people.filter((p) => !removal.isPending(`person:${p.id}`));
	const shownPending = pending.filter((p) => !removal.isPending(`invite:${p.id}`));
	const shownLinks = links.filter((l) => !removal.isPending(`link:${l.id}`));
	const isEmpty = shownPeople.length === 0 && shownPending.length === 0 && shownLinks.length === 0;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-w-3xl p-0 gap-0 top-[6vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
				hideCloseButton
			>
				<div className="flex items-center justify-between px-5 py-4 border-b border-border">
					<div>
						<DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
							{t("title")}
						</DialogTitle>
						<p className="text-1 text-text-muted mt-0.5">{entityName}</p>
					</div>
				</div>

				<div className="space-y-3 p-5 max-h-[70vh] overflow-y-auto">
					<p className="text-1 text-text-muted">{grantCopy}</p>

					{isOwner ? (
						<div className="space-y-2">
							<div className="flex items-center gap-2">
								<input
									type="text"
									value={identifier}
									onChange={(e) => setIdentifier(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter") void addShare();
									}}
									placeholder={t("searchPlaceholder")}
									className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-2 text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/40"
								/>
								<select
									value={role}
									onChange={(e) => setRole(e.target.value as ShareRole)}
									className="rounded-lg border border-border bg-background px-2 py-2 text-2 text-text-primary"
								>
									<option value="editor">{t("roles.editor")}</option>
									<option value="viewer">{t("roles.viewer")}</option>
								</select>
								<button
									type="button"
									disabled={submitting || !identifier.trim()}
									onClick={() => void addShare()}
									className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-2 font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
								>
									{submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
									{t("add")}
								</button>
							</div>
							{searching ? <p className="text-1 text-text-muted">{t("searching")}</p> : null}
							{hits.length > 0 ? (
								<ul className="rounded-lg border border-border divide-y divide-border overflow-hidden">
									{hits.map((hit) => (
										<li key={hit.id}>
											<button
												type="button"
												className="w-full text-left px-3 py-2 hover:bg-background-tertiary"
												onClick={() => void addShare(hit.id)}
											>
												<p className="text-2 text-text-primary">{hit.name}</p>
												<p className="text-1 text-text-muted">
													{[hit.username ? `@${hit.username}` : null, hit.email].filter(Boolean).join(" · ") ||
														t("noEmail")}
												</p>
											</button>
										</li>
									))}
								</ul>
							) : null}
						</div>
					) : null}

					{isOwner && kind !== "file" ? (
						<div className="flex items-center justify-between gap-2 border-t border-border pt-3">
							<span className="min-w-0 flex-1 text-1 font-medium text-text-muted">
								{t("orLink")}
							</span>
							<select
								value={linkRole}
								onChange={(e) => setLinkRole(e.target.value as ShareRole)}
								className="rounded-lg border border-border bg-background px-2 py-1.5 text-2 text-text-primary"
							>
								<option value="editor">{t("roles.editor")}</option>
								<option value="viewer">{t("roles.viewer")}</option>
							</select>
							<button
								type="button"
								disabled={creatingLink}
								onClick={() => void createLink()}
								className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-2 font-medium text-text-primary hover:bg-background-tertiary disabled:opacity-50"
							>
								{creatingLink ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
								{t("createLink")}
							</button>
						</div>
					) : null}

					{isOwner && kind === "pipeline" ? (
						<PipelineTeamShareRow pipelineId={entityId} onChanged={() => void load()} />
					) : null}

					{error ? <p className="text-2 text-red-11">{error}</p> : null}

					<RemovalUndoBar removal={removal} />

					<div className="max-h-72 space-y-1.5 overflow-y-auto">
						{loading ? (
							<div className="flex items-center justify-center py-6 text-text-muted">
								<Loader2 className="h-5 w-5 animate-spin" />
							</div>
						) : isEmpty ? (
							<p className="py-4 text-center text-2 text-text-muted">{t("empty")}</p>
						) : (
							<>
								{shownPeople.map((s) => (
									<div
										key={s.id}
										className="flex items-center justify-between rounded-lg border border-border bg-background px-3 py-2"
									>
										<div className="min-w-0">
											<p className="truncate text-2 font-medium text-text-primary">{s.name}</p>
											{s.email ? <p className="truncate text-1 text-text-muted">{s.email}</p> : null}
										</div>
										<div className="flex items-center gap-2">
											<span className="rounded-full bg-background-tertiary px-2 py-0.5 text-1 font-medium capitalize text-text-secondary">
												{roleLabel(s.role)}
											</span>
											{isOwner && s.role !== "owner" ? (
												<ConfirmRemoveButton
													title={t("remove", { name: s.name })}
													onConfirm={() => removePerson(s)}
												/>
											) : null}
										</div>
									</div>
								))}
								{shownPending.map((inv) => (
									<div
										key={inv.id}
										className="flex items-center justify-between rounded-lg border border-amber-6 bg-amber-2 px-3 py-2"
									>
										<div className="min-w-0">
											<p className="truncate text-2 font-medium text-text-primary">{inv.name}</p>
											<p className="text-1 text-amber-11">{t("pending")}</p>
										</div>
										<div className="flex items-center gap-2">
											<span className="rounded-full bg-amber-4 px-2 py-0.5 text-1 font-medium capitalize text-amber-12">
												{roleLabel(inv.role)}
											</span>
											{isOwner ? (
												<ConfirmRemoveButton
													title={t("revokeInvite", { name: inv.name })}
													prompt={t("revokePrompt")}
													confirmText={t("revoke")}
													onConfirm={() => removePerson(inv)}
												/>
											) : null}
										</div>
									</div>
								))}
								{shownLinks.map((link) => (
									<div
										key={link.id}
										className="flex items-center justify-between gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2"
									>
										<div className="min-w-0 flex-1">
											<p className="flex items-center gap-1.5 text-2 font-medium text-text-primary">
												<Link2 className="h-3.5 w-3.5 text-primary" />
												{t("inviteLink")}
											</p>
											<p className="truncate text-1 text-text-muted">
												{origin}
												{link.path}
											</p>
										</div>
										<div className="flex items-center gap-2">
											<span className="rounded-full bg-primary/15 px-2 py-0.5 text-1 font-medium capitalize text-primary">
												{roleLabel(link.role)}
											</span>
											<button
												type="button"
												title={t("copyLink")}
												aria-label={t("copyLink")}
												className="rounded p-1 text-text-muted hover:bg-background hover:text-primary"
												onClick={() => void copyLink(link)}
											>
												{copiedId === link.id ? (
													<Check className="h-3.5 w-3.5 text-green-11" />
												) : (
													<Copy className="h-3.5 w-3.5" />
												)}
											</button>
											{isOwner ? (
												<ConfirmRemoveButton
													title={t("revokeLink")}
													prompt={t("revokePrompt")}
													confirmText={t("revoke")}
													onConfirm={() => revokeLink(link.id)}
												/>
											) : null}
										</div>
									</div>
								))}
							</>
						)}
					</div>

				</div>
			</DialogContent>
		</Dialog>
	);
}
