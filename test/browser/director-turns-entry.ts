/**
 * Browser bundle entry for whole turns of a guest's Director on the real store,
 * engines, undo stacks and tools. Only the models are played: one stand-in
 * answers as the translator, as the picture model and as the Director's own
 * model, and writes down which of them was asked (lib/llm/backends/
 * claude-plan-backend.ts: a page that carries a plan asks it for all three).
 */
import { getSpeedEngine, type Subtitle, type Track } from "@actioneditor/core";
import { runDirectorAgent } from "../../lib/ai-director/director-runtime";
import { BROWSER_DIRECTOR_MODEL_ID, setDirectorModelChoice } from "../../lib/ai-director/model-choice";
import { invokeDirectorServerTool, runDirectorMcpTool } from "../../lib/ai-director/run-mcp-tool";
import { waitForEditorReady } from "../../lib/editor/automation";
import { setEditorSessionMode } from "../../lib/editor/session";
import { editorAddCaptions } from "../../packages/actioneditor-editor/services/mcp-editor-ops/captions";
import { ensureDefaultMcpRelayHandlers, registerMcpRelayHandler } from "../../packages/actioneditor-editor/services/mcp-relay-client";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { commitPendingClipHistory, useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useTimelineStore } from "../../packages/actioneditor-editor/stores/timeline-store";
import { useUIStore } from "../../packages/actioneditor-editor/stores/ui-store";

setEditorSessionMode("guest");

const store = () => useProjectStore.getState();
const moment = (ms = 8) => new Promise((resolve) => setTimeout(resolve, ms));

interface Asked {
	who: "translator" | "pictures" | "director";
	pictures: number;
	text: string;
}
let asked: Asked[] = [];
/** What the Director's own model does, a tool a step. "$title" stands for the title's id. */
interface Step {
	tool: string;
	args: Record<string, unknown>;
}
let steps: Step[] = [];
let taken = 0;
/** What it asks back instead. */
let wants: string[] = [];
let lengths = false;
let asksBack = "";
let translatorFails = "";
/** The sentence it tells the person at the end. */
let says = "";
let ids: Record<string, string> = {};
const TEXTS: Record<string, string> = { title: "Summer sale ends Friday", closing: "Order at the link below" };

/** As a translator would: in the other language's letters where the test reads them, line for line. */
const SPANISH: Record<string, string> = {
	"Summer sale ends Friday": "La oferta de verano termina el viernes",
	"Order at the link below": "Haz tu pedido en el enlace de abajo",
	"We bake two hundred loaves a day": "Horneamos doscientos panes al día",
	"and we start at three.": "y empezamos a las tres.",
	"We bake two hundred loaves a day and we start at three.": "Horneamos doscientos panes al día y empezamos a las tres.",
	"Come and see us": "Ven a vernos",
};

(window as unknown as { actionEditorClaude: unknown }).actionEditorClaude = {
	complete: async (input: string | Array<{ content: string }>, options?: { images?: Blob[] }) => {
		const text = typeof input === "string" ? input : input.map((turn) => turn.content).join("\n");
		const pictures = options?.images?.length ?? 0;
		const who = pictures ? "pictures" : text.startsWith("Translate the text between") ? "translator" : "director";
		asked.push({ who, pictures, text });
		if (who === "pictures") return { text: JSON.stringify({ answer: "Yes, the title sits over her mouth", evidence: "White letters cross her chin." }) };
		if (who === "translator") {
			if (translatorFails) throw new Error(translatorFails);
			const lines = text.split(/\n-----\n?/)[1].split("\n");
			return { text: lines.map((line) => SPANISH[line] ?? `(es) ${line}`).join("\n") };
		}
		return { text: directorSays(text) };
	},
};

/** The answer to each of the Director's questions (lib/ai-director/step-questions.ts, agent-loop.ts), a "None" where all is done, as small models write it. */
function directorSays(question: string): string {
	// A clip is called what the timeline in the question calls it.
	const read = (name: string) => new RegExp(`"id":"([^"]+)"[^{}]*"text":"${TEXTS[name]}"`).exec(question)?.[1];
	const say = (answer: unknown) => JSON.stringify(answer).replace(/\$(\w+)/g, (all, name: string) => read(name) ?? ids[name] ?? all);
	if (/Write the (?:arguments|one JSON object)/.test(question)) return say(steps[taken++]?.args ?? {});
	const next = steps[taken];
	if (question.includes('In "remaining"')) {
		const parts = steps.map((step, i) => ({ part: step.tool, done: i < taken }));
		return say(next ? { parts, remaining: `the ${next.tool} part`, tool: next.tool } : { parts, remaining: "None", tool: steps[0].tool });
	}
	// What the user wants, out of a few words (open-video-questions.ts).
	if (question.includes('Reply with JSON only: {"wants"')) return say({ wants: wants.shift() ?? "same" });
	if (question.includes("Pick the one tool")) return say(next ? { tool: next.tool, question: null } : { tool: null, question: asksBack || "Which one?" });
	return says || "All done.";
}

