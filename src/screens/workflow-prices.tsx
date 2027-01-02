import { createServerOnlyFn } from "@tanstack/react-start";
import type { ReactNode } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { elided, useSiteTexts } from "@/lib/i18n/use-site-texts";
import { siteName } from "@/lib/site/name";
import { siteSettings } from "@/lib/site/settings";
import { workflowUsd } from "@/lib/site/workflow-paid";
import { priceName, stepHasPlace, type WorkflowPriceLine, workflowPriceLines, WRITTEN_STEPS } from "@/lib/site/workflow-price-table";
import { getLocale, getTranslations } from "@/src/web/intl-server";

/**
 * /ext/workflow-prices: what a HighLevel workflow step costs on this site's own machines and AI
 * (integrations/highlevel-workflows/paid.ts), and what the run of a workflow itself costs (run-fee.ts there).
 * HighLevel's meters name this address, so it answers without a sign-in and shows nothing of any account. The
 * prices are the owner's, from /admin → Paid workflow runs. A meter is not needed to show them: HighLevel asks
 * for this page before there is one.
 */

export interface WorkflowPricesData {
	site: string;
	/** Empty: this site offers no paid runs. */
	lines: WorkflowPriceLine[];
	/** Micros for each workflow run itself. Null: nothing. */
	run: number | null;
	tabTitle: string;
	description: string;
}

export const loadWorkflowPrices = createServerOnlyFn(async (): Promise<WorkflowPricesData> => {
	const { workflowPaid, workflowPaidPrices, workflowPaidAiSteps, workflowPaidRunMicros } = siteSettings();
	const t = await getTranslations("workflowPrices");
	const site = siteName();
	return {
		site,
		lines: workflowPriceLines(workflowPaid ? workflowPaidPrices : null, workflowPaidAiSteps),
		run: workflowPaid ? workflowPaidRunMicros : null,
		tabTitle: t("tabTitle", { site }),
		description: elided(t("description", { site }), site, await getLocale()),
	};
});

export function WorkflowPricesScreen({ site, lines, run }: Pick<WorkflowPricesData, "site" | "lines" | "run">) {
	const t = useSiteTexts(useTranslations("workflowPrices"), site);
	const once = run === null ? null : workflowUsd(run);
	return (
		<main className="min-h-screen bg-gray-1 px-5 py-16 text-gray-12">
			<div className="mx-auto max-w-2xl">
				<h1 className="mb-4 text-7 font-extrabold tracking-tight">{t("title")}</h1>
				<div className="flex flex-col gap-8 text-gray-11 leading-relaxed">
					{once && (
						<Part title={t("runTitle")}>
							<p>{t("run", { price: once })}</p>
						</Part>
					)}
					{lines.length > 0 && <Offered site={site} lines={lines} once={once} />}
					{lines.length === 0 && <p>{once ? t("notOfferedRun", { price: once }) : t("notOffered")}</p>}
					{lines.length === 0 && once && <Extra site={site} />}
				</div>
			</div>
		</main>
	);
}

