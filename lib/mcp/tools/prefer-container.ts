/**
 * lib/mcp/tools/prefer-container.ts — The `preferContainer` argument, declared
 * once for every tool that honors it.
 *
 * Routing (`shouldPreferContainer`) reads `args.preferContainer` for ANY
 * browser-runtime tool, but a strict MCP client validates a call against the
 * declared input schema and drops what isn't there. So a tool that omits it is
 * one an agent cannot actually force onto the worker — which is how
 * `ai_preview_voice` / `ai_create_cloned_voice` ended up reachable only through
 * whichever tab happened to be open, including a tab whose bundle had gone
 * stale. Declaring it is the whole fix; the routing half already worked.
 */

import type { JsonSchemaNode } from "../types";

/**
 * Why this is deliberately unattractive: authoring is meant to run on the user's
 * own machine, and that browser-first default *is* the cost control — Clore
 * GPUs are ours and the user's tab is theirs. Salad is keep-alive / image name.
 */
const PREFER_CONTAINER_BASE =
	"Testing/opt-in only: run this on a browser video editor image even though a browser tab is open. Leave unset for normal use — the user's own tab is the intended surface. Voice clones and Kokoro use that same order and do not open Chrome on Clore. Pass false to force the user's own tab.";

/** `preferContainer`, optionally with a sentence about this tool's specifics. */
export function preferContainerProp(extra?: string): JsonSchemaNode {
	return {
		type: "boolean",
		description: extra
			? `${PREFER_CONTAINER_BASE} ${extra}`
			: PREFER_CONTAINER_BASE,
	};
}
