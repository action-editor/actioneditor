/**
 * editor_* tools for sound, speed and movement over time: audio, sounds, speed, auto edit,
 * motion tracking. Joined into editorTools by lib/mcp/tools/editor.ts.
 */
import type { ToolDef } from "../../types";
import { browserResult } from "./shared";

export const editorAudioMotionTools: ToolDef[] = [
	{
		name: "editor_set_audio",
		description:
			"Set how a CLIP sounds: level, pan, fades, a volume envelope, its EQ/compressor/reverb/delay/noise-reduction chain, and ducking under a voice track. `volume` is 0..4 (1 = unchanged, 4 is about +12dB); `pan` is -1 (hard left) to 1 (hard right). `effects` is the DSP chain, applied in the order given, and REPLACES the clip's chain by default so retrying is safe (pass replaceEffects: false to append). `ducking` automatically lowers this clip whenever a chosen track has speech — the usual case is a music bed ducking under narration — and needs `sourceTrackId`; it decodes that whole track, so it is SLOW and may return { status: 'running', jobId } to poll with mcp_job_status. All of this renders in both the preview and the exported video and survives a save. For TRACK-level volume/pan/mute/solo use editor_edit_track instead. Returns { ok, clipId, applied[], volume, pan, fade, effects[], automationPointCount, ducking }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				volume: {
					type: "number",
					description:
						"Clip level, 0..4. 1 is unchanged, 0 is silent, 4 is about +12dB.",
				},
				pan: {
					type: "number",
					description:
						"Stereo position, -1 = hard left, 0 = centre, 1 = hard right.",
				},
				fadeIn: {
					type: "number",
					description: "Fade-in length in seconds from the clip's start.",
				},
				fadeOut: {
					type: "number",
					description: "Fade-out length in seconds before the clip's end.",
				},
				effects: {
					type: "array",
					description:
						"DSP chain applied in order: [{ type, params, enabled? }]. Param names and ranges per type are in the template-authoring skill.",
					items: {
						type: "object",
						properties: {
							type: {
								type: "string",
								enum: ["eq", "compressor", "reverb", "delay", "noiseReduction"],
							},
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
				volumeAutomation: {
					type: ["array", "null"],
					description:
						"Volume envelope [{ time: s from the CLIP's start, value: 0..1 multiplier }]; null removes it. ducking writes this too and wins if both are set.",
					items: {
						type: "object",
						properties: { time: { type: "number" }, value: { type: "number" } },
						required: ["time", "value"],
					},
				},
				ducking: {
					type: ["object", "null", "boolean"],
					description:
						"Duck this clip under another track's speech. Requires sourceTrackId. Pass null or false to remove it. Slow: the trigger track is decoded and analysed.",
					properties: {
						enabled: { type: "boolean" },
						sourceTrackId: {
							type: "string",
							description:
								"The track whose speech triggers the duck — usually the narration or presenter track.",
						},
						threshold: {
							type: "number",
							description:
								"Speech detection level in dBFS, -80..0. Raise it if room tone triggers the duck.",
							default: -30,
						},
						reduction: {
							type: "number",
							description:
								"Fraction of the level removed while speech plays, 0..1 (0.7 ducks to 30%).",
							default: 0.7,
						},
						attack: {
							type: "number",
							description: "Seconds to duck down, 0..2.",
							default: 0.1,
						},
						release: {
							type: "number",
							description: "Seconds to come back up, 0..5.",
							default: 0.3,
						},
						holdTime: {
							type: "number",
							description:
								"Seconds of silence bridged between words, 0..5. Raise it if the bed pumps between phrases.",
							default: 0.2,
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
				volume: { type: "number" },
				pan: { type: "number" },
				fade: { type: ["object", "null"], additionalProperties: true },
				effects: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				automationPointCount: { type: "number" },
				ducking: { type: ["object", "null"], additionalProperties: true },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_sound",
		description:
			"Browse the built-in royalty-free MUSIC and SOUND-EFFECTS catalog and drop a sound onto the timeline. Two ops. op:'list' searches the catalog and is how you discover what exists — the sounds are synthesized in the browser, so their ids cannot be guessed; filter by category (music|sfx|ambient|vocals|foley), subcategory (a music genre like cinematic/lofi/corporate, or an SFX category like whoosh/impacts/ui/transitions), mood, a free-text `search` over names and tags, and duration/BPM ranges. The reply carries the available facets, so one call is enough to narrow the next. op:'add' inserts a sound by `soundId`, or without one the best match of the same filters, as an audio clip: it lands on a new audio track (or `trackId`) at `start`, the clip takes the sound's own length unless you pass `duration` (music is repeated to fill it), and `volume` (0..4, 1 = unchanged) sets its level — a music bed usually wants 0.2–0.4 under narration. The audio is uploaded, so a saved template plays it in any tab. Follow with editor_set_audio for fades or to duck it under a voice track. Returns { ok, op, ... } with the fields for that op.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["list", "add"] },
				category: {
					type: "string",
					enum: ["music", "sfx", "ambient", "vocals", "foley"],
					description: "Narrow to one kind of sound.",
				},
				subcategory: {
					type: "string",
					description:
						"A music genre (electronic, cinematic, pop, rock, hip-hop, jazz, classical, ambient, lofi, corporate, upbeat, dramatic) or an SFX category (transitions, whoosh, impacts, ui, nature, human, mechanical, musical, cartoon, horror, sci-fi).",
				},
				mood: {
					type: ["array", "string"],
					items: { type: "string" },
					description:
						"happy, sad, energetic, calm, tense, romantic, inspiring, mysterious, playful, dark, bright, nostalgic. Matches a sound tagged with any of them.",
				},
				search: {
					type: "string",
					description: "Free text matched against names and tags.",
				},
				minDuration: { type: "number", description: "list: seconds." },
				maxDuration: { type: "number", description: "list: seconds." },
				minBpm: { type: "number", description: "list: music tempo floor." },
				maxBpm: { type: "number", description: "list: music tempo ceiling." },
				limit: {
					type: "number",
					description: "list: how many to return (max 200).",
					default: 40,
				},
				soundId: {
					type: "string",
					description: "add: the catalog id from op:'list'. Without it, the best match of category, subcategory, mood and search.",
				},
				start: {
					type: ["number", "array"],
					items: { type: "number" },
					description: "add: timeline position in seconds. A list puts the sound at each.",
					default: 0,
				},
				duration: {
					type: "number",
					description:
						"add: clip length in seconds. Defaults to the sound's own length, which is what you want for an SFX hit. Music is repeated to fill a longer one.",
				},
				trackId: {
					type: "string",
					description:
						"add: an existing audio track. Omit to put it on a new one.",
				},
				volume: {
					type: "number",
					description:
						"add: clip level 0..4 (1 = unchanged). A music bed under speech usually sits at 0.2–0.4.",
				},
				fadeIn: { type: "number", description: "add: seconds." },
				fadeOut: { type: "number", description: "add: seconds." },
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				count: { type: "number" },
				sounds: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				truncated: { type: "boolean" },
				facets: { type: "object", additionalProperties: true },
				soundId: { type: "string" },
				name: { type: "string" },
				durationSec: { type: "number" },
				mediaId: { type: "string" },
				url: { type: "string" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				volume: { type: "number" },
				nextStep: { type: "string" },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_speed",
		description:
			"Retime a CLIP: a constant speed, reverse, a speed ramp, freeze frames, and pitch correction. `speed` is 0.1..20 where 1 is unchanged, 2 is twice as fast and 0.5 is half speed; changing it resizes the clip on the timeline (a 10s clip at 2x becomes 5s), and by default the clip's separate audio (if the media was split with editor_edit_clip separateAudio) is retimed with it. `keyframes` is a ramp — speed at points measured in seconds from the clip's start, interpolated with the given easing — which is what you want for a slow-motion moment inside a normal-speed clip. `freezeFrames` hold a single frame for a stretch, and the audio is held silent with it. `pitchCorrection` keeps voices sounding natural when slowed or sped up; turn it off for an intentional chipmunk or slow-mo-growl effect. Everything here renders in the preview and the exported video, applies to picture and sound together, and is a single undo step. Returns { ok, clipId, speed, reversed, duration, keyframes[], freezeFrames[], pitchCorrection, effectiveDuration }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				speed: {
					type: "number",
					description:
						"Constant playback rate, 0.1..20. 1 is unchanged. Resizes the clip on the timeline.",
				},
				reversed: {
					type: "boolean",
					description: "Play the clip backwards. Combines with speed.",
				},
				affectLinkedAudio: {
					type: "boolean",
					description:
						"Also retime the separate audio clip made from the same media, so picture and sound stay in sync. False retimes only this clip.",
					default: true,
				},
				keyframes: {
					type: ["array", "null"],
					description:
						"Speed ramp [{ time: s from the CLIP's start, speed, easing? }]. Replaces any existing ramp; null or [] removes it.",
					items: {
						type: "object",
						properties: {
							time: {
								type: "number",
								description: "Seconds from the clip's start.",
							},
							speed: {
								type: "number",
								description: "Rate at this point, 0.1..20.",
							},
							easing: {
								type: "string",
								enum: [
									"linear",
									"ease-in",
									"ease-out",
									"ease-in-out",
									"bounce",
									"elastic",
								],
								description: "How the rate travels to this point.",
								default: "ease-in-out",
							},
						},
						required: ["time", "speed"],
					},
				},
				freezeFrames: {
					type: ["array", "null"],
					description:
						"Frames to hold [{ time, duration }] in seconds from the clip's start, audio silent through each. Replaces existing freezes; null or [] removes them.",
					items: {
						type: "object",
						properties: {
							time: {
								type: "number",
								description: "Seconds from the clip's start.",
							},
							duration: {
								type: "number",
								description: "How long to hold, in seconds.",
							},
						},
						required: ["time", "duration"],
					},
				},
				pitchCorrection: {
					type: "boolean",
					description:
						"Keep the original pitch when retiming, so speech sounds natural. False lets pitch follow speed.",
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
				speed: { type: "number" },
				reversed: { type: "boolean" },
				duration: { type: "number" },
				keyframes: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				freezeFrames: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				pitchCorrection: { type: "boolean" },
				effectiveDuration: {
					type: "number",
					description:
						"How long the clip actually plays for once its ramp and freezes are integrated. Equals duration when the speed is constant.",
				},
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_auto_edit",
		description:
			"Automatic editing passes over a clip. `analyzeSilence` reports the silent stretches in a clip without changing anything — call it first if you want to show the user what would be cut. `cutSilence` removes them and closes the gaps, which is the usual way to tighten a talking-head take. `analyzeBeats` finds the tempo and beat positions of a music clip and puts markers on the timeline (they survive a save, and later calls can reuse them). `splitOnBeats` cuts the clips on a chosen track at every Nth downbeat, for a montage that changes shot on the beat. `syncToBeats` retimes a set of clips so each one lands on a beat. All of these decode audio, so they are SLOW and may return { status: 'running', jobId } to poll with mcp_job_status; each is a single undo step. Note that cutSilence and splitOnBeats change the timeline structure, so clip ids from an earlier editor_state may no longer exist afterwards — re-read the state before addressing clips by id. Returns { ok, op, ... } with the fields for that op.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"analyzeSilence",
						"cutSilence",
						"analyzeBeats",
						"splitOnBeats",
						"syncToBeats",
					],
				},
				clipId: {
					type: "string",
					description:
						"For analyzeSilence/cutSilence, the clip to tighten. For analyzeBeats, the music or narration clip to analyse.",
				},
				threshold: {
					type: "number",
					description:
						"Silence: level in dBFS below which audio counts as silent, -80..0. Raise it toward 0 to cut more aggressively.",
					default: -40,
				},
				minSilenceDuration: {
					type: "number",
					description:
						"Silence: shortest gap worth cutting, in seconds. Below about 0.3 the result sounds clipped.",
					default: 0.5,
				},
				paddingBefore: {
					type: "number",
					description:
						"Silence: seconds of the gap left in before each cut, so words aren't clipped at the head.",
					default: 0.1,
				},
				paddingAfter: {
					type: "number",
					description:
						"Silence: seconds left in after each cut, so breaths aren't clipped at the tail.",
					default: 0.1,
				},
				bpm: {
					type: "number",
					description:
						"analyzeBeats: skip detection and lay markers on a fixed tempo instead. Use it when you already know the track's BPM, or when detection returned a low confidence.",
				},
				trackId: {
					type: "string",
					description:
						"splitOnBeats: the track whose clips get cut. Usually the video track, with the beats coming from a music clip on another track.",
				},
				beatsPerCut: {
					type: "number",
					description:
						"splitOnBeats: cut every Nth downbeat, 1..64 (4 is once a bar in 4/4).",
					default: 4,
				},
				clipIds: {
					type: "array",
					items: { type: "string" },
					description:
						"syncToBeats: the clips to lay onto beats, in the order they should appear.",
				},
				syncMode: {
					type: "string",
					enum: ["smart", "one-per-beat", "preserve-duration"],
					description:
						"syncToBeats: 'one-per-beat' gives every clip one beat; 'preserve-duration' only moves each start onto a beat; 'smart' fits the clips across the beats.",
					default: "smart",
				},
				beatSubdivision: {
					type: "number",
					enum: [1, 2, 4],
					description:
						"syncToBeats: 1 = every beat, 2 = every other, 4 = once a bar.",
					default: 1,
				},
				offsetMs: {
					type: "number",
					description:
						"syncToBeats: shift every cut by this many milliseconds. Negative lands slightly ahead of the beat, which usually reads as tighter.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				silentRegions: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				totalSilenceDuration: { type: "number" },
				removedDuration: { type: "number" },
				cutCount: { type: "number" },
				bpm: { type: "number" },
				confidence: {
					type: "number",
					description:
						"0..1. Below about 0.5 the tempo is a guess — pass an explicit bpm instead of trusting it.",
				},
				beatCount: { type: "number" },
				downbeatCount: { type: "number" },
				splitCount: { type: "number" },
				syncedClips: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_track_motion",
		description:
			"Track a moving object in a video clip, then pin another clip (text, shape, logo, blur) to it so it follows. op track analyses the clip: give a rectangle around the object in SOURCE PIXELS of the video, not canvas fractions (editor_get_clip has the media's width/height), over visible detail. algorithm face suits a face. Tracking decodes every frame, so it returns a running job to poll with mcp_job_status; maxSeconds bounds the cost. op attach pins elementId to a finished track: its centre rides on the object's, by keyframes, so pin it again after moving or trimming either clip; list reports tracks with average confidence (below ~0.5 the path drifted); detach unpins. Tracks are saved with the project. Returns { ok, op, ... }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["track", "attach", "detach", "list"],
					description:
						"track analyses the clip; attach pins a clip to the result.",
					default: "track",
				},
				clipId: {
					type: "string",
					description:
						"track/list: the VIDEO clip to analyse. Must be a video; images and audio have no motion to follow.",
				},
				x: {
					type: "number",
					description:
						"track: left edge of the region to follow, in source pixels.",
				},
				y: {
					type: "number",
					description:
						"track: top edge of the region to follow, in source pixels.",
				},
				width: {
					type: "number",
					description:
						"track: region width in source pixels. Under about 24px there is rarely enough detail to track; a box snug around the object works better than a loose one.",
				},
				height: {
					type: "number",
					description: "track: region height in source pixels.",
				},
				algorithm: {
					type: "string",
					enum: ["opticalFlow", "face"],
					description:
						"\"face\" re-detects the face every frame, so it cannot drift and survives the subject turning away and back.",
					default: "opticalFlow",
				},
				startFrame: {
					type: "number",
					description:
						"track: first frame to analyse, counted from the clip's in-point.",
					default: 0,
				},
				maxSeconds: {
					type: "number",
					description:
						"track: how much of the clip to analyse, in seconds. Every frame is decoded, so this is the main cost control.",
					default: 10,
				},
				smoothing: {
					type: "number",
					description:
						"track: moving-average radius in frames for the finished path, max 30. 2-4 removes jitter without visibly lagging.",
					default: 0,
				},
				confidenceThreshold: {
					type: "number",
					description:
						"track: 0..1. Frames scoring below it are reported in lostFrames; it does not change the path.",
					default: 0.7,
				},
				trackId: {
					type: "string",
					description:
						"attach: which track to pin to. Defaults to the newest track on the clip.",
				},
				elementId: {
					type: "string",
					description:
						"attach/detach: the clip id to pin to the track (or unpin). This is the clip that will follow the object.",
				},
				offsetX: {
					type: "number",
					description:
						"attach: canvas pixels right of the object's centre, for a label beside it. Alone, offsetY stays.",
				},
				offsetY: {
					type: "number",
					description: "attach: canvas pixels below the object's centre.",
				},
				applyScale: {
					type: "boolean",
					description:
						"attach: the pinned clip grows and shrinks as the object moves toward or away from camera. A clip with scale keyframes of its own keeps them.",
					default: true,
				},
				applyRotation: {
					type: "boolean",
					description: "attach: the pinned clip turns with the object.",
					default: true,
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				trackId: { type: "string" },
				clipId: { type: "string" },
				algorithm: { type: "string" },
				keyframeCount: { type: "number" },
				startFrame: { type: "number" },
				endFrame: { type: "number" },
				frameRate: { type: "number" },
				averageConfidence: {
					type: "number",
					description:
						"0..1, the mean over analysed frames. Below about 0.5 the path drifted and is not worth attaching to.",
				},
				lostFrames: {
					type: "array",
					items: { type: "number" },
					description: "Frames that scored below confidenceThreshold.",
				},
				reseeds: {
					type: "number",
					description:
						"How many times features had to be re-picked. A high count on a short clip means difficult footage.",
				},
				tracks: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				elementId: { type: "string" },
				follows: {
					type: "array",
					items: { type: "string", enum: ["position", "scale", "rotation"] },
					description: "attach: what moves with the object. scale and rotation only when the object's change.",
				},
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
];
