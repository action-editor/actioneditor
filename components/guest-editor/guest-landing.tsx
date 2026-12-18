import type { Metadata } from "@/src/web/page-metadata";
import { useTranslations } from "use-intl";
import type { ReactNode } from "react";
import { guestSignInHref } from "@/lib/editor/session";
import { GUEST_LANDING_BOOT_SCRIPT } from "@/lib/guest/landing-state";
import { homepageSeed } from "@/lib/pages/homepage-seed";
import { ACTION_EDITOR_HOMEPAGE, type HomepageIdentity } from "@/lib/pages/homepage-identity";
import { homepageBlocksUsable, homepageHasEditor } from "@/lib/pages/kinds";
import type { PageBlock } from "@/lib/pages/types";
import { UPGRADE_TIERS } from "@/lib/plan/tiers";
import { HomepageBlocks, HomepageChrome } from "@/components/pages/block-views";
import { GuestLandingChatWidget } from "./guest-landing-chat-widget";
import { GuestLandingInput } from "./guest-landing-controls";
import { GUEST_LANDING_CSS } from "./guest-landing-css";

export { GUEST_LANDING_DESCRIPTION, GUEST_LANDING_URL } from "@/lib/pages/homepage-identity";

/**
 * Title, description and share card for the homepage. The root layout's are
 * a name and four words, which is all a link preview or a crawler had.
 *
 * `identity` is worked out on the server for the site being served
 * (lib/pages/homepage-identity.ts) from the title, description and share
 * picture its owner saved for the reader's language (/admin → Pages →
 * Homepage), else the site's name and what the software does. With no address
 * known, none is given.
 */
export function guestLandingMetadata(identity: HomepageIdentity = ACTION_EDITOR_HOMEPAGE): Metadata {
	const images = identity.image ? [identity.image] : null;
	return {
		title: identity.title,
		description: identity.description,
		...(identity.url ? { alternates: { canonical: identity.url } } : {}),
		openGraph: {
			type: "website",
			siteName: identity.name,
			...(identity.url ? { url: identity.url } : {}),
			title: identity.title,
			description: identity.description,
			...(images ? { images } : {}),
		},
		twitter: {
			card: images ? "summary_large_image" : "summary",
			title: identity.title,
			description: identity.description,
			...(images ? { images } : {}),
		},
	};
}

/** A plan's price as schema.org wants it ("20"), read from its label ("$20 / month"). */
function priceOf(label: string): string | null {
	return /^\$(\d+(?:\.\d+)?)/.exec(label)?.[1] ?? null;
}

/** What the product is, for readers that take structured data over prose. */
export function landingJsonLd(identity: HomepageIdentity = ACTION_EDITOR_HOMEPAGE): string {
	const paid = UPGRADE_TIERS.flatMap((tier) => {
		const price = priceOf(tier.priceLabel);
		return price ? [{ "@type": "Offer", name: tier.name, price, priceCurrency: "USD" }] : [];
	});
	const data = {
		"@context": "https://schema.org",
		"@type": "SoftwareApplication",
		name: identity.name,
		...(identity.url ? { url: identity.url } : {}),
		description: identity.description,
		applicationCategory: "MultimediaApplication",
		operatingSystem: "Web browser",
		...(identity.image ? { image: identity.image.url } : {}),
		offers: [{ "@type": "Offer", name: "Free", price: "0", priceCurrency: "USD" }, ...paid],
	};
	// "<" never appears raw, so the block cannot close its own script tag.
	return JSON.stringify(data).replace(/</g, "\\u003c");
}

/**
 * The landing page on actioneditor.com/: what Action Editor is, who it is for
 * and what it costs, with the guest editor itself running in a frame in the
 * hero (`children`), until the page is closed once and the editor takes the
 * whole window.
 *
 * A server component, so all of the copy is in the HTML the server sends. The
 * editor's own HTML is one line until its JavaScript runs ("Loading the
 * editor…"), which is everything a link preview, a search engine or a
 * marketplace's listing check could read before this. It is the same page for
 * every visitor with no account; an account never reaches it (app/(workspace)/guest
 * page.tsx).
 *
 * Closing it sets an attribute on <html> (lib/guest/landing-state.ts) that the
 * stylesheet printed here hides the copy by, and the script printed first sets
 * the same attribute for a browser that closed it before, so it does not
 * flash. The editor is one element throughout: closing only resizes its frame.
 * `nonce` is the request's script nonce, which that script needs under the
 * content policy (lib/site/security-headers.ts). `chatWidgetId`: HighLevel's
 * chat widget while the page is open (site setting `supportChatWidgetId`).
 *
 * Between the header and the footer the page is blocks:
 * `blocks` is the homepage the site's owner
 * saved for the reader's language in /admin → Pages (lib/pages/store.ts).
 * With none saved, it is the starter page with the site's name, in the
 * reader's language (lib/pages/homepage-seed.ts). A homepage without its
 * live editor is not drawn here but as a page of its own
 * (components/pages/homepage-page.tsx). `identity`: whose page it is
 * (structured data, the MCP address, the seed's support link), worked out on
 * the server; actioneditor.com's when not given.
 */
export function GuestLanding({
	children,
	nonce,
	chatWidgetId = null,
	blocks = null,
	identity = ACTION_EDITOR_HOMEPAGE,
}: {
	children: ReactNode;
	nonce?: string;
	chatWidgetId?: string | null;
	blocks?: PageBlock[] | null;
	identity?: HomepageIdentity;
}) {
	const t = useTranslations("guest.landing");
	const signUpHref = guestSignInHref();
	const seed = homepageSeed((key) => t(key as never), { name: identity.name, supportEmail: identity.supportEmail });
	// A homepage without a shown live editor is drawn by components/pages/homepage-page.tsx, never here.
	const page = blocks && homepageBlocksUsable(blocks) && homepageHasEditor(blocks) ? blocks : seed;
	const context = { signUpHref, mcpUrl: identity.mcpUrl, pagePath: "/" };
	return (
		<>
			{/* biome-ignore lint/security/noDangerouslySetInnerHtml: a constant from lib/guest/landing-state.ts, no input in it */}
			<script nonce={nonce} dangerouslySetInnerHTML={{ __html: GUEST_LANDING_BOOT_SCRIPT }} />
			{/* biome-ignore lint/security/noDangerouslySetInnerHtml: a constant stylesheet; as text React would escape its quotes */}
			<style dangerouslySetInnerHTML={{ __html: GUEST_LANDING_CSS }} />
			{/* biome-ignore lint/security/noDangerouslySetInnerHtml: JSON built here from constants, with "<" escaped */}
			<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: landingJsonLd(identity) }} />
			<div className="ael" data-guest-landing-box="">
				<GuestLandingInput />
				{chatWidgetId ? <GuestLandingChatWidget widgetId={chatWidgetId} /> : null}
				{/* Landmarks: the header and footer are the page's banner and contentinfo, and
				    <main> holds the rest, the editor's frame included, so it is still the main
				    region once the page is closed and the editor fills the window. */}
				<HomepageChrome type="header" blocks={page} fallback={seed} context={context} />

				<main>
					<HomepageBlocks blocks={page} context={context} editor={children} />
				</main>

				<HomepageChrome type="footer" blocks={page} fallback={seed} context={context} />
			</div>
		</>
	);
}
