"use client";

import { KEYS_CHANGED_EVENT } from "@/lib/keys/inventory";
import { KEY_NAME_MAX } from "@/lib/keys/key-names";
import { KeyShareControl } from "./settings/KeySharing";
import { AlertTriangle, CheckCircle2, ExternalLink, Eye, EyeOff, FolderOpen, Loader2, Sparkles } from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useLocale, useTranslations } from "use-intl";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import type { ProviderBrowseKind, ProviderCredentialField } from "@/integrations/define";
import { getEditorHost } from "@/packages/editor-host";
import type { ProviderConnectionInfo } from "@/lib/credentials/provider-credentials";
import {
	type AiAccountProvider,
	apiErrorMessage,
	capabilityMessageKey,
	formatBalance,
	keyHintText,
	messageKeySegment,
	PROVIDER_CREDENTIALS_PATH,
	readConnectionAnswer,
	readProviderList,
	safeExternalUrl,
	secretsFromForm,
} from "./ai-accounts";
import { GuestSignupCard, useGuestSession } from "./GuestSignupCard";
import { openExternalUrl } from "./open-external-url";

/**
 * Settings → AI accounts: where a signed-in person
 * types their own HeyGen or Higgsfield key. It names no vendor itself. The server lists the
 * providers this install has, and each card is drawn from that provider's manifest descriptor:
 * what to type, where the key is found, and what the account can then do.
 *
 * Fetch only. The key goes to the server once, in the PUT, and is dropped from this page's
 * state as soon as the answer arrives; what comes back is a hint of its last characters.
 *
 * Browsing and generating are another surface. A host that has one passes `onBrowse`, and a
 * connected card then offers "Browse account".
 */
export interface AiAccountsPanelProps {
	/** Open the account browser for a provider. The button is drawn only when this is given. */
	onBrowse?: (providerId: string) => void;
	/** The host already says what this is (a page section with its own heading and hint). */
	hideIntro?: boolean;
	/** The level of each card's heading: 3 under a dialog title, 4 under a page's section heading. */
	headingLevel?: 3 | 4;
	className?: string;
}

type Translate = ReturnType<typeof useTranslations<"aiAccounts">>;

const primaryButton = "inline-flex items-center gap-1.5 text-2 font-semibold px-3 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const plainButton = "inline-flex items-center gap-1.5 text-2 px-3 py-1.5 rounded-md border border-gray-a7 text-gray-12 hover:bg-gray-a3 disabled:opacity-50";
const linkButton = "inline-flex items-center gap-1 text-2 text-gray-12 underline bg-transparent border-0 p-0 py-1 cursor-pointer text-left";
const inputClass = "text-2 px-2 py-1.5 rounded-md border border-gray-a7 bg-gray-1 text-gray-12 w-full min-w-0";

/** The first of `keys` this language has, or the manifest's English. A provider added later needs no locale change. */
function translated(t: Translate, keys: Array<string | null>, fallback: string): string {
	for (const key of keys) {
		if (key && t.has(key as never)) return t(key as never);
	}
	return fallback;
}

export function fieldLabel(t: Translate, providerId: string, field: ProviderCredentialField): string {
	const provider = messageKeySegment(providerId);
	const key = messageKeySegment(field.key);
	return translated(t, [provider && key ? `providers.${provider}.fields.${key}` : null, key ? `fieldLabels.${key}` : null], field.label || field.key);
}

function browseLabel(t: Translate, providerId: string, kind: ProviderBrowseKind): string {
	const provider = messageKeySegment(providerId);
	const key = messageKeySegment(kind.kind);
	return translated(t, [provider && key ? `providers.${provider}.browse.${key}` : null, key ? `browseKinds.${key}` : null], kind.label || kind.kind);
}

