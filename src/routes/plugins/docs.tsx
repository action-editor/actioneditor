import "@/app/(marketing)/docs-article.css";
import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { readPluginDocsHtml } from "@/lib/desktop/plugin-docs-page";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";

/**
 * /plugins/docs: the guide for people who write desktop plugins. The Markdown
 * is read and rendered on the server.
 */
const getPluginDocsPage = createServerFn({ method: "GET" }).handler(async () => {
	const t = await getTranslations("appPages.pluginDocs");
	return { title: t("metaTitle"), description: t("metaDescription"), html: readPluginDocsHtml() };
});

export const Route = createFileRoute("/plugins/docs")({
	loader: () => getPluginDocsPage(),
	// The guide changes only with a deployment.
	staleTime: Number.POSITIVE_INFINITY,
	head: ({ loaderData }) =>
		headFromMetadata(loaderData ? { title: loaderData.title, description: loaderData.description } : null),
	component: PluginDocsPage,
});

function PluginDocsPage() {
	const data = Route.useLoaderData();
	return (
		<main className="min-h-screen bg-gray-2 text-gray-12">
			<div className="mx-auto max-w-3xl px-6 py-12">
				<article
					className="docs-article max-w-none"
					// biome-ignore lint/security/noDangerouslySetInnerHtml: our own Markdown file, rendered on the server
					dangerouslySetInnerHTML={{ __html: data.html }}
				/>
			</div>
		</main>
	);
}
