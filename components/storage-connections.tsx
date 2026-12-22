"use client";

import { useTranslations } from "use-intl";
import { askConfirm } from "@/lib/editor/web-confirm";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import {
	announceStorageChanged,
	CONNECT_TAB_PARAM,
	closeConnectTabSoon,
	type ConnectResult,
	connectTabHref,
	onStorageChanged,
	openConnectTab,
} from "@/lib/storage/connect-tab";
import type { StorageKeyField, StorageProviderUi, StorageUiText } from "@/lib/storage/providers/definition";
import { SHARE_PROVIDER_LABEL } from "@/lib/storage/providers/types";

/**
 * The Settings "Storage connections" card: the person's own Dropbox sign-in, their S3 keys or role, and their
 * Hugging Face S3 keys, from /api/storage/connections. The server says which
 * plugins this install has and which ways each can connect here, and a way
 * that is not set up is shown as such, not hidden. The card names no provider:
 * what a provider's typed keys and its destination ask for come with it from
 * the server (`ui`: the plugin's definition, lib/storage/providers/definition.ts).
 * A provider that needs something else shown adds it to `StorageProviderUi`
 * there and this card draws it; no provider's name is tested here.
 */

type Method = {
	id: "oauth" | "keys" | "role";
	available: boolean;
	startPath?: string;
	trust?: { awsAccountId: string; externalId: string };
};
type Provider = { id: string; provider: string; label: string; methods: Method[]; ui?: StorageProviderUi };
type Connection = {
	id: string;
	provider: string;
	label: string;
	displayName: string;
	method: Method["id"];
	status: "ok" | "needs_reconnect";
	lastError: string | null;
	createdAt: string;
};

type Destination = { provider: string; connectionId: string; location: Record<string, string | null>; label: string; keepCopy: boolean };

/** A saved destination's location as the form's bucket and folder fields (each provider's parseLocation reads them back). */
function savedFields(d: Destination | null): { bucket: string; prefix: string } {
	if (!d) return { bucket: "", prefix: "" };
	const loc = d.location ?? {};
	if (typeof loc.path === "string") return { bucket: "", prefix: loc.path };
	const name = typeof loc.bucket === "string" ? loc.bucket : "";
	const bucket = typeof loc.namespace === "string" && loc.namespace && name ? `${loc.namespace}/${name}` : name;
	return { bucket, prefix: typeof loc.prefix === "string" ? loc.prefix : "" };
}

/**
 * A provider's name for a notice: from the loaded list, else the labels known
 * without it (the sign-in result notice can show before the list loads), else
 * the stored value.
 */
function providerLabel(providers: Provider[] | null, provider: string): string {
	return providers?.find((p) => p.provider === provider)?.label ?? (SHARE_PROVIDER_LABEL as Record<string, string | undefined>)[provider] ?? provider;
}

/** A notice's words; a function when they name a provider, so the name follows the list once it loads. */
type Notice = { kind: "ok" | "error"; text: string | ((label: (provider: string) => string) => string) };

type Translate = (key: string, values?: Record<string, string>) => string;

/** A descriptor's words: a message of accountSettings.storage, or the plugin's own text. */
function uiText(t: unknown, text: StorageUiText): string {
	return "key" in text ? (t as Translate)(text.key) : text.text;
}

/** The typed-keys form of a provider that describes none: an access key id and a secret access key. */
const DEFAULT_KEYS_UI = {
	help: { key: "keysHint" },
	fields: [
		{ name: "accessKeyId", label: { key: "accessKeyId" } },
		{ name: "secretAccessKey", label: { key: "secretAccessKey" }, secret: true },
	],
	connectLabel: { key: "connectKeys" },
} satisfies StorageProviderUi;

const buttonClass = "text-2 px-3 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const inputClass = "text-2 px-2 py-1.5 rounded-md border border-gray-a6 bg-gray-1 text-gray-12 w-full";