export function AiAccountsPanel({ onBrowse, hideIntro = false, headingLevel = 3, className = "" }: AiAccountsPanelProps) {
	// A guest has no account to keep a key on: the sign-up card stands in for the list.
	const guest = useGuestSession();
	const t = useTranslations("aiAccounts");
	const [providers, setProviders] = useState<AiAccountProvider[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	// What just happened, said once to a screen reader and shown above the cards.
	const [notice, setNotice] = useState("");

	const load = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			const res = await fetch(PROVIDER_CREDENTIALS_PATH, { credentials: "include", cache: "no-store" });
			const body: unknown = await res.json().catch(() => null);
			if (res.status === 401) throw new Error(t("errors.signedOut"));
			if (!res.ok) throw new Error(apiErrorMessage(body) ?? t("errors.load"));
			setProviders(readProviderList(body));
		} catch (err) {
			// A network failure's own message ("Failed to fetch") tells the person nothing: say ours.
			setLoadError(err instanceof Error && !(err instanceof TypeError) && err.message ? err.message : t("errors.load"));
		} finally {
			setLoading(false);
		}
	}, [t]);

	useEffect(() => {
		if (guest || !getEditorHost().libraries.account) return;
		void load();
		// A key changed on Settings → Keys (a shared one taken up or put down): read again whose answers.
		const onKeys = (e: Event) => {
			if ((e as CustomEvent<{ from?: string } | null>).detail?.from !== "ai-accounts") void load();
		};
		window.addEventListener(KEYS_CHANGED_EVENT, onKeys);
		return () => window.removeEventListener(KEYS_CHANGED_EVENT, onKeys);
	}, [guest, load]);

	const setConnection = useCallback((providerId: string, connection: ProviderConnectionInfo | null) => {
		setProviders((prev) => (prev ? prev.map((p) => (p.id === providerId ? { ...p, connection } : p)) : prev));
		window.dispatchEvent(new CustomEvent(KEYS_CHANGED_EVENT, { detail: { from: "ai-accounts" } }));
	}, []);

	if (guest) {
		return (
			<div data-ai-accounts="guest" className={className}>
				<GuestSignupCard
					panel="ai-accounts"
					icon={Sparkles}
					name={t("guest.name")}
					title={t("guest.title")}
					body={t("guest.body")}
					need={t("guest.need")}
				/>
			</div>
		);
	}

	return (
		<div data-ai-accounts="panel" className={`flex flex-col gap-3 ${className}`}>
			{hideIntro ? null : <p className="text-2 text-gray-11">{t("intro")}</p>}

			{/* Always on the page, so a change is announced when its text arrives. */}
			<p role="status" className={notice ? "text-2 font-semibold text-gray-12" : "sr-only"}>
				{notice}
			</p>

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

			{providers === null && !loadError ? (
				<p className="inline-flex items-center gap-2 text-2 text-gray-11">
					<Loader2 size={14} aria-hidden="true" className="animate-spin" />
					{t("loading")}
				</p>
			) : null}

			{providers !== null && providers.length === 0 ? <p className="text-2 text-gray-11">{t("empty")}</p> : null}

			{(providers ?? []).map((p) => (
				<ProviderCard key={p.id} provider={p} headingLevel={headingLevel} onBrowse={onBrowse} onConnection={setConnection} announce={setNotice} />
			))}
		</div>
	);
}

