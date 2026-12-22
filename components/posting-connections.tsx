"use client";

import { useTranslations } from "use-intl";
import { askConfirm } from "@/lib/editor/web-confirm";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { LinkedText } from "@/components/linked-text";
import type { PublisherCredentialField, PublisherInfo as DeclaredPublisher } from "@/lib/posting/types";

/**
 * The Settings "Keys" card: how the posting services this install has differ, where to open an
 * account at each, and the person's own keys, from /api/posting/connections.
 *
 * Nothing here knows a service by name. Which services exist, their guidance,
 * the fields a person types to connect one (`credentialFields`) and the
 * sign-in a service offers instead (`ownAccount`) are what each publisher
 * declares (lib/posting/types.ts), sent by the server: a new publisher shows
 * up with no change to this file. A declared text is English; where it names
 * a message key this page has, the reader's language is shown instead.
 */

/** What the server sends per service. The declared parts are optional so an answer without them still lists the service. */
type PublisherInfo = Pick<DeclaredPublisher, "id" | "label" | "signupUrl" | "methods" | "platforms"> &
	Partial<Omit<DeclaredPublisher, "id" | "label" | "signupUrl" | "methods" | "platforms">>;
type Connection = {
	id: string;
	publisher: string;
	label: string;
	displayName: string;
	status: "ok" | "needs_reconnect";
	lastError: string | null;
	accounts: number;
};
type Notice = { kind: "ok" | "error"; text: string } | null;

const buttonClass = "text-2 px-3 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const linkButtonClass = "text-2 text-gray-12 underline disabled:opacity-50";
const inputClass = "text-2 px-2 py-1.5 rounded-md border border-gray-a6 bg-gray-1 text-gray-12 w-full";

/** The one-key form, for an answer that names no fields. */
const ONE_KEY: readonly PublisherCredentialField[] = [
	{ key: "apiKey", label: "API key", secret: true, messageKeys: { label: "keyLabel", help: "keyHint" } },
];

type Say = (key: string | undefined, english: string, values?: Record<string, string | number>) => string;

/** A declared text: the page's own message when the publisher names one this language has, its English otherwise. */
function useSay(): Say {
	const t = useTranslations("accountSettings.posting");
	return useCallback((key, english, values) => (key && t.has(key as never) ? t(key as never, values as never) : english), [t]);
}

async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await fetch("/api/posting/connections", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "");
	return data;
}

