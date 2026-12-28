import { createFileRoute } from "@tanstack/react-router";
import { WorkerBoot, WorkerPlannerHost, WorkerPlannerMount } from "@/src/browser-only";
import { getWorkerSessionUser } from "@/src/screens/worker-session";
import { searchText } from "@/src/search";

/**
 * /worker — Headless-worker surface loaded by the SaladCloud controller.
 *
 * Reached only after `/worker/authorize` has verified a worker token and set the
 * signed `ae_session` cookie. This page confirms that cookie, then boots the
 * relay (default handlers) and the planner of the pipeline a run is for, so the
 * generate_* tools are served too.
 *
 * If the cookie is missing (someone hit /worker directly), we render nothing
 * actionable — the relay only ever runs for a cookie-authenticated user.
 */
export const Route = createFileRoute("/worker/")({
	validateSearch: (search: Record<string, unknown>) => ({
		// An experience id an older address still carries is not read.
		pipelineId: searchText(search.pipelineId),
		instanceId: searchText(search.instanceId),
		// Present when the box opened this page for one editor session. The page then
		// holds that template and claims only its jobs — the worker equivalent of a
		// hidden session realm in a browser tab.
		sessionId: searchText(search.sessionId),
		templateId: searchText(search.templateId),
	}),
	loader: () => getWorkerSessionUser(),
	component: WorkerPage,
});

function WorkerPage() {
	const { userId } = Route.useLoaderData();
	const { pipelineId, instanceId, sessionId, templateId } = Route.useSearch();

	if (!userId) {
		return (
			<div style={{ fontFamily: "monospace", padding: 12 }}>
				worker not authorized — visit /worker/authorize?token=… first
			</div>
		);
	}

	return (
		<>
			<WorkerBoot
				userId={userId}
				instanceId={instanceId ?? null}
				sessionId={sessionId ?? null}
				templateId={templateId ?? null}
			/>
			{/* A page that holds one edit keeps the pipeline it was opened for; the main page opens the ones its runs need. */}
			{sessionId ? (
				pipelineId ? <WorkerPlannerMount pipelineId={pipelineId} /> : null
			) : (
				<WorkerPlannerHost pipelineId={pipelineId ?? null} />
			)}
		</>
	);
}
