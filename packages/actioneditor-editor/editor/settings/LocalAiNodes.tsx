"use client";

import { Button } from "@actioneditor/ui";
import { Loader2, PackagePlus } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useState } from "react";
import type { DesktopLocalAi, DesktopLocalAiNodes } from "@/lib/desktop/bridge";

/**
 * "Install Action Editor nodes" (the desktop ComfyUI plan, D2): our node
 * pack and the two it drives, put into the connected ComfyUI only when the
 * person presses Install (desktop/src/comfy-pack.ts). Most features need none
 * of it; it is for the ones with no built-in route.
 */
const POLL_MS = 2000;

export const LocalAiNodes: React.FC<{ localAi: DesktopLocalAi }> = ({ localAi }) => {
	const t = useTranslations("gpuMachine.localAi.nodes");
	const [state, setState] = useState<DesktopLocalAiNodes | null>(null);
	const [message, setMessage] = useState("");

	const refresh = useCallback(async () => {
		const answer = await localAi.nodesState?.();
		if (answer?.ok) setState(answer);
	}, [localAi]);

	useEffect(() => {
		void refresh();
		const timer = setInterval(() => void refresh(), POLL_MS);
		return () => clearInterval(timer);
	}, [refresh]);

	if (!localAi.nodesState || !state) return null;

	const install = async () => {
		setMessage("");
		const answer = await localAi.installNodes?.();
		if (answer && !answer.ok) setMessage(answer.error);
		await refresh();
	};

	return (
		<div className="space-y-2 rounded-md border border-border p-3">
			<div className="flex items-center justify-between gap-2">
				<p className="text-2 font-medium">{t("title")}</p>
				{!state.installed && (
					<Button size="sm" variant="outline" onClick={install} disabled={state.installing || !state.folder}>
						{state.installing ? <Loader2 size={14} className="animate-spin" /> : <PackagePlus size={14} />} {t("button")}
					</Button>
				)}
			</div>
			<p className="text-1 text-text-muted">{t("body")}</p>
			<output className="block text-1" aria-live="polite">
				{state.installing && state.step
					? t(`step.${state.step}`)
					: state.installed && !state.pipCommand
						? t("installed")
						: !state.folder
							? t("noFolder")
							: ""}
			</output>
			{state.pipCommand && (
				<div className="space-y-1">
					<p className="text-1">{t("pip")}</p>
					<code className="block break-all rounded-lg bg-background/60 px-2 py-1.5 font-mono text-1 text-text-primary">{state.pipCommand}</code>
				</div>
			)}
			{state.kept.length > 0 && <p className="text-1 text-text-muted">{t("kept", { folders: state.kept.join(", ") })}</p>}
			{state.error && <p className="text-1 text-error">{state.error}</p>}
			{message && <p className="text-1 text-error">{message}</p>}
		</div>
	);
};
