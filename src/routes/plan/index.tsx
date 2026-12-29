import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { PlanIndexClient } from "@/app/(shared)/plan/plan-index-client";
import planCss from "@/app/(shared)/plan/plan.css?url";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";
import { requestBrandName } from "@/src/screens/shared-brand";
import { planIndex } from "@/src/screens/shared-plan-server";

/** /plan: where a plan is started or opened by its name, and where people who have some find theirs. */
const getPlanIndex = createServerFn({ method: "GET" }).handler(async () => {
	const brand = requestBrandName();
	const t = await getTranslations("appPages.metadata");
	// On a copy of the site without a database there is still the page.
	const shown = await planIndex().catch((err) => {
		console.error("[/plan]", err);
		return { offer: { signedIn: false, free: false }, plans: [] };
	});
	return {
		brand,
		title: t("planIndexTitle", { brand }),
		description: t("planIndexDescription", { brand }),
		...shown,
	};
});

export const Route = createFileRoute("/plan/")({
	loader: () => getPlanIndex(),
	head: ({ loaderData }) => {
		const head = headFromMetadata(
			loaderData ? { title: loaderData.title, description: loaderData.description } : null,
		);
		return { ...head, links: [...head.links, { rel: "stylesheet", href: planCss }] };
	},
	component: PlanIndexPage,
});

function PlanIndexPage() {
	const { brand, offer, plans } = Route.useLoaderData();
	return <PlanIndexClient brand={brand} offer={offer} plans={plans} />;
}