function ProviderCard({
	provider,
	headingLevel,
	onBrowse,
	onConnection,
	announce,
}: {
	provider: AiAccountProvider;
	headingLevel: 3 | 4;
	onBrowse?: (providerId: string) => void;
	onConnection: (providerId: string, connection: ProviderConnectionInfo | null) => void;
	announce: (text: string) => void;
}) {
	const t = useTranslations("aiAccounts");
	const tShare = useTranslations("keys.sharing");
	const tKeys = useTranslations("keys");
	const locale = useLocale();
	const ids = useId();
	const headingRef = useRef<HTMLHeadingElement>(null);
	const formRef = useRef<HTMLFormElement>(null);
	const { descriptor, connection, label } = provider;
	const fields = descriptor.credentialFields;

	const [values, setValues] = useState<Record<string, string>>({});
	const [shown, setShown] = useState<Record<string, boolean>>({});
	const [replacing, setReplacing] = useState(false);
	// The open form adds a key beside the one in use, which is kept, instead of replacing it.
	const [adding, setAdding] = useState(false);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState<"connect" | "remove" | null>(null);
	const [error, setError] = useState<string | null>(null);
	// After the form or the details leave the page, the card's heading takes focus so it is not lost.
	const [focusHeading, setFocusHeading] = useState(0);

	useEffect(() => {
		if (focusHeading > 0) headingRef.current?.focus();
	}, [focusHeading]);

	useEffect(() => {
		if (replacing) formRef.current?.querySelector("input")?.focus();
	}, [replacing]);

	const formOpen = !connection || replacing;
	// Another person's key, shared with this account and in use: theirs to replace or remove.
	const sharedBy = connection?.sharedBy;
	const needsReconnect = connection?.status === "needs_reconnect";
	const keysUrl = safeExternalUrl(descriptor.keysUrl);
	const docsUrl = safeExternalUrl(descriptor.docsUrl);
	const signupUrl = safeExternalUrl(descriptor.signupUrl);
	const errorId = `${ids}-error`;
	const notesId = `${ids}-notes`;
	const Heading = headingLevel === 4 ? "h4" : "h3";

	async function connect(e: FormEvent) {
		e.preventDefault();
		const { secrets, missing } = secretsFromForm(fields, values);
		if (missing.length > 0) {
			const first = fields.find((f) => f.key === missing[0]);
			setError(t("errors.missing", { field: first ? fieldLabel(t, provider.id, first) : missing[0] }));
			return;
		}
		setBusy("connect");
		setError(null);
		announce("");
		try {
			const res = await fetch(PROVIDER_CREDENTIALS_PATH, {
				method: "PUT",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				// Over the key shown here, or beside whatever the account keeps already.
				body: JSON.stringify({ provider: provider.id, secrets, ...(connection && sharedBy === undefined && !adding ? { connection: connection.connection } : { name: name.trim() }) }),
			});
			const body: unknown = await res.json().catch(() => null);
			const made = res.ok ? readConnectionAnswer(body, provider.id) : null;
			if (!made) {
				// A refused key comes back as the vendor's own sentence: show it as it is.
				setError(res.status === 401 ? t("errors.signedOut") : (apiErrorMessage(body) ?? t("errors.connect", { provider: label })));
				return;
			}
			// The key is on the account now: it does not stay in this page.
			setValues({});
			setShown({});
			setReplacing(false);
			setAdding(false);
			setName("");
			onConnection(provider.id, made);
			announce(t(connection && !adding ? "notice.replaced" : "notice.connected", { provider: label }));
			setFocusHeading((n) => n + 1);
		} catch {
			setError(t("errors.connect", { provider: label }));
		} finally {
			setBusy(null);
		}
	}

	async function remove() {
		if (!(await askConfirm(t("removeConfirm", { provider: label }), "remove"))) return;
		setBusy("remove");
		setError(null);
		announce("");
		try {
			const res = await fetch(`${PROVIDER_CREDENTIALS_PATH}?provider=${encodeURIComponent(provider.id)}&connection=${encodeURIComponent(connection?.connection ?? "")}`, { method: "DELETE", credentials: "include" });
			if (!res.ok) {
				const body: unknown = await res.json().catch(() => null);
				setError(res.status === 401 ? t("errors.signedOut") : (apiErrorMessage(body) ?? t("errors.remove", { provider: label })));
				return;
			}
			setValues({});
			setShown({});
			setReplacing(false);
			onConnection(provider.id, null);
			announce(t("notice.removed", { provider: label }));
			setFocusHeading((n) => n + 1);
		} catch {
			setError(t("errors.remove", { provider: label }));
		} finally {
			setBusy(null);
		}
	}

	const balance = formatBalance(connection?.account?.balance, locale);
	// What the vendor says was spent lately, for one that reports spend and no balance.
	const spent = connection?.account?.spent;
	const spentAmount = formatBalance(spent, locale);
	const spentText = spent && spentAmount ? t("details.spentValue", { amount: [spentAmount.number, spentAmount.unit].filter(Boolean).join(" "), days: spent.days, provider: label }) : null;
	const balanceUnit = balance?.unit ? messageKeySegment(balance.unit) : null;
	const balanceText = balance
		? balanceUnit && t.has(`units.${balanceUnit}` as never)
			? t(`units.${balanceUnit}` as never, { amount: balance.number } as never)
			: [balance.number, balance.unit].filter(Boolean).join(" ")
		: null;
	const checked = connection?.lastVerifiedAt ? new Date(connection.lastVerifiedAt) : null;
	const checkedText = checked && !Number.isNaN(checked.getTime()) ? checked.toLocaleDateString(locale) : null;
	const hint = connection ? keyHintText(connection.hint) : "";
	const canBrowse = Boolean(onBrowse) && connection?.status === "ok" && descriptor.capabilities.includes("account.browse");

	return (
		<section
			aria-labelledby={`${ids}-title`}
			data-ai-account={provider.id}
			data-ai-account-status={connection ? connection.status : "none"}
			className="flex flex-col gap-3 border border-gray-a6 rounded-lg p-3 bg-gray-a2"
		>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<Heading id={`${ids}-title`} ref={headingRef} tabIndex={-1} className="text-3 font-semibold text-gray-12 outline-none">
					{label}
				</Heading>
				<p className={`inline-flex items-center gap-1 text-2 ${needsReconnect ? "text-red-11 font-semibold" : connection ? "text-gray-12 font-semibold" : "text-gray-11"}`}>
					{needsReconnect ? (
						<AlertTriangle size={14} aria-hidden="true" />
					) : connection ? (
						<CheckCircle2 size={14} aria-hidden="true" />
					) : null}
					{t(needsReconnect ? "status.needsReconnect" : connection ? "status.connected" : "status.notConnected")}
				</p>
			</div>
			{provider.summary ? <p className="text-2 text-gray-11">{provider.summary}</p> : null}

			{descriptor.capabilities.length > 0 || descriptor.browse.length > 0 ? (
				<div className="flex flex-col gap-1">
					<p id={`${ids}-can`} className="text-2 font-semibold text-gray-12">
						{t("canHeading")}
					</p>
					<ul aria-labelledby={`${ids}-can`} className="list-disc pl-5 text-2 text-gray-11 flex flex-col gap-0.5">
						{descriptor.capabilities.map((c) => {
							const key = capabilityMessageKey(c);
							return <li key={c}>{translated(t, [key ? `capabilities.${key}` : null], c)}</li>;
						})}
						{descriptor.browse.length > 0 ? (
							<li>
								{t("browseHeading")}
								<ul className="list-disc pl-5 flex flex-col gap-0.5 mt-0.5">
									{descriptor.browse.map((b) => (
										<li key={b.kind}>
											{browseLabel(t, provider.id, b)}
											{b.importable ? ` · ${t("importable")}` : ""}
										</li>
									))}
								</ul>
							</li>
						) : null}
					</ul>
				</div>
			) : null}

			{connection ? (
				<>
					{needsReconnect ? (
						<div className="flex flex-col gap-1 border border-red-6 rounded-md px-3 py-2 text-2 text-red-11">
							<p className="font-semibold">{t("reconnect.title", { provider: label })}</p>
							{connection.lastError ? <p className="break-words">{t("reconnect.said", { provider: label, error: connection.lastError })}</p> : null}
							<p>{t("reconnect.body")}</p>
						</div>
					) : null}
					{sharedBy !== undefined ? (
						<p className="text-2 text-gray-11" data-ai-account-shared>
							{tShare("by", { name: sharedBy })}. {tShare("stopWhere")}
						</p>
					) : null}
					<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-2">
						{connection.name && sharedBy === undefined ? (
							<>
								<dt className="text-gray-11">{tKeys("mine.name")}</dt>
								<dd className="text-gray-12 break-words">{connection.name}</dd>
							</>
						) : null}
						{hint ? (
							<>
								<dt className="text-gray-11">{t("details.key")}</dt>
								<dd className="text-gray-12 font-mono break-all">{hint}</dd>
							</>
						) : null}
						{connection.account?.label ? (
							<>
								<dt className="text-gray-11">{t("details.account")}</dt>
								<dd className="text-gray-12 break-words">{connection.account.label}</dd>
							</>
						) : null}
						{balanceText ? (
							<>
								<dt className="text-gray-11">{t("details.balance")}</dt>
								<dd className="text-gray-12">{balanceText}</dd>
							</>
						) : null}
						{spentText ? (
							<>
								<dt className="text-gray-11">{t("details.spent")}</dt>
								<dd className="text-gray-12">{spentText}</dd>
							</>
						) : null}
						{checkedText ? (
							<>
								<dt className="text-gray-11">{t("details.checked")}</dt>
								<dd className="text-gray-12">{checkedText}</dd>
							</>
						) : null}
					</dl>
					{replacing ? null : (
						<div className="flex flex-wrap items-center gap-2">
							{canBrowse ? (
								<button type="button" onClick={() => onBrowse?.(provider.id)} disabled={busy !== null} className={primaryButton}>
									<FolderOpen size={14} aria-hidden="true" />
									{t("browseAccount")}
								</button>
							) : null}
							<button
								type="button"
								onClick={() => {
									setError(null);
									setAdding(false);
									setReplacing(true);
								}}
								disabled={busy !== null}
								className={needsReconnect ? primaryButton : plainButton}
							>
								{sharedBy !== undefined ? tShare("ownKey") : t("replaceKey")}
							</button>
							{sharedBy === undefined ? (
								<button
									type="button"
									onClick={() => {
										setError(null);
										setAdding(true);
										setReplacing(true);
									}}
									disabled={busy !== null}
									className={plainButton}
									data-ai-account-add
								>
									{tKeys("mine.addAnother")}
								</button>
							) : null}
							{sharedBy === undefined ? (
								<button type="button" onClick={() => void remove()} disabled={busy !== null} className={plainButton}>
									{busy === "remove" ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : null}
									{t("removeKey")}
								</button>
							) : null}
						</div>
					)}
					{sharedBy === undefined && !replacing ? <KeyShareControl provider={provider.id} connection={connection.connection} keyName={connection.name} name={label} library={descriptor.capabilities.includes("account.browse")} /> : null}
				</>
			) : null}

			{formOpen ? (
				<form ref={formRef} onSubmit={connect} noValidate aria-describedby={notesId} className="flex flex-col gap-2">
					{adding ? (
						<div className="flex flex-col gap-1">
							<label htmlFor={`${ids}-name`} className="text-2 text-gray-11">
								{tKeys("named.field")}
							</label>
							<input
								id={`${ids}-name`}
								className={inputClass}
								type="text"
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder={tKeys("named.placeholder")}
								maxLength={KEY_NAME_MAX}
								autoComplete="off"
								disabled={busy !== null}
							/>
							<p className="text-1 text-gray-11">{tKeys("mine.addNote")}</p>
						</div>
					) : null}
					{fields.map((field) => {
						const name = fieldLabel(t, provider.id, field);
						const inputId = `${ids}-field-${field.key}`;
						const visible = !field.secret || Boolean(shown[field.key]);
						return (
							<div key={field.key} className="flex flex-col gap-1">
								<label htmlFor={inputId} className="text-2 text-gray-11">
									{name}
								</label>
								<div className="flex items-center gap-2">
									<input
										id={inputId}
										name={`${provider.id}-${field.key}`}
										className={inputClass}
										type={visible ? "text" : "password"}
										value={values[field.key] ?? ""}
										onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
										placeholder={field.placeholder}
										autoComplete="off"
										autoCapitalize="none"
										autoCorrect="off"
										spellCheck={false}
										required
										aria-required="true"
										aria-invalid={error ? true : undefined}
										aria-describedby={error ? errorId : undefined}
										disabled={busy !== null}
									/>
									{field.secret ? (
										<button
											type="button"
											onClick={() => setShown((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}
											aria-label={t(visible ? "hideField" : "showField", { field: name })}
											aria-pressed={visible}
											title={t(visible ? "hideField" : "showField", { field: name })}
											className="shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-md border border-gray-a7 text-gray-12 hover:bg-gray-a3"
										>
											{visible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
										</button>
									) : null}
								</div>
							</div>
						);
					})}
					{keysUrl || docsUrl || signupUrl ? (
						<div className="flex flex-wrap gap-x-4 gap-y-1">
							{signupUrl && !connection ? (
								<button type="button" onClick={() => openExternalUrl(signupUrl)} className={linkButton} data-ai-account-signup>
									<ExternalLink size={12} aria-hidden="true" className="shrink-0" />
									{t("newHere", { provider: label })}
								</button>
							) : null}
							{keysUrl ? (
								<button type="button" onClick={() => openExternalUrl(keysUrl)} className={linkButton}>
									<ExternalLink size={12} aria-hidden="true" className="shrink-0" />
									{t("findKey", { provider: label })}
								</button>
							) : null}
							{docsUrl ? (
								<button type="button" onClick={() => openExternalUrl(docsUrl)} className={linkButton}>
									<ExternalLink size={12} aria-hidden="true" className="shrink-0" />
									{t("docs", { provider: label })}
								</button>
							) : null}
						</div>
					) : null}
					{signupUrl && !connection && descriptor.referral ? <p className="text-1 text-text-secondary">{t("referralNote")}</p> : null}
					<div className="flex flex-wrap items-center gap-2">
						<button type="submit" disabled={busy !== null || fields.length === 0} className={primaryButton}>
							{busy === "connect" ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : null}
							{busy === "connect" ? t("checking") : connection ? t("saveNewKey") : t("connect", { provider: label })}
						</button>
						{connection ? (
							<button
								type="button"
								onClick={() => {
									setValues({});
									setShown({});
									setError(null);
									setAdding(false);
									setName("");
									setReplacing(false);
									setFocusHeading((n) => n + 1);
								}}
								disabled={busy !== null}
								className={plainButton}
							>
								{t("cancel")}
							</button>
						) : null}
					</div>
				</form>
			) : null}

			{error ? (
				<p id={errorId} role="alert" className="text-2 text-red-11 break-words">
					{error}
				</p>
			) : null}

			<ul id={notesId} className="list-disc pl-5 text-1 text-gray-11 flex flex-col gap-0.5">
				<li>{t("notes.encrypted")}</li>
				<li>{t("notes.yourWork")}</li>
				<li>{t("notes.billing", { provider: label })}</li>
				{descriptor.outputPolicy?.trainingExcluded ? <li>{t("notes.noTraining", { provider: label })}</li> : null}
			</ul>
		</section>
	);
}

export default AiAccountsPanel;