export function PostingConnections() {
	const t = useTranslations("accountSettings.posting");
	const say = useSay();
	const [publishers, setPublishers] = useState<PublisherInfo[] | null>(null);
	const [connections, setConnections] = useState<Connection[]>([]);
	const [links, setLinks] = useState<Array<{ service: string; serviceLabel: string; name: string; url: string }>>([]);
	const [copied, setCopied] = useState<string | null>(null);
	const [notice, setNotice] = useState<Notice>(null);
	const [busy, setBusy] = useState(false);

	const load = useCallback(async () => {
		try {
			const res = await fetch("/api/posting/connections", { credentials: "same-origin" });
			if (!res.ok) throw new Error(String(res.status));
			const data = (await res.json()) as {
				publishers: PublisherInfo[];
				connections: Connection[];
				links?: Array<{ service: string; serviceLabel: string; name: string; url: string }>;
			};
			setPublishers(data.publishers);
			setConnections(data.connections);
			setLinks(data.links ?? []);
		} catch {
			setPublishers([]);
			setNotice({ kind: "error", text: t("failed") });
		}
	}, [t]);

	const run = useCallback(
		async (work: () => Promise<string | null>) => {
			setBusy(true);
			setNotice(null);
			try {
				const said = await work();
				if (said) setNotice({ kind: "ok", text: said });
				return true;
			} catch (e) {
				setNotice({ kind: "error", text: (e instanceof Error && e.message) || t("failed") });
				return false;
			} finally {
				setBusy(false);
			}
		},
		[t],
	);

	const refresh = useCallback(
		(id: string) =>
			run(async () => {
				const data = (await post({ action: "sync", id })) as { sync?: { imported?: number } };
				await load();
				return t("refreshed", { count: data.sync?.imported ?? 0 });
			}),
		[run, load, t],
	);

	// The service's connect page returns here with ?posting=returned: import what was connected, then tidy the address.
	useEffect(() => {
		const url = new URL(window.location.href);
		const returned = url.searchParams.get("posting") === "returned" ? url.searchParams.get("connection") : null;
		if (returned) {
			for (const k of ["posting", "connection"]) url.searchParams.delete(k);
			window.history.replaceState(null, "", url.pathname + url.search + url.hash);
			void refresh(returned);
		} else {
			void load();
		}
	}, [load, refresh]);

	function connect(p: PublisherInfo, values: Record<string, string>) {
		return run(async () => {
			const data = (await post({ ...values, publisher: p.id })) as { sync?: { imported?: number } | null };
			await load();
			return t("connected", { service: p.label, count: data.sync?.imported ?? 0 });
		});
	}

	function addAccounts(c: Connection) {
		return run(async () => {
			const data = (await post({ action: "connect-url", id: c.id, returnTo: window.location.pathname })) as { url?: string };
			if (!data.url) throw new Error("");
			window.location.assign(data.url);
			return null;
		});
	}

	/** A service the person signed in to: its social accounts become accounts here, through the path it declares. */
	function importOwnAccounts(p: PublisherInfo) {
		const own = p.ownAccount;
		const path = own?.importAccounts?.path;
		if (!own || !path) return Promise.resolve(false);
		return run(async () => {
			const res = await fetch(path, { method: "POST", credentials: "same-origin" });
			const data = (await res.json().catch(() => ({}))) as { error?: string; imported?: number; locations?: Array<{ imported?: number }> };
			if (!res.ok) throw new Error(data.error || "");
			if (data.locations && data.locations.length === 0) {
				throw new Error(say(own.messageKeys.notLinked, `Your ${p.label} is not connected yet. Connect it first, then import.`));
			}
			const count = data.imported ?? (data.locations ?? []).reduce((n, l) => n + (l.imported ?? 0), 0);
			return say(own.messageKeys.imported, `${count} social account(s) imported from your ${p.label}.`, { count });
		});
	}

	async function remove(c: Connection) {
		if (!(await askConfirm(t("removeConfirm", { name: `${c.label} · ${c.displayName}` }), "remove"))) return;
		void run(async () => {
			const res = await fetch(`/api/posting/connections?id=${encodeURIComponent(c.id)}`, { method: "DELETE", credentials: "same-origin" });
			if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || "");
			setConnections((prev) => prev.filter((x) => x.id !== c.id));
			return null;
		});
	}

	if (publishers === null) return <p className="text-2 text-gray-11">{t("loading")}</p>;
	const ownKey = publishers.filter((p) => p.methods.some((m) => m.id === "own-key" && m.available));
	const guided = publishers.filter((p) => p.guide);

	return (
		<div className="flex flex-col gap-4">
			{notice ? (
				<p role={notice.kind === "error" ? "alert" : "status"} className={`text-2 ${notice.kind === "error" ? "text-red-11" : "text-gray-12 font-semibold"}`}>
					<LinkedText text={notice.text} />
				</p>
			) : busy ? (
				<p role="status" className="text-2 text-gray-11">
					{t("working")}
				</p>
			) : null}

			{links.length > 0 ? (
				<div className="flex flex-col gap-2" data-own-connect-links>
					<h4 className="text-3 font-semibold text-gray-12">{t("linksHeading")}</h4>
					<p className="text-2 text-gray-11">{t("linksHint")}</p>
					<ul className="flex flex-col gap-2">
						{links.map((link) => (
							<li key={link.url} className="flex flex-col gap-2 border border-gray-a4 rounded-md px-3 py-2">
								<p className="text-2 text-gray-12 break-words">
									{link.serviceLabel} · {link.name}
								</p>
								<div className="flex flex-wrap gap-x-4 gap-y-2">
									<a href={link.url} target="_blank" rel="noopener noreferrer" className={linkButtonClass}>
										{t("linkOpen")}
										<span className="sr-only"> ({t("opensNewTab")})</span>
									</a>
									<button
										type="button"
										className={linkButtonClass}
										onClick={() => {
											void navigator.clipboard?.writeText(link.url).then(() => {
												setCopied(link.url);
												setTimeout(() => setCopied(null), 2000);
											});
										}}
									>
										{copied === link.url ? t("linkCopied") : t("linkCopy")}
									</button>
								</div>
							</li>
						))}
					</ul>
				</div>
			) : null}

			{guided.length > 0 ? (
				<div className="flex flex-col gap-3">
					<h4 className="text-3 font-semibold text-gray-12">{t("chooseHeading")}</h4>
					<ul className="grid gap-3 sm:grid-cols-2">
						{guided.map((p) => {
							const guide = p.guide;
							if (!guide) return null;
							const own = p.methods.some((m) => m.id === "own-account" && m.available) ? p.ownAccount : null;
							const linkLabel = say(guide.messageKeys?.linkLabel, guide.linkLabel);
							return (
								<li key={p.id} className="flex flex-col gap-2 border border-gray-a4 rounded-md p-3">
									<p className="text-3 font-semibold text-gray-12">{p.label}</p>
									<p className="text-2 text-gray-11 flex-1">
										{say(guide.messageKeys?.body, guide.body)}
										{guide.couponNote && p.signupUrl && p.signupCoupon ? ` ${say(guide.messageKeys?.couponNote, guide.couponNote)}` : null}
									</p>
									{guide.steps?.length ? (
										<ol className="text-2 text-gray-11 list-decimal pl-5">
											{guide.steps.map((step) => (
												<li key={step}>{step}</li>
											))}
										</ol>
									) : null}
									{p.signupUrl && linkLabel ? (
										<a href={p.signupUrl} target="_blank" rel="noopener noreferrer sponsored" className="text-2 text-gray-12 underline self-start">
											{linkLabel}
											<span className="sr-only"> ({t("opensNewTab")})</span>
										</a>
									) : null}
									{own ? (
										<div className="flex flex-wrap gap-x-4 gap-y-2 border-t border-gray-a4 pt-2">
											<a href={own.startUrl} target="_blank" rel="noopener noreferrer" className={linkButtonClass}>
												{say(own.messageKeys.label, own.label)}
												<span className="sr-only"> ({t("opensNewTab")})</span>
											</a>
											{own.importAccounts ? (
												<button type="button" disabled={busy} onClick={() => void importOwnAccounts(p)} className={linkButtonClass}>
													{say(own.messageKeys.importLabel, own.importAccounts.label)}
												</button>
											) : null}
										</div>
									) : null}
								</li>
							);
						})}
					</ul>
				</div>
			) : null}

			{ownKey.map((p) => {
				const mine = connections.filter((c) => c.publisher === p.id);
				return (
					<div key={p.id} className="flex flex-col gap-3 border-t border-gray-a4 pt-3">
						<h4 className="text-3 font-semibold text-gray-12">{p.label}</h4>
						{p.canSchedule === false ? <p className="text-1 text-gray-11">{t("postsNowOnly")}</p> : null}
						{mine.length === 0 ? (
							<p className="text-2 text-gray-11">{say(p.emptyTextKey ?? undefined, p.emptyText ?? "Nothing connected yet.")}</p>
						) : (
							<ul className="flex flex-col gap-2">
								{mine.map((c) => (
									<li key={c.id} className="flex flex-col gap-2 border border-gray-a4 rounded-md px-3 py-2">
										<div>
											<p className="text-2 text-gray-12 break-words">{c.displayName}</p>
											<p className="text-1 text-gray-11">
												{t("accounts", { count: c.accounts })}
												{c.status === "needs_reconnect" ? <span className="text-red-11"> · {t("needsReconnect")}</span> : null}
											</p>
										</div>
										{p.canAddAccounts !== false ? <p className="text-1 text-gray-11">{t("addAccountsHint", { service: p.label })}</p> : null}
										<div className="flex flex-wrap gap-x-4 gap-y-2">
											{p.canAddAccounts !== false ? (
												<button type="button" disabled={busy} onClick={() => void addAccounts(c)} className={linkButtonClass}>
													{t("addAccounts")}
												</button>
											) : null}
											<button type="button" disabled={busy} onClick={() => void refresh(c.id)} className={linkButtonClass}>
												{t("refresh")}
											</button>
											<button type="button" disabled={busy} onClick={() => remove(c)} className="text-2 text-gray-11 underline disabled:opacity-50">
												{t("remove")}
											</button>
										</div>
									</li>
								))}
							</ul>
						)}
						<KeyForm
							service={p.label}
							fields={p.credentialFields?.length ? p.credentialFields : ONE_KEY}
							busy={busy}
							onConnect={(values) => connect(p, values)}
						/>
					</div>
				);
			})}
		</div>
	);
}

