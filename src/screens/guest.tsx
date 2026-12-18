import { BrowserAiBoot } from "@/src/browser-only";
import { notFound, redirect, useRouter } from "@tanstack/react-router";
import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { GuestEditorPage } from "@/components/guest-editor/guest-editor-page";
import { GuestLanding, guestLandingMetadata } from "@/components/guest-editor/guest-landing";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { isDesktopBuild } from "@/lib/editor/session";
import { BrowserPluginsMeta, browserPluginsForPage } from "@/lib/site/browser-plugins-page";
import type { LearnedHelpFact } from "@/lib/help/learned";
import { approvedHelpFacts } from "@/lib/help/learned-store";
import { LearnedHelpFactsScript } from "@/lib/help/page";
import { SupportChatMeta, supportChatForGuestPage, supportChatWidgetForLanding } from "@/lib/support-chat/page";
import { internalUserHasEditorAccess } from "@/lib/plan/entitlements";
import { type HomepageIdentity, homepageIdentity } from "@/lib/pages/homepage-identity";
import { homepageHasEditor } from "@/lib/pages/kinds";
import { homepageSiteForRequest, requestLocale, savedHomepageEntry } from "@/lib/pages/store";
import type { PageBlock } from "@/lib/pages/types";
import { guestEditorEnabled, isActionEditorSurface } from "@/sites";
import { headFromMetadata } from "@/src/web/metadata";

/**
 * actioneditor.com/ (and /guest/<local template id>): the live editor with
 * nobody signed in. No session, no Supabase: everything the editor needs
 * is in this browser, and every API call is answered 401 by the guest fetch
 * guard. A returning account goes to its own editor instead.
 *
 * On the front door the editor runs inside the landing page until that is
 * closed once (components/guest-editor/guest-landing.tsx): the editor's own
 * HTML is one line until its JavaScript runs, so the page around it is what
 * says what this is. Closed, the editor is the whole window, as it always is
 * on a local template's address.
 *
 * Two routes show it: /guest/{templateId} and, on actioneditor.com, the root.
 *
 * A homepage whose owner hid or removed its Live editor block (/admin →
 * Pages) is an ordinary page at the root instead (src/screens/homepage.tsx),
 * and /guest is then the editor alone,
 * the whole window, where that page's "Open the editor" buttons lead.
 */

export type GuestPageData = {
	/** The front door, with the landing page around the editor. */
	landing: boolean;
	/** Whose page it is, for the front door's title, share card and structured data (lib/pages/homepage-identity.ts); null elsewhere. */
	identity: HomepageIdentity | null;
	/** The owner switched on plugins in this site's web editor (D35). */
	browserPlugins: boolean;
	/** "Ask our team" audience for a guest's Director (lib/support-chat/page.tsx). */
	supportChat: string | null;
	/** Help facts the site owner approved, for a guest's Director (lib/help/page.tsx). */
	helpFacts: LearnedHelpFact[];
	/** HighLevel's chat widget on the landing page (site setting `supportChatWidgetId`). */
	chatWidgetId: string | null;
	/** The homepage the site's owner saved in the reader's language (/admin → Pages); null: the page as written. */
	homepage: PageBlock[] | null;
};

/** What the page needs from the request. Answers not-found or a redirect by throwing. */
export const loadGuestPage = createServerOnlyFn(
	async (data: { templateId?: string; site?: string }): Promise<GuestPageData> => {
		const host = getRequestHeader("host") ?? "";
		if (!guestEditorEnabled() || !isActionEditorSurface(host, data.site)) throw notFound();

		// A failed session check (Supabase down, a cookie that will not read) is
		// a guest, not a server error: the guest editor still opens.
		// The desktop app's bundled copy has no accounts to check (no Supabase,
		// no cookie it could read), so it never looks.
		const desktop = isDesktopBuild();
		let hasEditorAccount = false;
		try {
			const sessionUserId = desktop ? null : await readFirstPartyInternalUserId();
			hasEditorAccount = Boolean(sessionUserId && (await internalUserHasEditorAccess(sessionUserId)));
		} catch (err) {
			console.error("[guest] session check failed", err);
		}
		if (hasEditorAccount) throw redirect({ href: "/app" });

		// The front door describes the product in its title, description and
		// share card. A local template's address is one browser's own work, and
		// the desktop app's window is not a page anyone finds or shares: both
		// keep the site's title. So does /guest when the homepage is an ordinary
		// page without the editor: there the editor is the whole window.
		const locale = await requestLocale();
		const saved = !desktop && !data.templateId ? await savedHomepageEntry(locale) : null;
		const landing = saved !== null && homepageHasEditor(saved.blocks);
		return {
			landing,
			identity: landing && saved ? homepageIdentity(await homepageSiteForRequest(), saved.details) : null,
			browserPlugins: await browserPluginsForPage(),
			supportChat: await supportChatForGuestPage(),
			helpFacts: desktop ? [] : await approvedHelpFacts(),
			chatWidgetId: landing ? await supportChatWidgetForLanding() : null,
			homepage: landing && saved ? saved.blocks : null,
		};
	},
);

export const getGuestPage = createServerFn({ method: "GET" })
	.validator((data: { templateId?: string; site?: string }) => data)
	.handler(({ data }) => loadGuestPage(data));

export function guestHead(data: GuestPageData | undefined) {
	return data?.identity ? headFromMetadata(guestLandingMetadata(data.identity)) : {};
}

export function GuestPage({
	templateId,
	landing,
	browserPlugins = false,
	supportChat = null,
	helpFacts = [],
	chatWidgetId = null,
	homepage = null,
	identity = null,
}: {
	templateId: string | null;
	landing: boolean;
	browserPlugins?: boolean;
	supportChat?: string | null;
	helpFacts?: LearnedHelpFact[];
	chatWidgetId?: string | null;
	homepage?: PageBlock[] | null;
	identity?: HomepageIdentity | null;
}) {
	// The request's script nonce (src/router.tsx), for the landing page's boot script.
	const nonce = useRouter().options.ssr?.nonce;
	const editor = (
		<>
			<BrowserPluginsMeta on={browserPlugins} />
			<SupportChatMeta audience={supportChat} />
			<LearnedHelpFactsScript facts={helpFacts} />
			{/* In-browser AI: the ledger of loaded models for this tab (local LLM,
			    Whisper, TTS), the same as a signed-in editor gets from its layout. */}
			<BrowserAiBoot guest />
			<GuestEditorPage templateId={templateId} />
		</>
	);
	// A local template's address, or the desktop app: the editor is the whole window.
	if (!landing) {
		return <div className="max-w-[100vw] overflow-x-hidden h-[100dvh] flex flex-col bg-gray-1">{editor}</div>;
	}
	// The front door: what Action Editor is, in the HTML the server sends, with
	// the editor in the page's frame (which is the window once the page is closed).
	return (
		<GuestLanding nonce={nonce} chatWidgetId={chatWidgetId} blocks={homepage} identity={identity ?? undefined}>
			<div className="max-w-[100vw] overflow-x-hidden h-full flex flex-col bg-gray-1">{editor}</div>
		</GuestLanding>
	);
}
