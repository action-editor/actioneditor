"use client";

import { Link2 } from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useTranslations } from "use-intl";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { GuestSignupCard, useGuestSession } from "./GuestSignupCard";

/**
 * Short links from the person's own fRedirect accounts (integrations/fredirect): the connections
 * card (also in Settings: every fRedirect connected, the default, Add another) and, once one is
 * connected, a small list to make, copy and count links, with a picker when there are several.
 * Everything else about a link (domains, bio pages, pixels, audiences, sharing) is done in fRedirect.
 * Every request goes to /api/fredirect/*, which holds the key; the browser never sees it.
 */

/** One connected fRedirect (integrations/fredirect/connection.ts, FredirectConnectionEntry). */
export type FredirectEntry = {
	origin: string;
	host: string;
	account: string | null;
	own: boolean;
	isDefault: boolean;
	needsReconnect: boolean;
	manageUrl: string;
};

export type FredirectConnectionState = {
	available: boolean;
	connected: boolean;
	/** This site's fRedirect (its Connect button and sign-up link). */
	defaultOrigin: string;
	/** Every fRedirect connected, the default first. */
	connections: FredirectEntry[];
};

type Link = {
	id: string;
	domainId: string;
	hostname: string;
	slug: string;
	publicUrl: string;
	destinationUrl: string;
	title: string | null;
	enabled: boolean;
	qrImageUrl: string;
	traffic: { clicks: number; conversions: number; amount: number };
};
type Domain = { id: string; hostname: string; kind: string; status: string };
type Stats = { clicks: number; uniques: number; conversions: number; subscribers: number; amount: number };

const buttonClass = "text-2 px-3 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const quietButton = "text-2 px-2 py-1 rounded-md border border-gray-a6 text-gray-12 hover:bg-gray-a3 disabled:opacity-50";
const inputClass = "text-2 px-2 py-1.5 rounded-md border border-gray-a6 bg-gray-1 text-gray-12 w-full";

/** Where Connect returns: the page the person is on, without our own result flag. */
function connectHref(): string {
	const url = new URL(window.location.href);
	url.searchParams.delete("fredirect");
	return `/api/fredirect/connect?${new URLSearchParams({ next: `${url.pathname}${url.search}${url.hash}` })}`;
}

/** The connection, read once; `reload` after a disconnect. Null while loading. */
export function useFredirectConnection(enabled = true) {
	const [connection, setConnection] = useState<FredirectConnectionState | null>(null);
	const [failed, setFailed] = useState(false);
	const reload = useCallback(async () => {
		try {
			const res = await fetch("/api/fredirect/connection", { credentials: "same-origin" });
			if (!res.ok) throw new Error(String(res.status));
			const json = (await res.json()) as { connection: FredirectConnectionState };
			setConnection(json.connection);
			setFailed(false);
		} catch {
			setFailed(true);
		}
	}, []);
	useEffect(() => {
		if (enabled) void reload();
	}, [enabled, reload]);
	return { connection, failed, reload };
}

/** Says once what Connect came back with (?fredirect=connected|denied|failed|unavailable), then tidies the address. */
function useReturnNotice(): string | null {
	const t = useTranslations("fredirect.connect");
	const [notice, setNotice] = useState<string | null>(null);
	useEffect(() => {
		const url = new URL(window.location.href);
		const result = url.searchParams.get("fredirect");
		if (!result) return;
		const key = ["connected", "denied", "unavailable"].includes(result) ? result : "failed";
		setNotice(t(`result.${key}` as never));
		url.searchParams.delete("fredirect");
		window.history.replaceState(null, "", url.pathname + url.search + url.hash);
	}, [t]);
	return notice;
}

