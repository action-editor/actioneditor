import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { PlanIndexClient } from "@/app/(shared)/plan/plan-index-client";
import planCss from "@/app/(shared)/plan/plan.css?url";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";
import { requestBrandName } from "@/src/screens/shared-brand";

/** /plan: where a promotion plan is opened or started by its name. */
const getPlanIndex = createServerFn({ method: "GET" }).handler(async () => {
	const brand = requestBrandName();
	const t = await getTranslations("appPages.metadata");
	return {
		brand,
		title: t("planIndexTitle", { brand }),
		description: t("planIndexDescription", { brand }),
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
	const { brand } = Route.useLoaderData();
	return <PlanIndexClient brand={brand} />;
}
