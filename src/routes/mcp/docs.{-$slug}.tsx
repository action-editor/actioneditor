import { publicSiteOrigin } from "@/lib/site/public-site";
import { createFileRoute, Link, notFound, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { MCP_DOCS, type McpDocSlug, readMcpDocMarkdown, renamedMcpDocSlug } from "@/lib/mcp/markdown-loader";
import { renderMarkdownToHtml } from "@/lib/mcp/render-markdown";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";

type DocsView =
	/** /mcp/docs: the list of documents. */
	| { view: "index"; docs: { slug: string; name: string; description: string }[] }
	/** /mcp/docs/<slug>: one document, its Markdown rendered on the server. */
	| { view: "doc"; name: string; resourceUri: string; publicUrl: string; html: string };

/**
 * /mcp/docs and /mcp/docs/<slug>: the MCP server's documents, the same text
 * agents read at action-editor://skills/*. The Markdown files are read from
 * disk, on the server. A slug that was renamed goes to its new address for
 * good; an unknown one is not found, as is any address deeper than one slug
 * (no route matches it).
 */
const getMcpDocsPage = createServerFn({ method: "GET" })
	.validator((data: { slug?: string }) => data)
	.handler(async ({ data }): Promise<{ title: string; description: string } & DocsView> => {
		const t = await getTranslations("appPages.mcpDocs");

		if (!data.slug) {
			return {
				title: t("metaTitle"),
				description: t("metaDescription"),
				view: "index",
				docs: MCP_DOCS.map((d) => ({ slug: d.slug, name: d.name, description: d.description })),
			};
		}

		const renamed = renamedMcpDocSlug(data.slug);
		if (renamed) throw redirect({ href: `/mcp/docs/${renamed}`, statusCode: 308 });

		const docSlug = data.slug as McpDocSlug;
		const doc = MCP_DOCS.find((d) => d.slug === docSlug);
		if (!doc) throw notFound();

		const markdown = readMcpDocMarkdown(docSlug);
		return {
			title: `${doc.name} — Extensible Content MCP`,
			description: doc.description,
			view: "doc",
			name: doc.name,
			resourceUri: doc.resourceUri,
			publicUrl: doc.publicUrl,
			html: renderMarkdownToHtml(markdown),
		};
	});

export const Route = createFileRoute("/mcp/docs/{-$slug}")({
	loader: ({ params }) => getMcpDocsPage({ data: { slug: params.slug } }),
	// The documents change only with a deployment.
	staleTime: Number.POSITIVE_INFINITY,
	head: ({ loaderData }) =>
		headFromMetadata(loaderData ? { title: loaderData.title, description: loaderData.description } : null),
	component: McpDocsPage,
});

function McpDocsPage() {
	const t = useTranslations("appPages.mcpDocs");
	const data = Route.useLoaderData();

	if (data.view === "index") {
		return (
			<main className="min-h-screen bg-gray-2 text-gray-12">
				<div className="mx-auto max-w-3xl px-6 py-12">
					<h1 className="text-6 font-bold tracking-tight mb-2">{t("title")}</h1>
					<p className="text-gray-11 text-2 mb-8">
						{t.rich("intro", {
							code: () => <code className="text-1 bg-gray-4 px-1 py-0.5 rounded">action-editor://skills/*</code>,
						})}
					</p>
					<ul className="space-y-3">
						{data.docs.map((doc) => (
							<li key={doc.slug}>
								<Link
									to="/mcp/docs/{-$slug}"
									params={{ slug: doc.slug }}
									className="block rounded-lg border border-gray-6 bg-gray-1 px-4 py-3 hover:border-indigo-7 hover:shadow-sm transition"
								>
									<div className="font-semibold text-gray-12">{doc.name}</div>
									<div className="text-2 text-gray-11 mt-1">{doc.description}</div>
								</Link>
							</li>
						))}
					</ul>
					<p className="text-1 text-gray-11 mt-8">
						{t("endpoint")} <code className="bg-gray-4 px-1 py-0.5 rounded">{publicSiteOrigin()}/api/mcp</code>
					</p>
				</div>
			</main>
		);
	}

	return (
		<main className="min-h-screen bg-gray-2 text-gray-12">
			<div className="mx-auto max-w-3xl px-6 py-12">
				<nav className="text-2 text-gray-11 mb-6">
					<Link to="/mcp/docs/{-$slug}" params={{ slug: undefined }} className="hover:text-indigo-11">
						{t("breadcrumb")}
					</Link>
					<span className="mx-2">/</span>
					<span className="text-gray-12">{data.name}</span>
				</nav>
				<article
					className="mcp-docs prose prose-stone max-w-none
            prose-headings:tracking-tight
            prose-a:text-indigo-11 prose-code:text-2 prose-code:bg-gray-4 prose-code:px-1 prose-code:py-0.5 prose-code:rounded
            prose-pre:bg-gray-12 prose-pre:text-gray-1
            prose-table:text-2"
					// biome-ignore lint/security/noDangerouslySetInnerHtml: our own Markdown files, rendered on the server
					dangerouslySetInnerHTML={{ __html: data.html }}
				/>
				<footer className="mt-10 pt-6 border-t border-gray-6 text-1 text-gray-11 space-y-1">
					<div>
						{t("resourceUri")} <code className="bg-gray-4 px-1 py-0.5 rounded">{data.resourceUri}</code>
					</div>
					<div>
						{t("canonicalUrl")}{" "}
						<a href={data.publicUrl} className="text-indigo-11 hover:underline">
							{data.publicUrl}
						</a>
					</div>
				</footer>
			</div>
		</main>
	);
}
