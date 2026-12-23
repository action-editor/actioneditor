import "@/app/(marketing)/docs-article.css";
import { createFileRoute, Link, notFound, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { OpenSourceLink } from "@/components/open-source-link";
import { DEVELOPER_DOC_GROUPS, DEVELOPER_DOCS_INDEX, DEVELOPER_DOCS_PATH, type DeveloperDocGroup } from "@/lib/developers/docs";
import { type DeveloperDocNavItem, type DeveloperDocPage, loadDeveloperDocPage } from "@/lib/developers/page";
import { getTranslations } from "@/src/web/intl-server";
import { headFromMetadata } from "@/src/web/metadata";

/**
 * /developers and /developers/<slug>: the developer documentation, how the
 * app is extended and a reference page per feature (lib/developers/docs.ts
 * lists the pages; their text is docs/developers/<slug>.md, rendered on the
 * server). An unknown slug is not found, as is any address deeper than one
 * slug (no route matches it).
 */
const getDeveloperDocPage = createServerFn({ method: "GET" })
	.validator((data: { slug?: string }) => data)
	.handler(async ({ data }): Promise<DeveloperDocPage & { metaTitle: string }> => {
		// The overview has one address, /developers.
		if (data.slug === DEVELOPER_DOCS_INDEX) throw redirect({ href: DEVELOPER_DOCS_PATH, statusCode: 308 });
		const page = loadDeveloperDocPage(data.slug || DEVELOPER_DOCS_INDEX);
		if (!page) throw notFound();
		const t = await getTranslations("appPages.developerDocs");
		return { ...page, metaTitle: page.slug === DEVELOPER_DOCS_INDEX ? t("metaTitle") : `${page.title} — ${t("metaTitle")}` };
	});

export const Route = createFileRoute("/developers/{-$slug}")({
	loader: ({ params }) => getDeveloperDocPage({ data: { slug: params.slug } }),
	// The pages change only with a deployment.
	staleTime: Number.POSITIVE_INFINITY,
	head: ({ loaderData }) =>
		headFromMetadata(loaderData ? { title: loaderData.metaTitle, description: loaderData.description } : null),
	component: DeveloperDocsPage,
});

function DocsNav({ nav, current }: { nav: DeveloperDocNavItem[]; current: string }) {
	const t = useTranslations("appPages.developerDocs");
	const groupLabel: Record<DeveloperDocGroup, string> = {
		overview: t("groups.overview"),
		guides: t("groups.guides"),
		reference: t("groups.reference"),
	};
	return (
		<nav aria-label={t("navLabel")} className="space-y-5 text-2">
			{DEVELOPER_DOC_GROUPS.map((group) => (
				<div key={group}>
					<div className="mb-1.5 text-1 font-semibold uppercase tracking-wide text-gray-10">{groupLabel[group]}</div>
					<ul className="space-y-0.5">
						{nav
							.filter((item) => item.group === group)
							.map((item) => {
								const active = item.slug === current;
								return (
									<li key={item.slug}>
										<Link
											to="/developers/{-$slug}"
											params={{ slug: item.slug === DEVELOPER_DOCS_INDEX ? undefined : item.slug }}
											// /developers is the start of every page's address: only its own page marks it current.
											activeOptions={{ exact: true }}
											aria-current={active ? "page" : undefined}
											className={
												active
													? "block rounded-md bg-indigo-4 px-2.5 py-1.5 font-medium text-indigo-11"
													: "block rounded-md px-2.5 py-1.5 text-gray-11 hover:bg-gray-4 hover:text-gray-12"
											}
										>
											{item.title}
										</Link>
									</li>
								);
							})}
					</ul>
				</div>
			))}
		</nav>
	);
}

function DeveloperDocsPage() {
	const t = useTranslations("appPages.developerDocs");
	const data = Route.useLoaderData();
	const currentTitle = data.nav.find((item) => item.slug === data.slug)?.title ?? data.title;

	return (
		<main className="min-h-screen bg-gray-2 text-gray-12">
			<div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 md:grid md:grid-cols-[15rem_minmax(0,1fr)] md:gap-10 md:py-12 lg:grid-cols-[15rem_minmax(0,1fr)_13rem]">
				{/* Below `md` (1024px here: app/theme/tailwind.css) the page list folds away above the article. */}
				<details className="mb-6 rounded-lg border border-gray-6 bg-gray-1 md:hidden" data-developer-docs-menu>
					<summary className="cursor-pointer select-none px-4 py-3 text-2 font-medium">
						{t("navLabel")}: <span className="text-gray-11">{currentTitle}</span>
					</summary>
					<div className="border-t border-gray-6 px-3 py-4">
						<DocsNav nav={data.nav} current={data.slug} />
						<OpenSourceLink className="mt-5 px-2.5 text-gray-11" />
					</div>
				</details>

				<aside className="hidden md:block" data-developer-docs-sidebar>
					<div className="sticky top-6 max-h-[calc(100vh-3rem)] overflow-y-auto pr-2">
						<div className="mb-4 text-3 font-bold tracking-tight">{t("navLabel")}</div>
						<DocsNav nav={data.nav} current={data.slug} />
						{/* The code these pages describe: its repository. */}
						<OpenSourceLink className="mt-5 px-2.5 text-gray-11" />
					</div>
				</aside>

				<article
					className="docs-article min-w-0 max-w-3xl"
					// biome-ignore lint/security/noDangerouslySetInnerHtml: our own Markdown files, rendered on the server
					dangerouslySetInnerHTML={{ __html: data.html }}
				/>

				{data.headings.length > 1 ? (
					<aside className="hidden lg:block" data-developer-docs-toc>
						<nav aria-label={t("onThisPage")} className="sticky top-6 max-h-[calc(100vh-3rem)] overflow-y-auto text-1">
							<div className="mb-2 font-semibold uppercase tracking-wide text-gray-10">{t("onThisPage")}</div>
							<ul className="space-y-1.5 border-l border-gray-6">
								{data.headings.map((heading) => (
									<li key={heading.id}>
										<a href={`#${heading.id}`} className="-ml-px block border-l border-transparent pl-3 text-gray-11 hover:border-indigo-8 hover:text-gray-12">
											{heading.text}
										</a>
									</li>
								))}
							</ul>
						</nav>
					</aside>
				) : null}
			</div>
		</main>
	);
}
