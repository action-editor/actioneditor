"use client";

import { Button } from "@actioneditor/ui";
import { Loader2, Power, PowerOff } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useState } from "react";
import type { DesktopAccountJobs, DesktopLocalAi } from "@/lib/desktop/bridge";

/**
 * "Run my account's jobs on this computer" (the desktop ComfyUI plan,
 * stage 5). Available links the computer as the account's own GPU machine
 * (POST /api/worker/desktop-gpu-link, with this page's session) and hands the
 * answer to the app (desktop/src/comfy-fleet.ts), which then takes the
 * account's plain image jobs from anywhere: the director, Run later, another
 * browser. Busy stops it and turns the row off, so they run in the cloud.
 */
const COMPUTER_KEY = "actionEditor.localAi.computer";
const POLL_MS = 5000;

/** A name for this computer's row, kept in this browser so it stays one row. */
function computerName(): string {
	try {
		const saved = localStorage.getItem(COMPUTER_KEY);
		if (saved) return saved;
		const made = `desktop-${Math.random().toString(36).slice(2, 8)}`;
		localStorage.setItem(COMPUTER_KEY, made);
		return made;
	} catch {
		return "desktop";
	}
}

export const LocalAiAccountJobs: React.FC<{ localAi: DesktopLocalAi }> = ({ localAi }) => {
	const t = useTranslations("gpuMachine.localAi.account");
	const [state, setState] = useState<DesktopAccountJobs | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");

	const refresh = useCallback(async () => {
		const answer = await localAi.accountState?.();
		if (answer?.ok) setState(answer);
	}, [localAi]);

	useEffect(() => {
		void refresh();
		const timer = setInterval(() => void refresh(), POLL_MS);
		return () => clearInterval(timer);
	}, [refresh]);

	if (!localAi.accountState) return null;

	const run = async (work: () => Promise<string | undefined>) => {
		setBusy(true);
		setMessage("");
		try {
			const error = await work();
			if (error) setMessage(error);
			await refresh();
		} catch (err) {
			setMessage(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const goAvailable = () =>
		run(async () => {
			const res = await fetch("/api/worker/desktop-gpu-link", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ computer: computerName() }),
			});
			const body = (await res.json().catch(() => ({}))) as { instanceId?: string; controlToken?: string; appBaseUrl?: string; error?: string };
			if (!res.ok || !body.instanceId || !body.controlToken || !body.appBaseUrl) return body.error || t("linkFailed");
			const answer = await localAi.accountLink?.({ instanceId: body.instanceId, controlToken: body.controlToken, appBaseUrl: body.appBaseUrl });
			return answer && !answer.ok ? answer.error : undefined;
		});

	const goBusy = () =>
		run(async () => {
			const answer = await localAi.accountBusy?.();
			if (answer && !answer.ok) return answer.error;
			const instanceId = answer?.instanceId;
			// The row off at once, not when the heartbeat lapses; the app has stopped either way.
			if (instanceId) await fetch(`/api/worker/desktop-gpu-link?instanceId=${encodeURIComponent(instanceId)}`, { method: "DELETE" }).catch(() => null);
			return undefined;
		});

	const available = Boolean(state?.available);
	const kinds = (state?.readyKinds ?? [])
		.filter((kind) => kind === "txt2img" || kind === "image_edit" || kind === "upscale")
		.map((kind) => t(`kind.${kind as "txt2img" | "image_edit" | "upscale"}`));

	return (
		<div className="space-y-2 rounded-md border border-border p-3">
			<div className="flex items-center justify-between gap-2">
				<p className="text-2 font-medium">{t("title")}</p>
				<Button size="sm" variant={available ? "outline" : "default"} onClick={available ? goBusy : goAvailable} disabled={busy}>
					{busy ? <Loader2 size={14} className="animate-spin" /> : available ? <PowerOff size={14} /> : <Power size={14} />}{" "}
					{available ? t("goBusy") : t("goAvailable")}
				</Button>
			</div>
			<p className="text-1 text-text-muted">{t("body")}</p>
			<output className="block text-1" aria-live="polite">
				{!available
					? t("off")
					: state?.current
						? t("running", { percent: state.current.percent })
						: kinds.length
							? t("on", { kinds: kinds.join(", ") })
							: t("nothingReady")}
			</output>
			{state?.lastError && available && <p className="text-1 text-error">{state.lastError}</p>}
			{message && <p className="text-1 text-error">{message}</p>}
		</div>
	);
};
