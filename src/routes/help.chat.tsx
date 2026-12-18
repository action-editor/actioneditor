import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { supportChatWidgetForLanding } from "@/lib/support-chat/page";
import { loadChatWidget, openChatWidget } from "@/lib/support-chat/widget";

/**
 * /help/chat: this site's HighLevel chat widget (site setting
 * `supportChatWidgetId`) and nothing else, its window already open. Any site
 * may frame it (lib/site/security-headers.ts): the /admin of other installs
 * shows actioneditor.com's beside the tutorials (src/screens/admin-tutorials.tsx).
 * It reads no account and must stay that way.
 */
const getHelpChat = createServerFn({ method: "GET" }).handler(async () => ({ widgetId: await supportChatWidgetForLanding() }));

export const Route = createFileRoute("/help/chat")({
	head: () => ({ meta: [{ title: "Chat · Action Editor" }, { name: "robots", content: "noindex, nofollow" }] }),
	loader: () => getHelpChat(),
	component: HelpChatPage,
});

/** How long to wait for HighLevel's script before saying it did not load. */
const WAIT_MS = 20_000;

function HelpChatPage() {
	const t = useTranslations("installSetup.tutorials.chat");
	const { widgetId } = Route.useLoaderData();
	const [state, setState] = useState<"loading" | "open" | "failed">("loading");

	useEffect(() => {
		if (!widgetId) return;
		loadChatWidget(widgetId);
		const started = Date.now();
		const timer = setInterval(() => {
			if (openChatWidget()) setState("open");
			else if (Date.now() - started < WAIT_MS) return;
			else setState("failed");
			clearInterval(timer);
		}, 250);
		return () => clearInterval(timer);
	}, [widgetId]);

	const message = !widgetId ? t("off") : state === "loading" ? t("opening") : state === "failed" ? t("failed") : null;
	return (
		<main className="min-h-screen bg-gray-1 p-4">
			<h1 className="sr-only">{t("title")}</h1>
			{message && (
				<p role="status" className="text-2 text-gray-11">
					{message}
				</p>
			)}
		</main>
	);
}
