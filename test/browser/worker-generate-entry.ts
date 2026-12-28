/**
 * Browser bundle entry for worker-generate.spec.ts: the hidden Generate section a machine's page
 * holds, with the renderer faked (worker-generate-renderer.ts). The spec answers the site's
 * routes and calls the tools with window.__call, as the page's relay does with a claimed job, or
 * with window.__callInPage, as the editor's own AI does with no job behind it. window.__open asks
 * for a pipeline as the relay does before a run of it; window.__noPipeline starts the page with none.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { WorkerPlannerHost } from "../../app/(embeds)/worker/worker-planner-host";
import messages from "../../lib/i18n/messages/en";
import { getMcpRelayHandler, openPipelineGenerateTab } from "../../packages/actioneditor-editor/services/mcp-relay-client";
import { withRelayJob } from "../../packages/actioneditor-editor/services/relay-job-context";

type Answer = { result?: unknown; error?: string };
const w = window as unknown as {
	__ready: () => boolean;
	__call: (tool: string, args: Record<string, unknown>) => Promise<Answer>;
	__callInPage: (tool: string, args: Record<string, unknown>) => Promise<Answer>;
	__open: (pipelineId: string) => Promise<boolean>;
	__noPipeline?: boolean;
};
// As worker-boot.tsx marks a machine's page.
(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker = true;
// Ready as the relay sees it: the section has registered its handlers.
w.__ready = () => !!getMcpRelayHandler("generate_videos_from_clips");
w.__call = (tool, args) => withRelayJob("job-1", () => w.__callInPage(tool, args), tool);
w.__callInPage = async (tool, args) => {
	const handler = getMcpRelayHandler(tool);
	if (!handler) return { error: `no handler for ${tool}` };
	try {
		return { result: await handler(args, () => {}) };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
};

w.__open = openPipelineGenerateTab;

const host = document.createElement("div");
document.body.appendChild(host);
createRoot(host).render(
	React.createElement(
		IntlProvider,
		{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
		React.createElement(WorkerPlannerHost, { pipelineId: w.__noPipeline ? null : "pipe-1" }),
	),
);
