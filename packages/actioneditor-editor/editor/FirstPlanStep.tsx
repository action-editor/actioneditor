"use client";

/**
 * The last first-visit question: the pipeline made from the answers is there, and Claude can write its
 * plan. It runs only when the button is pressed, and goes on after the window has closed: messages say
 * when it starts, is done or stopped. The same work can be started later in the pipeline's Plan link.
 */

import { Button, DialogFooter } from "@actioneditor/ui";
import { useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { loadResearch, ResearchRefused } from "@/lib/business/client";
import type { ResearchState } from "@/lib/business/client-plan";
import { makeResearch } from "@/lib/business/run-research";
import { joinNewsletter } from "@/lib/onboarding/client";
import { KEYS_HREF } from "@/lib/pages/plan-browser";
import { publicSiteOrigin } from "@/lib/site/public-site";
import { useNotificationStore } from "../stores/notification-store";

export interface FirstPlan {
	/** Its page is at /plan/<plan>. */
	plan: string;
	research: ResearchState;
}

const WORK = "first-plan";

export function FirstPlanStep({ first, onDone }: { first: FirstPlan; onDone: () => void }) {
	const t = useTranslations("onboarding.plan");
	const words = useTranslations("clientPlans");
	const locale = useLocale();
	const [join, setJoin] = useState(false);
	const [starting, setStarting] = useState(false);
	const [failed, setFailed] = useState(false);
	const { plan, research } = first;
	const offered = research.free === "newsletter";
	const able = research.claude !== null || (offered && join);

	const work = async (from: ResearchState) => {
		const { addNotification: say, removeNotification: drop } = useNotificationStore.getState();
		const working = say({ type: "info", title: t("working"), message: t("workingBody"), duration: 0, key: WORK });
		try {
			await makeResearch(plan, from, locale);
			say({ type: "success", title: t("ready"), duration: 0, action: { label: t("open"), onClick: () => void window.open(`${publicSiteOrigin()}/plan/${plan}`, "_blank", "noopener") } });
		} catch (err) {
			const why = err instanceof ResearchRefused && err.key ? words("keyProblem", { problem: err.problem }) : "";
			say({ type: "error", title: t("failed"), message: [why, t("again")].filter(Boolean).join(" "), duration: 0 });
		} finally {
			drop(working);
		}
	};

	const start = async () => {
		setStarting(true);
		setFailed(false);
		try {
			let from = research;
			if (offered && research.claude === null) {
				await joinNewsletter();
				from = await loadResearch(plan);
				if (from.claude === null) throw new Error("no key to write it with");
			}
			void work(from);
			onDone();
		} catch {
			setFailed(true);
			setStarting(false);
		}
	};

	return (
		<>
			<div className="flex flex-col gap-2 text-2 text-text-primary">
				{offered ? (
					<>
						<p>{words("freeNewsletter")}</p>
						<label className="flex items-start gap-2">
							<input type="checkbox" className="mt-1 accent-primary" checked={join} disabled={starting} onChange={(e) => setJoin(e.target.checked)} />
							{words("joinNewsletter")}
						</label>
					</>
				) : research.claude ? (
					<p>{words(research.claude === "free" ? "costFree" : research.claude === "site" ? "costSite" : research.shared.claude ? "costShared" : "cost")}</p>
				) : (
					<p>
						{words.rich("needClaude", {
							keys: (link) => (
								<a className="text-(--brand-text) underline underline-offset-2" href={KEYS_HREF} target="_blank" rel="noopener">
									{link}
								</a>
							),
						})}
					</p>
				)}
				{(research.claude || offered) && research.hasApify ? <p>{words(research.shared.apify ? "apifyShared" : "apifyOwn")}</p> : null}
				{able || offered ? null : <p>{t("again")}</p>}
			</div>
			{failed ? (
				<p role="alert" className="text-2 text-red-11">
					{t("notStarted")}
				</p>
			) : null}
			<DialogFooter className="gap-2">
				<Button variant={research.claude || offered ? "ghost" : "default"} disabled={starting} onClick={onDone}>
					{t("later")}
				</Button>
				{research.claude || offered ? (
					<Button disabled={starting || !able} onClick={() => void start()}>
						{t("make")}
					</Button>
				) : null}
			</DialogFooter>
		</>
	);
}
