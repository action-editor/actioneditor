/**
 * The control page's forms. Each is a few editor tool calls in the Space's own
 * editor tab, run in order as node-link jobs; files come back as downloads.
 * Arguments follow the guest editor's tool schemas (the tab lists them).
 */

import { blobArg } from "../../../../lib/node-link/blob-args";

export type FieldKind = "text" | "textarea" | "select" | "number" | "file" | "checkbox";

export interface Field {
	name: string;
	label: string;
	kind: FieldKind;
	required?: boolean;
	options?: { value: string; label: string }[];
	value?: string | number | boolean;
	min?: number;
	max?: number;
	step?: number;
	accept?: string;
	hint?: string;
	/** Shown only when another field has one of these values. */
	showIf?: { field: string; is: (string | boolean)[] };
}

export interface UploadedFile {
	sha: string;
	name: string;
	size: number;
	mime: string;
}

export interface RecipeContext {
	values: Record<string, string | number | boolean>;
	files: Record<string, UploadedFile | undefined>;
	/** Runs one editor tool and returns its result value; throws with the tool's error. */
	call(tool: string, args: Record<string, unknown>, label: string): Promise<Record<string, unknown>>;
	/** Keeps every file the last call made (exports are downloads in the tab). */
	keepFiles(result: Record<string, unknown>, fallbackName: string): void;
	keepText(name: string, text: string): Promise<void>;
	keepBytes(name: string, bytes: Uint8Array, mime: string): Promise<void>;
	showText(text: string): void;
}

export interface Recipe {
	id: string;
	title: string;
	blurb: string;
	fields: Field[];
	/** Tool calls this recipe makes, for the progress bar. */
	steps(values: Record<string, string | number | boolean>, files: Record<string, UploadedFile | undefined>): number;
	run(ctx: RecipeContext): Promise<void>;
}

const VOICES = [
	["af_heart", "Heart (US English, female)"],
	["af_bella", "Bella (US English, female)"],
	["am_michael", "Michael (US English, male)"],
	["am_adam", "Adam (US English, male)"],
	["bf_emma", "Emma (UK English, female)"],
	["bm_george", "George (UK English, male)"],
	["ef_dora", "Dora (Spanish, female)"],
	["em_alex", "Alex (Spanish, male)"],
	["ff_siwis", "Siwis (French, female)"],
	["if_sara", "Sara (Italian, female)"],
	["pf_dora", "Dora (Portuguese, female)"],
	["hf_alpha", "Alpha (Hindi, female)"],
	["jf_alpha", "Alpha (Japanese, female)"],
	["zf_xiaobei", "Xiaobei (Chinese, female)"],
].map(([value, label]) => ({ value, label }));

const LANGS = [
	["en", "English"],
	["es", "Spanish"],
	["fr", "French"],
	["it", "Italian"],
	["pt", "Portuguese"],
	["hi", "Hindi"],
	["ja", "Japanese"],
	["zh", "Chinese"],
].map(([value, label]) => ({ value, label }));

const SHAPES = [
	{ value: "16:9", label: "Landscape 16:9" },
	{ value: "9:16", label: "Portrait 9:16" },
	{ value: "1:1", label: "Square 1:1" },
];

const QUALITY = [
	{ value: "480p", label: "480p" },
	{ value: "720p", label: "720p" },
	{ value: "1080p", label: "1080p" },
];

const s = (v: unknown, d = "") => (typeof v === "string" ? v : v === undefined ? d : String(v));
const n = (v: unknown, d: number) => (Number.isFinite(Number(v)) && v !== "" ? Number(v) : d);
const isPptx = (f?: UploadedFile) => Boolean(f && (/\.pptx$/i.test(f.name) || f.mime.includes("presentationml")));
const mediaKind = (f: UploadedFile) => (f.mime.startsWith("image/") ? "image" : f.mime.startsWith("audio/") ? "audio" : "video");

/** The first string under any of these keys, searched through the result. */
function findString(value: unknown, keys: string[]): string | undefined {
	if (!value || typeof value !== "object") return undefined;
	const o = value as Record<string, unknown>;
	for (const k of keys) if (typeof o[k] === "string" && o[k]) return o[k] as string;
	for (const v of Object.values(o)) {
		const found = findString(v, keys);
		if (found) return found;
	}
	return undefined;
}

