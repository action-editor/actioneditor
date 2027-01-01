"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { useSiteTexts } from "@/lib/i18n/use-site-texts";
import { KEYS_CHANGED_EVENT } from "@/lib/keys/inventory";
import { type BackendView, type PayerView, type Sent, WorkflowBackendsCard, WorkflowPayerCard } from "./workflow-backends-card";
import { type PaidView, useUsd, WorkflowPaidCard } from "./workflow-paid-card";

interface LimitView {
	scope: "location" | "company";
	userId: string | null;
	userEmail: string | null;
	monthlyRuns: number | null;
}

interface SettingsView {
	configured: boolean;
	pauses: boolean;
	triggers: Array<{ key: string; name: string; workflows: number }>;
	actions: Array<{ key: string; name: string; runsThisMonth: number }>;
	runsThisMonth: number;
	limits: LimitView[];
	canEditLocation: boolean;
	canEditCompany: boolean;
	recentRuns: Array<{ id: string; kind: string; key: string; status: string; error: string | null; createdAt: string; paid?: boolean }>;
	backends: BackendView[];
	/** What this site's owner still has to set before a machine can work for it. */
	machinesMissing?: string[];
	hasAgency: boolean;
	/** Who pays for this location's runs; null when it could not be read. */
	payer?: PayerView | null;
	/** What a workflow run itself costs here, in millionths of a US dollar, and for the agency's admins how many there were this month. Null: nothing. */
	runPrice?: { micros: number; month: { runs: number; micros: number } | null } | null;
	/** Null when paid runs are not offered to this location. */
	paid?: PaidView | null;
	/** They are offered, but could not be read: `paid` is from before, or null. */
	paidUnread?: boolean;
}

const box: React.CSSProperties = { border: "1px solid #e5e7eb", borderRadius: 8, padding: 12, marginTop: 12 };
const muted: React.CSSProperties = { color: "#6b7280", fontSize: 13 };
const row: React.CSSProperties = { display: "flex", justifyContent: "space-between", gap: 12, padding: "4px 0", fontSize: 14 };
const input: React.CSSProperties = { border: "1px solid #d1d5db", borderRadius: 6, padding: "6px 8px", fontSize: 14, minWidth: 0 };
const button: React.CSSProperties = { border: "1px solid #155e75", background: "#155e75", color: "#fff", borderRadius: 6, padding: "6px 12px", fontSize: 14, cursor: "pointer" };

/**
 * The Workflows card on the HighLevel settings page: the triggers and actions
 * this app adds to HighLevel's workflow builder, this location's use of them,
 * the monthly run limits (admins only) and the last runs.
 */
