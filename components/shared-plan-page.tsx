"use client";

/**
 * /plan/<token>: a client's plan as anyone with its link sees it. How it looks is the page the
 * site's owner saved in /admin → Pages (lib/pages/site.ts clientPlanLayout), or the starter; the
 * plan's own parts are components/pages/client-plan-parts.tsx. Drawn by src/routes/plan/$planId.tsx.
 */

import { useFormatter, useTranslations } from "use-intl";
import type { SharedPlan } from "@/lib/business/client-plan";
import { clientPlanSeed, fillWords } from "@/lib/pages/client-plan-seed";
import type { ClientPlanLayout } from "@/lib/pages/site";
import { CLIENT_PLAN_PATH } from "@/lib/pages/site-paths";
import { SitePage } from "./pages/site-page";

export function SharedPlanMissing() {
	const t = useTranslations("clientPlans.page");
	return (
		<div className="cra-container min-h-screen antialiased">
			<main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-2 px-5 text-center">
				<h1 className="text-6 font-extrabold text-gray-12">{t("missingTitle")}</h1>
				<p className="text-3 text-gray-11">{t("missing")}</p>
			</main>
		</div>
	);
}

export function SharedPlanPage({ data, layout }: { data: SharedPlan; layout: ClientPlanLayout }) {
	const t = useTranslations("clientPlans.page");
	const format = useFormatter();
	const words = { name: data.name, date: format.dateTime(new Date(data.madeAt), { dateStyle: "long" }) };
	const blocks = layout.blocks ?? clientPlanSeed((key, values) => t(key as never, values as never));
	return (
		<SitePage
			path={`/${CLIENT_PLAN_PATH}`}
			title={fillWords(layout.title || t("title", { name: data.name }), words)}
			blocks={fillWords(blocks, words)}
			header={layout.header}
			footer={layout.footer}
			draft={layout.draft}
			openHref={layout.links.openHref}
			mcpUrl={layout.links.mcpUrl}
			clientPlan={data}
			notice={data.shared ? undefined : t("draft")}
		/>
	);
}