/** A fresh, empty project, so one form's run never carries the last one's clips. */
async function fresh(ctx: RecipeContext, name: string, ratio: string): Promise<void> {
	await ctx.call("editor_begin", { name, ratio, resolution: "1080p" }, "New project");
}

/** Puts an uploaded file on the timeline (a deck becomes its own template, opened). */
async function addSource(ctx: RecipeContext, f: UploadedFile, ratio: string, seconds: number): Promise<string | undefined> {
	if (isPptx(f)) {
		const imported = await ctx.call("editor_import_pptx", { url: blobArg(f.sha), name: f.name.replace(/\.pptx$/i, "") }, "Reading the deck");
		const templateId = s(imported.templateId);
		if (!templateId) throw new Error("The deck did not become a template.");
		await ctx.call("editor_open", { templateId }, "Opening the deck");
		return undefined;
	}
	await fresh(ctx, f.name.replace(/\.[^.]+$/, "") || "Upload", ratio);
	const kind = mediaKind(f);
	const added = await ctx.call("editor_add_media", { kind, src: blobArg(f.sha), start: 0, ...(kind === "image" ? { duration: seconds } : {}) }, `Adding ${f.name}`);
	return s(added.clipId) || undefined;
}

/**
 * The last Director chat on this page, so a follow-up ("yes, build it") carries
 * what the Director was waiting on. In memory only: a restart starts a new chat.
 */
let directorChat: { history: { role: string; text: string }[]; transcript: string; slideDraft: Record<string, unknown> | null } | null = null;

/** A still from a preview result: attached by the bridge (__images), or a data: address in a field. */
function dataImage(value: unknown): { bytes: Uint8Array; mime: string } | null {
	const attached = (value as { __images?: { data: string; mimeType?: string }[] } | null)?.__images?.[0];
	if (attached) return { bytes: new Uint8Array(Buffer.from(attached.data, "base64")), mime: attached.mimeType || "image/jpeg" };
	const url = findString(value, ["imageUrl", "url", "image"]);
	const m = url ? /^data:([^;,]+);base64,(.*)$/s.exec(url) : null;
	return m ? { bytes: new Uint8Array(Buffer.from(m[2], "base64")), mime: m[1] } : null;
}