export function StorageConnections() {
	const t = useTranslations("accountSettings.storage");
	const [providers, setProviders] = useState<Provider[] | null>(null);
	const [connections, setConnections] = useState<Connection[]>([]);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [busy, setBusy] = useState(false);

	const load = useCallback(async () => {
		try {
			const res = await fetch("/api/storage/connections", { credentials: "same-origin" });
			if (!res.ok) throw new Error(String(res.status));
			const data = (await res.json()) as { providers: Provider[]; connections: Connection[] };
			setProviders(data.providers);
			setConnections(data.connections);
		} catch {
			setProviders([]);
			setNotice({ kind: "error", text: t("failed") });
		}
	}, [t]);

	useEffect(() => {
		void load();
	}, [load]);

	// A sign-in finished in its own tab (or another window): show the new connection here too.
	// The result is said here too: the sign-in tab closes itself once it has sent it.
	useEffect(
		() =>
			onStorageChanged(
				() => void load(),
				(r: ConnectResult) => {
					setNotice(
						r.result === "connected"
							? { kind: "ok", text: (label) => t("connected", { provider: label(r.provider) }) }
							: { kind: "error", text: (label) => r.message || t("notConnected", { provider: label(r.provider) }) },
					);
				},
			),
		[load, t],
	);

	// A provider's sign-in returns here with ?storage=connected|error; say so once, then tidy the address.
	// In the sign-in's own tab (connect_tab=1) it also says the tab can be closed, and tells the
	// tab the person started from, which reloads its list.
	useEffect(() => {
		const url = new URL(window.location.href);
		const result = url.searchParams.get("storage");
		if (!result) return;
		const provider = url.searchParams.get("provider") ?? "";
		const ownTab = url.searchParams.get(CONNECT_TAB_PARAM) === "1";
		const closeHint = ownTab ? ` ${t("closeTab")}` : "";
		const message = url.searchParams.get("message");
		announceStorageChanged({ provider, result: result === "connected" ? "connected" : "error", message });
		// Back to where the person started: this tab was opened only for the sign-in.
		if (ownTab) closeConnectTabSoon();
		setNotice(
			result === "connected"
				? { kind: "ok", text: (label) => t("connected", { provider: label(provider) }) + closeHint }
				: { kind: "error", text: (label) => (message || t("notConnected", { provider: label(provider) })) + closeHint },
		);
		for (const k of ["storage", "provider", "message", CONNECT_TAB_PARAM]) url.searchParams.delete(k);
		window.history.replaceState(null, "", url.pathname + url.search + url.hash);
	}, [t]);

	async function remove(c: Connection) {
		if (!(await askConfirm(t("removeConfirm", { name: c.displayName }), "remove"))) return;
		setBusy(true);
		try {
			const res = await fetch(`/api/storage/connections?id=${encodeURIComponent(c.id)}`, { method: "DELETE", credentials: "same-origin" });
			if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || t("failed"));
			setConnections((prev) => prev.filter((x) => x.id !== c.id));
			setNotice(null);
		} catch (e) {
			setNotice({ kind: "error", text: e instanceof Error ? e.message : t("failed") });
		} finally {
			setBusy(false);
		}
	}

	async function connect(provider: Provider, body: Record<string, string>): Promise<boolean> {
		setBusy(true);
		setNotice(null);
		try {
			const res = await fetch("/api/storage/connections", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider: provider.provider, ...body }),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string; connection?: Connection };
			if (!res.ok || !data.connection) throw new Error(data.error || t("failed"));
			const made = data.connection;
			setConnections((prev) => [made, ...prev.filter((x) => x.id !== made.id)]);
			setNotice({ kind: "ok", text: t("connected", { provider: provider.label }) });
			return true;
		} catch (e) {
			setNotice({ kind: "error", text: e instanceof Error ? e.message : t("failed") });
			return false;
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="flex flex-col gap-4">
			{notice ? (
				<p role={notice.kind === "error" ? "alert" : "status"} className={`text-2 ${notice.kind === "error" ? "text-red-11" : "text-gray-12 font-semibold"}`}>
					{typeof notice.text === "string" ? notice.text : notice.text((provider) => providerLabel(providers, provider))}
				</p>
			) : null}

			{providers === null ? (
				<p className="text-2 text-gray-11">{t("loading")}</p>
			) : connections.length === 0 ? (
				<p className="text-2 text-gray-11">{t("none")}</p>
			) : (
				<ul className="flex flex-col gap-2">
					{connections.map((c) => (
						<li key={c.id} className="flex items-center gap-3 border border-gray-a4 rounded-md px-3 py-2">
							<div className="flex-1 min-w-0">
								<p className="text-2 text-gray-12 truncate">
									<span className="font-semibold">{c.label}</span> · {c.displayName}
								</p>
								<p className="text-1 text-gray-11">
									{t(`method.${c.method}`)}
									{c.status === "needs_reconnect" ? <span className="text-red-11"> · {t("needsReconnect")}</span> : null}
								</p>
							</div>
							<button type="button" disabled={busy} onClick={() => void remove(c)} className="text-2 text-gray-11 underline disabled:opacity-50">
								{t("remove")}
							</button>
						</li>
					))}
				</ul>
			)}

			{providers !== null ? <DestinationSections connections={connections} providers={providers} /> : null}

			{(providers ?? []).map((p) => {
				const oauth = p.methods.find((m) => m.id === "oauth");
				const keys = p.methods.find((m) => m.id === "keys");
				const role = p.methods.find((m) => m.id === "role");
				return (
					<div key={p.id} className="flex flex-col gap-2 border-t border-gray-a4 pt-3">
						<h4 className="text-3 font-semibold text-gray-12">{p.label}</h4>
						{oauth ? (
							oauth.available && oauth.startPath ? (
								// A new tab, so the page this card is on (the editor's Settings, with unsaved work) stays put.
								<a
									href={connectTabHref(oauth.startPath)}
									target="_blank"
									rel="noopener"
									onClick={(e) => {
										if (openConnectTab(connectTabHref(oauth.startPath as string))) e.preventDefault();
									}}
									className={`${buttonClass} self-start`}
								>
									{t("signIn", { provider: p.label })}
								</a>
							) : (
								<p className="text-2 text-gray-11">{t("signInUnavailable", { provider: p.label })}</p>
							)
						) : null}
						{keys?.available ? (
							<KeysForm ui={p.ui} busy={busy} onConnect={(body) => connect(p, { method: "keys", ...body })} />
						) : null}
						{role ? (
							role.available && role.trust ? (
								<RoleForm busy={busy} trust={role.trust} onConnect={(body) => connect(p, { method: "role", ...body })} />
							) : (
								<p className="text-1 text-gray-11">{t("roleUnavailable")}</p>
							)
						) : null}
					</div>
				);
			})}
		</div>
	);
}