function clip(id: string, startTime: number, duration: number) {
	return { id, mediaId: `media-${id}`, trackId: "main", startTime, duration, inPoint: 0, outPoint: duration, effects: [], audioEffects: [], transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 }, volume: 1, keyframes: [] };
}

const cue = (id: string, text: string, startTime: number, endTime: number): Subtitle => {
	const words = text.split(" ");
	const each = (endTime - startTime) / words.length;
	return { id, text, startTime, endTime, words: words.map((word, i) => ({ text: word, startTime: startTime + i * each, endTime: startTime + (i + 1) * each })) } as unknown as Subtitle;
};

export interface Stage {
	/** Three video clips without their files: for edits, not for a look. "apart": a track each, the last on top, as the library adds them. */
	clips?: boolean | "apart";
	/** The filters a clip has from the start: `{ three: [["blur", { radius: 10 }]] }`. */
	looks?: Record<string, Array<[type: string, params: Record<string, number>]>>;
	captions?: boolean;
	texts?: boolean;
	/** The clips have a sound of their own, and "music" lies under them on its track. */
	sound?: boolean | "music";
	/** What the editor's own tools put on the clips and titles beforehand. */
	given?: Step[];
	/** Steps of the message before this one: an undo takes them back. */
	earlier?: Step[];
	/** A drawn logo, "$logo" in the steps. */
	logo?: boolean;
	playhead?: number;
	/** Selected on the timeline: a video clip's id. */
	selected?: string;
	steps?: Step[];
	/** What the model says the user wants, each time it is given a few words for it. "same" when they run out. */
	wants?: string[];
	/** Also shows how long each transition takes, how long each clip comes in and goes away, how far it zooms, the outlines of the titles and until when they are seen, held frames, shakes, and the look of the captions. */
	lengths?: boolean;
	asksBack?: string;
	translatorFails?: string;
	says?: string;
	history?: Array<{ role: string; text: string }>;
	/** What the chat puts under a signed-in person's words: the files, the brand, the pipeline. */
	notes?: string;
	/** What the app's own help says about the message. */
	help?: string;
}

const withIds = (args: Record<string, unknown>) => JSON.parse(JSON.stringify(args).replace(/\$(\w+)/g, (all, key: string) => ids[key] ?? all)) as Record<string, unknown>;

async function open(stage: Stage) {
	await waitForEditorReady();
	store().createNewProject("director turns", { width: 1080, height: 1920, frameRate: 30 });
	const { project } = store();
	const track = (id: string, type: Track["type"], clips: unknown[] = []): Track => ({ id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false }) as unknown as Track;
	const clips = (stage.clips ? [clip("one", 0, 4), clip("two", 4, 4), clip("three", 8, 4)] : []).map((c) => ({ ...c, effects: (stage.looks?.[c.id] ?? []).map(([type, params], i) => ({ id: `${c.id}-fx-${i}`, type, params, enabled: true })) }));
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: {
				...project.mediaLibrary,
				items: [
					...clips.map((c) => ({ id: c.mediaId, name: `${c.id}.mp4`, type: "video", metadata: { width: 1920, height: 1080, duration: 60, frameRate: 30, ...(stage.sound ? { channels: 2, sampleRate: 48000 } : {}) }, blob: null, fileHandle: null })),
					...(stage.sound === "music" ? [{ id: "media-song", name: "calm-music.mp3", type: "audio", metadata: { duration: 60, channels: 2, sampleRate: 48000 }, blob: null, fileHandle: null }] : []),
				] as never,
			},
			timeline: {
				...project.timeline,
				duration: 12,
				tracks: [
					track("titles", "text"),
					track("captions", "captions"),
					...(stage.clips === "apart" ? clips.map((c) => track(`main-${c.id}`, "video", [{ ...c, trackId: `main-${c.id}` }])).reverse() : clips.length ? [track("main", "video", clips)] : []),
					...(stage.sound === "music" ? [track("sound", "audio", [{ ...clip("song", 0, 12), trackId: "sound" }])] : []),
				],
				subtitles: stage.captions ? [cue("cue-1", "We bake two hundred loaves a day", 0, 2), cue("cue-2", "and we start at three.", 2, 4), cue("cue-3", "Come and see us", 5, 6.5)] : [],
			},
		},
	});
	ids = {};
	if (stage.texts !== false) {
		ids.title = store().createTextClip("titles", 0, TEXTS.title, 4)?.id ?? "";
		ids.closing = store().createTextClip("titles", 8, TEXTS.closing, 4)?.id ?? "";
	}
	if (stage.logo) {
		const drawn = await runDirectorMcpTool("editor_add_svg", { svg: '<svg viewBox="0 0 200 100"><rect width="200" height="100" fill="red"/></svg>', start: 0, duration: 4, scale: 0.2 });
		ids.logo = /"clipId":"([^"]+)"/.exec(drawn.detail)?.[1] ?? drawn.detail;
	}
	const play = async (played: readonly Step[] = []) => {
		for (const { tool, args } of played) {
			const done = await runDirectorMcpTool(tool, withIds(args));
			if (!done.ok) throw new Error(`${tool}: ${done.detail}`);
		}
	};
	await play(stage.given);
	await moment();
	commitPendingClipHistory();
	store().actionHistory.clear();
	useProjectStore.setState({ clipUndoStack: [], clipRedoStack: [] });
	await play(stage.earlier);
	useTimelineStore.getState().setPlayheadPosition(stage.playhead ?? 0);
	useUIStore.getState().selectMultiple(stage.selected ? [{ type: "clip", id: stage.selected }] : []);
	asked = [];
	steps = stage.steps ?? [];
	taken = 0;
	wants = [...(stage.wants ?? [])];
	lengths = Boolean(stage.lengths);
	asksBack = stage.asksBack ?? "";
	translatorFails = stage.translatorFails ?? "";
	says = stage.says ?? "";
	await moment();
}

