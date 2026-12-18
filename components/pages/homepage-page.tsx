/**
 * The homepage without its live editor ("page-only", lib/pages/kinds.ts
 * homepageHasEditor): an ordinary page at "/", drawn like the owner's other
 * pages (components/pages/site-page.tsx), whose "Open the editor" buttons
 * lead to the editor on its own (`editorHref`, the whole window at /guest) or,
 * with none, to sign-up. The editor is never mounted here, so none of it is
 * downloaded, and the landing page's closed state (lib/guest/landing-state.ts)
 * has nothing to hide: "/" shows this page to every browser.
 *
 * Rendered on the server (src/routes/index.tsx), so the copy and the
 * structured data are in the HTML, and in the /admin → Pages preview.
 */

import { useTranslations } from "use-intl";
import { landingJsonLd } from "@/components/guest-editor/guest-landing";
import { GuestLandingChatWidget } from "@/components/guest-editor/guest-landing-chat-widget";
import { AGENT_LINK_FORWARD_SCRIPT } from "@/lib/agent-bridge/protocol";
import type { HomepageIdentity } from "@/lib/pages/homepage-identity";
import { homepageSeed } from "@/lib/pages/homepage-seed";
import type { PageBlock } from "@/lib/pages/types";
import { SitePage } from "./site-page";

export function HomepagePage({
	blocks,
	identity,
	editorHref,
	chatWidgetId = null,
	preview = false,
	nonce,
}: {
	/** The saved homepage, with no shown live editor. */
	blocks: PageBlock[];
	identity: HomepageIdentity;
	/** "/guest", or null for sign-up (guest mode off). */
	editorHref: string | null;
	chatWidgetId?: string | null;
	/** In /admin's preview: no structured data, no chat widget. */
	preview?: boolean;
	/** The request's script nonce, for the script that sends an agent's pairing link on to the editor. */
	nonce?: string;
}) {
	const t = useTranslations("guest.landing");
	const seed = homepageSeed((key) => t(key as never), { name: identity.name, supportEmail: identity.supportEmail });
	// The page's own header and footer (hidden: none); without one, the built-in page's, as on the editor's homepage.
	const chrome = (type: "header" | "footer") => {
		const block = blocks.find((b) => b.type === type) ?? seed.find((b) => b.type === type);
		return block && !block.hidden ? block : null;
	};
	return (
		<>
			{editorHref && !preview ? (
				// biome-ignore lint/security/noDangerouslySetInnerHtml: a constant from lib/agent-bridge/protocol.ts, no input in it
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: AGENT_LINK_FORWARD_SCRIPT }} />
			) : null}
			{preview ? null : (
				// biome-ignore lint/security/noDangerouslySetInnerHtml: JSON built from the site's own details, with "<" escaped
				<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: landingJsonLd(identity) }} />
			)}
			{chatWidgetId && !preview ? <GuestLandingChatWidget widgetId={chatWidgetId} /> : null}
			<SitePage
				path={preview ? undefined : "/"}
				title={identity.name}
				blocks={blocks.filter((b) => !b.hidden && b.type !== "header" && b.type !== "footer" && b.type !== "editor")}
				header={chrome("header")}
				footer={chrome("footer")}
				openHref={editorHref}
				mcpUrl={identity.mcpUrl}
			/>
		</>
	);
}