/**
 * Typed keys, as the provider describes them (`ui.fields`): AWS access keys
 * for S3, or for Hugging Face its S3 keys and the user or organization whose
 * buckets they are for.
 */
function KeysForm({
	ui,
	busy,
	onConnect,
}: {
	ui: StorageProviderUi | undefined;
	busy: boolean;
	onConnect: (body: Record<string, string>) => Promise<boolean>;
}) {
	const t = useTranslations("accountSettings.storage");
	const fields: readonly StorageKeyField[] = ui?.fields ?? DEFAULT_KEYS_UI.fields;
	const [values, setValues] = useState<Record<string, string>>({});
	async function submit(e: FormEvent) {
		e.preventDefault();
		if (await onConnect(Object.fromEntries(fields.map((f) => [f.name, values[f.name] ?? ""])))) {
			setValues((prev) => Object.fromEntries(fields.filter((f) => f.keep).map((f) => [f.name, prev[f.name] ?? ""])));
		}
	}
	return (
		<form onSubmit={submit} className="flex flex-col gap-2">
			<p className="text-2 text-gray-11">{uiText(t, ui?.help ?? DEFAULT_KEYS_UI.help)}</p>
			{fields.map((f) => (
				<label key={f.name} className="flex flex-col gap-1 text-1 text-gray-11">
					{uiText(t, f.label)}
					<input
						className={inputClass}
						type={f.secret ? "password" : undefined}
						value={values[f.name] ?? ""}
						onChange={(e) => setValues((prev) => ({ ...prev, [f.name]: e.target.value }))}
						placeholder={f.placeholder ? uiText(t, f.placeholder) : undefined}
						autoComplete={f.secret ? "new-password" : "off"}
						spellCheck={f.secret ? undefined : false}
						required
					/>
				</label>
			))}
			<button type="submit" disabled={busy} className={`${buttonClass} self-start`}>
				{busy ? t("connecting") : uiText(t, ui?.connectLabel ?? DEFAULT_KEYS_UI.connectLabel)}
			</button>
		</form>
	);
}

