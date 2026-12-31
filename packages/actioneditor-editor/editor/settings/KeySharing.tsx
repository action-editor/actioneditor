"use client";

import { AlertTriangle, Loader2, Plus, Trash2, Users } from "lucide-react";
import { useTranslations } from "use-intl";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { keyLabel } from "@/lib/keys/inventory";
import type { KeyShare, KeySharedWithMe } from "@/lib/keys/shares";
import { ConfirmRemoveButton, RemovalUndoBar, removalRequest, useUndoableRemoval } from "../collaborator-removal";

/**
 * Sharing a key kept on this site with other people (/api/keys/shares, lib/keys/shares.ts), as
 * social accounts are shared: the owner's list under a key, and the other person's "Shared with
 * you" list, where they choose to run their work on it, stop, or leave.
 */

const PATH = "/api/keys/shares";
const button = "inline-flex items-center gap-1.5 text-1 px-2.5 py-1 rounded-md border border-gray-a7 text-gray-12 hover:bg-gray-a3 disabled:opacity-50";
const strongButton = "inline-flex items-center gap-1.5 text-1 font-semibold px-2.5 py-1 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const muted = "text-1 text-gray-11";

async function call(url: string, init: RequestInit | undefined, fallback: string): Promise<Record<string, unknown>> {
	let res: Response;
	try {
		res = await fetch(url, { credentials: "include", cache: "no-store", ...init });
	} catch {
		throw new Error(fallback);
	}
	const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof body.error === "string" && body.error ? body.error : fallback);
	return body;
}

const send = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** "Share" on a key the person owns, and under it who can use the key. */
export function KeyShareControl({ provider, connection, name, keyName, library = false }: { provider: string; /** Which of the person's keys (lib/keys/named.ts). */ connection: string; name: string; /** What they call that key. */ keyName?: string | null; /** The account holds files the other person can then browse. */ library?: boolean }) {
	const t = useTranslations("keys.sharing");
	const [open, setOpen] = useState(false);
	const id = useId();
	return (
		<div className="space-y-2" data-key-share={provider}>
			<button type="button" className={button} aria-expanded={open} aria-controls={open ? id : undefined} aria-label={t("shareLabel", { name: keyName || name })} onClick={() => setOpen((o) => !o)}>
				<Users size={12} aria-hidden="true" />
				{t("share")}
			</button>
			{open ? <SharePeople id={id} provider={provider} connection={connection} name={name} library={library} /> : null}
		</div>
	);
}

