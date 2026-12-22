"use client";

import { AlertTriangle, CheckCircle2, Clock, ExternalLink, Eye, EyeOff, Loader2, Plug } from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useLocale, useTranslations } from "use-intl";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import { TOOL_SERVER_AUTH_KINDS, type ToolServerAuthKind, type ToolServerInfo, type ToolServerPreset } from "@/lib/tool-servers/shared";
import { GuestSignupCard, useGuestSession } from "./GuestSignupCard";
import { openExternalUrl } from "./open-external-url";
import {
	EMPTY_TOOL_SERVER_FORM,
	readAddAnswer,
	readToolServer,
	readToolServerList,
	TOOL_SERVERS_PATH,
	TOOL_SERVERS_TEST_PATH,
	type ToolServerForm,
	toolServerAddBody,
	toolServerErrorMessage,
} from "./tool-servers";

/**
 * Settings → Tool servers: where a signed-in person connects a remote MCP server of their own
 * (Higgsfield's, HeyGen's, any other at an https address), checks it and removes it. An
 * assistant connected to Action Editor can then use that server's tools through the
 * `tool_server` tools (lib/mcp/tools/tool-servers.ts).
 *
 * Fetch only. A token or header value goes to the server once, in the POST, and is dropped
 * from this page's state as soon as the answer arrives; what comes back is a hint of its last
 * characters. For a server that signs in with OAuth nothing secret is typed here: the answer
 * carries the address of the server's own sign-in page, which opens in a new tab, and the list
 * is read again when this window is looked at again.
 */
export interface ToolServersPanelProps {
	/** The host already says what this is (a page section with its own heading and hint). */
	hideIntro?: boolean;
	/** The level of each card's heading: 3 under a dialog title, 4 under a page's section heading. */
	headingLevel?: 3 | 4;
	className?: string;
}

const primaryButton = "inline-flex items-center gap-1.5 text-2 font-semibold px-3 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const plainButton = "inline-flex items-center gap-1.5 text-2 px-3 py-1.5 rounded-md border border-gray-a7 text-gray-12 hover:bg-gray-a3 disabled:opacity-50";
const linkButton = "inline-flex items-center gap-1 text-2 text-gray-12 underline bg-transparent border-0 p-0 py-1 cursor-pointer text-left";
const inputClass = "text-2 px-2 py-1.5 rounded-md border border-gray-a7 bg-gray-1 text-gray-12 w-full min-w-0";

