"use client";

/**
 * The last first-visit question: the pipeline made from the answers is there, and Claude can write its
 * plan. It runs only when the button is pressed. Where their pages show more than one thing the videos
 * can be about, they say which first; the rest goes on after the window has closed: messages say
 * when it starts, is done or stopped. The same work can be started later in the pipeline's Plan link.
 */

import { Button, DialogFooter } from "@actioneditor/ui";
import { useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { type Direction, PlanDirection } from "@/components/plans/plan-direction";
import { PostsCost } from "@/components/plans/posts-cost";
import { changeResearch, loadResearch, ResearchRefused, runResearchStep } from "@/lib/business/client";
import { needsDirection, type ResearchState } from "@/lib/business/client-plan";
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
	const [failed, setFailed] = useState("");
	const [research, setResearch] = useState(first.research);
	const [direction, setDirection] = useState<Direction>({ chosen: [], words: "" });
	const { plan } = first;
	const choosing = needsDirection(research);
	const offered = research.free === "newsletter";
	const able = (research.claude !== null || (offered && join)) && (!choosing || direction.chosen.length > 0 || direction.words.trim() !== "");

	const work = async (from: ResearchState) => {
		const { addNotification: say, removeNotification: drop } = useNotificationStore.getState();
		const working = say({ type: "info", title: t("working"), message: t("workingBody"), duration: 0, key: WORK });
		const ready = () => {
			drop(working);
			say({ type: "success", title: t("ready"), duration: 0, action: { label: t("open"), onClick: () => void window.open(`${publicSiteOrigin()}/plan/${plan}`, "_blank", "noopener") } });
		};
		try {
			await makeResearch(plan, from, locale, { made: ready });
		} catch (err) {
			const why = err instanceof ResearchRefused && err.key ? words("keyProblem", { problem: err.problem }) : "";
			say({ type: "error", title: t("failed"), message: [why, t("again")].filter(Boolean).join(" "), duration: 0 });
		} finally {
			drop(working);
		}
	};

	const start = async () => {
		setStarting(true);
		setFailed("");
		try {
			let from = research;
			if (offered && research.claude === null) {
				await joinNewsletter();
				from = await loadResearch(plan);
				if (from.claude === null) throw new Error("no key to write it with");
			}
			if (choosing) from = await changeResearch(plan, direction);
			else if (from.offered.length === 0) from = await runResearchStep(plan, "business", locale);
			setResearch(from);
			if (needsDirection(from)) {
				setStarting(false);
				return;
			}
			void work(from);
			onDone();
		} catch (err) {
			setFailed(err instanceof ResearchRefused && err.key ? words("keyProblem", { problem: err.problem }) : t("notStarted"));
			setStarting(false);
		}
	};

	return (
		<>
			{choosing ? <PlanDirection offered={research.offered} value={direction} onChange={setDirection} disabled={starting} /> : null}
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
				{research.claude || offered ? <PostsCost plan={plan} state={research} chosen={direction.chosen} /> : null}
				{research.claude || offered ? null : <p>{t("again")}</p>}
			</div>
			<p role="status" className="text-2 text-text-primary empty:hidden">
				{starting && !choosing ? t("looking") : ""}
			</p>
			{failed ? (
				<p role="alert" className="text-2 text-red-11">
					{failed}
				</p>
			) : null}
			<DialogFooter className="gap-2">
				<Button variant={research.claude || offered ? "ghost" : "default"} disabled={starting} onClick={onDone}>
					{t("later")}
				</Button>
				{research.claude || offered ? (
					<Button disabled={starting || !able} onClick={() => void start()}>
						{t(choosing ? "write" : "make")}
					</Button>
				) : null}
			</DialogFooter>
		</>
	);
}