function SharePeople({ id, provider, connection, name, library }: { id: string; provider: string; connection: string; name: string; library: boolean }) {
	const t = useTranslations("keys.sharing");
	const tKeys = useTranslations("keys");
	const [shares, setShares] = useState<KeyShare[] | null>(null);
	const [person, setPerson] = useState("");
	const [adding, setAdding] = useState(false);
	const [changing, setChanging] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [added, setAdded] = useState(false);
	const failed = tKeys("failed");

	const load = useCallback(async () => {
		try {
			const body = await call(`${PATH}?provider=${encodeURIComponent(provider)}&connection=${encodeURIComponent(connection)}`, undefined, failed);
			setShares((body.shares as KeyShare[]) ?? []);
		} catch (e) {
			setError((e as Error).message);
			setShares((prev) => prev ?? []);
		}
	}, [provider, connection, failed]);

	useEffect(() => {
		void load();
	}, [load]);

	const removal = useUndoableRemoval({
		onCommitted: () => void load(),
		onError: (message) => {
			setError(message);
			void load();
		},
	});

	async function add(e: FormEvent) {
		e.preventDefault();
		if (!person.trim()) return;
		setAdding(true);
		setError(null);
		setAdded(false);
		try {
			const body = await call(PATH, send("POST", { provider, connection, userIdentifier: person.trim() }), failed);
			setShares((body.shares as KeyShare[]) ?? []);
			setPerson("");
			setAdded(true);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setAdding(false);
		}
	}

	async function setExtra(share: KeyShare, extra: { bucket: boolean } | { space: boolean }) {
		setError(null);
		setAdded(false);
		setChanging(share.id);
		try {
			const body = await call(PATH, send("PATCH", { id: share.id, ...extra }), failed);
			setShares((body.shares as KeyShare[]) ?? []);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setChanging(null);
		}
	}

	const shown = (shares ?? []).filter((s) => !removal.isPending(s.id));
	return (
		<div id={id} className="space-y-2 rounded-md bg-gray-a2 p-3">
			<p className="text-1 font-medium text-gray-12">{t("heading")}</p>
			<p className={muted}>
				{t("intro", { name })} {provider === "huggingface" ? t("introHf") : library ? t("introLibrary", { name }) : null}
			</p>
			<form onSubmit={add} className="flex items-center gap-2">
				<input
					type="text"
					value={person}
					onChange={(e) => {
						setPerson(e.target.value);
						setAdded(false);
					}}
					aria-label={t("email")}
					placeholder={t("email")}
					autoComplete="off"
					className="text-2 px-2 py-1.5 rounded-md border border-gray-a7 bg-gray-1 text-gray-12 w-full min-w-0"
				/>
				<button type="submit" disabled={adding || !person.trim()} className={strongButton}>
					{adding ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Plus size={12} aria-hidden="true" />}
					{t("add")}
				</button>
			</form>
			{provider === "huggingface" ? (
				<>
					<p className={muted}>{t("bucketNote")}</p>
					<p className="flex items-start gap-1.5 text-1 text-gray-12" data-space-note>
						<AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
						{t("spaceNote")}
					</p>
				</>
			) : null}
			{error ? (
				<p role="alert" className="text-1 text-red-11">
					{error}
				</p>
			) : null}
			<p role="status" className={added ? "text-1 font-medium text-gray-12" : "sr-only"}>
				{added ? t("added") : ""}
			</p>
			<RemovalUndoBar removal={removal} />
			{shares === null ? (
				<p className={muted}>{t("loading")}</p>
			) : shown.length === 0 ? (
				<p className={muted}>{t("empty")}</p>
			) : (
				<ul className="space-y-1.5">
					{shown.map((s) => (
						<li key={s.id} className="flex items-center justify-between gap-2" data-key-share-person>
							<span className="min-w-0">
								<span className="block break-words text-1 text-gray-12">
									{s.user_name}
									{s.user_email && s.user_email !== s.user_name ? <span className="text-gray-11"> {s.user_email}</span> : null}
								</span>
								<span className={muted}>
									{s.in_use ? t("using") : t("notUsing")}
									{s.uses !== null ? ` · ${t("uses", { count: s.uses })}` : ""}
								</span>
								{provider === "huggingface" ? (
									<>
										<label className="mt-1 flex min-h-6 items-center gap-1.5 text-1 text-gray-12">
											<input type="checkbox" checked={s.share_bucket} disabled={changing !== null} onChange={(e) => void setExtra(s, { bucket: e.target.checked })} />
											{t("bucket")}
										</label>
										<label className="mt-1 flex min-h-6 items-center gap-1.5 text-1 text-gray-12">
											<input type="checkbox" checked={s.share_space} disabled={changing !== null} onChange={(e) => void setExtra(s, { space: e.target.checked })} />
											{t("space")}
										</label>
									</>
								) : null}
							</span>
							<ConfirmRemoveButton
								title={t("removeTitle", { name: s.user_name })}
								onConfirm={() => {
									setError(null);
									removal.schedule(s.id, s.user_name, removalRequest(`${PATH}?id=${encodeURIComponent(s.id)}`));
								}}
							>
								<Trash2 size={13} aria-hidden="true" />
							</ConfirmRemoveButton>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/** Keys other people shared with this person. Nothing runs on one until they press "Use this key". */
export function SharedWithMe({ keys, busy, run }: { keys: readonly KeySharedWithMe[]; busy: string | null; run: (key: string, fn: () => Promise<void>, done: string) => Promise<void> }) {
	const t = useTranslations("keys.sharing");
	const tKeys = useTranslations("keys");
	const [leaving, setLeaving] = useState<string | null>(null);
	// A share that comes with a Space is used only after its warning is accepted.
	const [warned, setWarned] = useState<string | null>(null);
	if (keys.length === 0) return null;
	const failed = tKeys("failed");
	const spinner = (id: string) => (busy === id ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : null);
	return (
		<div className="space-y-2" data-keys-group="shared">
			<h4 className="flex items-center gap-2 text-2 font-medium text-gray-12">
				<Users size={14} aria-hidden="true" /> {t("sharedTitle")}
			</h4>
			<p className={muted}>{t("sharedIntro")}</p>
			<ul className="space-y-2">
				{keys.map((k) => {
					const provider = keyLabel(k.provider);
					const words = { provider: k.name ? `${provider} (${k.name})` : provider, name: k.sharedBy };
					const choose = (use: boolean) =>
						void run(`shared:${k.id}`, async () => void (await call(PATH, send("PATCH", { id: k.id, use, ...(use && k.space ? { acceptSpace: true } : {}) }), failed)), use ? t("nowUsing", words) : t("stopped", words));
					return (
						<li key={k.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-gray-a6 p-3" data-shared-key={k.provider}>
							<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2 text-gray-12">
								<strong className="font-medium">{k.name ?? provider}</strong>
								{k.name ? <span className={muted}>{provider}</span> : null}
								<span className={muted}>{t("by", { name: k.sharedBy })}</span>
								{k.bucket ? <span className={muted}>{t("withBucket", { name: k.sharedBy })}</span> : null}
								{k.space && warned !== k.id ? (
									<span className="flex items-start gap-1.5 text-1 text-gray-12" data-space-notice>
										<AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
										{t("withSpace", { name: k.sharedBy })}
									</span>
								) : null}
								{k.inUse ? <span className="rounded-full bg-gray-a3 px-2 py-0.5 text-1 text-gray-12">{t("inUse")}</span> : null}
							</span>
							{warned === k.id ? (
								<span role="alert" className="block w-full space-y-2 rounded-md border border-red-a7 bg-red-a2 p-3" data-space-warning>
									<strong className="flex items-center gap-1.5 text-1 font-medium text-gray-12">
										<AlertTriangle size={13} aria-hidden="true" /> {t("spaceTitle", { name: k.sharedBy })}
									</strong>
									<span className="block text-1 text-gray-12">{t("spaceWarning", { name: k.sharedBy })}</span>
									<span className="flex flex-wrap items-center gap-1.5">
										<button
											type="button"
											className={button}
											disabled={busy !== null}
											onClick={() => {
												setWarned(null);
												choose(true);
											}}
										>
											{t("spaceAccept", { name: k.sharedBy })}
										</button>
										<button type="button" className={strongButton} onClick={() => setWarned(null)}>
											{t("spaceCancel")}
										</button>
									</span>
								</span>
							) : leaving === k.id ? (
								<span className="flex flex-wrap items-center gap-1.5">
									<span className={muted}>{t("leaveAsk")}</span>
									<button
										type="button"
										className={button}
										disabled={busy !== null}
										onClick={() => {
											setLeaving(null);
											void run(`shared:${k.id}`, async () => void (await call(`${PATH}?id=${encodeURIComponent(k.id)}`, { method: "DELETE" }, failed)), t("left", words));
										}}
									>
										{t("leaveYes")}
									</button>
									<button type="button" className={button} onClick={() => setLeaving(null)}>
										{tKeys("removeNo")}
									</button>
								</span>
							) : (
								<span className="flex flex-wrap items-center gap-1.5">
									<button
										type="button"
										className={k.inUse ? button : strongButton}
										disabled={busy !== null}
										onClick={() => (!k.inUse && k.space ? setWarned(k.id) : choose(!k.inUse))}
									>
										{spinner(`shared:${k.id}`)}
										{k.inUse ? t("stop") : t("use")}
									</button>
									<button type="button" className={button} disabled={busy !== null} onClick={() => setLeaving(k.id)}>
										{t("leave")}
									</button>
								</span>
							)}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
