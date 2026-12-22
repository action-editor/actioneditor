/**
 * lib/mcp/tools/editor.ts — BROWSER-runtime MCP tools for stateful, one-op-at-a-
 * time template authoring.
 *
 * These drive the live editor `useProjectStore` in a connected browser tab. The
 * store is a singleton, so state PERSISTS across these calls while the tab stays
 * open: begin a project, add tracks/media/text/svg/captions, tune each clip via
 * the Inspector-equivalent property tools, render a preview image to verify at
 * any point, then save a re-editable template. No server handler — the MCP route
 * relays each call to the browser (handlers in mcp-relay-handlers.ts).
 *
 * Tool names MUST match the handler keys registered in the browser relay client.
 *
 * The definitions live in ./editor/, one file per group, in tools/list order (session, content,
 * captions, motion, scene3d, presenter, render, editing, audio-motion, project, generation, recipes);
 * schemas two groups share are in ./editor/shared.ts. This file joins the groups, adds sessionId to
 * every input schema and derives editorToolNames.
 */
import type { ToolDef } from "../types";
import { editorSessionTools } from "./editor/session";
import { editorContentTools } from "./editor/content";
import { editorCaptionTools } from "./editor/captions";
import { editorMotionTools } from "./editor/motion";
import { editorScene3dTools } from "./editor/scene3d";
import { editorPresenterTools } from "./editor/presenter";
import { editorRenderTools } from "./editor/render";
import { editorEditingTools } from "./editor/editing";
import { editorAudioMotionTools } from "./editor/audio-motion";
import { editorProjectTools } from "./editor/project";
import { editorGenerationTools } from "./editor/generation";
import { editorRecipeTools } from "./editor/recipes";

export const editorTools: ToolDef[] = [
	...editorSessionTools,
	...editorContentTools,
	...editorCaptionTools,
	...editorMotionTools,
	...editorScene3dTools,
	...editorPresenterTools,
	...editorRenderTools,
	...editorEditingTools,
	...editorAudioMotionTools,
	...editorProjectTools,
	...editorGenerationTools,
	...editorRecipeTools,
];

/**
 * Optional on every editor_* call. The connection auto-binds to its own session
 * when this is omitted; pass it when the account has more than one template open
 * so the edit cannot land on the wrong one. `editor_begin` / `editor_open`
 * return the id.
 */
const sessionIdProp = {
	type: "string",
	description:
		"Session id from editor_begin / editor_open. Pass it when more than one template is open; else omit.",
} as const;

for (const tool of editorTools) {
	const schema = tool.inputSchema;
	if (!schema || schema.type !== "object") continue;
	schema.properties = {
		...(schema.properties ?? {}),
		sessionId: sessionIdProp,
	};
}

/**
 * Every editor tool name, derived from {@link editorTools}.
 *
 * This was a hand-maintained literal array and had already drifted —
 * `editor_add_voiceover` shipped without being added to it. Deriving it means a
 * tool cannot exist in one list and not the other.
 */
export const editorToolNames: readonly string[] = editorTools.map(
	(t) => t.name,
);