/** `once`: the price of a workflow run itself, which the page has said already; null when there is none. */
function Offered({ site, lines, once }: { site: string; lines: WorkflowPriceLine[]; once: string | null }) {
	const t = useSiteTexts(useTranslations("workflowPrices"), site);
	// The names of the steps, and how one is chosen, are the texts of the settings page in HighLevel.
	const tSettings = useSiteTexts(useTranslations("highLevelWorkflows"), site);
	const format = useFormatter();
	const machine = lines.some((line) => line.machine !== null && stepHasPlace(line.step));
	const ai = lines.some((line) => line.ai !== null || line.own);
	const named = (which: (line: WorkflowPriceLine) => boolean) => lines.filter(which).map((line) => tSettings(`paidPrice_${line.step}`));
	const both = named((line) => line.machine !== null && line.ai !== null);
	const own = named((line) => line.own && stepHasPlace(line.step));
	const byMinute = lines.some((line) => line.machine !== null && typeof line.machine !== "number");
	const intro = <p>{t(byMinute ? "introMinute" : "intro")}</p>;
	return (
		<>
			{once ? <Part title={t("stepsTitle")}>{intro}</Part> : intro}
			<table className="w-full text-left">
				<caption className="pb-2 text-left text-2">{t("caption")}</caption>
				<thead>
					<tr>
						<th scope="col" className="py-2 pr-4 font-medium">
							{t("step")}
						</th>
						<th scope="col" className="py-2 font-medium">
							{t("price")}
						</th>
					</tr>
				</thead>
				<tbody>
					{lines.map((line) => (
						<tr key={line.step} className="border-t border-gray-a4 align-top">
							<th scope="row" className="py-2 pr-4 font-medium text-gray-12">
								{tSettings(priceName(line))}
								{limited(line) && <span className="block text-2 font-normal text-gray-11">{t(`upTo.${line.step}`)}</span>}
							</th>
							<td className="py-2 text-gray-12">
								<Price site={site} line={line} />
							</td>
						</tr>
					))}
				</tbody>
			</table>
			{byMinute && <p>{t("minuteNote")}</p>}
			<Part title={t("neverTitle")}>
				<p>{t("never")}</p>
			</Part>
			<Extra site={site} />
			<Part title={t(once ? "ownTitleRun" : "ownTitle")}>
				<p>{once ? t("ownRun", { price: once }) : t("own")}</p>
			</Part>
			<Part title={t("turnOnTitle")}>
				<p>{t("turnOn", { section: tSettings("title"), card: tSettings("paidHeading") })}</p>
				<p>{tSettings(machine && ai ? "paidChoose" : machine ? "paidChooseMachine" : "paidChooseAi")}</p>
				{both.length > 0 && <p>{tSettings("paidBoth", { steps: format.list(both) })}</p>}
				{own.length > 0 && <p>{tSettings("paidOwn", { steps: format.list(own) })}</p>}
			</Part>
		</>
	);
}

/** Whether the page names the most that one run of a step takes. By the minute a recording and a pipeline have none: a longer run costs more. */
function limited(line: WorkflowPriceLine): line is WorkflowPriceLine & { step: "pipeline" | "transcribe" | "voice" | "clips" | "translate" } {
	if (line.step === "pipeline" || line.step === "transcribe") return typeof line.machine === "number";
	return line.step !== "render" && line.step !== "copy";
}

/** What others may add to the prices. */
function Extra({ site }: { site: string }) {
	const t = useSiteTexts(useTranslations("workflowPrices"), site);
	return (
		<Part title={t("extraTitle")}>
			<p>{t("markup")}</p>
			<p>{t("premiumFee")}</p>
		</Part>
	);
}

/** What one run of a step costs: by the minute, or one price; for one that an AI account writes, with the reader's own AI key and with this site's. */
function Price({ site, line: { step, machine, ai, own } }: { site: string; line: WorkflowPriceLine }) {
	const t = useSiteTexts(useTranslations("workflowPrices"), site);
	const tSettings = useSiteTexts(useTranslations("highLevelWorkflows"), site);
	if (machine === null) return <>{workflowUsd(ai ?? 0)}</>;
	const price = typeof machine === "number" ? workflowUsd(machine) : tSettings("paidPriceMinute", { price: workflowUsd(machine.minute), least: workflowUsd(machine.least), most: workflowUsd(machine.most) });
	if (own || !(WRITTEN_STEPS as readonly string[]).includes(step)) return <>{price}</>;
	return (
		<>
			<div>{t("withOwnKey", { price })}</div>
			{ai !== null && typeof machine === "number" && <div>{t("withSiteAi", { price: workflowUsd(machine + ai) })}</div>}
		</>
	);
}

function Part({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="flex flex-col gap-3">
			<h2 className="text-5 font-bold text-gray-12">{title}</h2>
			{children}
		</section>
	);
}