export function ToolServersPanel({ hideIntro = false, headingLevel = 3, className = "" }: ToolServersPanelProps) {
	// A guest has no account to keep a connection on: the sign-up card stands in for the list.
	const guest = useGuestSession();
	const t = useTranslations("toolServers");
	const [servers, setServers] = useState<ToolServerInfo[] | null>(null);
	const [presets, setPresets] = useState<ToolServerPreset[]>([]);
	const [max, setMax] = useState(0);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	// What just happened, said once to a screen reader and shown above the cards.
	const [notice, setNotice] = useState("");
	// The sign-in page of a server being added, kept as a link in case the new tab was blocked.
	const [signIn, setSignIn] = useState<{ name: string; url: string } | null>(null);

	const load = useCallback(
		async (quiet = false) => {
			if (!quiet) setLoading(true);
			if (!quiet) setLoadError(null);
			try {
				const res = await fetch(TOOL_SERVERS_PATH, { credentials: "include", cache: "no-store" });
				const body: unknown = await res.json().catch(() => null);
				if (res.status === 401) throw new Error(t("errors.signedOut"));
				if (!res.ok) throw new Error(toolServerErrorMessage(body) ?? t("errors.load"));
				const list = readToolServerList(body);
				setServers(list.servers);
				setPresets(list.presets);
				setMax(list.max);
				if (!list.servers.some((s) => s.status === "pending")) setSignIn(null);
			} catch (err) {
				// A quiet refresh that fails leaves what is on the page as it is.
				if (quiet) return;
				// A network failure's own message ("Failed to fetch") tells the person nothing: say ours.
				setLoadError(err instanceof Error && !(err instanceof TypeError) && err.message ? err.message : t("errors.load"));
			} finally {
				if (!quiet) setLoading(false);
			}
		},
		[t],
	);

	useEffect(() => {
		if (guest || !getEditorHost().libraries.account) return;
		void load();
	}, [guest, load]);

	// A sign-in finishes in another tab: read the list again when this one is looked at again.
	const waiting = Boolean(servers?.some((s) => s.status === "pending"));
	useEffect(() => {
		if (!waiting) return;
		const refresh = () => {
			if (document.visibilityState === "visible") void load(true);
		};
		window.addEventListener("focus", refresh);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			window.removeEventListener("focus", refresh);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [waiting, load]);

	const upsert = useCallback((server: ToolServerInfo) => {
		setServers((prev) => {
			const list = prev ?? [];
			return list.some((s) => s.id === server.id) ? list.map((s) => (s.id === server.id ? server : s)) : [...list, server];
		});
	}, []);

	const drop = useCallback((id: string) => {
		setServers((prev) => (prev ? prev.filter((s) => s.id !== id) : prev));
	}, []);

	const startSignIn = useCallback(
		(name: string, url: string) => {
			setSignIn({ name, url });
			openExternalUrl(url);
			setNotice(t("notice.signInOpened", { name }));
		},
		[t],
	);

	if (guest) {
		return (
			<div data-tool-servers="guest" className={className}>
				<GuestSignupCard panel="tool-servers" icon={Plug} name={t("guest.name")} title={t("guest.title")} body={t("guest.body")} need={t("guest.need")} />
			</div>
		);
	}

	const full = servers !== null && max > 0 && servers.length >= max;

	return (
		<div data-tool-servers="panel" className={`flex flex-col gap-3 ${className}`}>
			{hideIntro ? null : <p className="text-2 text-gray-11">{t("intro")}</p>}

			{/* Always on the page, so a change is announced when its text arrives. */}
			<p role="status" className={notice ? "text-2 font-semibold text-gray-12" : "sr-only"}>
				{notice}
			</p>
			{signIn ? (
				<button type="button" onClick={() => openExternalUrl(signIn.url)} className={linkButton} data-tool-server-sign-in>
					<ExternalLink size={12} aria-hidden="true" className="shrink-0" />
					{t("actions.openSignIn")}
				</button>
			) : null}

			{loadError ? (
				<div role="alert" className="flex flex-wrap items-center gap-3 text-2 text-red-11">
					<span className="inline-flex items-center gap-1.5">
						<AlertTriangle size={14} aria-hidden="true" className="shrink-0" />
						{loadError}
					</span>
					<button type="button" onClick={() => void load()} disabled={loading} className={plainButton}>
						{t("retry")}
					</button>
				</div>
			) : null}

			{servers === null && !loadError ? (
				<p className="inline-flex items-center gap-2 text-2 text-gray-11">
					<Loader2 size={14} aria-hidden="true" className="animate-spin" />
					{t("loading")}
				</p>
			) : null}

			{servers !== null && servers.length === 0 ? <p className="text-2 text-gray-11">{t("empty")}</p> : null}

			{(servers ?? []).map((s) => (
				<ServerCard key={s.id} server={s} headingLevel={headingLevel} onChange={upsert} onRemoved={drop} onSignIn={startSignIn} announce={setNotice} />
			))}

			{servers !== null ? (
				<AddServerForm presets={presets} full={full} max={max} count={servers.length} headingLevel={headingLevel} onAdded={upsert} onSignIn={startSignIn} announce={setNotice} />
			) : null}

			<ul className="list-disc pl-5 text-1 text-gray-11 flex flex-col gap-0.5">
				<li>{t("notes.encrypted")}</li>
				<li>{t("notes.yourCalls")}</li>
				<li>{t("notes.billing")}</li>
				<li>{t("notes.thirdParty")}</li>
				<li>{t("notes.https")}</li>
			</ul>
		</div>
	);
}

/** Start (or start again) the OAuth sign-in for an address. The answer is the server's own sign-in page. */
async function requestSignIn(server: Pick<ToolServerInfo, "label" | "url">): Promise<{ server: ToolServerInfo; authorizeUrl: string | null } | { error: string | null; status: number }> {
	const res = await fetch(TOOL_SERVERS_PATH, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ label: server.label, url: server.url, authKind: "oauth" }),
	});
	const body: unknown = await res.json().catch(() => null);
	const made = res.ok ? readAddAnswer(body) : null;
	return made ?? { error: toolServerErrorMessage(body), status: res.status };
}

