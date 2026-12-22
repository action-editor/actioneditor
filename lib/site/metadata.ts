import { siteName } from "@/lib/site/name";
import { site } from "@/sites";

export type SiteMetadata = {
	title: string;
	description: string;
	/** An icon of the site's own, where it is not the app's. */
	icon?: { url: string; type: string };
};

/** The title and description every page starts from, whatever host it was asked on. A page may set its own. */
export function siteMetadataForHost(_rawHost?: string | null): SiteMetadata {
	return { title: siteName(), description: site.metadata.description };
}
