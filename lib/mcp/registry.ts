/**
 * lib/mcp/registry.ts — The single source of truth for MCP tools.
 *
 * Consumed by the remote MCP server (app/api/mcp/route.ts).
 * The in-app AI Director calls the same tools. Show me buttons under a reply
 * open the matching tour step so the user can change that setting themselves.
 *
 * Server-runtime tools carry a `handler`; browser-runtime tools are relayed to
 * a connected browser session (lib/mcp/relay.ts).
 */

import { RUN_ON_PUBLIC_ARG, RUN_ON_SCHEMA, toolTakesRunOn } from "./run-on-arg";
import { SCHEDULABLE_TOOLS, SCHEDULED_FOR_ARG, SCHEDULED_FOR_SCHEMA } from "./scheduled-calls";
import { isIdempotentTool } from "./idempotency";
import { allowMcpTool, type McpCatalog } from "./link-catalog";
import { accountTools } from "./tools/accounts";
import { aiAccountTools } from "./tools/ai-accounts";
import { toolServerTools } from "./tools/tool-servers";
import { queueAddVideoTools } from "./tools/queue-add-video";
import { aiModelTools } from "./tools/ai-models";
import { avatarTools } from "./tools/avatars";
import { clipTools } from "./tools/clips";
import { editorTools } from "./tools/editor";
import { generationTools } from "./tools/generation";
import { guidedTools } from "./tools/guided";

import { handoffTools } from "./tools/handoff";
import { inspirationTools } from "./tools/inspiration";
import { jobTools } from "./tools/jobs";
import { linkTools } from "./tools/links";
import { livestreamTools } from "./tools/livestream";
import { mediaUnderstandTools } from "./tools/media-understand";
import { motionGraphicsTools } from "./tools/motion-graphics";
import { pipelineTools } from "./tools/pipelines";
import { placeTools } from "./tools/places";
import { productLabTools } from "./tools/product-lab";
import { queueTools } from "./tools/queue";
import { rssSourceTools } from "./tools/rss-sources";
import { scheduleTools } from "./tools/schedule";
import { SOCIAL_PLAN_TOOLS, socialBoardTools } from "./tools/social-board";
import { setTools } from "./tools/sets";
import { sourceCardsTools } from "./tools/source-cards";
import { sourceVisionTools } from "./tools/source-vision";
import { sourceTools } from "./tools/sources";
import { storylineTools } from "./tools/storylines";
import { templateComponentTools } from "./tools/template-components";
import { templateTools } from "./tools/templates";
import { transcriptTools } from "./tools/transcripts";
import { videoFormatTools } from "./tools/video-format";
import { websiteSourceTools } from "./tools/website-sources";
import { workerTools } from "./tools/worker";
import { SUPPORT_OPS_TOOLS, workerFleetTools } from "./tools/worker-fleet";
import type { JsonSchema, ToolDef } from "./types";

export const ALL_TOOLS: ToolDef[] = [
	...pipelineTools,
	...sourceTools,
	...sourceCardsTools,
	...rssSourceTools,
	...websiteSourceTools,
	...transcriptTools,
	...mediaUnderstandTools,
	...sourceVisionTools,
	...clipTools,
	...queueTools,
	...scheduleTools,
	...accountTools,
	...aiAccountTools,
	...toolServerTools,
	...queueAddVideoTools,
	...socialBoardTools,
	...handoffTools,
	...aiModelTools,
	...templateTools,
	...editorTools,
	...generationTools,
	...videoFormatTools,
	...jobTools,
	...workerTools,
	...workerFleetTools,
	...livestreamTools,
	...avatarTools,
	...placeTools,
	...setTools,
	...storylineTools,
	...inspirationTools,
	...templateComponentTools,
	...motionGraphicsTools,
	...productLabTools,
	...linkTools,
	...guidedTools,
];

