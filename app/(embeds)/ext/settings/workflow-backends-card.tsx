"use client";

import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { useSiteTexts } from "@/lib/i18n/use-site-texts";
import { WORKFLOW_POOL_FIELDS as POOL_FIELDS } from "@/lib/keys/workflow-fields";

export interface BackendView {
	scope: "company" | "location";
	provider: string;
	/** A named key's id and name; null for the default connection. */
	keyId: string | null;
	keyName: string | null;
	accountName: string | null;
	hint: string;
	status: "ok" | "unchecked" | "needs_reconnect";
	message: string | null;
	details: Record<string, string>;
	updatedAt: string;
}

/** What came of a change. With neither, it is saved and the page shows it. */
export interface Sent {
	/** It was not saved: why, to show. */
	error?: string;
	/** It is saved, but the page still shows what was there before: it could not be read again. */
	unread?: boolean;
}

/** Who pays for this location's workflow runs, as policy.ts PayerView. */
export interface PayerView {
	effective: "agency" | "location";
	location: "agency" | "location" | null;
	company: "agency" | "location" | null;
}

const PROVIDERS = ["anthropic", "openai", "gemini", "huggingface", "clore", "salad", "site"] as const;
type Provider = (typeof PROVIDERS)[number];

const LABELS: Record<Provider, string> = {
	anthropic: "Claude (Anthropic)",
	openai: "OpenAI",
	gemini: "Gemini (Google)",
	huggingface: "Hugging Face",
	clore: "Clore.ai",
	salad: "SaladCloud",
	site: "Action Editor site",
};

const MACHINES: Provider[] = ["huggingface", "clore", "salad"];
/** Which providers take each kind of work, as backends.ts KIND_PROVIDERS; where no key writes, a machine does (writtenByMachine). */
const KINDS: Array<{ kind: "writing" | "voice" | "render" | "media"; providers: Provider[] }> = [
	{ kind: "writing", providers: ["anthropic", "openai", "gemini", ...MACHINES] },
	{ kind: "voice", providers: MACHINES },
	{ kind: "render", providers: MACHINES },
	{ kind: "media", providers: MACHINES },
];

export const box: React.CSSProperties = { border: "1px solid #e5e7eb", borderRadius: 8, padding: 12, marginTop: 12 };
export const muted: React.CSSProperties = { color: "#6b7280", fontSize: 13 };
export const link: React.CSSProperties = { color: "var(--accent-11)", textDecoration: "underline" };
export const row: React.CSSProperties = { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "4px 0", fontSize: 14 };
export const input: React.CSSProperties = { border: "1px solid #d1d5db", borderRadius: 6, padding: "6px 8px", fontSize: 14, minWidth: 0 };
export const button: React.CSSProperties = { border: "1px solid #155e75", background: "#155e75", color: "#fff", borderRadius: 6, padding: "6px 12px", fontSize: 14, cursor: "pointer" };
const linkButton: React.CSSProperties = { border: "1px solid #d1d5db", background: "#fff", color: "#374151", borderRadius: 6, padding: "4px 10px", fontSize: 13, cursor: "pointer" };

/**
 * "Where the work runs" on the HighLevel settings page: the backends the
 * agency or this location connected for workflow actions.
 */
