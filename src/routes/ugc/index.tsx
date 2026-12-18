import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { UgcIndexClient } from "@/app/(shared)/ugc/ugc-index-client";
import ugcCss from "@/app/(shared)/ugc/ugc.css?url";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";
import { requestBrandName } from "@/src/screens/shared-brand";

/** /ugc: where a UGC distribution plan is opened or started by its name. */
const getUgcIndex = createServerFn({ method: "GET" }).handler(async () => {
	const brand = requestBrandName();
	const t = await getTranslations("appPages.metadata");
	return {
		brand,
		title: t("ugcIndexTitle", { brand }),
		description: t("ugcIndexDescription", { brand }),
	};
});

export const Route = createFileRoute("/ugc/")({
	loader: () => getUgcIndex(),
	head: ({ loaderData }) => {
		const head = headFromMetadata(
			loaderData ? { title: loaderData.title, description: loaderData.description } : null,
		);
		return { ...head, links: [...head.links, { rel: "stylesheet", href: ugcCss }] };
	},
	component: UgcIndexPage,
});

function UgcIndexPage() {
	const { brand } = Route.useLoaderData();
	return <UgcIndexClient brand={brand} />;
}