/** The form a person types a service's credentials into: one input per declared field. */
function KeyForm({
	service,
	fields,
	busy,
	onConnect,
}: {
	service: string;
	fields: readonly PublisherCredentialField[];
	busy: boolean;
	onConnect: (values: Record<string, string>) => Promise<boolean>;
}) {
	const t = useTranslations("accountSettings.posting");
	const say = useSay();
	const [values, setValues] = useState<Record<string, string>>({});
	async function submit(e: FormEvent) {
		e.preventDefault();
		const typed = Object.fromEntries(fields.map((f) => [f.key, (values[f.key] ?? "").trim()]));
		if (await onConnect(typed)) setValues({});
	}
	return (
		<form onSubmit={submit} className="flex flex-col gap-2">
			{fields.map((f) => {
				const help = f.help || f.messageKeys?.help ? say(f.messageKeys?.help, f.help ?? "", { service }) : "";
				return (
					<div key={f.key} className="flex flex-col gap-2">
						<label className="flex flex-col gap-1 text-1 text-gray-11">
							{say(f.messageKeys?.label, f.label, { service })}
							<input
								className={inputClass}
								type={f.secret ? "password" : "text"}
								value={values[f.key] ?? ""}
								onChange={(e) => setValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
								placeholder={f.placeholder}
								autoComplete="off"
								spellCheck={false}
								required
							/>
						</label>
						{help ? <p className="text-1 text-gray-11">{help}</p> : null}
					</div>
				);
			})}
			<button type="submit" disabled={busy} className={`${buttonClass} self-start`}>
				{busy ? t("connecting") : t("connect")}
			</button>
		</form>
	);
}
