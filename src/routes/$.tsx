import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { loadSitePage, SitePageScreen, sitePageHead } from "@/src/screens/site-page";

/**
 * Every address no other route answers: one of the site owner's own pages,
 * such as /press (lib/pages/site.ts, made in /admin → Pages), else the app's
 * 404. The router tries this last, so a page never covers an address of the
 * app's own.
 */
const getSitePage = createServerFn({ method: "GET" })
	.validator((data: { path: string }) => data)
	.handler(async ({ data }) => {
		const page = await loadSitePage(data.path);
		if (page.kind === "redirect") throw redirect({ href: page.to, statusCode: 301 });
		if (page.kind === "missing") throw notFound();
		return page;
	});

export const Route = createFileRoute("/$")({
	loader: ({ params }) => getSitePage({ data: { path: params._splat ?? "" } }),
	head: ({ loaderData: page }) => (page ? sitePageHead(page) : {}),
	component: SitePageRoute,
});

function SitePageRoute() {
	return <SitePageScreen page={Route.useLoaderData()} />;
}
