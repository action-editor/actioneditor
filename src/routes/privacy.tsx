import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { homepageSiteForRequest } from "@/lib/pages/store";
import { loadSitePage, SitePageScreen, sitePageHead } from "@/src/screens/site-page";
import { headFromMetadata } from "@/src/web/metadata";

/**
 * /privacy: the site owner's own privacy policy, a site page at that address
 * (/admin → Pages, lib/pages/site.ts). The route exists so that the address,
 * which sign-in and footers link to, always answers: with nothing published
 * it says the site has no policy yet. The code holds no policy of its own.
 */
const getPrivacy = createServerFn({ method: "GET" }).handler(async () => {
	const page = await loadSitePage("privacy");
	if (page.kind === "page") return { page, support: null };
	return { page: null, support: (await homepageSiteForRequest()).supportEmail };
});

export const Route = createFileRoute("/privacy")({
	loader: () => getPrivacy(),
	head: ({ loaderData: data }) => {
		if (data?.page) return sitePageHead(data.page);
		return headFromMetadata({ title: "Privacy policy", robots: "noindex" });
	},
	component: PrivacyRoute,
});

function PrivacyRoute() {
	const { page, support } = Route.useLoaderData();
	const t = useTranslations("publicPages.sitePage");
	if (page) return <SitePageScreen page={page} />;
	return (
		<main className="min-h-screen bg-gray-1 px-5 py-16 text-gray-12">
			<div className="mx-auto max-w-2xl">
				<h1 className="mb-4 text-7 font-extrabold tracking-tight">{t("privacyTitle")}</h1>
				<p className="text-gray-11">{t("privacyNone")}</p>
				{support ? (
					<p className="mt-4">
						<a className="text-sky-11 underline" href={`mailto:${support}`}>
							{support}
						</a>
					</p>
				) : null}
			</div>
		</main>
	);
}
