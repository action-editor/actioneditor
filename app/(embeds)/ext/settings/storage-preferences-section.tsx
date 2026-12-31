"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";

type Preference = "auto" | "ghl";

interface Prefs {
	preferred_storage: Preference;
	preferred_ghl_location_id: string | null;
	linked_ghl_locations: Array<{ locationId: string; name: string | null; companyId: string | null }>;
	has_ghl_connection: boolean;
}

/**
 * Surface-agnostic card for picking where uploads go. Used on both
 * `/app` and `/ext/settings`.
 *
 * The caller supplies the API endpoint (relative) — typically
 * `/api/ghl/storage-preferences?locationId=...&companyId=...`.
 */
export function StoragePreferencesSection({
	apiUrl,
	/** Optional title override; defaults to "Storage destination". */
	title,
}: {
	apiUrl: string;
	title?: string;
}) {
	const t = useTranslations("publicPages.extStoragePrefs");
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [prefs, setPrefs] = useState<Prefs | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await fetch(apiUrl, { credentials: "include" });
			if (!res.ok) throw new Error(t("loadFailed", { status: res.status }));
			setPrefs((await res.json()) as Prefs);
		} catch (err) {
			setError(err instanceof Error ? err.message : t("failedLoad"));
		} finally {
			setLoading(false);
		}
	}, [apiUrl, t]);

	useEffect(() => {
		void load();
	}, [load]);

	const save = useCallback(
		async (patch: Partial<Pick<Prefs, "preferred_storage" | "preferred_ghl_location_id">>) => {
			setSaving(true);
			setError(null);
			try {
				const res = await fetch(apiUrl, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify(patch),
				});
				const j = (await res.json().catch(() => ({}))) as Prefs & { error?: string };
				if (!res.ok) throw new Error(j.error || t("saveFailed", { status: res.status }));
				setPrefs(j);
			} catch (err) {
				setError(err instanceof Error ? err.message : t("failedSave"));
			} finally {
				setSaving(false);
			}
		},
		[apiUrl, t],
	);

	const describeEffective = (p: Prefs): string => {
		if (p.linked_ghl_locations.length > 0) {
			return p.preferred_storage === "auto"
				? t("effectiveAuto")
				: t("effectiveGhl");
		}
		return t("effectiveMyFiles");
	};

	return (
		<section
			style={{
				border: "1px solid var(--gray-a5)",
				borderRadius: "var(--radius-4)",
				padding: 16,
				background: "var(--gray-a2)",
				display: "flex",
				flexDirection: "column",
				gap: 12,
			}}
		>
			<div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
				<h3 style={{ margin: 0, fontSize: "var(--font-size-15px)", fontWeight: 600 }}>{title ?? t("defaultTitle")}</h3>
				<span style={{ fontSize: "var(--font-size-1)", color: "var(--gray-11)" }}>
					{t("hint")}
				</span>
			</div>

			{loading ? (
				<p style={{ margin: 0, fontSize: "var(--font-size-13px)", color: "var(--gray-11)" }}>{t("loading")}</p>
			) : !prefs ? (
				<p style={{ margin: 0, fontSize: "var(--font-size-13px)", color: "var(--red-11)" }}>{error ?? t("couldNotLoad")}</p>
			) : (
				<>
					<label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "var(--font-size-13px)" }}>
						<span style={{ color: "var(--gray-12)" }}>{t("defaultDestination")}</span>
						<select
							value={prefs.preferred_storage}
							disabled={saving}
							onChange={(e) => void save({ preferred_storage: e.target.value as Preference })}
							style={{ minWidth: 0, maxWidth: "100%", padding: "6px 8px", borderRadius: "var(--radius-3)", border: "1px solid var(--gray-a6)", fontSize: "var(--font-size-13px)" }}
						>
							<option value="ghl">{t("optGhl")}</option>
							<option value="auto">
								{t("optAuto")}
							</option>
						</select>
					</label>

					{prefs.linked_ghl_locations.length > 0 ? (
						<label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "var(--font-size-13px)" }}>
							<span style={{ color: "var(--gray-12)" }}>{t("defaultLocation")}</span>
							<select
								value={prefs.preferred_ghl_location_id ?? ""}
								disabled={saving}
								onChange={(e) =>
									void save({ preferred_ghl_location_id: e.target.value === "" ? null : e.target.value })
								}
								style={{ minWidth: 0, maxWidth: "100%", padding: "6px 8px", borderRadius: "var(--radius-3)", border: "1px solid var(--gray-a6)", fontSize: "var(--font-size-13px)" }}
							>
								<option value="">
									{prefs.linked_ghl_locations.length === 1 ? t("onlyLocation") : t("autoPick")}
								</option>
								{prefs.linked_ghl_locations.map((l) => (
									<option key={l.locationId} value={l.locationId}>
										{l.name || l.locationId}
									</option>
								))}
							</select>
							<span style={{ fontSize: "var(--font-size-1)", color: "var(--gray-11)" }}>
								{t("locationHint")}
							</span>
						</label>
					) : (
						<p style={{ margin: 0, fontSize: "var(--font-size-1)", color: "var(--gray-11)" }}>
							{t("noLocations")}
						</p>
					)}

					<p style={{ margin: 0, fontSize: "var(--font-size-1)", color: "var(--gray-12)" }}>
						<strong>{t("rightNow")}</strong> {describeEffective(prefs)}
					</p>

					{error ? <p style={{ margin: 0, fontSize: "var(--font-size-1)", color: "var(--red-11)" }}>{error}</p> : null}
					{saving ? <p style={{ margin: 0, fontSize: "var(--font-size-1)", color: "var(--gray-11)" }}>{t("saving")}</p> : null}
				</>
			)}
		</section>
	);
}