function RoleForm({
	busy,
	trust,
	onConnect,
}: {
	busy: boolean;
	trust: { awsAccountId: string; externalId: string };
	onConnect: (body: Record<string, string>) => Promise<boolean>;
}) {
	const t = useTranslations("accountSettings.storage");
	const [roleArn, setRoleArn] = useState("");
	async function submit(e: FormEvent) {
		e.preventDefault();
		if (await onConnect({ roleArn })) setRoleArn("");
	}
	return (
		<form onSubmit={submit} className="flex flex-col gap-2">
			<p className="text-2 text-gray-11">{t("roleHint")}</p>
			<dl className="text-1 text-gray-11 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
				<dt>{t("awsAccount")}</dt>
				<dd className="font-mono text-gray-12 select-all">{trust.awsAccountId}</dd>
				<dt>{t("externalId")}</dt>
				<dd className="font-mono text-gray-12 select-all break-all">{trust.externalId}</dd>
			</dl>
			<label className="flex flex-col gap-1 text-1 text-gray-11">
				{t("roleArn")}
				<input
					className={inputClass}
					value={roleArn}
					onChange={(e) => setRoleArn(e.target.value)}
					placeholder="arn:aws:iam::123456789012:role/Name"
					autoComplete="off"
					spellCheck={false}
					required
				/>
			</label>
			<button type="submit" disabled={busy} className={`${buttonClass} self-start`}>
				{busy ? t("connecting") : t("connectRole")}
			</button>
		</form>
	);
}

type Role = "input" | "output";

/** One of the person's connections a destination can be on, with what its provider asks for. */
type Choice = { id: string; provider: string; label: string; displayName: string; fields: Array<"bucket" | "folder"> };

type Loaded = {
	input: Destination | null;
	output: Destination | null;
	choices: Choice[];
	/** The account storage each role uses now ("HighLevel" on the hosted site). */
	account: { input: string | null; output: string | null };
};

/**
 * The account's two destinations, from /api/storage/output-destination:
 * "Where your uploads are saved" (input; My Files then shows that folder) and
 * "Where what you make is saved" (output: exports and generated files). Each
 * is the account storage it uses now (HighLevel on the hosted site), or a
 * folder in one of the person's connections. Shown only when this install has
 * a provider that can be written to.
 */
function DestinationSections({ connections, providers }: { connections: Connection[]; providers: Provider[] }) {
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	// Asked again when a connection is added or removed above.
	const connectionKey = connections.map((c) => `${c.id}:${c.status}`).join(",");

	useEffect(() => {
		let gone = false;
		void connectionKey;
		void (async () => {
			try {
				const res = await fetch("/api/storage/output-destination", { credentials: "same-origin" });
				if (!res.ok) throw new Error(String(res.status));
				const data = (await res.json()) as {
					destination: Destination | null;
					input?: Destination | null;
					writable: string[];
					choices?: Choice[];
					account?: { input: string | null; output: string | null };
				};
				if (gone) return;
				if (data.writable.length === 0) return setLoaded(null);
				setLoaded({
					input: data.input ?? null,
					output: data.destination,
					choices: data.choices ?? [],
					// Missing (an older server): the account storage is there, unnamed.
					account: data.account ?? { input: "", output: "" },
				});
			} catch {
				// The sections stay hidden: connections above still work without them.
				if (!gone) setLoaded(null);
			}
		})();
		return () => {
			gone = true;
		};
	}, [connectionKey]);

	if (!loaded) return null;
	return (
		<>
			<DestinationSection key={`in-${connectionKey}`} use="input" initial={loaded.input} choices={loaded.choices} providers={providers} account={loaded.account.input} />
			<DestinationSection key={`out-${connectionKey}`} use="output" initial={loaded.output} choices={loaded.choices} providers={providers} account={loaded.account.output} />
		</>
	);
}

