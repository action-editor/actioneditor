"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { KEYS_CHANGED_EVENT } from "@/lib/keys/inventory";
import { type BackendView, type PayerView, WorkflowBackendsCard, WorkflowPayerCard } from "./workflow-backends-card";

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
	recentRuns: Array<{ id: string; kind: string; key: string; status: string; error: string | null; createdAt: string }>;
	backends: BackendView[];
	hasAgency: boolean;
	/** Who pays for this location's runs; null when it could not be read. */
	payer?: PayerView | null;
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
	const t = useTranslations("highLevelWorkflows");
	const [view, setView] = useState<SettingsView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [scope, setScope] = useState<"location" | "company">("location");
	const [email, setEmail] = useState("");
	const [runs, setRuns] = useState("");

	const headers = useCallback((): Record<string, string> => (ssoPayload ? { "x-ghl-sso": ssoPayload } : {}), [ssoPayload]);

	const load = useCallback(async () => {
		setError(null);
		try {
			const res = await fetch(apiUrl, { credentials: "include", headers: headers() });
			if (!res.ok) throw new Error(t("loadFailed", { status: res.status }));
			setView((await res.json()) as SettingsView);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [apiUrl, headers, t]);

	useEffect(() => {
		void load();
	}, [load]);

	// A key added, shared or removed under Keys changes what each kind of work runs on.
	useEffect(() => {
		const reload = () => void load();
		window.addEventListener(KEYS_CHANGED_EVENT, reload);
		return () => window.removeEventListener(KEYS_CHANGED_EVENT, reload);
	}, [load]);

	const save = useCallback(async () => {
		setSaving(true);
		setNotice(null);
		setError(null);
		try {
			const res = await fetch(apiUrl, {
				method: "PUT",
				credentials: "include",
				headers: { "Content-Type": "application/json", ...headers() },
				body: JSON.stringify({ scope, userEmail: email.trim() || null, monthlyRuns: runs.trim() === "" ? null : Number(runs) }),
			});
			const j = (await res.json().catch(() => ({}))) as SettingsView & { error?: string };
			if (!res.ok) throw new Error(j.error || t("saveFailed", { status: res.status }));
			setView(j);
			setNotice(t("saved"));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	}, [apiUrl, email, headers, runs, scope, t]);

	const sendBackend = useCallback(
		async (body: Record<string, unknown>): Promise<string | null> => {
			try {
				const res = await fetch(apiUrl, {
					method: "PUT",
					credentials: "include",
					headers: { "Content-Type": "application/json", ...headers() },
					body: JSON.stringify(body),
				});
				const j = (await res.json().catch(() => ({}))) as SettingsView & { error?: string };
				if (!res.ok) return j.error || t("saveFailed", { status: res.status });
				setView(j);
				return null;
			} catch (e) {
				return e instanceof Error ? e.message : String(e);
			}
		},
		[apiUrl, headers, t],
	);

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

	return (
		<div>
			<p style={muted}>{t("intro")}</p>
			<p style={muted}>{t("billing")}</p>
			{!view.configured && <p style={{ ...muted, color: "#92400e" }}>{t("notConfigured")}</p>}
			<p style={muted}>{view.pauses ? t("pausesOn") : t("pausesOff")}</p>
			<p style={{ fontSize: 14, fontWeight: 600 }}>{t("runsThisMonth", { count: view.runsThisMonth })}</p>

			<WorkflowBackendsCard
				backends={view.backends ?? []}
				hasAgency={view.hasAgency}
				payer={view.payer ?? null}
				canEditLocation={view.canEditLocation}
				canEditCompany={view.canEditCompany}
				send={sendBackend}
			/>

			{view.hasAgency && view.payer && <WorkflowPayerCard payer={view.payer} canEditCompany={view.canEditCompany} send={sendBackend} />}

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
					<table style={{ width: "100%", fontSize: 13, borderCollapse: "collapse" }}>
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
