/**
 * Whose homepage this is: its name, address, title, description and share
 * picture, the MCP address its features card shows, and its support address.
 * Client-safe and pure: the server works out the site it is serving
 * (lib/pages/store.ts homepageSiteForRequest) and passes the result down, so
 * nothing here reads the environment or the request.
 *
 * Every site gets its own: its name (lib/site/name.ts), its address and its support address
 * (/admin → Site). The owner's saved details (/admin → Pages → Homepage, per language) win.
 * The project's own site (lib/site/project-home.ts) also has a bundled share picture.
 */

import { isProjectHome, PROJECT_HOME } from "@/lib/site/project-home";
import type { PageDetails } from "./details";
import { safeEmail } from "./fields";

/** The project's own front door: the base of its bundled share image. */
export const GUEST_LANDING_URL = `${PROJECT_HOME}/`;

/** What the software does, for any site whose owner has written no description. */
export const GUEST_LANDING_DESCRIPTION =
	"Turn long videos into captioned short-form clips and schedule them across your social accounts. Edit in your browser, or let ChatGPT, Claude, or Gemini run it.";

/** The project site's share card picture: a screenshot of its editor, with its logo. Never another install's. */
const ACTION_EDITOR_IMAGE = {
	url: `${GUEST_LANDING_URL}landing/og.jpg`,
	width: 1200,
	height: 630,
	alt: "The Action Editor workspace: a video preview, the timeline, and the pipeline panel",
};

/** The site a homepage is served on, worked out on the server for each request. */
export interface HomepageSite {
	/** The project's own site (lib/site/project-home.ts): it has the bundled share picture. */
	actionEditor: boolean;
	/** The site's default share picture (/admin → Design), for a homepage without its own. */
	sharePicture?: string | null;
	/** "https://host" without a slash, or null when nothing names it (then no canonical address is given). */
	origin: string | null;
	name: string;
	/** The footer's Contact support address; null: no such link. */
	supportEmail: string | null;
	/**
	 * Where "Open the editor" goes from a page without the live editor on it:
	 * the guest editor as the whole window ("/guest"), or null where there is
	 * none (guest mode off, or a host that does not serve it): sign-in.
	 */
	editorHref: string | null;
}

/** What the homepage's head, structured data and features card say. */
export interface HomepageIdentity {
	name: string;
	/** The canonical address ("https://host/"), or null: left out. */
	url: string | null;
	/** The browser tab's title and the share card's. */
	title: string;
	description: string;
	/** Always an absolute address; null: no share picture. */
	image: { url: string; alt: string; width?: number; height?: number } | null;
	mcpUrl: string;
	supportEmail: string | null;
}

/**
 * The site for one request. `host`: the host the request was made to; `origin`: the install's
 * own origin (lib/site/app-origin.ts: the build, then /admin → Site, then the request).
 */
export function homepageSite(input: {
	host: string;
	origin: string | null;
	name: string;
	/** The site's support address (/admin → Site, else `SUPPORT_EMAIL`), used only when it is one valid address. */
	supportEmail?: string | null;
	editorHref: string | null;
	/** The site's default share picture (/admin → Design). */
	sharePicture?: string | null;
}): HomepageSite {
	const email = input.supportEmail?.trim() ?? "";
	return {
		actionEditor: isProjectHome(input.origin) || isProjectHome(input.host ? `https://${input.host.replace(/:\d+$/, "")}` : null),
		origin: input.origin,
		name: input.name,
		supportEmail: email && safeEmail(email) ? email : null,
		editorHref: input.editorHref,
		sharePicture: input.sharePicture ?? null,
	};
}

/** The project's own site, for callers with no request (tests, the built-in defaults). */
export const ACTION_EDITOR_SITE: HomepageSite = homepageSite({ host: "", origin: PROJECT_HOME, name: "Action Editor", editorHref: "/guest" });

/** The MCP address an AI client is given on this site (a features block's card). */
export function siteMcpUrl(site: HomepageSite): string {
	return site.origin ? `${site.origin}/api/mcp` : "/api/mcp";
}

/** A saved share picture as an absolute address: an https one as it is, a path on this site against `base`. */
function absolute(src: string, base: string | null): string | null {
	if (/^https:\/\//i.test(src)) return src;
	if (!base || !src.startsWith("/")) return null;
	try {
		return new URL(src, base).href;
	} catch {
		return null;
	}
}

/**
 * The homepage's identity. `details`: what the owner saved for this language
 * (empty fields: the defaults, the site's name for the title).
 */
export function homepageIdentity(site: HomepageSite, details: PageDetails): HomepageIdentity {
	const base = site.origin ? `${site.origin}/` : null;
	const title = details.title || site.name;
	return {
		name: site.name,
		url: base,
		title,
		description: details.description || GUEST_LANDING_DESCRIPTION,
		// actioneditor.com's picture carries its logo, so another install has none until its owner picks one.
		image: details.image
			? withUrl(absolute(details.image, base), title)
			: site.sharePicture
				? withUrl(absolute(site.sharePicture, base), title)
				: site.actionEditor
					? ACTION_EDITOR_IMAGE
					: null,
		mcpUrl: siteMcpUrl(site),
		supportEmail: site.supportEmail,
	};
}

function withUrl(url: string | null, alt: string): HomepageIdentity["image"] {
	return url ? { url, alt } : null;
}

/** actioneditor.com's homepage with nothing saved, for callers with no request. */
export const ACTION_EDITOR_HOMEPAGE: HomepageIdentity = homepageIdentity(ACTION_EDITOR_SITE, { title: "", description: "", image: "" });
