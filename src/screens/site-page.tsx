import { createServerOnlyFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { SitePage } from "@/components/pages/site-page";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { requestPublicOrigin } from "@/lib/auth/request-host";
import { type PublicSitePage, publicSitePage } from "@/lib/pages/site";
import { siteSettings } from "@/lib/site/settings";
import { headFromMetadata } from "@/src/web/metadata";

/**
 * One of the site owner's own pages (lib/pages/site.ts, made in /admin →
 * Pages), for the routes that show one: any free address (src/routes/$.tsx)
 * and /privacy.
 */

/** `sharePicture`: the site's default (/admin → Design), for a page without its own. */
export type SitePageData = Extract<PublicSitePage, { kind: "page" }> & { origin: string; sharePicture: string | null };

/** The page at an address as this visitor may see it, with the origin its links are written for. */
export const loadSitePage = createServerOnlyFn(async (path: string): Promise<SitePageData | Exclude<PublicSitePage, { kind: "page" }>> => {
	const page = await publicSitePage(path, () => readFirstPartyInternalUserId().catch(() => null));
	return page.kind === "page" ? { ...page, origin: requestPublicOrigin(getRequest()), sharePicture: siteSettings().design?.sharePicture ?? null } : page;
});

export function sitePageHead(page: SitePageData) {
	const url = `${page.origin}/${page.path}`;
	const own = page.image || page.sharePicture;
	const image = own ? new URL(own, page.origin).href : undefined;
	const card = { title: page.title, ...(page.description ? { description: page.description } : {}), ...(image ? { images: [{ url: image }] } : {}) };
	return headFromMetadata({
		title: page.title,
		description: page.description || undefined,
		...(page.draft ? { robots: "noindex" } : { alternates: { canonical: url } }),
		openGraph: { type: "website", url, ...card },
		twitter: { card: image ? "summary_large_image" : "summary", ...card },
	});
}

export function SitePageScreen({ page }: { page: SitePageData }) {
	return (
		<SitePage
			path={`/${page.path}`}
			title={page.title}
			blocks={page.blocks}
			header={page.header}
			footer={page.footer}
			draft={page.draft}
			openHref={page.links.openHref}
			mcpUrl={page.links.mcpUrl}
		/>
	);
}