export const RECIPES: Recipe[] = [
	{
		id: "narrate",
		title: "Narrate a script",
		blurb: "A voice reads your text. Get the audio, or a video with word-by-word captions.",
		fields: [
			{ name: "script", label: "Script", kind: "textarea", required: true },
			{ name: "voice", label: "Voice", kind: "select", options: VOICES, value: "af_heart" },
			{ name: "speed", label: "Speed", kind: "number", value: 1, min: 0.5, max: 2, step: 0.1 },
			{
				name: "output",
				label: "Make",
				kind: "select",
				value: "audio",
				options: [
					{ value: "audio", label: "Audio file (MP3)" },
					{ value: "video", label: "Video with captions (MP4)" },
				],
			},
			{ name: "shape", label: "Video shape", kind: "select", options: SHAPES, value: "9:16", showIf: { field: "output", is: ["video"] } },
		],
		steps: () => 3,
		async run(ctx) {
			const v = ctx.values;
			const video = v.output === "video";
			await fresh(ctx, "Narration", s(v.shape, "9:16"));
			await ctx.call("editor_add_voiceover", { script: s(v.script), voiceId: s(v.voice, "af_heart"), speed: n(v.speed, 1), captions: video }, "Speaking the script");
			if (video) ctx.keepFiles(await ctx.call("editor_export_video", { format: "mp4", quality: "720p" }, "Exporting the video"), "narration.mp4");
			else ctx.keepFiles(await ctx.call("editor_export_audio", { format: "mp3" }, "Exporting the audio"), "narration.mp3");
		},
	},
	{
		id: "captions",
		title: "Captions from audio",
		blurb: "Upload speech (audio or video). Get an SRT subtitle file, and the video with captions if you like.",
		fields: [
			{ name: "file", label: "Audio or video file", kind: "file", required: true, accept: "audio/*,video/*" },
			{ name: "language", label: "Spoken language", kind: "select", options: [{ value: "", label: "Detect it" }, ...LANGS], value: "" },
			{ name: "burn", label: "Also make the video with captions (video files only)", kind: "checkbox", value: false },
			{ name: "shape", label: "Video shape", kind: "select", options: SHAPES, value: "16:9", showIf: { field: "burn", is: [true] } },
		],
		steps: (v) => (v.burn ? 5 : 4),
		async run(ctx) {
			const f = ctx.files.file;
			if (!f) throw new Error("Choose a file.");
			const clipId = await addSource(ctx, f, s(ctx.values.shape, "16:9"), 0);
			if (!clipId) throw new Error("The file did not land on the timeline.");
			const language = s(ctx.values.language);
			await ctx.call("editor_captions_from_audio", { clipId, ...(language ? { language } : {}) }, "Listening (the speech model loads the first time)");
			const out = await ctx.call("editor_captions_io", { op: "export" }, "Writing the SRT file");
			const srt = findString(out, ["srt", "text", "content"]);
			if (!srt) throw new Error("No captions came back.");
			await ctx.keepText(`${f.name.replace(/\.[^.]+$/, "")}.srt`, srt);
			ctx.showText(srt.slice(0, 4000));
			if (ctx.values.burn && mediaKind(f) === "video") ctx.keepFiles(await ctx.call("editor_export_video", { format: "mp4", quality: "720p" }, "Exporting the video"), "captioned.mp4");
		},
	},
	{
		id: "translate",
		title: "Translate",
		blurb: "Text into another language, translated on this Space.",
		fields: [
			{ name: "text", label: "Text", kind: "textarea", required: true },
			{ name: "target", label: "Into", kind: "select", options: LANGS, value: "es" },
			{ name: "source", label: "From", kind: "select", options: [{ value: "", label: "Detect it" }, ...LANGS], value: "" },
		],
		steps: () => 1,
		async run(ctx) {
			const source = s(ctx.values.source);
			const out = await ctx.call("translate", { text: s(ctx.values.text), target: s(ctx.values.target, "es"), ...(source ? { source } : {}) }, "Translating (the language model loads the first time)");
			const text = findString(out, ["translation", "translatedText", "text", "output"]);
			if (!text) throw new Error("No translation came back.");
			ctx.showText(text);
			await ctx.keepText(`translation-${s(ctx.values.target, "es")}.txt`, text);
		},
	},
	{
		id: "export",
		title: "Export a deck",
		blurb: "A PowerPoint deck (.pptx) becomes a template and a video.",
		fields: [
			{ name: "file", label: "PowerPoint deck (.pptx)", kind: "file", required: true, accept: ".pptx" },
			{ name: "quality", label: "Size", kind: "select", options: QUALITY, value: "720p" },
			{
				name: "format",
				label: "Format",
				kind: "select",
				value: "mp4",
				options: [
					{ value: "mp4", label: "MP4" },
					{ value: "webm", label: "WebM" },
				],
			},
		],
		steps: () => 3,
		async run(ctx) {
			const f = ctx.files.file;
			if (!f || !isPptx(f)) throw new Error("Choose a .pptx deck.");
			await addSource(ctx, f, "16:9", 0);
			const format = s(ctx.values.format, "mp4");
			ctx.keepFiles(await ctx.call("editor_export_video", { format, quality: s(ctx.values.quality, "720p") }, "Exporting the video"), `${f.name.replace(/\.pptx$/i, "")}.${format}`);
		},
	},
	{
		id: "gif",
		title: "Make a GIF",
		blurb: "A short looping GIF from a video, a picture or a deck (up to 15 seconds).",
		fields: [
			{ name: "file", label: "Video, picture or deck", kind: "file", required: true, accept: "video/*,image/*,.pptx" },
			{ name: "start", label: "Start at (seconds)", kind: "number", value: 0, min: 0, step: 0.5 },
			{ name: "duration", label: "Length (seconds)", kind: "number", value: 4, min: 1, max: 15, step: 0.5 },
			{ name: "quality", label: "Size", kind: "select", options: QUALITY, value: "480p" },
			{
				name: "fps",
				label: "Frames per second",
				kind: "select",
				value: "12",
				options: [
					{ value: "8", label: "8" },
					{ value: "12", label: "12" },
					{ value: "15", label: "15" },
				],
			},
			{ name: "shape", label: "Shape", kind: "select", options: SHAPES, value: "16:9" },
		],
		steps: () => 3,
		async run(ctx) {
			const f = ctx.files.file;
			if (!f) throw new Error("Choose a file.");
			const duration = Math.min(15, Math.max(1, n(ctx.values.duration, 4)));
			await addSource(ctx, f, s(ctx.values.shape, "16:9"), n(ctx.values.start, 0) + duration);
			const out = await ctx.call("editor_render_gif", { startTime: n(ctx.values.start, 0), duration, quality: s(ctx.values.quality, "480p"), frameRate: n(ctx.values.fps, 12) }, "Drawing the GIF");
			ctx.keepFiles(out, `${f.name.replace(/\.[^.]+$/, "")}.gif`);
		},
	},
	{
		id: "director",
		title: "Ask the Director",
		blurb: "Tell the editor's AI Director what to make or change. It works on this Space with its own model (about 2.7 GB, downloaded the first time; slow on CPU).",
		fields: [
			{ name: "message", label: "Message", kind: "textarea", required: true },
			{
				name: "project",
				label: "Project",
				kind: "select",
				value: "new",
				options: [
					{ value: "new", label: "A new empty project" },
					{ value: "keep", label: "Keep going on the last one (and the last chat)" },
				],
			},
			{ name: "shape", label: "Shape", kind: "select", options: SHAPES, value: "9:16", showIf: { field: "project", is: ["new"] } },
			{ name: "preview", label: "Show a still of the result", kind: "checkbox", value: true },
			{ name: "video", label: "Also export the video (MP4)", kind: "checkbox", value: false },
		],
		steps: (v) => (v.project === "keep" ? 1 : 2) + (v.preview ? 1 : 0) + (v.video ? 1 : 0),
		async run(ctx) {
			const v = ctx.values;
			const message = s(v.message).trim();
			if (!message) throw new Error("Write a message.");
			const keep = v.project === "keep";
			if (!keep) {
				directorChat = null;
				await fresh(ctx, "Director", s(v.shape, "9:16"));
			}
			const chat = keep && directorChat ? directorChat : { history: [], transcript: "", slideDraft: null };
			const out = await ctx.call(
				"director_chat",
				{ message, history: chat.history, transcript: chat.transcript, ...(chat.slideDraft ? { slideDraft: chat.slideDraft } : {}) },
				"Asking the Director (its model loads the first time)",
			);
			const reply = s(out.reply).trim() || "(The Director did not answer.)";
			directorChat = {
				history: [...chat.history, { role: "user", text: message }, { role: "assistant", text: reply }].slice(-20),
				transcript: s(out.transcript),
				slideDraft: out.slideDraft && typeof out.slideDraft === "object" ? (out.slideDraft as Record<string, unknown>) : null,
			};
			const model = s(out.model);
			ctx.showText(`${model ? `${model}: ` : ""}${reply}`.slice(0, 4000));
			await ctx.keepText("director-reply.txt", `You: ${message}\n\nDirector${model ? ` (${model})` : ""}: ${reply}\n`);
			if (v.preview) {
				const state = await ctx.call("editor_render_preview", { time: 1, quality: "480p" }, "Drawing a still");
				const still = dataImage(state);
				if (still) await ctx.keepBytes(still.mime === "image/png" ? "director-preview.png" : "director-preview.jpg", still.bytes, still.mime);
				else ctx.keepFiles(state, "director-preview.jpg");
			}
			if (v.video) ctx.keepFiles(await ctx.call("editor_export_video", { format: "mp4", quality: "720p" }, "Exporting the video"), "director.mp4");
		},
	},
];

/** Every tool a recipe may call, so they exist before the editor tab is open. */
export const RECIPE_TOOLS = ["editor_begin", "editor_add_voiceover", "editor_export_audio", "editor_export_video", "editor_add_media", "editor_captions_from_audio", "editor_captions_io", "translate", "editor_import_pptx", "editor_open", "editor_render_gif", "director_chat", "editor_render_preview"];
