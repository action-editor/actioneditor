/**
 * lib/mcp/tools/video-format.ts — Negotiate the size of a video before building it.
 *
 * Authoring a template is expensive and the canvas is decided on the FIRST call,
 * so a wrong guess about portrait-vs-landscape is not a setting to change later
 * — it is a rebuild. This tool is the cheap, side-effect-free place to work out
 * the exact canvas: pass whatever the user said, get back either an exact size
 * or the question to ask them.
 */

import type { JsonSchemaNode, ToolDef } from "../types";
import {
	ORIENTATIONS,
	platformNames,
	RATIO_IDS,
	RESOLUTION_IDS,
	tryResolveVideoFormat,
	videoFormatCatalog,
} from "../video-format";

/** Shared property definitions, reused by the tools that create a canvas. */
export const ratioProp = {
	type: "string",
	description: `Aspect ratio (the shape): ${RATIO_IDS.join(", ")} or any "w:h". Implies the orientation.`,
} as const;

export const orientationProp = {
	type: "string",
	enum: [...ORIENTATIONS],
	description:
		"Which way up when the exact ratio is unknown: portrait → 9:16, landscape → 16:9, square → 1:1. Contradicting ratio is an error.",
} as const;

export const platformProp = {
	type: "string",
	description: `Where it will be posted: ${platformNames().join(", ")}. Settles ratio and resolution; ignored when ratio or orientation is given.`,
} as const;

export const resolutionProp = {
	type: "string",
	enum: [...RESOLUTION_IDS, "auto"],
	default: "4k",
	description:
		"Short-side tier; with ratio it gives exact pixels, so prefer it to width/height. Lower tiers render faster and upload smaller.",
} as const;

export const videoFormatTools: ToolDef[] = [
	{
		name: "video_format_resolve",
		description:
			"Work out the exact canvas from whatever the user said, before building anything. Ask WHERE the video is going: platform alone settles shape and resolution. Contradictory input comes back as needsInput with concrete choices; anything unspecified comes back in askUser with options in needsInput.options. Put that question to the user (the canvas is fixed at editor_begin / template_author time) and re-call with each answer until it settles. No arguments lists every option. Read-only, no browser tab. Returns { ok, format: { width, height, ratio, orientation, resolution, complete, assumed, notes }, askUser?, needsInput?, error?, catalog? }. Read action-editor://skills/template-authoring",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				ratio: ratioProp,
				orientation: orientationProp,
				resolution: resolutionProp,
				width: {
					type: "number",
					description:
						"Exact canvas width px. Only with height; pins ratio and resolution outright.",
				},
				height: { type: "number", description: "Exact canvas height px." },
				platform: platformProp,
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				format: {
					type: "object",
					properties: {
						width: { type: "number" },
						height: { type: "number" },
						ratio: { type: "string" },
						orientation: { type: "string" },
						resolution: { type: "string" },
						complete: { type: "boolean" },
						assumed: { type: "array", items: { type: "string" } },
						notes: { type: "array", items: { type: "string" } },
					},
					additionalProperties: true,
				},
				askUser: { type: "string" },
				needsInput: {
					type: "object",
					properties: {
						fields: { type: "array", items: { type: "string" } },
						question: { type: "string" },
						options: {
							type: "array",
							items: { type: "object", additionalProperties: true },
						},
					},
					additionalProperties: true,
				},
				error: { type: "string" },
				catalog: { type: "object", additionalProperties: true },
			},
			required: ["ok"],
			additionalProperties: true,
		},
		handler: async (args) => {
			const askedForNothing = !["ratio", "orientation", "resolution", "width", "height", "platform"].some(
				(k) => args[k] !== undefined && args[k] !== null && args[k] !== "",
			);

			if (askedForNothing) {
				const catalog = videoFormatCatalog();
				return {
					ok: true,
					catalog,
					needsInput: {
						fields: ["platform"],
						question:
							"Where is this video going? One answer settles both the shape and the resolution — e.g. YouTube Shorts and TikTok are 9:16, YouTube is 16:9, the Instagram/Facebook feeds are 4:5, all rendered at 4k by default. If they'd rather say it directly, an aspect ratio (or just \"vertical\"/\"landscape\") plus a resolution works too.",
						options: catalog.platforms.map((p) => ({
							label: `${p.label} — ${p.ratio} at ${p.resolution} (${p.dimensions})`,
							platform: p.id,
							ratio: p.ratio,
							resolution: p.resolution,
						})),
					},
					askUser:
						"Where is this video going? Offer the platforms in needsInput.options — naming one settles the aspect ratio and the resolution together, which is easier to answer than \"what aspect ratio do you want\". Falling back: 9:16 at 4k.",
				};
			}

			const result = tryResolveVideoFormat(args);

			if (!result.ok) {
				return {
					ok: false,
					error: result.error,
					...(result.question
						? { needsInput: result.question, askUser: result.question.question }
						: {}),
					catalog: videoFormatCatalog(),
				};
			}

			const { format } = result;
			return {
				ok: true,
				format: {
					width: format.width,
					height: format.height,
					ratio: format.ratio,
					orientation: format.orientation,
					resolution: format.resolution,
					complete: format.complete,
					assumed: format.assumed,
					notes: format.notes,
				},
				...(format.question
					? {
							needsInput: format.question,
							askUser: format.question.question,
						}
					: {}),
			};
		},
	},
];

/** What a render takes along besides its size, container and codec (read back by export-quality-args.ts). */
export const exportQualityProps = {
	frameRate: { type: "number", description: "Frames per second. Default: the project's." },
	videoBitrate: { type: "number", description: "kbps. Default: by size and frame rate." },
	audioBitrate: { type: "number", description: "kbps, default 192." },
	uncompressedSoundBits: { type: "number", enum: [16, 24, 32], description: "PCM sound of this depth. mov only." },
} satisfies Record<string, JsonSchemaNode>;
