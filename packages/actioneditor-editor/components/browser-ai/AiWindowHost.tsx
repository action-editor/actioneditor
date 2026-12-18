"use client";

import { useTranslations } from "use-intl";
import { useEffect, useSyncExternalStore } from "react";
import { getHostState, type HostState, startAiWindowHost, subscribeHost } from "@/lib/browser-ai/ai-window-host";
import { formatBytes } from "@/lib/browser-ai/types";
import { BrowserAiBoot } from "./BrowserAiBoot";
import { BrowserAiStatus } from "./BrowserAiStatus";

const serverState: HostState = { status: "waiting", isolated: false, threads: null, measuredBytes: null, since: null };

/**
 * The page body of /ai-window: boots the manager in host mode, connects to the
 * opener and shows what this window holds. Meant to sit behind the app.
 */
export function AiWindowHostView() {
	const t = useTranslations("editorMisc.aiWindow");
	const st = useSyncExternalStore(subscribeHost, getHostState, () => serverState);
	useEffect(() => startAiWindowHost(), []);

	const line =
		st.status === "connected"
			? t("connected")
			: st.status === "waiting"
				? t("waiting")
				: st.status === "orphan"
					? t("orphan")
					: t("disconnected");

	return (
		<main className="min-h-screen bg-background text-text-primary">
			<BrowserAiBoot host />
			<div className="mx-auto max-w-xl p-6 flex flex-col gap-4">
				<header>
					<h1 className="text-4 font-semibold">{t("title")}</h1>
					<p className="text-2 text-text-secondary mt-1">{line}</p>
				</header>
				<div className="rounded-xl border border-border bg-background-secondary/60 p-4 text-12px text-text-secondary flex flex-col gap-1">
					<span>
						{st.isolated
							? t("isolated", { count: st.threads ?? 1 })
							: t("notIsolated")}
					</span>
					{st.measuredBytes !== null && <span>{t("using", { size: formatBytes(st.measuredBytes) })}</span>}
					<span className="text-text-muted">{t("keepOpen")}</span>
				</div>
				<div className="rounded-xl border border-border bg-background-secondary/60 p-4">
					<h2 className="text-2 font-semibold mb-2">{t("loadedHere")}</h2>
					<BrowserAiStatus variant="full" />
				</div>
			</div>
		</main>
	);
}

export default AiWindowHostView;
