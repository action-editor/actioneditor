/**
 * editor_add_captions and editor_captions_from_audio. Joined into editorTools by
 * lib/mcp/tools/editor.ts.
 */
import type { ToolDef } from "../../types";
import {
	CAPTION_ANIMATION_NAMES,
	browserResult,
	builtInOrRegistered,
} from "./shared";

export const editorCaptionTools: ToolDef[] = [
	{
		name: "editor_add_captions",
		description:
			"Add karaoke/rich captions to a captions track (auto-created; set newTrack:true to force a new one). Provide either explicit word timings (words:[{text,start,end}] in seconds) for precise sync, OR plain text (+start,duration) to auto-distribute words evenly. Full styling: font, size, color, background, position (top/center/bottom), wordsPerLine, lines, animationStyle. fontSize is canvas pixels — omit it to default to ~4.4% of the shorter canvas side (≈48px at 1080p, ≈96px at 4K); do not hardcode a small size on high-res projects. Returns { trackId, count, wordCount, fontSizeCorrected? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				words: {
					type: "array",
					description: "Word timings [{ text, start, end }] in seconds.",
					items: {
						type: "object",
						properties: {
							text: { type: "string" },
							start: { type: "number" },
							end: { type: "number" },
						},
						required: ["text", "start", "end"],
					},
				},
				text: {
					type: "string",
					description:
						"Plain caption text (auto-distributed if words omitted).",
				},
				start: {
					type: "number",
					description: "Start (s) when using text.",
					default: 0,
				},
				duration: {
					type: "number",
					description: "Duration (s) when using text.",
					default: 5,
				},
				position: { type: "string", enum: ["top", "center", "bottom"] },
				fontFamily: { type: "string" },
				fontSize: {
					type: "number",
					description:
						"Caption size in canvas pixels. Omit for the resolution-aware default (~48 at 1080p, ~96 at 4K); under 4% of the short side is replaced by it (result.fontSizeCorrected).",
				},
				color: { type: "string" },
				backgroundColor: { type: "string" },
				wordsPerLine: { type: "number" },
				lines: { type: "number" },
				wordsPerChunk: {
					type: "number",
					description: "Max words per caption block.",
					default: 8,
				},
				maxChunkDuration: {
					type: "number",
					description: "Max seconds per block.",
					default: 5,
				},
				animationStyle: builtInOrRegistered(CAPTION_ANIMATION_NAMES, {
					description:
						"Caption animation: a built-in, or the owner/name id of one a plugin registered in that editor (an unknown one is refused).",
					default: "word-highlight",
				}),
				language: {
					type: "string",
					description: "ISO 639-1 code for the cues; default spoken.",
				},
				newTrack: {
					type: "boolean",
					description: "Force a new captions track.",
				},
				trackId: { type: "string" },
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				trackId: { type: "string" },
				count: { type: "number" },
				wordCount: { type: "number" },
			},
			required: ["trackId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_captions_from_audio",
		description:
			"BEST-EFFORT speech-to-text: transcribe an existing audio/video clip with the in-browser Whisper model and add word-timed captions on a new captions track. Requires the STT model to load (may download on first use) and can be slow/unreliable — prefer editor_add_captions with explicit word timings when you already have them. Returns { trackId, count, wordCount, fontSizeCorrected? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: {
					type: "string",
					description: "An audio or video clip id to transcribe. Omit for the whole video: every clip that is heard, in place of the captions there.",
				},
				start: { type: "number", description: "Without clipId: from this second of the video on." },
				end: { type: "number", description: "And up to this one." },
				language: {
					type: "string",
					description: "ISO 639-1 code for the captions; default spoken.",
				},
				fontSize: {
					type: "number",
					description:
						"Caption size in canvas pixels. Omit for the resolution-aware default (~48 at 1080p, ~96 at 4K); under 4% of the short side is replaced by it (result.fontSizeCorrected).",
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				trackId: { type: "string" },
				count: { type: "number" },
				wordCount: { type: "number" },
			},
			required: ["trackId"],
			additionalProperties: true,
		}),
	},
];
