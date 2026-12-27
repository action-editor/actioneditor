/**
 * lib/mcp/tools/motion-graphics.ts — Door two of motion graphics: the MCP
 * tools. A graphic is a kind plus a few enum knobs (`MotionSpec`); geometry
 * lives in the recipe, so none of these tools take coordinates.
 *
 * Browser tools are relayed to the open editor tab
 * (packages/actioneditor-editor/services/mcp-relay-handlers.ts → editor/motion/*).
 * Server tools keep user kinds in Postgres.
 *
 * tools/list is sent whole on every connection and sits near its size cap
 * (test/tool-discovery.test.ts), so the schemas here are deliberately brief:
 * knob values come from `template_component_list { family: "graphic" }` and
 * the motion-graphics skill, not from enums repeated per tool.
 */

import { LOOKS } from "@/lib/template/components/motion";
import { parseUserGraphicKind } from "@/lib/template/components/user-kinds";
import { putUserGraphicKind, shareUserGraphicKind } from "@/lib/template/components/user-kinds-db";
import { type JsonSchemaNode, McpToolError, type ToolDef } from "../types";
import { sessionIdProp } from "./editor/shared";

/**
 * The running-job branch every browser tool may return. The shared
 * RUNNING_JOB_SCHEMA carries the whole nextStep schema (~1 KB); these tools
 * advertise the two fields a client needs to poll. Extra fields still validate.
 */
export const RUNNING_BRIEF_SCHEMA: JsonSchemaNode = {
	type: "object",
	description: "Still running: poll mcp_job_status with jobId.",
	properties: { status: { type: "string", enum: ["running"] }, jobId: { type: "string" } },
	required: ["status", "jobId"],
};

function browserResult(result: JsonSchemaNode): JsonSchemaNode {
	// Strict clients reject an outputSchema with no object root; both branches are objects.
	return { type: "object", anyOf: [result, RUNNING_BRIEF_SCHEMA] };
}

const S: JsonSchemaNode = { type: "string" };
const B: JsonSchemaNode = { type: "boolean" };

/** `Partial<MotionSpec>` on the wire: every knob optional, unknown values fall back. */
export const MOTION_SPEC_SCHEMA: JsonSchemaNode = {
	type: "object",
	description: "Motion knobs; values in template_component_list { family: 'graphic' }.motionKnobs.",
	properties: {
		enter: S,
		rest: S,
		idle: S,
		exit: S,
		frame: S,
		path: S,
		emphasis: S,
		speed: S,
		follow: S,
		shadow: B,
		avoidFace: B,
		sound: B,
		snapToBeat: B,
	},
};

const LOOK: JsonSchemaNode = { type: "string", enum: [...LOOKS] };
const STRINGS: JsonSchemaNode = { type: "array", items: S };

export const motionGraphicsTools: ToolDef[] = [
	{
		name: "editor_set_motion",
		description:
			"Set any clip's motion from enum knobs (enter, rest, idle, exit, frame, path, emphasis, speed, follow) or mark it 'custom'. Read action-editor://skills/motion-graphics.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: S,
				// The knobs object or the string "custom", as a type union instead of
				// anyOf; `pattern` binds only the string branch.
				motion: {
					...MOTION_SPEC_SCHEMA,
					type: ["object", "string"],
					pattern: "^custom$",
					description: "Knobs (values in template_component_list { family: 'graphic' }.motionKnobs), or \"custom\".",
					examples: [{ enter: "fly-left", rest: "pip-tr", exit: "fly-back" }],
				},
				look: LOOK,
				kind: { type: "string", description: "Graphic kind slug, for its sounds." },
				soundsEnabled: B,
				sessionId: sessionIdProp,
			},
			required: ["clipId", "motion"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: { ok: B, clipId: S, applied: {}, soundClipIds: STRINGS },
			required: ["ok", "clipId"],
		}),
	},
	{
		name: "editor_set_look",
		description:
			"Set the project Look (clean, punchy, playful, corporate, cinematic). recompile recompiles every non-custom clip in one undo step.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: { look: LOOK, recompile: { type: "boolean", default: true }, sessionId: sessionIdProp },
			required: ["look"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: { ok: B, look: S, recompiled: { type: "number" } },
			required: ["ok", "look"],
		}),
	},
	{
		name: "editor_graphics_contact_sheet",
		description:
			"One strip of 320 px frames (8 per row) at each graphic clip's midpoint on the timeline (timeline: true), or at the given beat times. Returns a data URL. Long-running.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				timeline: B,
				beats: { type: "array", items: { type: "number" }, description: "Seconds to frame, one tile each, when timeline is not set." },
				sessionId: sessionIdProp,
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				url: S,
				blobUrl: S,
				frames: { type: "array", items: { type: "object", additionalProperties: true } },
			},
			required: ["url", "frames"],
		}),
	},
	{
		name: "template_component_save",
		description:
			"Save clips on the open timeline as my graphic: a user kind (slug user_<id>) with media and text slots inferred from the clips. On the account when signed in; in this browser for a guest.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: { clipIds: STRINGS, name: S, description: S, sessionId: sessionIdProp },
			required: ["clipIds", "name"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: { slug: S, kind: { type: "object", additionalProperties: true } },
			required: ["slug", "kind"],
		}),
	},
	{
		name: "template_component_put",
		description:
			"Store a user graphic kind (the shape template_component_save builds) on this account, replacing the one with the same slug.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				kind: { type: "object", additionalProperties: true },
				ratio: S,
				edit: { type: "object", additionalProperties: true },
			},
			required: ["kind"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: B, slug: S, kind: { type: "object", additionalProperties: true } },
			required: ["ok", "slug"],
		},
		async handler(args, ctx) {
			let kind: ReturnType<typeof parseUserGraphicKind>;
			try {
				kind = parseUserGraphicKind(args.kind);
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : "Bad kind", 400);
			}
			const stored = await putUserGraphicKind(ctx.supabase, ctx.userId, kind, {
				ratio: typeof args.ratio === "string" ? args.ratio : undefined,
				edit: args.edit && typeof args.edit === "object" ? (args.edit as Record<string, unknown>) : null,
			});
			return { ok: true, slug: stored.slug, kind: stored };
		},
	},
	{
		name: "template_component_share",
		description:
			"Share a user graphic you own with everyone on your team (teamWide: true), or make it private again (teamWide: false or left out).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { slug: S, teamWide: B },
			required: ["slug"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: B, slug: S, sharedWith: STRINGS, teammates: { type: "number" }, note: S },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const slug = typeof args.slug === "string" ? args.slug.trim() : "";
			if (!slug) throw new McpToolError('"slug" (string) is required');
			try {
				const shared = await shareUserGraphicKind(ctx.supabase, ctx.userId, slug, {
					teamWide: args.teamWide === true,
				});
				const nobodyYet = shared.sharedWith.length > 0 && shared.teammates === 0;
				return {
					...shared,
					...(nobodyYet ? { note: "Nobody else sees it yet: there is no one else on this account's team. The Team plan gives seats." } : {}),
				};
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : "Share failed", 400);
			}
		},
	},
];

export const motionGraphicsToolNames: readonly string[] = motionGraphicsTools.map((t) => t.name);
