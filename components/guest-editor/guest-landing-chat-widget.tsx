"use client";

import { useEffect } from "react";
import { GUEST_LANDING_ATTR } from "@/lib/guest/landing-state";
import { CHAT_WIDGET_SELECTORS, closeChatWidget, loadChatWidget } from "@/lib/support-chat/widget";

/**
 * HighLevel's chat widget while the landing page is showing (site setting
 * `supportChatWidgetId`, lib/support-chat/widget.ts). It loads only when the
 * page is open, and closing the page closes and hides it, so the editor never
 * has it. Shown again with the page (actioneditor.com/#about). Renders only
 * the stylesheet that hides it.
 */
export function GuestLandingChatWidget({ widgetId }: { widgetId: string }) {
	useEffect(() => {
		const root = document.documentElement;
		const closed = () => root.getAttribute(GUEST_LANDING_ATTR) === "closed";
		const update = () => {
			if (closed()) closeChatWidget();
			else loadChatWidget(widgetId);
		};
		update();
		const watch = new MutationObserver(update);
		watch.observe(root, { attributes: true, attributeFilter: [GUEST_LANDING_ATTR] });
		return () => watch.disconnect();
	}, [widgetId]);
	const hidden = CHAT_WIDGET_SELECTORS.map((s) => `html[${GUEST_LANDING_ATTR}="closed"] ${s}`).join(",");
	return <style>{`${hidden}{display:none!important}`}</style>;
}