// Every tool that queues GPU or render work takes an idempotencyKey (the route
// returns the job already started for a repeat within 24h, lib/mcp/idempotency.ts).
// Added here once so the schema, the validator and tools/list all agree.
for (const t of ALL_TOOLS) {
	if (!isIdempotentTool(t.name, t.longRunning)) continue;
	const props = (t.inputSchema.properties ??= {});
	if (!("idempotencyKey" in props)) {
		props.idempotencyKey = {
			type: "string",
			description:
				"Any string you choose; a repeat call with the same key within 24h returns the job already started instead of rendering again.",
		};
	}
}

const TOOLS_BY_NAME = new Map<string, ToolDef>(
	ALL_TOOLS.map((t) => [t.name, t]),
);

export function getTool(name: string): ToolDef | undefined {
	return TOOLS_BY_NAME.get(name);
}

/** The MCP `tools/list` payload (name/description/inputSchema + outputSchema). */
export const SUPPORT_LIVESTREAM_TOOLS = new Set([
	"livestream_status",
	"livestream_start",
	"livestream_stop",
	"livestream_set_template",
	"livestream_set_idle",
	"livestream_captions",
	"livestream_speak",
	"livestream_speak_queue",
	"livestream_speak_cancel",
]);

/**
 * Whether `tools/list` carries each tool's `outputSchema`. Off by default: the
 * schemas are a third of the list (211KB of 646KB measured 2026-11-02), 243 of
 * 366 are unique so nothing dedupes, and the route keeps validating results
 * against the registry copy either way (structuredContent is still sent).
 * MCP_ADVERTISE_OUTPUT_SCHEMA=1 turns them back on for a client that needs
 * them.
 */
export function advertiseOutputSchemaByDefault(): boolean {
	return process.env.MCP_ADVERTISE_OUTPUT_SCHEMA === "1";
}

export function listToolDescriptors(opts?: {
	includeLivestream?: boolean;
	includeSupportOps?: boolean;
	catalog?: McpCatalog;
	/** Override the env default for the output-schema advertisement. */
	advertiseOutputSchema?: boolean;
}) {
	const includeLivestream = opts?.includeLivestream !== false;
	const includeSupportOps = opts?.includeSupportOps ?? includeLivestream;
	const catalog = opts?.catalog ?? "full";
	const withOutput =
		opts?.advertiseOutputSchema ?? advertiseOutputSchemaByDefault();
	return ALL_TOOLS.filter((t) => {
		if (!allowMcpTool(catalog, t.name)) return false;
		if (SUPPORT_LIVESTREAM_TOOLS.has(t.name) && !includeLivestream)
			return false;
		if (SUPPORT_OPS_TOOLS.has(t.name) && !includeSupportOps) return false;
		if (SOCIAL_PLAN_TOOLS.has(t.name) && !includeSupportOps) return false;
		return true;
	}).map((t) => ({
		name: t.name,
		description: t.description,
		inputSchema: withRunOnArg(t.name, SCHEDULABLE_TOOLS.has(t.name) ? withScheduledFor(t.inputSchema) : t.inputSchema),
		...(withOutput && t.outputSchema ? { outputSchema: t.outputSchema } : {}),
	}));
}

export { SUPPORT_OPS_TOOLS, SOCIAL_PLAN_TOOLS };

/** A tool that can wait also takes `scheduledFor` (lib/mcp/scheduled-calls.ts). */
function withScheduledFor(schema: JsonSchema): JsonSchema {
	if (!schema.properties || SCHEDULED_FOR_ARG in schema.properties) return schema;
	return { ...schema, properties: { ...schema.properties, [SCHEDULED_FOR_ARG]: SCHEDULED_FOR_SCHEMA } };
}

/** A tool that can run in more than one place also takes `runOn` (lib/mcp/run-on-arg.ts). */
function withRunOnArg(name: string, schema: JsonSchema): JsonSchema {
	if (!schema.properties || RUN_ON_PUBLIC_ARG in schema.properties || !toolTakesRunOn(name)) return schema;
	return { ...schema, properties: { ...schema.properties, [RUN_ON_PUBLIC_ARG]: RUN_ON_SCHEMA } };
}

/** Names of tools that must be relayed to a connected browser session. */
export const BROWSER_TOOL_NAMES = new Set(
	ALL_TOOLS.filter((t) => t.runtime === "browser").map((t) => t.name),
);