function ServerCard({
	server,
	headingLevel,
	onChange,
	onRemoved,
	onSignIn,
	announce,
}: {
	server: ToolServerInfo;
	headingLevel: 3 | 4;
	onChange: (server: ToolServerInfo) => void;
	onRemoved: (id: string) => void;
	onSignIn: (name: string, url: string) => void;
	announce: (text: string) => void;
}) {
	const t = useTranslations("toolServers");
	const locale = useLocale();
	const ids = useId();
	const headingRef = useRef<HTMLHeadingElement>(null);
	const [busy, setBusy] = useState<"test" | "remove" | "signIn" | null>(null);
	const [error, setError] = useState<string | null>(null);
	// After a check or a failed action, the card's heading takes focus so it is not lost.
	const [focusHeading, setFocusHeading] = useState(0);

	useEffect(() => {
		if (focusHeading > 0) headingRef.current?.focus();
	}, [focusHeading]);

	const Heading = headingLevel === 4 ? "h4" : "h3";
	const name = server.label;
	const needsSignIn = server.status !== "ok";
	const checked = server.lastVerifiedAt ? new Date(server.lastVerifiedAt) : null;
	const checkedText = checked && !Number.isNaN(checked.getTime()) ? checked.toLocaleDateString(locale) : null;

	async function test() {
		setBusy("test");
		setError(null);
		announce("");
		try {
			const res = await fetch(TOOL_SERVERS_TEST_PATH, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id: server.id }),
			});
			const body: unknown = await res.json().catch(() => null);
			const answered = res.ok && body && typeof body === "object" ? readToolServer((body as { server?: unknown }).server) : null;
			if (!answered) {
				setError(res.status === 401 ? t("errors.signedOut") : (toolServerErrorMessage(body) ?? t("errors.test", { name })));
				return;
			}
			onChange(answered);
			announce(t("notice.tested", { name, count: answered.toolCount ?? 0 }));
		} catch {
			setError(t("errors.test", { name }));
		} finally {
			setBusy(null);
			setFocusHeading((n) => n + 1);
		}
	}

	async function remove() {
		if (!(await askConfirm(t("removeConfirm", { name }), "remove"))) return;
		setBusy("remove");
		setError(null);
		announce("");
		try {
			const res = await fetch(`${TOOL_SERVERS_PATH}?id=${encodeURIComponent(server.id)}`, { method: "DELETE", credentials: "include" });
			if (!res.ok) {
				const body: unknown = await res.json().catch(() => null);
				setError(res.status === 401 ? t("errors.signedOut") : (toolServerErrorMessage(body) ?? t("errors.remove", { name })));
				setFocusHeading((n) => n + 1);
				return;
			}
			announce(t("notice.removed", { name }));
			onRemoved(server.id);
		} catch {
			setError(t("errors.remove", { name }));
		} finally {
			setBusy(null);
		}
	}

	async function signInAgain() {
		setBusy("signIn");
		setError(null);
		announce("");
		try {
			const answered = await requestSignIn(server);
			if ("error" in answered || !answered.authorizeUrl) {
				setError("error" in answered ? (answered.status === 401 ? t("errors.signedOut") : (answered.error ?? t("errors.add"))) : t("errors.add"));
				return;
			}
			onChange(answered.server);
			onSignIn(name, answered.authorizeUrl);
		} catch {
			setError(t("errors.add"));
		} finally {
			setBusy(null);
			setFocusHeading((n) => n + 1);
		}
	}

	return (
		<section
			aria-labelledby={`${ids}-title`}
			data-tool-server={server.id}
			data-tool-server-status={server.status}
			className="flex flex-col gap-3 border border-gray-a6 rounded-lg p-3 bg-gray-a2"
		>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<Heading id={`${ids}-title`} ref={headingRef} tabIndex={-1} className="text-3 font-semibold text-gray-12 outline-none break-words">
					{name}
				</Heading>
				<p className={`inline-flex items-center gap-1 text-2 font-semibold ${server.status === "needs_reconnect" ? "text-red-11" : "text-gray-12"}`}>
					{server.status === "needs_reconnect" ? (
						<AlertTriangle size={14} aria-hidden="true" />
					) : server.status === "pending" ? (
						<Clock size={14} aria-hidden="true" />
					) : (
						<CheckCircle2 size={14} aria-hidden="true" />
					)}
					{t(server.status === "needs_reconnect" ? "status.needsReconnect" : server.status === "pending" ? "status.pending" : "status.ok")}
				</p>
			</div>

			{server.status === "needs_reconnect" && server.lastError ? (
				<p className="border border-red-6 rounded-md px-3 py-2 text-2 text-red-11 break-words">{t("reconnect.said", { error: server.lastError })}</p>
			) : null}
			{server.status === "pending" ? <p className="text-2 text-gray-11">{t("reconnect.pending")}</p> : null}

			<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-2">
				<dt className="text-gray-11">{t("details.address")}</dt>
				<dd className="text-gray-12 font-mono break-all">{server.url}</dd>
				<dt className="text-gray-11">{t("details.signIn")}</dt>
				<dd className="text-gray-12">{t(`authKinds.${server.authKind}`)}</dd>
				{server.authKind === "header" && server.headerName ? (
					<>
						<dt className="text-gray-11">{t("details.headerName")}</dt>
						<dd className="text-gray-12 font-mono break-all">{server.headerName}</dd>
					</>
				) : null}
				{server.hint && server.hint !== "…" ? (
					<>
						<dt className="text-gray-11">{t("details.token")}</dt>
						<dd className="text-gray-12 font-mono break-all">{server.hint}</dd>
					</>
				) : null}
				{server.serverName ? (
					<>
						<dt className="text-gray-11">{t("details.serverName")}</dt>
						<dd className="text-gray-12 break-words">{server.serverName}</dd>
					</>
				) : null}
				{server.toolCount !== null ? (
					<>
						<dt className="text-gray-11">{t("details.tools")}</dt>
						<dd className="text-gray-12">{t("details.toolsValue", { count: server.toolCount })}</dd>
					</>
				) : null}
				{checkedText ? (
					<>
						<dt className="text-gray-11">{t("details.checked")}</dt>
						<dd className="text-gray-12">{checkedText}</dd>
					</>
				) : null}
			</dl>

			<div className="flex flex-wrap items-center gap-2">
				{server.authKind === "oauth" && needsSignIn ? (
					<button type="button" onClick={() => void signInAgain()} disabled={busy !== null} className={primaryButton}>
						{busy === "signIn" ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : <ExternalLink size={14} aria-hidden="true" />}
						{t("actions.signInAgain")}
					</button>
				) : null}
				{server.status === "ok" ? (
					<button type="button" onClick={() => void test()} disabled={busy !== null} className={plainButton}>
						{busy === "test" ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : null}
						{busy === "test" ? t("actions.testing") : t("actions.test")}
					</button>
				) : null}
				<button type="button" onClick={() => void remove()} disabled={busy !== null} className={plainButton}>
					{busy === "remove" ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : null}
					{t("actions.remove")}
				</button>
			</div>

			{error ? (
				<p role="alert" className="text-2 text-red-11 break-words">
					{error}
				</p>
			) : null}
		</section>
	);
}

