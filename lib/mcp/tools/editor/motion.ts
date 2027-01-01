/**
 * editor_* tools for a clip's properties and movement: props, transitions, keyframes, motion
 * paths, text animation. Joined into editorTools by lib/mcp/tools/editor.ts.
 */
import type { ToolDef } from "../../types";
import {
	TEXT_ANIMATION_NAMES,
	browserResult,
	builtInOrRegistered,
} from "./shared";

export const editorMotionTools: ToolDef[] = [
	{
		name: "editor_set_props",
		description:
			"Set Inspector properties on a clip in one call (all optional): pipPreset layout (position + scale together), transform (x, y, scale/scaleX/scaleY, rotation, opacity, anchorX/anchorY, fit), align {h, v}, blendMode/blendOpacity, 3D rotateX/Y/Z + perspective, and emphasis/Ken-Burns. x/y are 0..1 canvas fractions (0.5 = center) for every clip kind. For SVG/graphics `scale` is a FRACTION OF CANVAS WIDTH (same number as editor_add_svg); for a Lottie or a countdown (editor_plugin_clip) the share of the canvas its box spans; for text/media it is the raw multiplier (1 = natural size). `perspective` is the camera distance in pixels and does nothing without rotateX/Y. Returns { clipId, applied[], ignored?[] } (ignored: not drawn on this kind of clip). Read action-editor://skills/template-authoring",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				// The built-ins are PIP_PRESET_IDS in
				// packages/actioneditor-core/src/video/pip-presets.ts.
				pipPreset: builtInOrRegistered(
					[
						"top-left",
						"top-right",
						"bottom-left",
						"bottom-right",
						"split-left",
						"split-right",
						"split-top",
						"split-bottom",
						"center-small",
						"center-medium",
						"fullscreen",
					],
					{
						description:
							"A named picture-in-picture layout, setting position and scale together. Corners are a 30% inset; splits fill half the canvas. Or the owner/name id of a layout a preset pack or plugin registered in that editor. x/y/scale/scaleX/scaleY override it.",
					},
				),
				x: { type: "number", description: "Center X 0..1." },
				y: { type: "number", description: "Center Y 0..1." },
				scale: { type: "number" },
				scaleX: { type: "number" },
				scaleY: { type: "number" },
				rotation: { type: "number", description: "Degrees." },
				opacity: { type: "number" },
				anchorX: { type: "number" },
				anchorY: { type: "number" },
				fit: { type: "string", enum: ["cover", "contain"] },
				align: {
					type: "object",
					properties: {
						h: { type: "string", enum: ["left", "center", "right"] },
						v: { type: "string", enum: ["top", "middle", "bottom"] },
					},
				},
				blendMode: {
					type: "string",
					description:
						"normal, multiply, screen, overlay, darken, lighten, color-dodge, color-burn, hard-light, soft-light, difference, exclusion, …",
				},
				blendOpacity: { type: "number" },
				rotateX: { type: "number" },
				rotateY: { type: "number" },
				rotateZ: { type: "number" },
				perspective: { type: "number" },
				emphasis: {
					type: "string",
					description:
						"none, pulse, shake, bounce, float, spin, flash, heartbeat, swing, wobble, jello, rubber-band, tada, vibrate, …",
				},
				emphasisSpeed: { type: "number" },
				emphasisIntensity: { type: "number" },
				emphasisLoop: { type: "boolean" },
				zoomScale: {
					type: "number",
					description: "For zoom/Ken-Burns emphasis.",
				},
				focusX: { type: "number", description: "Focus point X 0..1." },
				focusY: { type: "number", description: "Focus point Y 0..1." },
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_transition",
		description:
			"Apply Entry/Exit transitions to a clip, or a cross-clip transition over a cut. Entry/exit: text clips use text-animation presets (fade, slide-*, scale, pop, typewriter, …, or the owner/name id of one a plugin registered in that editor); media (video/image) clips use keyframe transitions: fade, slide-left/right/up/down, zoom-in, zoom-out (directional slides travel fully off-screen; entry and exit may differ; duration sets the length, default 0.8s, max half the clip); SVG graphics use native presets: fade, slide-left/right/up/down, scale (zoom-in/out map to scale), rotate, bounce, pop, wipe-left/right/up/down, reveal-center/edges, elastic, flip-horizontal/vertical, or the owner/name id of an SVG animation preset from a preset pack or plugin. A name that is none of these is refused. Provide entry and/or exit; \"none\" takes that side off, \"same\" keeps it and changes its duration. CROSS-CLIP: pass nextClipId (the adjacent media clip that follows clipId on the same track) plus type: crossfade|dipToBlack|dipToWhite|wipe|slide|zoom|push (or the owner/name id of a transition a plugin registered in that editor; an id it has not loaded is refused) to blend the two clips over the cut (params sets a plugin transition's own settings) — this renders in both the preview and the exported file, and appears in the Inspector's 'Transition to Next Clip' section. Returns { clipId, kind, entry, exit } or, for cross-clip, { clipId, nextClipId, type, transitionId, duration }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				entry: {
					type: "string",
					description: "Entrance transition preset, or a registered owner/name id for a text or SVG clip.",
				},
				exit: {
					type: "string",
					description: "Exit transition preset, or a registered owner/name id for a text or SVG clip.",
				},
				nextClipId: {
					type: "string",
					description:
						"Cross-clip mode: the adjacent clip after clipId on the same track. Blends the two clips instead of animating one.",
				},
				// The built-ins are BUILT_IN_TRANSITIONS in
				// packages/actioneditor-core/src/video/transition-builtins.ts.
				type: builtInOrRegistered(
					["crossfade", "dipToBlack", "dipToWhite", "wipe", "slide", "zoom", "push", "none", "same"],
					{
						description:
							"Cross-clip blend type: a built-in (crossfade, dipToBlack, dipToWhite, wipe, slide, zoom, push) or a plugin transition's owner/name id. none takes the transition off that cut; same keeps it and changes its duration.",
						default: "crossfade",
					},
				),
				params: {
					type: "object",
					additionalProperties: true,
					description:
						"Cross-clip, plugin transitions only: values for the settings that transition declares, by key, over its defaults. A key it does not declare is left out and listed in ignoredParams. The built-ins take direction and softness instead.",
				},
				direction: {
					type: "string",
					enum: ["left", "right", "up", "down"],
					description: "Cross-clip wipe/slide/push direction.",
				},
				softness: {
					type: "number",
					description: "Cross-clip wipe edge softness, 0..1.",
				},
				duration: {
					type: "number",
					description:
						"Transition seconds (text/graphics default 0.6; media 0.8; cross-clip default 1). Clamped to the shorter clip's overlap.",
				},
				easing: { type: "string" },
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				kind: { type: "string" },
				entry: { type: ["string", "null"] },
				exit: { type: ["string", "null"] },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_keyframes",
		description:
			"Set RAW keyframes on any clip — text, media, or svg/shape/sticker — for full manual animation. Graphics animate position, scale, rotation and opacity from keyframes in both the preview and the export; the other properties below apply to text and media. Each keyframe: { time (s), property, value, easing? }. Supported properties: position.x, position.y (media: px from canvas centre; text and graphics: 0..1; or set units), scale.x, scale.y, rotation (deg), opacity (0..1), anchor.x, anchor.y, crop.x/y/width/height, rotate3d.x/y/z, perspective. MERGES BY PROPERTY: this replaces only the properties you include and preserves any others already set on the clip (including a prior editor_set_motion_path), so you can layer animations across calls. Pass replace:true to overwrite the clip's entire keyframe list instead. Returns { clipId, count, total, positionUnits, boxAt (media) or pointAt: canvas px from top-left }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				keyframes: {
					type: "array",
					items: {
						type: "object",
						properties: {
							time: { type: "number" },
							property: { type: "string" },
							value: { type: "number" },
							easing: { type: "string" },
						},
						required: ["time", "property", "value"],
					},
				},
				clear: {
					type: "array",
					items: { type: "string" },
					description: 'Properties whose keyframes are taken off, e.g. ["scale.x","scale.y"] to end a zoom; keyframes may be [] then. An entrance or exit stays (editor_set_transition "none").',
				},
				replace: {
					type: "boolean",
					description:
						"Overwrite ALL keyframes on the clip instead of merging by property.",
					default: false,
				},
				units: {
					type: "string",
					enum: ["px", "fraction"],
					description:
						"What your position values are in (px from canvas centre, as the Inspector shows, or 0..1 of the canvas); converted to the clip's own. Omit to write raw.",
				},
			},
			required: ["clipId", "keyframes"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				count: { type: "number" },
				total: { type: "number" },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_motion_path",
		description:
			"Move a clip along a path by generating position keyframes from waypoints. Works on text, media, and svg/shape/sticker clips. points:[{x,y,time?}] with x/y as 0..1 canvas fractions; time is seconds (auto-spread across the clip if omitted). Converts to the engine's pixel space for media and 0..1 for text and graphics. Replaces only position.x/position.y keyframes and preserves any scale/opacity/rotation keyframes set separately (and vice versa). The path also appears in the editor's Motion Path panel, so a person can drag its points afterwards. Returns { ok, clipId, kind, points } where points is the number of waypoints applied.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				points: {
					type: "array",
					items: {
						type: "object",
						properties: {
							x: { type: "number" },
							y: { type: "number" },
							time: { type: "number" },
						},
						required: ["x", "y"],
					},
				},
				easing: { type: "string" },
			},
			required: ["clipId", "points"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				points: {
					type: "number",
					description: "Number of waypoints applied as position keyframes.",
				},
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_animate_text",
		description:
			"Apply a text-animation preset to a text clip (fade, slide-up/down/left/right, scale, pop, bounce, blur, flip, typewriter, word-by-word, wave, glitch, rainbow, …, or the owner/name id of one a plugin registered in that editor; an unknown one is refused), with optional in/out durations. Returns { clipId, preset }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				preset: builtInOrRegistered(TEXT_ANIMATION_NAMES, {
					description:
						"A built-in, or the owner/name id of a text animation a plugin registered in that editor.",
				}),
				inDuration: { type: "number" },
				outDuration: { type: "number" },
			},
			required: ["clipId", "preset"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				preset: { type: "string" },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
];
