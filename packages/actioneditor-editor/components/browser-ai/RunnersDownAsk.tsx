"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useTranslations } from "use-intl";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@actioneditor/ui";
import { answerWhenDownAsk, registerWhenDownAsker, subscribeWhenDownAsks, whenDownAskFor } from "@/lib/compute/runners-down-ask";
import { WHEN_DOWN_FIELD, type WhenDown } from "@/lib/compute/work-routes";
import { useSettingsStore } from "../../stores/settings-store";

/**
 * D4's question (lib/compute/runners-down-ask.ts): the person's own runners in a "Where work runs" row
 * cannot take a job now and the row has no choice yet. "Wait for mine" or "Use this site"; the answer
 * is kept as the row's choice (an account route, so every device follows it) and the job goes on.
 * Closing it stops this job and keeps nothing.
 *
 * BrowserAiBoot mounts one per page, never in the AI window. A second copy stays empty.
 */
export function RunnersDownAsk() {
	const t = useTranslations("aiModels.whereWorkRuns.generation");
	const setRoutes = useSettingsStore((s) => s.setBrowserAiRoutes);
	const [askerId, setAskerId] = useState<number | null>(null);
	useEffect(() => {
		const handle = registerWhenDownAsker();
		setAskerId(handle.id);
		return () => handle.unregister();
	}, []);
	const getAsk = useCallback(() => (askerId === null ? null : whenDownAskFor(askerId)), [askerId]);
	const ask = useSyncExternalStore(subscribeWhenDownAsks, getAsk, () => null);
	if (!ask) return null;
	const answer = (choice: WhenDown | null) => {
		if (choice) setRoutes({ [WHEN_DOWN_FIELD[ask.kind]]: choice });
		answerWhenDownAsk(ask.id, choice);
	};
	const runners = ask.down.map((r) => t(`runners.${r}`)).join(", ");
	const task = t(`rows.${ask.kind}.label`);
	return (
		<Dialog open onOpenChange={(open) => { if (!open) answer(null); }}>
			<DialogContent className="sm:max-w-md bg-background" data-testid="runners-down-ask">
				<DialogHeader>
					<DialogTitle>{t("whenDown.askTitle", { task })}</DialogTitle>
					<DialogDescription>{t("whenDown.askBody", { runners, task })}</DialogDescription>
				</DialogHeader>
				<p className="text-11px text-text-muted">{t("whenDown.askLater")}</p>
				<DialogFooter>
					<Button type="button" variant="outline" onClick={() => answer("site")} data-testid="runners-down-site">
						{t("whenDown.site")}
					</Button>
					<Button type="button" onClick={() => answer("wait")} data-testid="runners-down-wait">
						{t("whenDown.wait")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export default RunnersDownAsk;