/** Add a fRedirect by its address and an API token from its link manager. */
function AddFredirectForm({ onConnected, open: startOpen, first, address }: { onConnected: () => void; open: boolean; first: boolean; address?: string }) {
	const t = useTranslations("fredirect.connect.own");
	const [open, setOpen] = useState(startOpen);
	const [origin, setOrigin] = useState(address ?? "");
	const [token, setToken] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const id = useId();
	const heading = first ? t("heading") : t("addAnother");

	useEffect(() => {
		if (address) {
			setOrigin(address);
			setOpen(true);
		}
	}, [address]);

	async function save(event: FormEvent) {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/fredirect/connection", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ origin: origin.trim(), token: token.trim() }),
			});
			const json = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) throw new Error(json.error || t("failed"));
			setToken("");
			setOrigin("");
			setOpen(startOpen);
			onConnected();
		} catch (e) {
			setError(e instanceof Error && e.message ? e.message : t("failed"));
		} finally {
			setBusy(false);
		}
	}

	if (!open) {
		return (
			<button type="button" className="text-1 text-gray-11 underline self-start" onClick={() => setOpen(true)}>
				{heading}
			</button>
		);
	}
	return (
		<form onSubmit={save} className="flex flex-col gap-2 border border-gray-a4 rounded-lg p-3 w-full" data-fredirect-own>
			<p className="text-2 font-medium text-gray-12">{heading}</p>
			<p className="text-1 text-gray-10">{t("hint")}</p>
			<label className="text-2 text-gray-11" htmlFor={`${id}-origin`}>
				{t("address")}
			</label>
			<input
				id={`${id}-origin`}
				className={inputClass}
				type="text"
				inputMode="url"
				autoComplete="url"
				required
				placeholder="https://links.example.com"
				value={origin}
				onChange={(e) => setOrigin(e.target.value)}
			/>
			<label className="text-2 text-gray-11" htmlFor={`${id}-token`}>
				{t("token")}
			</label>
			<input
				id={`${id}-token`}
				className={inputClass}
				type="password"
				autoComplete="off"
				required
				placeholder="ec_…"
				value={token}
				onChange={(e) => setToken(e.target.value)}
			/>
			{error ? (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			) : null}
			<div>
				<button type="submit" className={buttonClass} disabled={busy || !origin.trim() || !token.trim()}>
					{busy ? t("saving") : t("save")}
				</button>
			</div>
		</form>
	);
}