function AddServerForm({
	presets,
	full,
	max,
	count,
	headingLevel,
	onAdded,
	onSignIn,
	announce,
}: {
	presets: ToolServerPreset[];
	full: boolean;
	max: number;
	count: number;
	headingLevel: 3 | 4;
	onAdded: (server: ToolServerInfo) => void;
	onSignIn: (name: string, url: string) => void;
	announce: (text: string) => void;
}) {
	const t = useTranslations("toolServers");
	const ids = useId();
	const formRef = useRef<HTMLFormElement>(null);
	const [form, setForm] = useState<ToolServerForm>(EMPTY_TOOL_SERVER_FORM);
	const [shown, setShown] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ text: string; field: keyof ToolServerForm | null } | null>(null);
	const Heading = headingLevel === 4 ? "h4" : "h3";
	const errorId = `${ids}-error`;
	const set = (patch: Partial<ToolServerForm>) => setForm((prev) => ({ ...prev, ...patch }));

	function applyPreset(preset: ToolServerPreset) {
		setError(null);
		setForm({ ...EMPTY_TOOL_SERVER_FORM, label: preset.label, url: preset.url, authKind: preset.authKind });
		formRef.current?.querySelector<HTMLButtonElement>("button[type=submit]")?.focus();
	}

	function failAt(field: keyof ToolServerForm | null, text: string) {
		setError({ text, field });
		if (field) formRef.current?.querySelector<HTMLElement>(`[data-field="${field}"]`)?.focus();
	}

	async function submit(e: FormEvent) {
		e.preventDefault();
		if (full) {
			failAt(null, t("errors.full", { max }));
			return;
		}
		const built = toolServerAddBody(form);
		if ("problem" in built) {
			const p = built.problem;
			failAt(p.field, p.field === "url" ? t(`errors.url.${p.problem}`) : t(`errors.${p.field}`));
			return;
		}
		setBusy(true);
		setError(null);
		announce("");
		try {
			const res = await fetch(TOOL_SERVERS_PATH, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(built.body),
			});
			const body: unknown = await res.json().catch(() => null);
			const made = res.ok ? readAddAnswer(body) : null;
			if (!made) {
				// A refusal comes back as a sentence that says what to change: show it as it is.
				failAt(null, res.status === 401 ? t("errors.signedOut") : (toolServerErrorMessage(body) ?? t("errors.add")));
				return;
			}
			// Whatever was typed is on the account now, or was not needed: it does not stay in this page.
			setForm(EMPTY_TOOL_SERVER_FORM);
			setShown(false);
			onAdded(made.server);
			if (made.authorizeUrl) onSignIn(made.server.label, made.authorizeUrl);
			else announce(t("notice.added", { name: made.server.label }));
		} catch {
			failAt(null, t("errors.add"));
		} finally {
			setBusy(false);
		}
	}

	const invalid = (field: keyof ToolServerForm) => (error?.field === field ? { "aria-invalid": true as const, "aria-describedby": errorId } : {});
	const secretField = form.authKind === "bearer" ? "token" : form.authKind === "header" ? "headerValue" : null;
	const secretLabel = secretField === "token" ? t("add.token") : t("add.headerValue");

	return (
		<section aria-labelledby={`${ids}-title`} data-tool-server-add className="flex flex-col gap-3 border border-gray-a6 rounded-lg p-3 bg-gray-a2">
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<Heading id={`${ids}-title`} className="text-3 font-semibold text-gray-12">
					{t("add.heading")}
				</Heading>
				{max > 0 ? <p className="text-2 text-gray-11">{t("count", { count, max })}</p> : null}
			</div>

			{presets.length > 0 ? (
				<div role="group" aria-labelledby={`${ids}-presets`} className="flex flex-wrap items-center gap-2">
					<span id={`${ids}-presets`} className="text-2 text-gray-11">
						{t("add.presets")}
					</span>
					{presets.map((p) => (
						<button key={p.id} type="button" onClick={() => applyPreset(p)} disabled={busy} className={plainButton} data-tool-server-preset={p.id}>
							{p.label}
						</button>
					))}
				</div>
			) : null}

			<form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-2">
				<div className="flex flex-col gap-1">
					<label htmlFor={`${ids}-label`} className="text-2 text-gray-11">
						{t("add.label")}
					</label>
					<input
						id={`${ids}-label`}
						data-field="label"
						className={inputClass}
						type="text"
						value={form.label}
						onChange={(e) => set({ label: e.target.value })}
						maxLength={60}
						autoComplete="off"
						aria-describedby={`${ids}-label-help`}
						disabled={busy}
					/>
					<p id={`${ids}-label-help`} className="text-1 text-gray-11">
						{t("add.labelHelp")}
					</p>
				</div>

				<div className="flex flex-col gap-1">
					<label htmlFor={`${ids}-url`} className="text-2 text-gray-11">
						{t("add.url")}
					</label>
					<input
						id={`${ids}-url`}
						data-field="url"
						className={inputClass}
						type="url"
						inputMode="url"
						value={form.url}
						onChange={(e) => set({ url: e.target.value })}
						placeholder="https://"
						autoComplete="off"
						autoCapitalize="none"
						autoCorrect="off"
						spellCheck={false}
						required
						aria-required="true"
						aria-invalid={error?.field === "url" ? true : undefined}
						aria-describedby={error?.field === "url" ? `${errorId} ${ids}-url-help` : `${ids}-url-help`}
						disabled={busy}
					/>
					<p id={`${ids}-url-help`} className="text-1 text-gray-11">
						{t("add.urlHelp")}
					</p>
				</div>

				<div className="flex flex-col gap-1">
					<label htmlFor={`${ids}-kind`} className="text-2 text-gray-11">
						{t("add.authKind")}
					</label>
					<select
						id={`${ids}-kind`}
						data-field="authKind"
						className={inputClass}
						value={form.authKind}
						// The fields of the kind left behind are emptied, so nothing typed for it lingers.
						onChange={(e) => set({ authKind: e.target.value as ToolServerAuthKind, token: "", headerName: "", headerValue: "" })}
						aria-describedby={`${ids}-kind-help`}
						disabled={busy}
					>
						{TOOL_SERVER_AUTH_KINDS.map((kind) => (
							<option key={kind} value={kind}>
								{t(`authKinds.${kind}`)}
							</option>
						))}
					</select>
					<p id={`${ids}-kind-help`} className="text-1 text-gray-11">
						{t(`authHelp.${form.authKind}`)}
					</p>
				</div>

				{form.authKind === "header" ? (
					<div className="flex flex-col gap-1">
						<label htmlFor={`${ids}-header-name`} className="text-2 text-gray-11">
							{t("add.headerName")}
						</label>
						<input
							id={`${ids}-header-name`}
							data-field="headerName"
							className={inputClass}
							type="text"
							value={form.headerName}
							onChange={(e) => set({ headerName: e.target.value })}
							placeholder="X-API-Key"
							autoComplete="off"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							required
							aria-required="true"
							{...invalid("headerName")}
							disabled={busy}
						/>
					</div>
				) : null}

				{secretField ? (
					<div className="flex flex-col gap-1">
						<label htmlFor={`${ids}-secret`} className="text-2 text-gray-11">
							{secretLabel}
						</label>
						<div className="flex items-center gap-2">
							<input
								id={`${ids}-secret`}
								data-field={secretField}
								className={inputClass}
								type={shown ? "text" : "password"}
								value={form[secretField]}
								onChange={(e) => set({ [secretField]: e.target.value })}
								autoComplete="off"
								autoCapitalize="none"
								autoCorrect="off"
								spellCheck={false}
								required
								aria-required="true"
								{...invalid(secretField)}
								disabled={busy}
							/>
							<button
								type="button"
								onClick={() => setShown((v) => !v)}
								aria-label={t(shown ? "add.hide" : "add.show", { field: secretLabel })}
								aria-pressed={shown}
								title={t(shown ? "add.hide" : "add.show", { field: secretLabel })}
								className="shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-md border border-gray-a7 text-gray-12 hover:bg-gray-a3"
							>
								{shown ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
							</button>
						</div>
					</div>
				) : null}

				<div className="flex flex-wrap items-center gap-2">
					<button type="submit" disabled={busy} className={primaryButton}>
						{busy ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : null}
						{busy ? t("add.checking") : form.authKind === "oauth" ? t("add.submitOauth") : t("add.submit")}
					</button>
				</div>
			</form>

			{error ? (
				<p id={errorId} role="alert" className="text-2 text-red-11 break-words">
					{error.text}
				</p>
			) : null}
		</section>
	);
}

export default ToolServersPanel;
