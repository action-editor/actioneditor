"use client";

import { useState } from "react";
import { useTranslations } from "use-intl";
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

/** Which providers take each kind of work, as backends.ts KIND_PROVIDERS. */
const KINDS: Array<{ kind: "writing" | "voice" | "render" | "media"; providers: Provider[] }> = [
	{ kind: "writing", providers: ["anthropic", "openai", "gemini"] },
	{ kind: "voice", providers: ["huggingface", "clore", "salad"] },
	{ kind: "render", providers: ["huggingface", "clore", "salad"] },
	{ kind: "media", providers: ["huggingface", "clore", "salad"] },
];

const box: React.CSSProperties = { border: "1px solid #e5e7eb", borderRadius: 8, padding: 12, marginTop: 12 };
const muted: React.CSSProperties = { color: "#6b7280", fontSize: 13 };
const row: React.CSSProperties = { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "4px 0", fontSize: 14 };
const input: React.CSSProperties = { border: "1px solid #d1d5db", borderRadius: 6, padding: "6px 8px", fontSize: 14, minWidth: 0 };
const button: React.CSSProperties = { border: "1px solid #155e75", background: "#155e75", color: "#fff", borderRadius: 6, padding: "6px 12px", fontSize: 14, cursor: "pointer" };
const linkButton: React.CSSProperties = { border: "1px solid #d1d5db", background: "#fff", color: "#374151", borderRadius: 6, padding: "4px 10px", fontSize: 13, cursor: "pointer" };

/**
 * "Where the work runs" on the HighLevel settings page: the backends the
 * agency or this location connected for workflow actions.
 */
export function WorkflowBackendsCard({
	backends,
	hasAgency,
	payer,
	canEditLocation,
	canEditCompany,
	send,
}: {
	backends: BackendView[];
	hasAgency: boolean;
	/** Null when the location has no rule to show (no agency) or it could not be read. */
	payer: PayerView | null;
	canEditLocation: boolean;
	canEditCompany: boolean;
	/** PUTs the body to the settings route; resolves to an error message or null. */
	send: (body: Record<string, unknown>) => Promise<string | null>;
}) {
	const t = useTranslations("highLevelWorkflows");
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
		const err = await send(body);
		setBusy(false);
		if (err) setError(err);
		else setNotice(done);
	};

	return (
		<div style={box}>
			<h3 style={{ fontSize: 14, margin: 0 }}>{t("backendsHeading")}</h3>
			<p style={muted}>{t("backendsIntro")}</p>
			{site ? (
				<p style={{ ...muted, color: "#155e75" }}>{t("siteForwards", { site: site.details.url ?? site.accountName ?? "" })}</p>
			) : (
				<div>
					{KINDS.map(({ kind, providers }) => {
						const on = providers.map(applying).find((b) => b && b.status !== "needs_reconnect");
						return (
							<div key={kind} style={row}>
								<span>{t(`kind_${kind}`)}</span>
								<span style={on ? undefined : { ...muted, color: "#92400e" }}>
									{on ? `${label(on.provider)} · ${scopeLabel(on.scope)}` : t("noBackend")}
								</span>
							</div>
						);
					})}
					<p style={muted}>{t("autoNote")}</p>
					<p style={muted}>{t("writingNeeds")}</p>
					<p style={muted}>{t("noWorkActions")}</p>
					<p style={muted}>{t("comingSoon")}</p>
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
											<a href={`https://huggingface.co/spaces/${b.details.space}`} target="_blank" rel="noreferrer">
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
				<a href="#keys">{t("keysLink")}</a>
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
	canEditCompany,
	send,
}: {
	payer: PayerView;
	canEditCompany: boolean;
	/** PUTs the body to the settings route; resolves to an error message or null. */
	send: (body: Record<string, unknown>) => Promise<string | null>;
}) {
	const t = useTranslations("highLevelWorkflows");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const save = async (scope: "company" | "location", value: string) => {
		setBusy(true);
		setError(null);
		setNotice(null);
		const err = await send({ scope, payer: value === "agency" || value === "location" ? value : null });
		setBusy(false);
		if (err) setError(err);
		else setNotice(t("saved"));
	};

	return (
		<div style={box}>
			<h3 style={{ fontSize: 14, margin: 0 }}>{t("payerHeading")}</h3>
			<p style={muted}>{payer.effective === "location" ? t("payerLocationNow") : t("payerAgencyNow")}</p>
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
			{[d.note, d.rentError, d.cancelError, d.mediaNote, d.mediaRentError, d.mediaCancelError]
				.filter((x): x is string => Boolean(x))
				.map((x) => (
					<span key={x} style={{ ...muted, color: "#92400e" }}>
						{x}
					</span>
				))}
			{mayEdit && !open && (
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
				</form>
			)}
		</span>
	);
}
