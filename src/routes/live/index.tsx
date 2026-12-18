import { createFileRoute } from "@tanstack/react-router";
import { LiveCompositor } from "@/app/(embeds)/live/live-compositor";
import { getWorkerSessionUser } from "@/src/screens/worker-session";
import { searchText } from "@/src/search";

/**
 * /live — OpenReel wall-clock compositor for livestreamMode=live.
 *
 * Reached after /worker/authorize?next=/live. Does not mount the mcp_jobs
 * relay: a drain claim must not steal this tab.
 */
export const Route = createFileRoute("/live/")({
	validateSearch: (search: Record<string, unknown>) => ({
		pipelineId: searchText(search.pipelineId),
		templateId: searchText(search.templateId),
	}),
	loader: () => getWorkerSessionUser(),
	component: LivePage,
});

function LivePage() {
	const { userId } = Route.useLoaderData();
	const { pipelineId, templateId } = Route.useSearch();
	if (!userId) {
		return (
			<div style={{ fontFamily: "monospace", padding: 12 }}>
				live compositor not authorized — visit /worker/authorize?token=…&next=/live
			</div>
		);
	}
	return <LiveCompositor userId={userId} pipelineId={pipelineId ?? null} templateId={templateId ?? null} />;
}
