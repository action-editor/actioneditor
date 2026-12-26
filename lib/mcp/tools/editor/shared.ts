/**
 * Schemas and helpers the editor tool groups share (lib/mcp/tools/editor.ts joins the groups).
 */
import { type JsonSchemaNode, RUNNING_JOB_SCHEMA } from "../../types";

/**
 * Optional on every call that reads or changes the open project: the editor_* tools (added by
 * ../editor.ts) and the few of other groups (lib/mcp/editor-session.ts OPEN_PROJECT_TOOLS). The
 * connection auto-binds to its own session when this is omitted; pass it when the account has more
 * than one template open so the edit cannot land on the wrong one. `editor_begin` / `editor_open`
 * return the id.
 */
export const sessionIdProp = {
	type: "string",
	description:
		"Session id from editor_begin / editor_open. Pass it when more than one template is open; else omit.",
} as const;

/**
 * Wrap an editor tool's result schema so it also accepts the relay's
 * running-job handle (slow ops like editor_add_presenter
 * may hand off to polling). Poll mcp_job_status with the jobId when returned.
 */
export function browserResult(resultSchema: JsonSchemaNode): JsonSchemaNode {
	// Strict MCP clients (e.g. Cursor) reject a tools/list entry whose
	// outputSchema has no object root, so keep an explicit `type: "object"`
	// alongside the anyOf. Both branches are objects, so this doesn't change
	// server-side ajv validation semantics.
	return { type: "object", anyOf: [resultSchema, RUNNING_JOB_SCHEMA] };
}

/**
 * An argument that names an entry of one of the editor's registries: a
 * built-in name, or the `owner/name` id of one a plugin or a preset pack
 * registered in the editor the call runs in. This server cannot know which
 * those are, so the second branch checks only the id's shape (the registries'
 * own rule) and the page refuses an id it has not loaded
 * (packages/actioneditor-editor/services/mcp-registered-ids.ts).
 * lib/mcp/validate-args.ts repairs a near miss toward the names and leaves a
 * well-formed id alone.
 *
 * Not on the seam yet: each list of built-in names passed here is written out,
 * keep in step with its registry's built-ins; test/mcp-registered-ids.test.ts
 * compares them.
 */
export function builtInOrRegistered(
	builtIns: readonly string[],
	rest: { description: string; default?: string },
): JsonSchemaNode {
	return {
		type: "string",
		anyOf: [
			{ enum: [...builtIns] },
			{
				pattern: "^[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$",
				maxLength: 80,
			},
		],
		...rest,
	};
}

/** The built-in text animations (TextAnimationPreset in packages/actioneditor-core/src/text/types.ts). */
export const TEXT_ANIMATION_NAMES = [
	"none",
	"typewriter",
	"fade",
	"slide-left",
	"slide-right",
	"slide-up",
	"slide-down",
	"scale",
	"blur",
	"bounce",
	"rotate",
	"wave",
	"shake",
	"pop",
	"glitch",
	"split",
	"flip",
	"word-by-word",
	"rainbow",
] as const;

/**
 * The built-in caption animations (BUILTIN_CAPTION_ANIMATIONS in
 * packages/actioneditor-core/src/text/caption-animation-renderer.ts), and
 * "highlight", which the editor reads as word-highlight.
 */
export const CAPTION_ANIMATION_NAMES = [
	"none",
	"word-highlight",
	"word-by-word",
	"karaoke",
	"bounce",
	"typewriter",
	"pop",
	"fade",
	"slide",
	"highlight",
] as const;

/** Words of a title in a style of their own: editor_add_text and editor_set_text. */
export const TEXT_RUNS_SCHEMA = {
	type: "array",
	description:
		'Words styled differently from the rest of the text. Each entry names its words by `match` (exact text; the first time it appears, or `occurrence`: n or "all") or by `start`/`end` (character offsets, end exclusive), plus at least one style. Later entries win where they overlap. Example: [{ match: "free", color: "#ff5a1f", bold: true }].',
	items: {
		type: "object",
		properties: {
			match: { type: "string", description: "The exact words to style." },
			occurrence: {
				type: ["integer", "string"],
				description: 'Which appearance of `match`: 1 (default), 2, … or "all".',
			},
			start: { type: "integer", description: "Offset of the first character." },
			end: { type: "integer", description: "Offset after the last character." },
			color: { type: "string", description: "CSS colour." },
			fontWeight: { type: ["number", "string"], description: '100..900, or "normal"/"bold".' },
			bold: { type: "boolean" },
			italic: { type: "boolean" },
			fontFamily: { type: "string", description: "Another font family (any Google font)." },
			fontSize: { type: "number", description: "px; a line holding bigger words grows taller." },
			underline: { type: "boolean" },
			strike: { type: "boolean", description: "Line through the words." },
			highlight: { type: "string", description: "Colour of a box behind the words." },
		},
	},
} as const;