/** Every connected fRedirect (Manage, Make default, Disconnect), Connect, and Add another. Settings shows this alone. */
export function FredirectConnectCard({
	connection,
	failed,
	onChanged,
}: {
	connection: FredirectConnectionState | null;
	failed: boolean;
	onChanged: () => void;
}) {
	const t = useTranslations("fredirect.connect");
	const notice = useReturnNotice();
	const [busy, setBusy] = useState<string | null>(null);
	const [reconnectAt, setReconnectAt] = useState<string | undefined>(undefined);
	const connections = connection?.connections ?? [];
	const hasDefaultSite = connections.some((c) => c.origin === connection?.defaultOrigin);

	async function change(entry: FredirectEntry, method: "DELETE" | "PATCH") {
		if (method === "DELETE" && !(await askConfirm(entry.own ? t("own.disconnectOwnConfirm") : t("disconnectConfirm"), "disconnect"))) return;
		setBusy(entry.origin);
		try {
			await fetch(
				method === "DELETE" ? `/api/fredirect/connection?${new URLSearchParams({ fredirect: entry.origin })}` : "/api/fredirect/connection",
				{
					method,
					credentials: "same-origin",
					headers: method === "PATCH" ? { "Content-Type": "application/json" } : undefined,
					body: method === "PATCH" ? JSON.stringify({ fredirect: entry.origin }) : undefined,
				},
			);
		} finally {
			setBusy(null);
			onChanged();
		}
	}

	function label(entry: FredirectEntry): string {
		if (entry.own) return t("own.connectedOwn", { host: entry.host });
		return entry.account ? t("connectedAs", { account: entry.account }) : t("connected");
	}

	return (
		<div className="flex flex-col gap-2" data-fredirect-connect>
			{notice ? <p className="text-2 text-gray-11">{notice}</p> : null}
			{failed ? <p className="text-2 text-red-11">{t("loadFailed")}</p> : null}
			{connection === null && !failed ? <p className="text-2 text-gray-10">{t("loading")}</p> : null}
			{connection && !connection.available && connections.length === 0 ? (
				<p className="text-2 text-gray-11">
					{t("unavailable")}{" "}
					<a href={`${connection.defaultOrigin}/app`} target="_blank" rel="noreferrer" className="underline">
						{t("openFredirect")}
					</a>
				</p>
			) : null}
			{connections.length > 0 ? (
				<ul className="flex flex-col gap-2" data-fredirect-connections>
					{connections.map((entry) => (
						<li key={entry.origin} className="flex flex-col gap-1 border border-gray-a4 rounded-lg p-2">
							<div className="flex flex-wrap items-center gap-2">
								<span className="text-2 text-gray-12">{label(entry)}</span>
								{entry.isDefault && connections.length > 1 ? <span className="text-1 text-gray-10 border border-gray-a5 rounded px-1">{t("isDefault")}</span> : null}
							</div>
							{entry.needsReconnect ? <p className="text-2 text-gray-11">{t("needsReconnect")}</p> : null}
							<div className="flex flex-wrap items-center gap-2">
								{entry.needsReconnect ? (
									!entry.own && connection?.available ? (
										<a href={connectHref()} className={quietButton}>
											{t("reconnect")}
										</a>
									) : (
										<button type="button" className={quietButton} onClick={() => setReconnectAt(entry.origin)}>
											{t("reconnect")}
										</button>
									)
								) : null}
								<a href={entry.manageUrl} target="_blank" rel="noreferrer" className="text-2 underline text-gray-12">
									{t("manage")}
								</a>
								{!entry.isDefault && !entry.needsReconnect ? (
									<button type="button" className={quietButton} disabled={busy !== null} onClick={() => void change(entry, "PATCH")}>
										{t("makeDefault")}
									</button>
								) : null}
								<button type="button" className={quietButton} disabled={busy !== null} onClick={() => void change(entry, "DELETE")}>
									{t("disconnect")}
								</button>
							</div>
						</li>
					))}
				</ul>
			) : null}
			{connection ? (
				<div className="flex flex-col gap-2 items-start">
					{connection.available && !hasDefaultSite ? (
						<>
							{connections.length === 0 ? <p className="text-2 text-gray-11">{t("pitch")}</p> : null}
							<a href={connectHref()} className={buttonClass}>
								{connections.length === 0 ? t("connect") : t("connectSite", { host: new URL(connection.defaultOrigin).host })}
							</a>
							{connections.length === 0 ? (
								<p className="text-1 text-gray-10">
									{t("noAccount")}{" "}
									<a href={`${connection.defaultOrigin}/signup`} target="_blank" rel="noreferrer" className="underline">
										{t("signUp")}
									</a>
								</p>
							) : null}
						</>
					) : null}
					<AddFredirectForm
						open={!connection.available && connections.length === 0}
						first={connections.length === 0}
						address={reconnectAt}
						onConnected={() => {
							setReconnectAt(undefined);
							onChanged();
						}}
					/>
				</div>
			) : null}
		</div>
	);
}

/** The Settings section: the card on its own. */
export function FredirectConnection() {
	const { connection, failed, reload } = useFredirectConnection();
	return <FredirectConnectCard connection={connection} failed={failed} onChanged={() => void reload()} />;
}

