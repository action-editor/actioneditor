/**
 * HighLevel's own chat widget on the landing page: for people with no account, whose words never reach our
 * server. HighLevel's script talks to HighLevel and the message lands in the
 * operator's Conversations inbox. The site setting `supportChatWidgetId` turns
 * it on; it is never loaded in the editor.
 *
 * The embed is HighLevel's "Get Code" snippet: its loader script with the
 * widget's id. The content policy (lib/site/security-headers.ts) trusts a
 * script that the page's own scripts add ('strict-dynamic'), and allows
 * `https:` connections and frames, so the widget needs no change to it.
 *
 * Browser-safe: no imports.
 */

/** HighLevel's loader, and the chat widget's own loader it fetches. */
export const CHAT_WIDGET_LOADER_URL = "https://widgets.leadconnectorhq.com/loader.js";
export const CHAT_WIDGET_RESOURCES_URL = "https://widgets.leadconnectorhq.com/chat-widget/loader.js";

/** On the script element we add, so it is added once. */
export const CHAT_WIDGET_SCRIPT_ATTR = "data-ae-chat-widget";

const WIDGET_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The widget id from what the owner pasted: the id itself, or HighLevel's whole
 * "Get Code" snippet (`data-widget-id="…"`). Null when neither.
 */
export function chatWidgetIdFrom(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	const attr = trimmed.match(/data-widget-id\s*=\s*["']?([A-Za-z0-9_-]{8,64})/i);
	if (attr) return attr[1];
	return WIDGET_ID.test(trimmed) ? trimmed : null;
}

/**
 * Elements the widget puts on the page: its `<chat-widget>` element, and the
 * box of the newer snippet. Hidden with the landing page (see the stylesheet
 * in components/guest-editor/guest-landing-chat-widget.tsx).
 */
export const CHAT_WIDGET_SELECTORS = ["chat-widget", "[data-chat-widget]", "#lc_text-widget"] as const;

type LeadConnector = { chatWidget?: { closeWidget?: () => void; openWidget?: () => void } };

/** Adds HighLevel's loader for this widget, once per page. */
export function loadChatWidget(widgetId: string): void {
	if (typeof document === "undefined" || !WIDGET_ID.test(widgetId)) return;
	if (document.querySelector(`script[${CHAT_WIDGET_SCRIPT_ATTR}]`)) return;
	const script = document.createElement("script");
	script.src = CHAT_WIDGET_LOADER_URL;
	script.async = true;
	script.setAttribute("data-resources-url", CHAT_WIDGET_RESOURCES_URL);
	script.setAttribute("data-widget-id", widgetId);
	script.setAttribute(CHAT_WIDGET_SCRIPT_ATTR, "");
	document.body.appendChild(script);
}

/** Closes the widget's window if it is open (HighLevel's public API). */
export function closeChatWidget(): void {
	try {
		(globalThis as { leadConnector?: LeadConnector }).leadConnector?.chatWidget?.closeWidget?.();
	} catch {
		/* not loaded yet */
	}
}

/** Opens the widget's window (HighLevel's public API). False while its script is still loading. */
export function openChatWidget(): boolean {
	try {
		const open = (globalThis as { leadConnector?: LeadConnector }).leadConnector?.chatWidget?.openWidget;
		if (!open) return false;
		open();
		return true;
	} catch {
		return false;
	}
}

/**
 * The page with nothing but this site's chat widget, its window open
 * (src/routes/help.chat.tsx). /admin of every install shows Action Editor's
 * one in a frame (src/screens/admin-tutorials.tsx).
 */
export const HELP_CHAT_PATH = "/help/chat";