/** What a person reads, sees and hears: the texts with their colour, size and height, the captions with their times, the video clips, the shape. */
function shown() {
	const { timeline, settings } = store().project;
	const clips = timeline.tracks.filter((t) => t.type === "video").flatMap((t) => t.clips).sort((a, b) => a.startTime - b.startTime);
	return {
		shape: `${settings.width}x${settings.height}`,
		sizes: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => t.style.fontSize),
		heights: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => t.transform.position.y),
		lengths: clips.map((c) => c.duration),
		volumes: clips.map((c) => c.volume),
		/** What plays on the sound tracks. */
		sounds: timeline.tracks.filter((t) => t.type === "audio").flatMap((t) => t.clips.map((c) => `${c.mediaId.startsWith("media-") ? c.mediaId.slice(6) : store().getMediaItem(c.mediaId)?.name}@${c.startTime}-${c.startTime + c.duration} ${c.volume}`)).sort(),
		speeds: clips.map((c) => c.speed ?? 1),
		filters: clips.map((c) => c.effects.length),
		looks: clips.map((c) => c.effects.map(({ type, params }) => `${type} ${Object.values(params)[0]}`).join(", ")),
		wide: clips.map((c) => c.transform.scale.x),
		turned: clips.map((c) => c.transform.rotation),
		crops: clips.map((c) => (c.transform.crop ? "cropped" : "")),
		fits: clips.map((c) => c.transform.fitMode ?? ""),
		cuts: timeline.tracks.flatMap((t) => t.transitions ?? []).map((t) => `${t.type} ${t.clipAId}-${t.clipBId}`).sort(),
		...(lengths
			? {
					zooms: clips.map((c) => (c.keyframes ?? []).filter((k) => k.property === "scale.x" && !/^kf-(?:entry|exit)/.test(k.id)).map((k) => `${Math.round(Number(k.value) * 100) / 100}@${Math.round(k.time * 100) / 100}`).join(" ")),
					outlines: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => (t.style.strokeColor && t.style.strokeWidth ? `${t.style.strokeColor} ${t.style.strokeWidth}` : "")),
					until: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => `${t.startTime}-${t.startTime + t.duration}`),
					held: clips.map((c) => getSpeedEngine().getFreezeFrames(c.id).map((f) => `${Math.round(f.sourceTime * 100) / 100} for ${Math.round(f.duration * 100) / 100}`).join(", ")),
					shakes: clips.map((c) => (c.emphasisAnimation && c.emphasisAnimation.type !== "none" ? c.emphasisAnimation.type : "")),
					// What is drawn: `captionStyle` first.
					captionLooks: timeline.subtitles.map(({ style, captionStyle: rich }) => `${rich?.font?.color ?? style?.color} ${rich?.font?.size ?? style?.fontSize}`),
					takes: [
						...timeline.tracks.flatMap((t) => t.transitions ?? []).map((t) => `${t.clipAId}-${t.clipBId} ${[t.duration, t.params?.direction].filter(Boolean).join(" ")}`).sort(),
						...clips.flatMap((c) => {
							const at = (side: string) => (c.keyframes ?? []).filter((k) => k.id.startsWith(`kf-${side}-`)).map((k) => k.time);
							return [...(at("entry").length ? [`${c.id} in ${Math.max(...at("entry"))}`] : []), ...(at("exit").length ? [`${c.id} out ${c.duration - Math.min(...at("exit"))}`] : [])];
						}),
					],
				}
			: {}),
		/** What moves or fades in each clip. */
		moves: clips.map((c) => [...new Set((c.keyframes ?? []).map((k) => `${/^kf-(?:entry|exit)/.exec(k.id)?.[0].slice(3) ?? "own"} ${k.property}`))].join(", ")),
		titles: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => [t.animation && t.animation.preset !== "none" && `${t.animation.preset} ${t.animation.inDuration}/${t.animation.outDuration}`, t.style.shadowColor && "shadow", t.style.strokeColor && t.style.strokeWidth && "outline", t.style.backgroundColor && "box", ["bold", "700"].includes(String(t.style.fontWeight)) && "bold", t.style.textDecoration === "underline" && "underline"].filter(Boolean).join(", ")),
		logos: (useEngineStore.getState().getGraphicsEngine()?.getAllSVGClips() ?? []).map((c) => c.transform.scale.x),
		texts: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => `${t.text} @${t.startTime} ${t.style.color}`),
		captions: timeline.subtitles.map((c) => `${c.text} @${c.startTime}-${c.endTime}`),
		words: timeline.subtitles.map((c) => ((c as unknown as { words?: Array<{ startTime: number; endTime: number }> }).words ?? []).every((w) => w.startTime >= c.startTime - 0.001 && w.endTime <= c.endTime + 0.001)),
		// In the order they play: an undone delete puts a clip at the end of its track's list.
		clips: clips.map((c) => `${c.id}@${c.startTime}`),
	};
}