/** The editor's Links tab. */
export function FredirectLinksPanel() {
	const t = useTranslations("fredirect.links");
	const tGuest = useTranslations("fredirect.guest");
	const guest = useGuestSession();
	const { connection, failed, reload } = useFredirectConnection(!guest);
	const working = (connection?.connections ?? []).filter((c) => !c.needsReconnect);
	const connected = working.length > 0;
	// Which fRedirect the list shows: the one picked here, else the default.
	const [picked, setPicked] = useState<string | null>(null);
	const current = working.find((c) => c.origin === picked) ?? working.find((c) => c.isDefault) ?? working[0] ?? null;
	const which = current?.origin ?? "";
	const query = which ? `?${new URLSearchParams({ fredirect: which })}` : "";

	const [links, setLinks] = useState<Link[] | null>(null);
	const [domains, setDomains] = useState<Domain[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [domainId, setDomainId] = useState("");
	const [destination, setDestination] = useState("");
	const [slug, setSlug] = useState("");
	const [saving, setSaving] = useState(false);
	const [copied, setCopied] = useState<string | null>(null);
	const [stats, setStats] = useState<Record<string, Stats | "loading" | "failed">>({});

	const load = useCallback(async () => {
		setError(null);
		try {
			const [l, d] = await Promise.all([
				fetch(`/api/fredirect/links${query}`, { credentials: "same-origin" }),
				fetch(`/api/fredirect/domains${query}`, { credentials: "same-origin" }),
			]);
			if (l.status === 409 || d.status === 409) {
				await reload();
				return;
			}
			const lj = (await l.json()) as { links?: Link[]; error?: string };
			const dj = (await d.json()) as { domains?: Domain[]; error?: string };
			if (!l.ok) throw new Error(lj.error ?? String(l.status));
			setLinks(lj.links ?? []);
			const usable = (dj.domains ?? []).filter((row) => row.status === "active" || row.kind === "platform");
			setDomains(usable);
			setDomainId((chosen) => (usable.some((row) => row.id === chosen) ? chosen : usable[0]?.id || ""));
		} catch (e) {
			setLinks([]);
			setError(e instanceof Error && e.message ? e.message : t("loadFailed"));
		}
	}, [reload, t, query]);

	useEffect(() => {
		if (!connected) return;
		setLinks(null);
		setStats({});
		void load();
	}, [connected, load]);

	async function create(event: FormEvent) {
		event.preventDefault();
		if (!domainId || !destination.trim()) return;
		setSaving(true);
		setError(null);
		try {
			const res = await fetch("/api/fredirect/links", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ domainId, destinationUrl: destination.trim(), slug: slug.trim() || undefined, fredirect: which || undefined }),
			});
			const json = (await res.json()) as { link?: Link; error?: string };
			if (!res.ok || !json.link) throw new Error(json.error ?? t("createFailed"));
			const made = json.link;
			setLinks((rows) => [made, ...(rows ?? [])]);
			setDestination("");
			setSlug("");
		} catch (e) {
			setError(e instanceof Error ? e.message : t("createFailed"));
		} finally {
			setSaving(false);
		}
	}

	async function copy(link: Link) {
		try {
			await navigator.clipboard.writeText(link.publicUrl);
			setCopied(link.id);
			window.setTimeout(() => setCopied((id) => (id === link.id ? null : id)), 1500);
		} catch {
			// Clipboard refused: the address is on screen to copy by hand.
		}
	}

	async function toggleStats(link: Link) {
		if (stats[link.id]) {
			setStats(({ [link.id]: _gone, ...rest }) => rest);
			return;
		}
		setStats((s) => ({ ...s, [link.id]: "loading" }));
		try {
			const res = await fetch(`/api/fredirect/links/${encodeURIComponent(link.id)}/stats${query}`, { credentials: "same-origin" });
			const json = (await res.json()) as { stats?: Stats };
			if (!res.ok || !json.stats) throw new Error();
			const got = json.stats;
			setStats((s) => ({ ...s, [link.id]: got }));
		} catch {
			setStats((s) => ({ ...s, [link.id]: "failed" }));
		}
	}

	if (guest)
		return <GuestSignupCard panel="links" icon={Link2} name={tGuest("name")} title={tGuest("title")} body={tGuest("body")} need={tGuest("need")} />;

	return (
		<div className="flex flex-col gap-4 p-5" data-fredirect-links>
			<div>
				<h3 className="text-4 font-semibold text-gray-12">{t("title")}</h3>
				<p className="text-2 text-gray-11">{t("intro")}</p>
			</div>
			<FredirectConnectCard connection={connection} failed={failed} onChanged={() => void reload()} />
			{connected ? (
				<>
					{working.length > 1 ? (
						<label className="flex items-center gap-2 text-2 text-gray-11">
							{t("which")}
							<select className={inputClass} value={which} onChange={(e) => setPicked(e.target.value)} data-fredirect-picker>
								{working.map((c) => (
									<option key={c.origin} value={c.origin}>
										{c.isDefault ? t("whichDefault", { host: c.host }) : c.host}
									</option>
								))}
							</select>
						</label>
					) : null}
					{domains.length > 0 ? (
						<form onSubmit={create} className="flex flex-col gap-2 border border-gray-a4 rounded-lg p-3 bg-gray-a2">
							<label className="text-2 text-gray-11" htmlFor="fredirect-destination">
								{t("destination")}
							</label>
							<input
								id="fredirect-destination"
								className={inputClass}
								type="url"
								required
								placeholder="https://"
								value={destination}
								onChange={(e) => setDestination(e.target.value)}
							/>
							<div className="flex gap-2">
								<select aria-label={t("domain")} className={inputClass} value={domainId} onChange={(e) => setDomainId(e.target.value)}>
									{domains.map((d) => (
										<option key={d.id} value={d.id}>
											{d.hostname}
										</option>
									))}
								</select>
								<input aria-label={t("slug")} className={inputClass} placeholder={t("slugPlaceholder")} value={slug} onChange={(e) => setSlug(e.target.value)} />
							</div>
							<div>
								<button type="submit" className={buttonClass} disabled={saving || !destination.trim()}>
									{saving ? t("creating") : t("create")}
								</button>
							</div>
						</form>
					) : links !== null ? (
						<p className="text-2 text-gray-11">
							{t("noDomains")}{" "}
							<a href={current?.manageUrl} target="_blank" rel="noreferrer" className="underline">
								{t("addDomain")}
							</a>
						</p>
					) : null}
					{error ? (
						<p role="alert" className="text-2 text-red-11">
							{error}
						</p>
					) : null}
					{links === null ? <p className="text-2 text-gray-10">{t("loading")}</p> : null}
					{links !== null && links.length === 0 && !error ? <p className="text-2 text-gray-10">{t("empty")}</p> : null}
					<ul className="flex flex-col gap-2">
						{(links ?? []).map((link) => {
							const s = stats[link.id];
							return (
								<li key={link.id} className="border border-gray-a4 rounded-lg p-3 flex flex-col gap-1">
									<div className="flex flex-wrap items-center gap-2">
										<a href={link.publicUrl} target="_blank" rel="noreferrer" className="text-3 font-medium text-gray-12 underline-offset-2 hover:underline break-all">
											{link.publicUrl.replace(/^https?:\/\//, "")}
										</a>
										{link.enabled ? null : <span className="text-1 text-gray-10">{t("off")}</span>}
										<span className="text-1 text-gray-10">{t("clicks", { count: link.traffic.clicks })}</span>
									</div>
									{link.title ? <p className="text-2 text-gray-12">{link.title}</p> : null}
									<p className="text-1 text-gray-10 break-all">{link.destinationUrl}</p>
									<div className="flex flex-wrap gap-2 mt-1">
										<button type="button" className={quietButton} onClick={() => void copy(link)}>
											{copied === link.id ? t("copied") : t("copy")}
										</button>
										{link.qrImageUrl ? (
											<a href={link.qrImageUrl} target="_blank" rel="noreferrer" className={quietButton}>
												{t("qr")}
											</a>
										) : null}
										<button type="button" className={quietButton} aria-expanded={Boolean(s)} onClick={() => void toggleStats(link)}>
											{t("stats")}
										</button>
									</div>
									{s === "loading" ? <p className="text-1 text-gray-10">{t("loading")}</p> : null}
									{s === "failed" ? <p className="text-1 text-red-11">{t("statsFailed")}</p> : null}
									{s && typeof s === "object" ? (
										<p className="text-2 text-gray-11">
											{t("statsLine", { clicks: s.clicks, uniques: s.uniques, conversions: s.conversions, amount: s.amount.toFixed(2), subscribers: s.subscribers })}
										</p>
									) : null}
								</li>
							);
						})}
					</ul>
				</>
			) : null}
		</div>
	);
}
