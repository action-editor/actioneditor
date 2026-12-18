import { SUPPORT_CHAT_META } from "@/lib/support-chat/access";
import { refreshSiteSettings, siteSettings, siteSettingsLoaded } from "@/lib/site/settings";

/**
 * Guest editor pages: which audience "Ask our team" has, so a guest's Director
 * can say "sign up to ask" without asking the server.
 * Null when it is off or the owner hides it from people who cannot ask yet. Server only.
 */
export async function supportChatForGuestPage(): Promise<string | null> {
	if (!siteSettingsLoaded()) await refreshSiteSettings().catch(() => undefined);
	const s = siteSettings();
	if (s.supportChat === "off" || !s.supportChatInvite) return null;
	return s.supportChat;
}

/**
 * The front door's landing page: HighLevel's chat widget id when the owner set
 * one (lib/support-chat/widget.ts), else null. Server only.
 */
export async function supportChatWidgetForLanding(): Promise<string | null> {
	if (!siteSettingsLoaded()) await refreshSiteSettings().catch(() => undefined);
	return siteSettings().supportChatWidgetId;
}

export function SupportChatMeta({ audience }: { audience: string | null }) {
	return audience ? <meta name={SUPPORT_CHAT_META} content={audience} /> : null;
}
