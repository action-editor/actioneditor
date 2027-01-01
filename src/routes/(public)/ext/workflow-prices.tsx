import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { headFromMetadata } from "@/src/web/metadata";
import { loadWorkflowPrices, WorkflowPricesScreen } from "@/src/screens/workflow-prices";

/**
 * /ext/workflow-prices, the public price page of paid workflow runs. It is in this folder, whose name is not
 * part of the address, because everything in src/routes/ext is shown under the tab bar of the HighLevel pages.
 */
const getWorkflowPrices = createServerFn({ method: "GET" }).handler(async () => loadWorkflowPrices());

export const Route = createFileRoute("/(public)/ext/workflow-prices")({
	loader: () => getWorkflowPrices(),
	head: ({ loaderData }) =>
		headFromMetadata({
			title: loaderData?.tabTitle,
			description: loaderData?.description,
			// Nothing to find here while no paid runs are offered and a workflow run costs nothing itself.
			...(loaderData?.lines.length || loaderData?.run ? {} : { robots: "noindex" }),
		}),
	component: WorkflowPricesRoute,
});

function WorkflowPricesRoute() {
	return <WorkflowPricesScreen {...Route.useLoaderData()} />;
}