export function WorkflowsSection({ apiUrl, ssoPayload }: { apiUrl: string; ssoPayload: string | null }) {
	const t = useSiteTexts(useTranslations("highLevelWorkflows"));
	const usd = useUsd();
	const [view, setView] = useState<SettingsView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [scope, setScope] = useState<"location" | "company">("location");
	const [email, setEmail] = useState("");
	const [runs, setRuns] = useState("");

	const headers = useCallback((): Record<string, string> => (ssoPayload ? { "x-ghl-sso": ssoPayload } : {}), [ssoPayload]);

	/** The page as it was read now. Paid runs that could not be read stay as they were. */
	const show = useCallback((now: SettingsView) => setView((before) => (now.paidUnread && before?.paid ? { ...now, paid: before.paid } : now)), []);

	/** Read and shown again. Throws when it cannot be read; the page then stays as it is. */
	const read = useCallback(async (): Promise<SettingsView> => {
		const res = await fetch(apiUrl, { credentials: "include", headers: headers() });
		if (!res.ok) throw new Error(t("loadFailed", { status: res.status }));
		const now = (await res.json()) as SettingsView;
		show(now);
		return now;
	}, [apiUrl, headers, show, t]);

	const load = useCallback(async () => {
		setError(null);
		await read().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
	}, [read]);

	useEffect(() => {
		void load();
	}, [load]);

	// A key added, shared or removed under Keys changes what each kind of work runs on.
	useEffect(() => {
		const reload = () => void load();
		window.addEventListener(KEYS_CHANGED_EVENT, reload);
		return () => window.removeEventListener(KEYS_CHANGED_EVENT, reload);
	}, [load]);

	const send = useCallback(
		async (body: Record<string, unknown>): Promise<Sent> => {
			try {
				const res = await fetch(apiUrl, {
					method: "PUT",
					credentials: "include",
					headers: { "Content-Type": "application/json", ...headers() },
					body: JSON.stringify(body),
				});
				const j = (await res.json().catch(() => ({}))) as SettingsView & { error?: string; unread?: boolean };
				if (!res.ok) {
					// A connection may be gone or new all the same, with something its provider did not confirm.
					if ("backend" in body) await read().catch(() => undefined);
					return { error: j.error || t("saveFailed", { status: res.status }) };
				}
				if (j.unread) setView((before) => (before?.paid ? { ...before, paidUnread: true } : before));
				else show(j);
				return { unread: j.unread || (j.paidUnread && "paid" in body) };
			} catch (e) {
				return { error: e instanceof Error ? e.message : String(e) };
			}
		},
		[apiUrl, headers, read, show, t],
	);

	const save = useCallback(async () => {
		setSaving(true);
		setNotice(null);
		setError(null);
		const { error: err, unread } = await send({ scope, userEmail: email.trim() || null, monthlyRuns: runs.trim() === "" ? null : Number(runs) });
		setSaving(false);
		if (err) setError(err);
		else setNotice(t(unread ? "savedReload" : "saved"));
	}, [email, runs, scope, send, t]);

	if (!view) {
		return (
			<div>
				<p style={muted}>{t("intro")}</p>
				<p style={muted} role={error ? "alert" : "status"}>
					{error ?? t("loading")}
				</p>
			</div>
		);
	}

	const limitLabel = (l: LimitView) =>
		`${l.scope === "company" ? t("agencyTotal") : t("locationTotal")}${l.userEmail ? ` · ${l.userEmail}` : ""}`;
	const canEdit = view.canEditLocation || view.canEditCompany;
	const { micros: runMicros = null, month = null } = view.runPrice ?? {};

	return (
		<div>
			<p style={muted}>{t("intro")}</p>
			<p style={muted}>{runMicros === null ? t("billing") : t("billingRun", { price: usd(runMicros) })}</p>
			{month && <p style={{ fontSize: 14 }}>{t("runMonth", { count: month.runs, amount: usd(month.micros) })}</p>}
			{!view.configured && <p style={{ ...muted, color: "#92400e" }}>{t("notConfigured")}</p>}
			<p style={muted}>{view.pauses ? t("pausesOn") : t("pausesOff")}</p>
			<p style={{ fontSize: 14, fontWeight: 600 }}>{t("runsThisMonth", { count: view.runsThisMonth })}</p>

			<WorkflowBackendsCard
				backends={view.backends ?? []}
				machinesMissing={view.machinesMissing}
				hasAgency={view.hasAgency}
				payer={view.payer ?? null}
				payable={view.paid?.on ? view.paid.offers.kinds : []}
				canEditLocation={view.canEditLocation}
				canEditCompany={view.canEditCompany}
				send={send}
			/>

			{view.hasAgency && view.payer && (
				<WorkflowPayerCard payer={view.payer} paidOffered={!!view.paid || !!view.paidUnread} canEditCompany={view.canEditCompany} send={send} />
			)}

			<WorkflowPaidCard
				paid={view.paid}
				runMicros={runMicros}
				unread={view.paidUnread}
				canEditCompany={view.canEditCompany}
				send={send}
				reread={() =>
					read().then(
						(now) => now.paid ?? null,
						() => null,
					)
				}
			/>

			<div style={box}>
				<h3 style={{ fontSize: 14, margin: 0 }}>{t("triggersHeading")}</h3>
				{view.triggers.map((tr) => (
					<div key={tr.key} style={row}>
						<span>{tr.name}</span>
						<span style={muted}>{t("inWorkflows", { count: tr.workflows })}</span>
					</div>
				))}
			</div>

			<div style={box}>
				<h3 style={{ fontSize: 14, margin: 0 }}>{t("actionsHeading")}</h3>
				{view.actions.map((a) => (
					<div key={a.key} style={row}>
						<span>{a.name}</span>
						<span style={muted}>{t("runsCount", { count: a.runsThisMonth })}</span>
					</div>
				))}
			</div>

			<div style={box}>
				<h3 style={{ fontSize: 14, margin: 0 }}>{t("limitsHeading")}</h3>
				<p style={muted}>{t("limitsIntro")}</p>
				{view.limits.length === 0 ? (
					<p style={muted}>{t("noLimit")}</p>
				) : (
					view.limits.map((l) => (
						<div key={`${l.scope}:${l.userId ?? ""}`} style={row}>
							<span>{limitLabel(l)}</span>
							<span>{l.monthlyRuns === null ? t("noLimit") : t("runsCount", { count: l.monthlyRuns })}</span>
						</div>
					))
				)}
				{canEdit ? (
					<form
						style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8, alignItems: "flex-end" }}
						onSubmit={(e) => {
							e.preventDefault();
							void save();
						}}
					>
						{view.canEditCompany && (
							<label style={{ display: "grid", gap: 4, fontSize: 13 }}>
								{t("scope")}
								<select style={input} value={scope} onChange={(e) => setScope(e.target.value === "company" ? "company" : "location")}>
									<option value="location">{t("locationTotal")}</option>
									<option value="company">{t("agencyTotal")}</option>
								</select>
							</label>
						)}
						<label style={{ display: "grid", gap: 4, fontSize: 13 }}>
							{t("accountEmail")}
							<input style={input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t("everyone")} />
						</label>
						<label style={{ display: "grid", gap: 4, fontSize: 13 }}>
							{t("monthlyRuns")}
							<input style={input} type="number" min={0} step={1} value={runs} onChange={(e) => setRuns(e.target.value)} placeholder={t("noLimit")} />
						</label>
						<button type="submit" style={button} disabled={saving}>
							{saving ? t("saving") : t("save")}
						</button>
					</form>
				) : (
					<p style={muted}>{t("adminOnly")}</p>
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

			<div style={box}>
				<h3 style={{ fontSize: 14, margin: 0 }}>{t("recentHeading")}</h3>
				{view.recentRuns.length === 0 ? (
					<p style={muted}>{t("noRuns")}</p>
				) : (
					<table style={{ width: "100%", fontSize: 13, borderCollapse: "collapse", overflowWrap: "anywhere" }}>
						<thead>
							<tr style={{ textAlign: "left", color: "#6b7280" }}>
								<th scope="col">{t("when")}</th>
								<th scope="col">{t("what")}</th>
								<th scope="col">{t("result")}</th>
							</tr>
						</thead>
						<tbody>
							{view.recentRuns.map((r) => (
								<tr key={r.id} style={{ borderTop: "1px solid #f3f4f6" }}>
									<td>{new Date(r.createdAt).toLocaleString()}</td>
									<td>
										{r.kind === "trigger" ? t("kindTrigger") : t("kindAction")}: {r.key}
										{r.paid ? ` · ${t("paidRun")}` : ""}
									</td>
									<td title={r.error ?? undefined}>
										{t(`status_${r.status}` as "status_done")}
										{r.error ? ` · ${r.error}` : ""}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>
		</div>
	);
}
