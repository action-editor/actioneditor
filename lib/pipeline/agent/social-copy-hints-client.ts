/**
 * The Auto CTA hints for a pipeline, read in the browser. A guest session or a
 * local pipeline has no saved settings on the server, so it gets the defaults;
 * so does any failed read.
 */

import { planLineFor } from "@/lib/business/client";
import { planPostsLine } from "@/lib/business/plan";
import { isLocalPipelineId } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { brandWithPlan } from "@/lib/social/pipeline-writing";
import { type SocialCopyHints, socialCopyHintsFromAgent } from "@/lib/pipeline/agent/social-copy-context";

export async function fetchSocialCopyHintsForPipeline(pipelineId: string): Promise<SocialCopyHints & { planLine?: string }> {
	if (!pipelineId || !getEditorHost().libraries.account || isLocalPipelineId(pipelineId)) {
		return socialCopyHintsFromAgent(undefined);
	}
	try {
		const res = await fetch("/api/pipeline-configs", { credentials: "include" });
		if (!res.ok) return socialCopyHintsFromAgent(undefined);
		const { configs } = (await res.json()) as {
			configs?: Array<{ id: string; generation_settings?: Record<string, unknown> }>;
		};
		const config = configs?.find((c) => c.id === pipelineId);
		const settings = config?.generation_settings;
		return { ...socialCopyHintsFromAgent(settings?.agent), planLine: await brandWithPlan(undefined, settings, (id) => planLineFor(id, planPostsLine)) };
	} catch {
		return socialCopyHintsFromAgent(undefined);
	}
}
