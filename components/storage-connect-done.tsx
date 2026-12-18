"use client";

import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { announceStorageChanged, closeConnectTabSoon } from "@/lib/storage/connect-tab";

const PROVIDER_LABELS: Record<string, string> = { google_drive: "Google Drive", dropbox: "Dropbox" };

/**
 * The whole page of a storage sign-in's own tab (lib/storage/connect-tab.ts):
 * the provider comes back to /app/settings?connect_tab=1&storage=…, this
 * tells the tab the person started from how it went (which reloads its list
 * and shows the result), then closes. A browser that will not let the tab
 * close shows the result here, with a line saying it can be closed.
 */
export function StorageConnectDone() {
	const t = useTranslations("accountSettings.storage");
	const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

	useEffect(() => {
		const query = new URL(window.location.href).searchParams;
		const provider = query.get("provider") ?? "";
		const label = PROVIDER_LABELS[provider] ?? provider;
		const ok = query.get("storage") === "connected";
		const message = query.get("message");
		announceStorageChanged({ provider, result: ok ? "connected" : "error", message });
		closeConnectTabSoon();
		setNotice({ ok, text: `${ok ? t("connected", { provider: label }) : message || t("notConnected", { provider: label })} ${t("closeTab")}` });
	}, [t]);

	return (
		<main className="flex min-h-[60vh] items-center justify-center p-6">
			<p role={notice && !notice.ok ? "alert" : "status"} data-storage-connect-done className={`text-3 ${notice && !notice.ok ? "text-red-11" : "text-gray-12"}`}>
				{notice?.text ?? t("loading")}
			</p>
		</main>
	);
}
