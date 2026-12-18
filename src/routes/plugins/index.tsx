import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { PluginDirectoryView } from "@/components/plugin-directory";
import { loadPluginDirectoryPage } from "@/lib/site/plugin-directory-page";
import { headFromMetadata } from "@/src/web/metadata";

/** /plugins: this site's plugin directory. */
const getPluginDirectoryPage = createServerFn({ method: "GET" }).handler(() => loadPluginDirectoryPage());

export const Route = createFileRoute("/plugins/")({
	loader: () => getPluginDirectoryPage(),
	head: ({ loaderData }) => headFromMetadata(loaderData ? { title: loaderData.title, description: loaderData.description } : null),
	component: PluginDirectoryPage,
});

function PluginDirectoryPage() {
	return <PluginDirectoryView data={Route.useLoaderData()} />;
}