/** The select's value for account storage. */
const ACCOUNT = "account";

/**
 * One destination (stage 3; inputs added in account storage stage 5). Saving
 * a folder proves the connection can write there, so a wrong bucket or a
 * read-only connection is said here, not at the first upload or export.
 */
function DestinationSection({
	use: role,
	initial,
	choices,
	providers,
	account,
}: {
	/** Which destination: what the person uploads, or what is made for them. */
	use: Role;
	initial: Destination | null;
	choices: Choice[];
	/** What each provider's destination form shows (`ui.destination`). */
	providers: Provider[];
	/** The account storage this role uses when no folder is chosen; null: this site keeps none, so nothing is saved without a folder. */
	account: string | null;
}) {
	const t = useTranslations("accountSettings.storage");
	// Copy per role: outputs keep the stage 3 keys, inputs have their own.
	const k = (key: "Heading" | "Hint" | "None" | "Current" | "Cleared") => `${role === "input" ? "in" : "dest"}${key}` as const;
	const accountName = account || t("destAccountFallback");
	// No account storage on this site: a folder of the person's own is the only place files are kept.
	const noStore = account === null;
	const [destination, setDestination] = useState<Destination | null>(initial);
	const [picked, setPicked] = useState<string>(initial?.connectionId ?? ACCOUNT);
	// The saved folder fills the form, so changing only "keep a copy" needs no retyping.
	const [bucket, setBucket] = useState(() => savedFields(initial).bucket);
	const [prefix, setPrefix] = useState(() => savedFields(initial).prefix);
	const [keepCopy, setKeepCopy] = useState(initial?.keepCopy === true);

	function pick(id: string) {
		setPicked(id);
		const saved = destination && destination.connectionId === id ? destination : null;
		const fields = savedFields(saved);
		setBucket(fields.bucket);
		setPrefix(fields.prefix);
		setKeepCopy(saved?.keepCopy === true);
	}
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

	const choice = choices.find((c) => c.id === picked) ?? null;
	const value = choice ? choice.id : ACCOUNT;
	const fields = choice?.fields ?? [];
	// What the chosen connection's provider says about its destination; none: the folder hint.
	const destinationUi = choice ? providers.find((p) => p.provider === choice.provider)?.ui?.destination : undefined;
	const destinationHelp: StorageUiText = !destinationUi?.help
		? { key: "destFolderHint" }
		: "input" in destinationUi.help
			? destinationUi.help[role]
			: destinationUi.help;

	async function save(e: FormEvent) {
		e.preventDefault();
		setBusy(true);
		setNotice(null);
		try {
			if (!choice) {
				const res = await fetch(`/api/storage/output-destination?role=${role}`, { method: "DELETE", credentials: "same-origin" });
				if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || t("failed"));
				setDestination(null);
				setNotice({ kind: "ok", text: noStore ? t(role === "input" ? "inClearedNoStore" : "destClearedNoStore") : t(k("Cleared"), { label: accountName }) });
				return;
			}
			const res = await fetch("/api/storage/output-destination", {
				method: "PUT",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ role, connectionId: choice.id, bucket, prefix, keepCopy: keepCopy && !noStore }),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string; destination?: Destination };
			if (!res.ok || !data.destination) throw new Error(data.error || t("failed"));
			setDestination(data.destination);
			const fields = savedFields(data.destination);
			setBucket(fields.bucket);
			setPrefix(fields.prefix);
			setKeepCopy(data.destination.keepCopy === true);
			setNotice({ kind: "ok", text: t("destSaved") });
		} catch (err) {
			setNotice({ kind: "error", text: err instanceof Error ? err.message : t("failed") });
		} finally {
			setBusy(false);
		}
	}

	// Nothing to save: account storage is already in use and was chosen again.
	const unchanged = !choice && !destination;

	return (
		<div className="flex flex-col gap-2 border-t border-gray-a4 pt-3">
			<h4 className="text-3 font-semibold text-gray-12">{t(k("Heading"))}</h4>
			<p className="text-2 text-gray-11">{noStore ? t(role === "input" ? "inHintNoStore" : "destHintNoStore") : t(k("Hint"), { label: accountName })}</p>
			<p className={`text-2 break-words ${noStore && !destination ? "text-amber-11 font-semibold" : "text-gray-12"}`}>
				{destination
					? t(destination.keepCopy && !noStore ? (role === "input" ? "inCurrentCopy" : "destCurrentCopy") : k("Current"), { label: destination.label, account: accountName })
					: noStore
						? t(role === "input" ? "inNoneNoStore" : "destNoneNoStore")
						: t(k("None"), { label: accountName })}
			</p>
			{notice ? (
				<p role={notice.kind === "error" ? "alert" : "status"} className={`text-2 ${notice.kind === "error" ? "text-red-11" : "text-gray-12 font-semibold"}`}>
					{notice.text}
				</p>
			) : null}
			<form onSubmit={save} className="flex flex-col gap-2">
				<label className="flex flex-col gap-1 text-1 text-gray-11">
					{t("destConnection")}
					<select className={inputClass} value={value} onChange={(e) => pick(e.target.value)}>
						<option value={ACCOUNT}>{noStore ? t("noFolderChoice") : t("destAccountChoice", { label: accountName })}</option>
						{choices.map((c) => (
							<option key={c.id} value={c.id}>
								{c.label} · {c.displayName}
							</option>
						))}
					</select>
				</label>
				{choices.length === 0 ? <p className="text-2 text-gray-11">{t("destNeedsConnection")}</p> : null}
				{fields.includes("bucket") ? (
					<label className="flex flex-col gap-1 text-1 text-gray-11">
						{t("destBucket")}
						<input
							className={inputClass}
							value={bucket}
							onChange={(e) => setBucket(e.target.value)}
							placeholder={destinationUi?.bucketPlaceholder ? uiText(t, destinationUi.bucketPlaceholder) : undefined}
							autoComplete="off"
							spellCheck={false}
							required={!destinationUi?.bucketOptional}
						/>
					</label>
				) : null}
				{fields.includes("folder") ? (
					<label className="flex flex-col gap-1 text-1 text-gray-11">
						{fields.includes("bucket") ? t("destFolder") : t("destFolderRequired")}
						<input
							className={inputClass}
							value={prefix}
							onChange={(e) => setPrefix(e.target.value)}
							placeholder={fields.includes("bucket") ? undefined : t("destFolderPlaceholder")}
							autoComplete="off"
							spellCheck={false}
							required={!fields.includes("bucket")}
						/>
					</label>
				) : null}
				{choice ? <p className="text-1 text-gray-11">{uiText(t, destinationHelp)}</p> : null}
				{choice && !noStore ? (
					<label className="flex items-center gap-2 text-2 text-gray-12">
						<input type="checkbox" checked={keepCopy} onChange={(e) => setKeepCopy(e.target.checked)} />
						{t(role === "input" ? "inKeepCopy" : "destKeepCopy", { label: accountName })}
					</label>
				) : null}
				<button type="submit" disabled={busy || unchanged} className={`${buttonClass} self-start`}>
					{busy ? t("destSaving") : t("destSave")}
				</button>
			</form>
		</div>
	);
}
