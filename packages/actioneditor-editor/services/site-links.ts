/**
 * The site's download and "other places to run it" links (/admin → Links,
 * lib/site/links.ts), read once per page from the site's manifest (`links`).
 * Until it arrives, and when it cannot be read, there are none.
 */

import { useEffect, useState } from "react";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { ARTIFACT_SITE_LINKS, type SiteLinks, siteLinksFromManifest } from "@/lib/site/links";

const SITE_MANIFEST_PATH = "/.well-known/action-editor";

let known: SiteLinks | null = null;
let loading: Promise<SiteLinks> | null = null;

export function loadSiteLinks(): Promise<SiteLinks> {
	if (known) return Promise.resolve(known);
	// The Claude artifact has no internet: its links come with it.
	if (isClaudeArtifact()) {
		known = ARTIFACT_SITE_LINKS;
		return Promise.resolve(known);
	}
	loading ??= fetch(SITE_MANIFEST_PATH, { cache: "no-store" })
		.then((r) => (r.ok ? r.json() : null))
		.then((m: { links?: unknown } | null) => siteLinksFromManifest(m?.links))
		.catch(() => ({}))
		.then((links) => {
			known = links;
			return links;
		});
	return loading;
}

/** The site's links; empty until the manifest is read. */
export function useSiteLinks(): SiteLinks {
	const [links, setLinks] = useState<SiteLinks>(() => known ?? {});
	useEffect(() => {
		let live = true;
		void loadSiteLinks().then((l) => live && setLinks(l));
		return () => {
			live = false;
		};
	}, []);
	return links;
}
