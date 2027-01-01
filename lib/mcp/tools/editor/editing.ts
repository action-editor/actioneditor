/**
 * editor_* tools that edit what is there: clips, tracks, text, effects, masks, crop. Joined into
 * editorTools by lib/mcp/tools/editor.ts.
 */
import type { ToolDef } from "../../types";
import { TEXT_RUNS_SCHEMA, browserResult } from "./shared";

export const editorEditingTools: ToolDef[] = [
	{
		name: "editor_edit_clip",
		description:
			"Timeline surgery on clips: delete (leave a hole; later clips keep their times), rippleDelete (close the gap on that track only — later clips on the same track slide left; other tracks stay put), rippleDeleteRange (remove start..end from every track and pull everything after it left: clips across the edges are cut at the right source point; captions, markers and keyframes follow; new ids for cut pieces are returned), split, duplicate, move, trim, trimToPlayhead, slip (shift source content without moving the clip), slide (move the clip, absorbing the change into its neighbours), roll (move the cut between two adjacent clips), separateAudio (detach a video's audio onto its own track), copy, paste, setVolume, setPan, nest (group clips into a reusable compound clip). Pass `op` plus that op's fields. To delete, rippleDelete, setVolume or setPan several clips, name them all in clipIds in one call: every one is checked first, and it is one undo step. Text, shape, SVG and sticker clips accept delete, duplicate, move and trim — for those and for images, trim's inPoint/outPoint are read as the clip's timeline in and out, since there is no source footage behind them; the other ops are media-only and say so. Every op is a single undoable step — use editor_history to reverse one. Returns { ok, op, ...opResult }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"delete",
						"rippleDelete",
						"rippleDeleteRange",
						"split",
						"duplicate",
						"move",
						"trim",
						"trimToPlayhead",
						"slip",
						"slide",
						"roll",
						"separateAudio",
						"copy",
						"paste",
						"setVolume",
						"setPan",
						"nest",
					],
					description: "Which edit to perform.",
				},
				clipId: {
					type: "string",
					description:
						"Target clip: media, or text/shape/svg/sticker for delete, duplicate, move, trim. Required (or clipIds) except for paste (copy buffer), roll (left/rightClipId), rippleDeleteRange (start/end).",
				},
				start: {
					type: "number",
					minimum: 0,
					description: "Range start (s), for rippleDeleteRange.",
				},
				end: {
					type: "number",
					description: "Range end (s), for rippleDeleteRange.",
				},
				trackIds: {
					type: "array",
					items: { type: "string" },
					description:
						"rippleDeleteRange: only these tracks. Default every track except the background.",
				},
				clipIds: {
					type: "array",
					items: { type: "string" },
					description: "Several clips in one call, for delete, rippleDelete, setVolume, setPan, copy and nest (2 or more to group).",
				},
				trackId: {
					type: "string",
					description: "Destination track for move and paste.",
				},
				time: {
					type: "number",
					description:
						"Seconds. Split point for `split`; playhead for `trimToPlayhead`; timeline start for `move` and `paste`.",
				},
				delta: {
					type: "number",
					description:
						"Seconds to shift, for slip, slide and roll. May be negative.",
				},
				inPoint: {
					type: "number",
					description: "Source in point (s) for trim; timeline in on an image or graphic.",
				},
				outPoint: {
					type: "number",
					description: "Source out point (s) for trim; timeline out on an image or graphic.",
				},
				extend: {
					type: "boolean",
					description:
						"Let a trim past a sharpened (export-prepared) clip's window recut a wider one from its parent on a GPU box (minutes). Without it: { ok: false, needsExtend }.",
				},
				trimStart: {
					type: "boolean",
					description:
						"For trimToPlayhead: true trims the clip's head to the playhead, false trims its tail.",
				},
				leftClipId: { type: "string", description: "Earlier clip, for roll." },
				rightClipId: { type: "string", description: "Later clip, for roll." },
				volume: {
					type: "number",
					description:
						"Clip fader for setVolume. 1 = unity, 0 = silent, up to 4 (+12 dB).",
				},
				pan: {
					type: "number",
					description:
						"Stereo pan for setPan. -1 = hard left, 0 = centre, 1 = hard right.",
				},
				name: { type: "string", description: "Compound clip name, for nest." },
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				clipId: { type: "string" },
				clipIds: { type: "array", items: { type: "string" } },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_edit_track",
		description:
			"Track-level operations: delete, rename, reorder, lock/unlock, hide/show, mute/unmute, solo, setVolume, setPan, and addAdjustmentLayer (an effect layer that grades the whole frame while it is on screen, whatever its track position). Pass `op` plus that op's fields. Returns { ok, op, trackId, ...opResult }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"delete",
						"rename",
						"reorder",
						"lock",
						"hide",
						"mute",
						"solo",
						"setVolume",
						"setPan",
						"addAdjustmentLayer",
					],
					description: "Which track edit to perform.",
				},
				trackId: { type: "string", description: "Target track." },
				name: { type: "string", description: "New name, for rename." },
				position: {
					type: "number",
					description: "Zero-based destination index, for reorder; 0 = front.",
				},
				enabled: {
					type: "boolean",
					description:
						"New state for the lock/hide/mute/solo toggles (true = lock/hide/mute/solo it).",
					default: true,
				},
				volume: {
					type: "number",
					description:
						"Track fader for setVolume. 1 = unity, up to 4 (+12 dB).",
				},
				pan: {
					type: "number",
					description:
						"Track pan for setPan. -1 = hard left, 0 = centre, 1 = hard right.",
				},
				start: {
					type: "number",
					description: "Adjustment layer start time in seconds.",
					default: 0,
				},
				duration: {
					type: "number",
					description:
						"Adjustment layer length in seconds (default: to the end of the timeline).",
				},
				effects: {
					type: "array",
					description:
						'Effects the adjustment layer applies to the whole frame, e.g. [{ "type": "brightness", "params": { "value": 0.1 } }].',
					items: {
						type: "object",
						properties: {
							type: { type: "string" },
							params: { type: "object", additionalProperties: true },
						},
						required: ["type"],
					},
				},
				opacity: {
					type: "number",
					description: "Adjustment layer strength, 0..1.",
					default: 1,
				},
				blendMode: {
					type: "string",
					description: "Adjustment layer blend mode.",
					default: "normal",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				trackId: { type: "string" },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_text",
		description:
			"Restyle an EXISTING text clip: change its wording and every typography property. Uses the same argument names as editor_add_text (text, fontFamily, fontSize, color, fontWeight, textAlign, backgroundColor, maxWidth) and adds the rest of the Inspector's controls: fontStyle, textDecoration, verticalAlign, strokeColor/strokeWidth, shadowColor/shadowBlur/shadowOffsetX/shadowOffsetY, lineHeight, letterSpacing — plus bold/italic/underline shorthands. `runs` styles some words differently from the rest (REPLACES the clip's word styles; [] or null clears them; when only `text` changes, word styles follow their words where they can). Only the properties you pass change; everything else is preserved, so you can restyle across several calls. Pass backgroundColor: null to remove the box behind the text. For POSITION, scale, opacity, rotation, blend mode and 3D use editor_set_props; for entrance/exit animation use editor_set_transition or editor_animate_text. Returns { ok, clipId, applied[], text, style }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string", description: "The text clip to restyle." },
				text: { type: "string", description: "Replacement wording." },
				fontFamily: { type: "string" },
				fontSize: { type: "number", description: "px." },
				color: { type: "string", description: "CSS colour, e.g. #ffffff." },
				fontWeight: {
					type: ["number", "string"],
					description: '100..900, or "normal"/"bold".',
				},
				bold: {
					type: "boolean",
					description: "Shorthand for fontWeight 700 / 400.",
				},
				italic: { type: "boolean", description: "Shorthand for fontStyle." },
				underline: {
					type: "boolean",
					description: "Shorthand for textDecoration.",
				},
				fontStyle: { type: "string", enum: ["normal", "italic"] },
				textDecoration: {
					type: "string",
					enum: ["none", "underline", "line-through", "overline"],
				},
				textAlign: {
					type: "string",
					enum: ["left", "center", "right", "justify"],
				},
				verticalAlign: { type: "string", enum: ["top", "middle", "bottom"] },
				backgroundColor: {
					type: ["string", "null"],
					description: "Box colour behind the text. null removes it.",
				},
				strokeColor: { type: ["string", "null"], description: "Outline colour. null removes the outline." },
				strokeWidth: {
					type: "number",
					description: "Outline width in px (0 = none).",
				},
				shadowColor: { type: ["string", "null"], description: "null removes the shadow." },
				shadowBlur: { type: "number", description: "px." },
				shadowOffsetX: { type: "number", description: "px." },
				shadowOffsetY: { type: "number", description: "px." },
				lineHeight: {
					type: "number",
					description: "Multiplier of fontSize (1.2 = 120%).",
				},
				letterSpacing: { type: "number", description: "px, may be negative." },
				maxWidth: { type: "number", description: "Wrap width in px." },
				runs: { ...TEXT_RUNS_SCHEMA, type: ["array", "null"] },
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
				text: { type: "string" },
				style: { type: "object", additionalProperties: true },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_effects",
		description:
			'Set how a clip LOOKS, in one call: the filter chain, colour grading, a 3D LUT, chroma key and background removal. `effects` is the filter chain — brightness, contrast, saturation, hue, blur, sharpen, vignette, grain, temperature, tint, tonal, shadow, glow, motion-blur, radial-blur, chromatic-aberration — and REPLACES the clip\'s chain by default so retrying is safe (pass replaceEffects: false to append). Chain order matters and is the order you give. `colorWheels`, `curves` and `hsl` are the grading stages; `lut` takes the text of a .cube file or a URL to one. `chromaKey` keys out a colour; `backgroundRemoval` runs person segmentation and replaces the background with blur, a colour, an image, a video, or transparency. Everything here renders in both the preview and the exported video, and survives a save. The result reports `segmentationMethod` so you can tell a real ML matte ("mediapipe") from the low-accuracy fallback ("heuristic"). Returns { ok, clipId, applied[], effects[], backgroundRemoval, segmentationMethod }.',
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				effects: {
					type: "array",
					description:
						"Filter chain applied in order: [{ type, params, enabled? }]. Param names and ranges per type are in the template-authoring skill.",
					items: {
						type: "object",
						properties: {
							type: { type: "string", enum: [
								"brightness",
								"contrast",
								"saturation",
								"hue",
								"blur",
								"sharpen",
								"vignette",
								"grain",
								"temperature",
								"tint",
								"tonal",
								"chromaKey",
								"shadow",
								"glow",
								"motion-blur",
								"radial-blur",
								"chromatic-aberration",
							] },
							params: { type: "object", additionalProperties: true },
							enabled: {
								type: "boolean",
								description: "False keeps it in the chain but off.",
								default: true,
							},
						},
						required: ["type"],
					},
				},
				replaceEffects: {
					type: "boolean",
					description:
						"Replace the chain. False appends, which stacks duplicates if you retry.",
					default: true,
				},
				chromaKey: {
					type: "object",
					description:
						"Key out a background colour. Unset fields take the green-screen key below.",
					properties: {
						enabled: { type: "boolean" },
						keyColor: {
							type: ["string", "object"],
							description:
								'Hex like "#00ff00", or { r, g, b } in 0..1 or 0..255.',
							default: "#00ff00",
						},
						tolerance: {
							type: "number",
							description: "0..1. Higher keys more colours.",
							default: 0.3,
						},
						edgeSoftness: { type: "number", description: "0..1.", default: 0.1 },
						spillSuppression: { type: "number", description: "0..1.", default: 0.5 },
					},
				},
				colorWheels: {
					type: "object",
					description:
						"Lift/gamma/gain grading. { shadows: {r,g,b}, midtones: {r,g,b}, highlights: {r,g,b} } each -1..1, plus shadowsLift -1..1, midtonesGamma 0.1..4 (1 = neutral), highlightsGain 0..4 (1 = neutral).",
					additionalProperties: true,
				},
				curves: {
					type: "object",
					description:
						"Tone curves as control points in 0..1: { rgb: [{x,y},…], red: […], green: […], blue: […] }. Identity is [{x:0,y:0},{x:1,y:1}].",
					additionalProperties: true,
				},
				hsl: {
					type: "object",
					description:
						"Per-colour-range adjustment, 8 ranges each (red, orange, yellow, green, aqua, blue, purple, magenta): { hue: [-180..180 ×8], saturation: [-1..1 ×8], luminance: [-1..1 ×8] }.",
					additionalProperties: true,
				},
				lut: {
					type: ["object", "null"],
					description:
						"3D LUT: { cube: \"<.cube/.3dl text>\" } or { url }, plus intensity 0..1. null removes it. Prefer 33³; a 64³ cube is over 1MB.",
					properties: {
						cube: { type: "string" },
						url: { type: "string" },
						intensity: { type: "number", default: 1 },
					},
				},
				resetColorGrading: {
					type: "boolean",
					description: "Return wheels/curves/HSL to neutral and drop any LUT.",
				},
				backgroundRemoval: {
					type: "object",
					description:
						"Person segmentation plus background replacement. Enabled automatically when you pass any of these.",
					properties: {
						enabled: { type: "boolean" },
						mode: {
							type: "string",
							enum: ["blur", "color", "image", "video", "transparent"],
						},
						blurAmount: {
							type: "number",
							description: "px, 0..50, for mode blur.",
						},
						backgroundColor: { type: "string", description: "For mode color." },
						backgroundImageUrl: {
							type: "string",
							description: "For mode image.",
						},
						backgroundVideoUrl: {
							type: "string",
							description: "For mode video.",
						},
						edgeBlur: {
							type: "number",
							description: "Matte edge softening, 0..10.",
						},
						threshold: {
							type: "number",
							description: "Foreground confidence cutoff, 0..1.",
							default: 0.7,
						},
					},
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
				effects: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				backgroundRemoval: { type: "object", additionalProperties: true },
				segmentationMethod: { type: ["string", "null"] },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_mask",
		description:
			"Mask a clip so only part of it shows. `op`: add (rectangle, ellipse, polygon or freehand), update, delete, clear (all masks on a clip), list. Multiple masks on one clip UNION their coverage. All geometry is in 0..1 canvas fractions, so a mask stays put if the canvas is resized. feathering and expansion are in pixels (feathering softens the edge, expansion grows or shrinks the shape); opacity is 0..1; inverted hides the masked area instead of keeping it. Masks render in the preview and the exported video, survive a save, and each change is its own undo step. Returns { ok, op, maskId?, mask?, masks? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "delete", "clear", "list"],
					description: "Which mask operation to perform.",
				},
				clipId: {
					type: "string",
					description:
						"Target clip. Required for add and clear; optional for list (omit to list every mask in the project).",
				},
				maskId: {
					type: "string",
					description: "Target mask, for update and delete.",
				},
				shape: {
					type: "string",
					enum: ["rectangle", "ellipse", "polygon", "freehand"],
					description: "Shape to add.",
					default: "rectangle",
				},
				x: {
					type: "number",
					description: "Rectangle left edge, 0..1.",
					default: 0.25,
				},
				y: {
					type: "number",
					description: "Rectangle top edge, 0..1.",
					default: 0.25,
				},
				width: {
					type: "number",
					description: "Rectangle width, 0..1.",
					default: 0.5,
				},
				height: {
					type: "number",
					description: "Rectangle height, 0..1.",
					default: 0.5,
				},
				cornerRadius: {
					type: "number",
					description: "Rectangle corner rounding, 0..1.",
				},
				cx: {
					type: "number",
					description: "Ellipse centre X, 0..1.",
					default: 0.5,
				},
				cy: {
					type: "number",
					description: "Ellipse centre Y, 0..1.",
					default: 0.5,
				},
				rx: {
					type: "number",
					description: "Ellipse X radius, 0..1.",
					default: 0.25,
				},
				ry: {
					type: "number",
					description: "Ellipse Y radius, 0..1.",
					default: 0.25,
				},
				points: {
					type: "array",
					description:
						"Path for polygon/freehand shapes, and the new path on update. At least 3 points, each { x, y } in 0..1.",
					items: {
						type: "object",
						properties: { x: { type: "number" }, y: { type: "number" } },
						required: ["x", "y"],
					},
				},
				feathering: {
					type: "number",
					description: "Edge softness in px, 0..100 (0 = hard edge).",
				},
				expansion: {
					type: "number",
					description: "Grow (+) or shrink (-) the shape, in px, -100..100.",
				},
				opacity: { type: "number", description: "Mask strength, 0..1." },
				inverted: {
					type: "boolean",
					description: "True hides the masked area and keeps the rest.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				clipId: { type: "string" },
				maskId: { type: "string" },
				mask: { type: ["object", "null"], additionalProperties: true },
				masks: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_crop",
		description:
			"Crop a clip, or reframe it automatically. Pass x/y/width/height as fractions of the SOURCE frame (0,0 is the top-left; x+width and y+height must each be <= 1; one left out stays as it is) — note this differs from editor_set_props, where x/y are a centre point. Pass reset: true to remove the crop. Pass autoReframe: true to analyse the clip for faces and generate animated crop keyframes that follow the subject into a new aspect ratio, which also resizes the project canvas to match — that path decodes the video and is SLOW, so it may return { status: 'running', jobId } to poll with mcp_job_status. It needs a video clip with loaded media. Its result includes `jittery`/`jitterScore`; if the track is jittery, retry with a higher `smoothing`. For crop that changes over time by hand, use editor_set_keyframes with crop.x/crop.y/crop.width/crop.height. Returns { ok, clipId, crop } or { ok, clipId, autoReframe, ratio, keyframeCount, jittery }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				x: {
					type: "number",
					description: "Left edge, 0..1 of the source frame.",
				},
				y: {
					type: "number",
					description: "Top edge, 0..1 of the source frame.",
				},
				width: {
					type: "number",
					description: "Width, 0..1 of the source frame.",
				},
				height: {
					type: "number",
					description: "Height, 0..1 of the source frame.",
				},
				reset: { type: "boolean", description: "Remove the crop entirely." },
				fillMode: {
					type: "string",
					enum: ["blur", "black"],
					description:
						"What fills the gap when the crop's aspect ratio doesn't match the canvas.",
				},
				autoReframe: {
					type: "boolean",
					description:
						"Analyse the clip and follow the subject into `ratio`. Slow; needs a video clip.",
				},
				ratio: {
					type: "string",
					enum: ["9:16", "1:1", "16:9", "4:5", "4:3"],
					description: "Shape to crop to: cut from the middle, or with autoReframe following the subject (9:16 if left out).",
				},
				trackingSpeed: {
					type: "number",
					description: "How fast the crop chases the subject, 0..1.",
					default: 0.5,
				},
				smoothing: {
					type: "number",
					description:
						"Damping applied to the crop path, 0..1. Raise to fix jitter.",
					default: 0.7,
				},
				padding: {
					type: "number",
					description: "Headroom kept around the subject, 0..1.",
					default: 0.1,
				},
				centerBias: {
					type: "number",
					description: "Pull toward frame centre, 0..1.",
					default: 0.3,
				},
				followSubject: {
					type: "boolean",
					description: "Track detected faces. False centre-crops instead.",
					default: true,
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				crop: { type: "object", additionalProperties: true },
				autoReframe: { type: "boolean" },
				ratio: { type: "string" },
				keyframeCount: { type: "number" },
				jittery: { type: "boolean" },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
];
