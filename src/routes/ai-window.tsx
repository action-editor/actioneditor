import { createFileRoute } from "@tanstack/react-router";
import { AiWindowHostView } from "@/src/browser-only";

/**
 * The isolated pop-out that runs in-browser AI for the embedded app. Served
 * with COOP/COEP (src/site-rules.ts) so it is cross-origin isolated: threads for
 * wllama and exact memory. Opened by lib/browser-ai/ai-window.ts on a click.
 */
export const Route = createFileRoute("/ai-window")({
	head: () => ({
		meta: [{ title: "AI window · Extensible Content" }, { name: "robots", content: "noindex, nofollow" }],
	}),
	component: AiWindowRoute,
});

function AiWindowRoute() {
	return <AiWindowHostView />;
}