export function WorkflowBackendsCard({
	backends,
	machinesMissing = [],
	hasAgency,
	payer,
	payable,
	canEditLocation,
	canEditCompany,
	send,
}: {
	backends: BackendView[];
	/** The settings this site's owner still has to make before any machine can work for it. */
	machinesMissing?: readonly string[];
	hasAgency: boolean;
	/** Null when the location has no rule to show (no agency) or it could not be read. */
	payer: PayerView | null;
	/** The kinds of work a step here may choose a paid run for; none when paid runs are off or not offered. */
	payable: readonly string[];
	canEditLocation: boolean;
	canEditCompany: boolean;
	/** PUTs the body to the settings route. */
	send: (body: Record<string, unknown>) => Promise<Sent>;
}) {
	const t = useSiteTexts(useTranslations("highLevelWorkflows"));
	const format = useFormatter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const label = (p: string) => (p in LABELS ? LABELS[p as Provider] : p);
	const scopeLabel = (s: "company" | "location") => (s === "company" ? t("agencyTotal") : t("locationTotal"));
	const canEdit = canEditLocation || (canEditCompany && hasAgency);
	/** The agency bills sub-accounts: its backends are never used for this location (backends.ts payerRows). */
	const agencyUnused = hasAgency && payer?.effective === "location";
	const usable = agencyUnused ? backends.filter((b) => b.scope === "location") : backends;
	/** A named key is used only by a step that chose it, never on Automatic. */
	const defaults = usable.filter((b) => !b.keyId);
	const site = usable.find((b) => b.provider === "site" && b.status !== "needs_reconnect");

	/**
	 * The backend a step left on Automatic uses for a provider: this location's own, else the
	 * agency's (when the agency pays). A step can also name one itself.
	 */
	const applying = (p: Provider) => defaults.find((b) => b.provider === p && b.scope === "location") ?? defaults.find((b) => b.provider === p);

	const run = async (body: Record<string, unknown>, done: string) => {
		setBusy(true);
		setError(null);
		setNotice(null);
		const { error: err, unread } = await send(body);
		setBusy(false);
		if (err) setError(err);
		else setNotice(unread ? t("savedReload") : done);
	};

	return (
		<div style={box}>
			<h3 style={{ fontSize: 14, margin: 0 }}>{t("backendsHeading")}</h3>
			<p style={muted}>{t("backendsIntro")}</p>
			{site ? (
				<p style={{ ...muted, color: "#155e75" }}>{t("siteForwards", { site: site.details.url ?? site.accountName ?? "" })}</p>
			) : (
				<div>
					{machinesMissing.length > 0 && <p style={{ ...muted, color: "#92400e" }}>{t("machinesMissing", { settings: format.list(machinesMissing) })}</p>}
					{KINDS.map(({ kind, providers }) => {
						const on = providers.map(applying).find((b) => b && b.status !== "needs_reconnect");
						const canPay = payable.includes(kind);
						const ownModels = kind === "writing" && on && MACHINES.includes(on.provider as Provider) ? ` · ${t("openModels")}` : "";
						return (
							<div key={kind} style={row}>
								<span>{t(`kind_${kind}`)}</span>
								<span style={on ? undefined : canPay ? muted : { ...muted, color: "#92400e" }}>
									{on ? `${label(on.provider)} · ${scopeLabel(on.scope)}${ownModels}` : canPay ? t("noBackendPaid") : t("noBackend")}
								</span>
							</div>
						);
					})}
					<p style={muted}>{t("autoNote")}</p>
					<p style={muted}>{t("writingNeeds")}</p>
					<p style={muted}>{t("noWorkActions")}</p>
					<p style={muted}>{t("machineWork")}</p>
				</div>
			)}

			{backends.length > 0 && (
				<div style={{ marginTop: 8 }}>
					{backends.map((b) => {
						const mayRemove = b.scope === "company" ? canEditCompany : canEditLocation;
						const unused = agencyUnused && b.scope === "company";
						return (
							<div key={`${b.scope}:${b.provider}:${b.keyId ?? ""}`} style={row}>
								<span style={unused ? { color: "#6b7280" } : undefined}>
									{b.keyName ? `${b.keyName} · ` : ""}
									{label(b.provider)} · {scopeLabel(b.scope)}
									{b.accountName ? ` · ${b.accountName}` : ""}
									{b.hint ? ` · ${b.hint}` : ""}
									{b.details.space ? (
										<>
											{" · "}
											<a style={link} href={`https://huggingface.co/spaces/${b.details.space}`} target="_blank" rel="noreferrer">
												{t("spaceLink")}
											</a>
										</>
									) : null}
									{b.status !== "ok" && (
										<span style={{ ...muted, color: b.status === "needs_reconnect" ? "#b91c1c" : "#92400e" }}>
											{" "}
											· {b.status === "needs_reconnect" ? t("needsReconnect") : t("unchecked")}
										</span>
									)}
									{unused && <span style={muted}> · {t("payerAgencyRowUnused")}</span>}
								</span>
								{(b.provider === "clore" || b.provider === "salad") && (
									<PoolLine view={b} mayEdit={mayRemove} busy={busy} onSave={(v) => void run({ scope: b.scope, pool: { provider: b.provider, values: v } }, t("poolSaved"))} />
								)}
								{mayRemove && (
									<button
										type="button"
										style={linkButton}
										disabled={busy}
										onClick={() => void run({ scope: b.scope, backend: { provider: b.provider, values: null, keyId: b.keyId } }, t("removed"))}
									>
										{t("remove")}
									</button>
								)}
							</div>
						);
					})}
				</div>
			)}

			{/* Keys are added, shared and removed in one place: Settings → Keys. */}
			<p style={muted}>
				{canEdit ? t("keysMoved") : t("backendsAdminOnly")}{" "}
				<a style={link} href="#keys">
					{t("keysLink")}
				</a>
			</p>
			{notice && (
				<p style={{ ...muted, color: "#166534" }} role="status">
					{notice}
				</p>
			)}
			{error && (
				<p style={{ ...muted, color: "#b91c1c" }} role="alert">
					{error}
				</p>
			)}
		</div>
	);
}

/**
 * "Who pays for workflow runs": what applies to this location, and for an agency admin the
 * agency's default and this location's own rule. Each change is saved as it is made.
 */