/** One message to the Director: the timeline before it, after it, one undo later and one redo after that. */
async function say(message: string, stage: Stage = {}) {
	await open(stage);
	const before = shown();
	const turn = await runDirectorAgent({
		message: [message, stage.notes].filter(Boolean).join("\n\n"),
		request: message,
		history: stage.history,
		help: async (how) => `${how ? stage.help ?? "" : ""}`,
	});
	const after = shown();
	const questions = asked.map(({ who, pictures }) => (pictures ? `${who}:${pictures}` : who));
	const texts = asked.map((a) => a.text);
	await moment();
	await store().undo();
	const undone = shown();
	await moment();
	await store().redo();
	return { reply: turn.reply, waiting: turn.waiting, before, after, undone, redone: shown(), questions, texts };
}

/** The guest's tool by itself, as an AI app linked to this page calls it. */
async function tool(name: string, args: Record<string, unknown>, stage: Stage = {}) {
	await open(stage);
	const before = shown();
	const out = await invokeDirectorServerTool(name, withIds(args));
	return { out, before, after: shown() };
}

/**
 * From here on as for somebody signed in whose Director runs on a model of
 * their browser, or on Built In AI; with `editor`, the editor is on screen with
 * the video open. A still is saved to the account's storage: here it only gets
 * its address, and the size that was asked for.
 */
async function signIn({ model = BROWSER_DIRECTOR_MODEL_ID, editor = false }: { model?: string; editor?: boolean } = {}) {
	setEditorSessionMode("account");
	setDirectorModelChoice(model);
	(window as unknown as { __mediaEditorHostSave?: unknown }).__mediaEditorHostSave = editor ? () => {} : undefined;
	await ensureDefaultMcpRelayHandlers();
	// What Whisper hears, in the seconds of the video; placed by the editor's own tool.
	registerMcpRelayHandler("editor_captions_from_audio", async () => {
		const words = "we bake two hundred loaves a day and we start at three".split(" ").map((text, i) => ({ text, start: i, end: i + 0.9 }));
		const { count } = (await editorAddCaptions({ words })) as { count: number };
		return { ok: true, count, wordCount: words.length };
	});
	registerMcpRelayHandler("editor_render_preview", async (args) => ({ ok: true, imageUrl: `https://files.example.test/still-${args.time}.${args.format}?w=${args.width}` }));
}

declare global {
	interface Window {
		__directorTurns: { say: typeof say; shown: typeof shown; tool: typeof tool; signIn: typeof signIn; withoutPlan: () => void };
	}
}

window.__directorTurns = {
	say,
	shown,
	tool,
	signIn,
	/** From here on as on the site for a guest: no plan, so only the browser's own models. */
	withoutPlan: () => {
		Reflect.deleteProperty(window, "actionEditorClaude");
	},
};
