"use client";

/**
 * The parts of the site's design (lib/site/design.ts) that pages draw as
 * elements rather than CSS: for now the logo, which a header without one of
 * its own shows. The root route provides it from the saved design, so every
 * page, the /admin previews and the visual editor's canvas see the same one.
 */

import { createContext, useContext } from "react";

export interface SiteLook {
	/** The site's logo, or null: headers without their own show the name as text. */
	logo: string | null;
}

export const SiteLookContext = createContext<SiteLook>({ logo: null });

export function useSiteLook(): SiteLook {
	return useContext(SiteLookContext);
}

/**
 * A header's logo: its own picture, else the site's logo, else its name as
 * text (else nothing). Leads home when `homeHref` is given.
 */
export function HeaderLogo({ logo, alt, homeHref }: { logo: string; alt: string; homeHref?: string }) {
	const site = useSiteLook();
	const src = logo || site.logo;
	const picture = src ? (
		// biome-ignore lint/performance/noImgElement: a 328px copy of the logo, twice the size it is shown at
		<img className="ael-logo" src={src} alt={alt} width={328} height={60} loading="lazy" decoding="async" />
	) : alt ? (
		<span className="ael-name">{alt}</span>
	) : null;
	if (!picture || !homeHref) return picture;
	return (
		<a href={homeHref} aria-label={alt || "Home"}>
			{picture}
		</a>
	);
}