export function WorkflowPayerCard({
	payer,
	paidOffered,
	canEditCompany,
	send,
}: {
	payer: PayerView;
	/** This site offers paid runs: this choice is not about them. */
	paidOffered: boolean;
	canEditCompany: boolean;
	/** PUTs the body to the settings route. */
	send: (body: Record<string, unknown>) => Promise<Sent>;
}) {
	const t = useTranslations("highLevelWorkflows");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const save = async (scope: "company" | "location", value: string) => {
		setBusy(true);
		setError(null);
		setNotice(null);
		const { error: err, unread } = await send({ scope, payer: value === "agency" || value === "location" ? value : null });
		setBusy(false);
		if (err) setError(err);
		else setNotice(t(unread ? "savedReload" : "saved"));
	};

	return (
		<div style={box}>
			<h3 style={{ fontSize: 14, margin: 0 }}>{t("payerHeading")}</h3>
			<p style={muted}>{payer.effective === "location" ? t("payerLocationNow") : t("payerAgencyNow")}</p>
			{paidOffered && <p style={muted}>{t("paidPayerNote")}</p>}
			{canEditCompany ? (
				<div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8, alignItems: "flex-end" }}>
					<label style={{ display: "grid", gap: 4, fontSize: 13 }}>
						{t("payerAllLabel")}
						<select style={input} value={payer.company ?? "agency"} disabled={busy} onChange={(e) => void save("company", e.target.value)}>
							<option value="agency">{t("payerOptAgency")}</option>
							<option value="location">{t("payerOptEach")}</option>
						</select>
					</label>
					<label style={{ display: "grid", gap: 4, fontSize: 13 }}>
						{t("locationTotal")}
						<select style={input} value={payer.location ?? ""} disabled={busy} onChange={(e) => void save("location", e.target.value)}>
							<option value="">{t("payerOptFollow")}</option>
							<option value="agency">{t("payerOptAgency")}</option>
							<option value="location">{t("payerOptLocation")}</option>
						</select>
					</label>
				</div>
			) : (
				<p style={muted}>{t("payerAdminOnly")}</p>
			)}
			{busy && (
				<p style={muted} role="status">
					{t("saving")}
				</p>
			)}
			{notice && (
				<p style={{ ...muted, color: "#166534" }} role="status">
					{notice}
				</p>
			)}
			{error && (
				<p style={{ ...muted, color: "#b91c1c" }} role="alert">
					{error}
				</p>
			)}
		</div>
	);
}

/** A Clore or SaladCloud pool: its sizes, this month's spend, what upkeep last said, and a way to resize it. */
function PoolLine({
	view,
	mayEdit,
	busy,
	onSave,
}: {
	view: BackendView;
	mayEdit: boolean;
	busy: boolean;
	onSave: (values: Record<string, string>) => void;
}) {
	const t = useTranslations("highLevelWorkflows");
	const d = view.details;
	const [open, setOpen] = useState(false);
	const [v, setV] = useState<Record<string, string>>({
		keep: d.keep ?? "1",
		max: d.max ?? "2",
		mediaKeep: d.mediaKeep ?? "0",
		mediaMax: d.mediaMax ?? "1",
		cap: d.cap ?? "",
	});
	return (
		<span style={{ display: "grid", gap: 4, fontSize: 13 }}>
			<span style={muted}>
				{t("poolState", { keep: d.keep ?? "1", max: d.max ?? "2", spend: d.spendUsd ?? "0" })}
				{d.cap ? ` · ${t("poolCap", { cap: d.cap })}` : ""}
				{d.gpu ? ` · ${d.gpu}` : ""}
			</span>
			<span style={muted}>
				{d.mediaMax === "0" ? t("poolMediaOff") : t("poolMediaState", { keep: d.mediaKeep ?? "0", max: d.mediaMax ?? "1" })}
				{d.mediaGpu ? ` · ${d.mediaGpu}` : ""}
			</span>
			{[d.note, d.otherAccountNote, d.rentError, d.cancelError, d.mediaNote, d.mediaRentError, d.mediaCancelError]
				.filter((x): x is string => Boolean(x))
				.map((x) => (
					<span key={x} style={{ ...muted, color: "#92400e" }}>
						{x}
					</span>
				))}
			{mayEdit && !open && !d.closing && (
				<button type="button" style={linkButton} onClick={() => setOpen(true)}>
					{t("poolChange")}
				</button>
			)}
			{mayEdit && open && (
				<form
					style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "flex-end" }}
					onSubmit={(e) => {
						e.preventDefault();
						onSave(v);
						setOpen(false);
					}}
				>
					{POOL_FIELDS.map((f) => (
						<label key={f.name} style={{ display: "grid", gap: 2, fontSize: 12 }}>
							{t(f.label)}
							<input
								style={{ ...input, width: 90 }}
								type="number"
								min={0}
								step={f.name === "cap" ? "0.01" : 1}
								value={v[f.name] ?? ""}
								onChange={(e) => setV((x) => ({ ...x, [f.name]: e.target.value }))}
							/>
						</label>
					))}
					<button type="submit" style={button} disabled={busy}>
						{t("poolSave")}
					</button>
					<span style={{ ...muted, flexBasis: "100%" }}>{t("poolOneAccount")}</span>
				</form>
			)}
		</span>
	);
}
