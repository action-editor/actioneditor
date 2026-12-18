import { redirect, useRouter } from "@tanstack/react-router";
import { createServerOnlyFn } from "@tanstack/react-start";
import { guestLandingMetadata } from "@/components/guest-editor/guest-landing";
import { HomepagePage } from "@/components/pages/homepage-page";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { isDesktopBuild } from "@/lib/editor/session";
import { type HomepageIdentity, homepageIdentity } from "@/lib/pages/homepage-identity";
import { homepageHasEditor } from "@/lib/pages/kinds";
import { homepageSiteForRequest, requestLocale, savedHomepageEntry } from "@/lib/pages/store";
import type { PageBlock } from "@/lib/pages/types";
import { internalUserHasEditorAccess } from "@/lib/plan/entitlements";
import { supportChatWidgetForLanding } from "@/lib/support-chat/page";
import { headFromMetadata } from "@/src/web/metadata";

/**
 * The homepage when its owner hid or removed its Live editor block (/admin →
 * Pages): an ordinary page at "/" (src/routes/index.tsx), on every host and
 * with guest mode on or off, drawn by components/pages/homepage-page.tsx. Its
 * "Open the editor" buttons lead to the guest editor alone (/guest,
 * src/screens/guest.tsx) or to sign-in. A homepage that runs the editor is
 * the guest page's landing page, as before.
 */

/** The homepage as an ordinary page (no shown Live editor block), for src/routes/index.tsx. */
export type HomepagePageData = {
	blocks: PageBlock[];
	identity: HomepageIdentity;
	/** Where its "Open the editor" buttons lead: "/guest", or null for sign-up. */
	editorHref: string | null;
	chatWidgetId: string | null;
};

/**
 * The homepage when it is an ordinary page, or null when it runs the editor
 * (the seed, or a saved page with its Live editor block shown), which the
 * front door then shows as before. The desktop app's window is the editor
 * only: nothing saved is read there (savedHomepageEntry). An account with the
 * editor is sent to its own, as from the guest editor.
 */
export const loadHomepagePage = createServerOnlyFn(async (): Promise<HomepagePageData | null> => {
	if (isDesktopBuild()) return null;
	const locale = await requestLocale();
	const saved = await savedHomepageEntry(locale);
	if (!saved.blocks || homepageHasEditor(saved.blocks)) return null;
	let hasEditorAccount = false;
	try {
		const sessionUserId = await readFirstPartyInternalUserId();
		hasEditorAccount = Boolean(sessionUserId && (await internalUserHasEditorAccess(sessionUserId)));
	} catch (err) {
		console.error("[home] session check failed", err);
	}
	if (hasEditorAccount) throw redirect({ href: "/app" });
	const site = await homepageSiteForRequest();
	return {
		blocks: saved.blocks,
		identity: homepageIdentity(site, saved.details),
		editorHref: site.editorHref,
		chatWidgetId: await supportChatWidgetForLanding(),
	};
});

export function homepageHead(data: HomepagePageData) {
	return headFromMetadata(guestLandingMetadata(data.identity));
}

export function HomepageScreen({ data }: { data: HomepagePageData }) {
	const nonce = useRouter().options.ssr?.nonce;
	return <HomepagePage nonce={nonce} blocks={data.blocks} identity={data.identity} editorHref={data.editorHref} chatWidgetId={data.chatWidgetId} />;
}
