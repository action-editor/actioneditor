/**
 * Browser bundle entry for whole turns of a guest's Director on the real store,
 * engines, undo stacks and tools. Only the models are played: one stand-in
 * answers as the translator, as the picture model and as the Director's own
 * model, and writes down which of them was asked (lib/llm/backends/
 * claude-plan-backend.ts: a page that carries a plan asks it for all three).
 */
import type { Subtitle, Track } from "@actioneditor/core";
import { runDirectorAgent } from "../../lib/ai-director/director-runtime";
import { BROWSER_DIRECTOR_MODEL_ID, setDirectorModelChoice } from "../../lib/ai-director/model-choice";
import { invokeDirectorServerTool } from "../../lib/ai-director/run-mcp-tool";
import { waitForEditorReady } from "../../lib/editor/automation";
import { setEditorSessionMode } from "../../lib/editor/session";
import { ensureDefaultMcpRelayHandlers, registerMcpRelayHandler } from "../../packages/actioneditor-editor/services/mcp-relay-client";
import { commitPendingClipHistory, useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useTimelineStore } from "../../packages/actioneditor-editor/stores/timeline-store";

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
let asksBack = "";
let translatorFails = "";
let ids: Record<string, string> = {};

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
	const say = (answer: unknown) => JSON.stringify(answer).replace(/\$(\w+)/g, (all, name: string) => ids[name] ?? all);
	if (question.includes("Write the arguments")) return say(steps[taken++]?.args ?? {});
	const next = steps[taken];
	if (question.includes('In "remaining"')) {
		const parts = steps.map((step, i) => ({ part: step.tool, done: i < taken }));
		return say(next ? { parts, remaining: `the ${next.tool} part`, tool: next.tool } : { parts, remaining: "None", tool: steps[0].tool });
	}
	if (question.includes("Pick the one tool")) return say(next ? { tool: next.tool, question: null } : { tool: null, question: asksBack || "Which one?" });
	return "All done.";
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
	captions?: boolean;
	texts?: boolean;
	playhead?: number;
	steps?: Step[];
	asksBack?: string;
	translatorFails?: string;
	history?: Array<{ role: string; text: string }>;
}

async function open(stage: Stage) {
	await waitForEditorReady();
	store().createNewProject("director turns", { width: 1080, height: 1920, frameRate: 30 });
	const { project } = store();
	const track = (id: string, type: Track["type"], clips: unknown[] = []): Track => ({ id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false }) as unknown as Track;
	const clips = stage.clips ? [clip("one", 0, 4), clip("two", 4, 4), clip("three", 8, 4)] : [];
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items: clips.map((c) => ({ id: c.mediaId, name: `${c.id}.mp4`, type: "video", metadata: { width: 1920, height: 1080, duration: 60, frameRate: 30 }, blob: null, fileHandle: null })) as never },
			timeline: {
				...project.timeline,
				duration: 12,
				tracks: [
					track("titles", "text"),
					track("captions", "captions"),
					...(stage.clips === "apart" ? clips.map((c) => track(`main-${c.id}`, "video", [{ ...c, trackId: `main-${c.id}` }])).reverse() : clips.length ? [track("main", "video", clips)] : []),
				],
				subtitles: stage.captions ? [cue("cue-1", "We bake two hundred loaves a day", 0, 2), cue("cue-2", "and we start at three.", 2, 4), cue("cue-3", "Come and see us", 5, 6.5)] : [],
			},
		},
	});
	ids = {};
	if (stage.texts !== false) {
		ids.title = store().createTextClip("titles", 0, "Summer sale ends Friday", 4)?.id ?? "";
		ids.closing = store().createTextClip("titles", 8, "Order at the link below", 4)?.id ?? "";
	}
	await moment();
	commitPendingClipHistory();
	store().actionHistory.clear();
	useProjectStore.setState({ clipUndoStack: [], clipRedoStack: [] });
	useTimelineStore.getState().setPlayheadPosition(stage.playhead ?? 0);
	asked = [];
	steps = stage.steps ?? [];
	taken = 0;
	asksBack = stage.asksBack ?? "";
	translatorFails = stage.translatorFails ?? "";
	await moment();
}

/** What a person reads and sees: the texts with their colour, the captions with their times, the video clips. */
function shown() {
	const { timeline } = store().project;
	return {
		texts: store().getAllTextClips().sort((a, b) => a.startTime - b.startTime).map((t) => `${t.text} @${t.startTime} ${t.style.color}`),
		captions: timeline.subtitles.map((c) => `${c.text} @${c.startTime}-${c.endTime}`),
		words: timeline.subtitles.map((c) => ((c as unknown as { words?: Array<{ startTime: number; endTime: number }> }).words ?? []).every((w) => w.startTime >= c.startTime - 0.001 && w.endTime <= c.endTime + 0.001)),
		// In the order they play: an undone delete puts a clip at the end of its track's list.
		clips: timeline.tracks.filter((t) => t.type === "video").flatMap((t) => t.clips).sort((a, b) => a.startTime - b.startTime).map((c) => `${c.id}@${c.startTime}`),
	};
}

/** One message to the Director: the timeline before it, after it, one undo later and one redo after that. */
async function say(message: string, stage: Stage = {}) {
	await open(stage);
	const before = shown();
	const turn = await runDirectorAgent({ message, request: message, history: stage.history });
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
	const real = JSON.parse(JSON.stringify(args).replace(/\$(\w+)/g, (all, key: string) => ids[key] ?? all)) as Record<string, unknown>;
	const out = await invokeDirectorServerTool(name, real);
	return { out, before, after: shown() };
}

/**
 * From here on as for somebody signed in whose Director runs on a model of
 * their browser. A still is saved to the account's storage: here it only gets
 * its address, and the size that was asked for.
 */
async function signIn() {
	setEditorSessionMode("account");
	setDirectorModelChoice(BROWSER_DIRECTOR_MODEL_ID);
	await ensureDefaultMcpRelayHandlers();
	registerMcpRelayHandler("editor_render_preview", async (args) => ({ ok: true, imageUrl: `https://files.example.test/still-${args.time}.${args.format}?w=${args.width}` }));
}

declare global {
	interface Window {
		__directorTurns: { say: typeof say; tool: typeof tool; signIn: typeof signIn; withoutPlan: () => void };
	}
}

window.__directorTurns = {
	say,
	tool,
	signIn,
	/** From here on as on the site for a guest: no plan, so only the browser's own models. */
	withoutPlan: () => {
		Reflect.deleteProperty(window, "actionEditorClaude");
	},
};
