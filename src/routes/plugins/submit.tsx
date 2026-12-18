import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { PluginSubmitView } from "@/components/plugin-submit";
import { loadPluginSubmitPage } from "@/lib/site/plugin-directory-page";
import { headFromMetadata } from "@/src/web/metadata";

/** /plugins/submit: where an author sends a plugin for this site's directory. */
const getPluginSubmitPage = createServerFn({ method: "GET" }).handler(() => loadPluginSubmitPage());

export const Route = createFileRoute("/plugins/submit")({
	loader: () => getPluginSubmitPage(),
	head: ({ loaderData }) => headFromMetadata(loaderData ? { title: loaderData.title, description: loaderData.description } : null),
	component: PluginSubmitPage,
});

function PluginSubmitPage() {
	return <PluginSubmitView data={Route.useLoaderData()} />;
}
