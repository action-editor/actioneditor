/**
 * editor_add_presenter and editor_add_voiceover. Joined into editorTools by lib/mcp/tools/editor.ts.
 */
import type { ToolDef } from "../../types";
import {
	CAPTION_ANIMATION_NAMES,
	browserResult,
	builtInOrRegistered,
} from "./shared";

export const editorPresenterTools: ToolDef[] = [
	{
		name: "editor_add_presenter",
		description:
			"Add an AI PRESENTER that narrates a script: Kokoro TTS speech, a baked talking-presenter video, the narration audio and karaoke captions, synced and re-editable in the Inspector. mode talking-object is a 2.5D puppet from an AI subject or uploaded image; avatar is a 3D VRM/GLB. The baked presenter is transparent: the alpha is carried in the frames, so leave `background` unset. For a dialogue in one 3D shot use placement:'in-scene' and call once per line with the speaker's objectClipId and start (each result's speechEnd is where the reply starts). Slow; may return a running job to poll with mcp_job_status. Returns { clipId, mode, voiceId, words }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				script: {
					type: "string",
					description: "What the presenter should say (narration).",
				},
				translation: {
					type: "string",
					description:
						"Spoken text when the script language differs from the Kokoro voice. The script stays as written. Omit it and the tab asks a GPU to translate before speaking. Voice clones are not translated.",
				},
				mode: {
					type: "string",
					enum: ["talking-object", "avatar"],
					description:
						"talking-object (2.5D/3D puppet) or avatar (3D VRM/GLB human; the default in-scene).",
				},
				voiceId: {
					type: "string",
					description:
						"Kokoro voice id; audition with ai_list_voices / ai_preview_voice.",
					default: "af_heart",
				},
				position: {
					type: "string",
					enum: ["corner", "side", "center", "full"],
					description: "Placement on the canvas.",
					default: "corner",
				},
				size: {
					type: "number",
					description: "Presenter size as 0..1 of the canvas.",
					default: 0.3,
				},
				background: {
					type: "string",
					description:
						"Fallback card colour (CSS), used only where transparency cannot be baked. Normally leave unset: the presenter is transparent.",
					default: "#0b0b12",
				},
				talkingObjectSource: {
					type: "string",
					enum: ["ai", "upload"],
					description:
						"talking-object: AI-generated subject or an uploaded character image.",
					default: "ai",
				},
				talkingObjectSubject: {
					type: "string",
					description:
						"talking-object AI: what to generate, e.g. 'a friendly robot mascot'.",
				},
				uploadedCharacterUrl: {
					type: "string",
					description:
						"talking-object upload: public, CORS-accessible image URL of the character.",
				},
				talkingObjectMode: {
					type: "string",
					enum: ["2d", "3d"],
					description:
						"talking-object visual tier (3d needs avatarCustomGlbUrl).",
					default: "2d",
				},
				avatarPresetId: {
					type: "string",
					description: "avatar: preset id from the avatar manifest.",
				},
				avatarId: {
					type: "string",
					description:
						"Library avatar. When that row has modelUrl, prefills avatarCustomGlbUrl. Compose / AI Scene still use sourceImages.",
				},
				avatarCustomGlbUrl: {
					type: "string",
					description:
						"avatar: custom .vrm/.glb, e.g. an editor_generate_mesh TRELLIS mesh (Mixamo idle + speech morphs). Prefill from a library avatar's modelUrl.",
				},
				placement: {
					type: "string",
					enum: ["overlay", "in-scene"],
					description:
						"avatar only. 'overlay' bakes a transparent video over the frame (position/size apply); 'in-scene' puts the avatar in a 3D scene as an object.",
					default: "overlay",
				},
				sceneId: {
					type: "string",
					description:
						"placement:'in-scene' — which scene to join. Defaults to the only scene, or creates one.",
				},
				objectClipId: {
					type: "string",
					description:
						"placement:'in-scene' — give this line to an EXISTING character (a clipId a previous call returned) instead of adding another. Implies in-scene.",
				},
				start: {
					type: "number",
					description:
						"placement:'in-scene' — timeline seconds this line begins; audio, captions and mouth shift together. Chain from the previous speechEnd.",
					default: 0,
				},
				exaggeration: {
					type: "number",
					description:
						"Clone expressiveness 0–1.5. Applied when voiceId is a Chatterbox clone.",
				},
				talkingObjectMouthSet: {
					type: "string",
					description:
						"talking-object: mouth-shape set id from the presenter inspector (ops already apply this).",
				},
			},
			required: ["script"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				sceneId: { type: "string" },
				placement: { type: "string" },
				turns: {
					type: "number",
					description: "in-scene: lines this character has spoken so far.",
				},
				speechEnd: {
					type: "number",
					description: "in-scene: seconds at which their last line ends.",
				},
				mode: { type: "string" },
				voiceId: { type: "string" },
				words: {
					type: ["number", "array"],
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_voiceover",
		description:
			"Add a NARRATION VOICEOVER with no on-screen presenter: Kokoro TTS speaks the script into an audio clip and by default adds karaoke captions (Whisper-aligned timing, your script as the text). Adding captions replaces existing caption tracks so stale transcript karaoke cannot drift. Use editor_add_presenter when you also want a character on screen. fontSize is canvas pixels; omit it for the resolution-aware default (~4.4% of the short side). Slow; may return a running job to poll with mcp_job_status. Returns { ok, clipId, trackId, voiceId, durationSec, words, captionsAdded, captionsTrackId?, captionTimingSource?, clearedCaptionCount?, fontSizeCorrected? }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				script: { type: "string", description: "The narration text to speak." },
				translation: {
					type: "string",
					description:
						"Spoken text when the script language differs from the Kokoro voice. Captions follow these words. Omit it and the tab asks a GPU to translate before speaking. Voice clones are not translated.",
				},
				voiceId: {
					type: "string",
					description:
						"Kokoro voice id; audition with ai_list_voices / ai_preview_voice.",
					default: "af_heart",
				},
				speed: {
					type: "number",
					description: "Speech rate 0.5–2.",
					default: 1,
				},
				exaggeration: {
					type: "number",
					description:
						"Clone expressiveness 0–1.5. Applied when voiceId is a Chatterbox clone.",
				},
				start: {
					type: "number",
					description: "Timeline start in seconds.",
					default: 0,
				},
				captions: {
					type: "boolean",
					description: "Add synced karaoke captions. false for voice only.",
					default: true,
				},
				transcribeForSync: {
					type: "boolean",
					description:
						"Whisper-align caption timing to the TTS audio; the caption text stays your script. false is a faster even-split approximation.",
					default: true,
				},
				position: {
					type: "string",
					enum: ["top", "center", "bottom"],
					description: "Caption vertical position.",
					default: "bottom",
				},
				fontFamily: { type: "string" },
				fontSize: {
					type: "number",
					description:
						"Karaoke caption size in canvas pixels. Omit for the resolution-aware default (~48 at 1080p, ~96 at 4K); under 4% of the short side is replaced by it (result.fontSizeCorrected).",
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
					description: "Max seconds per caption block.",
					default: 5,
				},
				animationStyle: builtInOrRegistered(CAPTION_ANIMATION_NAMES, {
					description:
						"Caption animation: a built-in, or the owner/name id of one a plugin registered in that editor (an unknown one is refused).",
					default: "word-highlight",
				}),
				trackId: {
					type: "string",
					description:
						"Existing audio track to add the voiceover to (optional).",
				},
			},
			required: ["script"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				voiceId: { type: "string" },
				durationSec: { type: "number" },
				words: { type: "number" },
				captionsAdded: { type: "boolean" },
				captionsTrackId: { type: "string" },
				captionTimingSource: {
					type: "string",
					enum: ["whisper", "even"],
					description:
						"How karaoke word times were derived (whisper = aligned to TTS).",
				},
				clearedCaptionCount: {
					type: "number",
					description: "Prior subtitles removed before adding VO karaoke.",
				},
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
];
