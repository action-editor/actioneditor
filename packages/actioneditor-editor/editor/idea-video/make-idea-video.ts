/**
 * Makes the video of a plan's idea in this tab (lib/business/idea-video.ts): its pictures and clips on the
 * person's own compute, never on the site's; the voice in the browser; then a template on the pipeline with
 * captions, pictures and voice on tracks of their own, rendered into the pipeline's review. Posts nothing.
 */
import { clipLasts, hasImage, hasVideo, type IdeaDraft, imageOf, notedCaption, pictureOf, type Shot, SHOT_SECONDS, SLOWEST, type Part, soundIn, spokenTimes, videoOf } from "@/lib/business/idea-video";
import { GAP, ideaEdit, type Spoken } from "@/lib/business/idea-video-edit";
import { dimensionsForRatio } from "@/lib/mcp/video-format";

/** The person has no Hugging Face, GPU machine or Local AI to draw on. */
export class NoComputeError extends Error {}

/** The person's clip ends before the line it is under. */
export class ClipTooShort extends Error {
	constructor(readonly n: number) {
		super(`The clip of shot ${n} is too short.`);
	}
}

/** `machine`: what it says of the job, a line under generate.image. `detail`: what the render says of itself. */
export type Stage = { step: "crop" | "image" | "video" | "voice" | "save" | "render"; n?: number; total?: number; machine?: { line: `${ReturnType<typeof import("../../services/machine-still").machineCaptionGroup>}.${"running" | "runningPct" | "waiting"}` | "gpu.huggingface.waking"; pct?: number }; detail?: string };
export interface Making {
	signal: AbortSignal;
	on: (stage: Stage) => void;
}

const wordsOf = (text: string): string => text.slice(0, 48);

async function machineFor(kind: "txt2img" | "i2v", signal: AbortSignal): Promise<Picked> {
	const [{ machineForKind }, { HF_STUDIO_CONFIG, hfStudioReady }] = await Promise.all([import("../../services/gpu-machine"), import("../../services/hf-studio-runner")]);
	const picked = await machineForKind(kind, { signal });
	if (picked) return picked;
	if (await hfStudioReady()) return { config: HF_STUDIO_CONFIG, local: false };
	throw new NoComputeError("Connect Hugging Face first.");
}

type Picked = NonNullable<Awaited<ReturnType<typeof import("../../services/gpu-machine").machineForKind>>>;
/** Says where a job is, as the image window does. */
async function teller(picked: Picked, tell: (machine: Stage["machine"]) => void) {
	const { machineCaptionGroup, machineCaptionKey } = await import("../../services/machine-still");
	return (job: Parameters<typeof machineCaptionKey>[0]) => {
		const { key, pct } = machineCaptionKey(job);
		// Only the studio Space wakes.
		tell({ line: key === "waking" ? "gpu.huggingface.waking" : `${machineCaptionGroup(picked)}.${key}`, pct });
	};
}

/** Kept in the account's own files, at an address that lasts. */
async function keep(file: Blob, name: string): Promise<string> {
	const [{ uploadToSource }, { defaultLibraryFolderPick }] = await Promise.all([import("../../services/pipeline-source-upload"), import("../library-folder-pick")]);
	const dest = defaultLibraryFolderPick();
	const { url } = await uploadToSource({ provider: dest.provider, sourceId: dest.sourceId, parentFolderId: dest.folderId, file: new File([file], name, { type: file.type }) });
	if (!url) throw new Error(`${name} was not saved.`);
	return url;
}

const fileName = (words: string, end: string): string => `${words.normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "idea"}-${end}`;

export async function makePicture(draft: IdeaDraft, shot: Shot, { signal, on }: Making): Promise<Shot> {
	if (shot.own) {
		const { cutPhoto, withCut } = await import("./own-file");
		const url = await keep(await cutPhoto(shot.own, draft.ratio), fileName(shot.own.name, `${Date.now() % 1e6}.jpg`));
		return { ...shot, own: withCut(shot.own, draft.ratio, url) };
	}
	const { makeMachineStill } = await import("../../services/machine-still");
	const picked = await machineFor("txt2img", signal);
	const file = await makeMachineStill(picked, "txt2img", { prompt: shot.prompt, ...dimensionsForRatio(draft.ratio, "720p") }, { signal, onUpdate: await teller(picked, (machine) => on({ step: "image", machine })) });
	const url = await keep(file, fileName(shot.prompt, `${Date.now() % 1e6}.${file.type.includes("jpeg") ? "jpg" : file.type.split("/")[1] || "png"}`));
	const { video: _old, ...rest } = shot;
	return { ...rest, image: { url, of: imageOf(shot, draft.ratio) } };
}

export async function makeClip(draft: IdeaDraft, shot: Shot, seconds: number, { signal, on }: Making): Promise<Shot> {
	const still = pictureOf(shot);
	if (!still) throw new Error("The shot has no picture yet.");
	const [{ runMachineJob }, { fileFromStillUrl }] = await Promise.all([import("../../services/gpu-machine"), import("../save-stills-to-folder")]);
	const picked = await machineFor("i2v", signal);
	const image = await fileFromStillUrl(still.url);
	const asked = Math.ceil((seconds * SLOWEST) / SHOT_SECONDS) * SHOT_SECONDS;
	const { files } = await runMachineJob(picked.config, "i2v", { image, motionPrompt: shot.motion || shot.prompt, durationSec: asked, ratio: draft.ratio }, { signal, onUpdate: await teller(picked, (machine) => on({ step: "video", machine })) });
	const file = files.find((f) => f.type.startsWith("video/"));
	if (!file) throw new Error("No clip came back.");
	const url = await keep(file, fileName(shot.prompt, `${Date.now() % 1e6}.mp4`));
	return { ...shot, video: { url, of: videoOf(shot), seconds: await lengthOf(file, asked) } };
}

/** A clip's own length; `usual` where the browser does not say. */
function lengthOf(file: Blob, usual: number): Promise<number> {
	return new Promise((resolve) => {
		const el = document.createElement("video");
		const url = URL.createObjectURL(file);
		const done = (seconds: number) => {
			clearTimeout(timer);
			URL.revokeObjectURL(url);
			resolve(Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 100) / 100 : usual);
		};
		const timer = setTimeout(() => done(usual), 15_000);
		el.preload = "metadata";
		el.onloadedmetadata = () => done(el.duration);
		el.onerror = () => done(usual);
		el.src = url;
	});
}

/** Voices made in this tab, so what was listened to is not made again. */
const said = new Map<string, { blob: Blob; duration: number }>();
const SAID_KEPT = 60;

export async function sayLine(voiceId: string, line: string): Promise<{ blob: Blob; duration: number }> {
	const key = `${voiceId} ${line}`;
	const known = said.get(key);
	if (known) return known;
	const { ensureTTSLoaded, generateTTS } = await import("@/lib/editor/service-bridge");
	await ensureTTSLoaded();
	const { blob, duration } = await generateTTS(line, { voiceId });
	if (!(duration > 0)) throw new Error("The voice said nothing.");
	said.set(key, { blob, duration });
	for (const old of said.keys()) if (said.size > SAID_KEPT) said.delete(old);
	return { blob, duration };
}

/** A line's voice without the silence around it, which left a second between two shots. */
interface Voice {
	blob: Blob;
	from: number;
	seconds: number;
	/** Where it has sound, from `from` on. */
	parts: Part[];
}

async function trimmed({ blob, duration }: { blob: Blob; duration: number }): Promise<Voice> {
	const ctx = new OfflineAudioContext(1, 1, 24_000);
	const parts = await blob
		.arrayBuffer()
		.then((data) => ctx.decodeAudioData(data))
		.then((sound) => soundIn(sound.getChannelData(0), sound.sampleRate))
		.catch(() => []);
	if (!parts.length) return { blob, from: 0, seconds: duration, parts };
	const from = Math.max(0, parts[0].start - 0.08);
	const to = Math.min(duration, parts[parts.length - 1].end + 0.12);
	return { blob, from, seconds: to - from, parts: parts.map((p) => ({ start: p.start - from, end: p.end - from })) };
}

/** When each word is said: heard by speech recognition that is on this device already, else worked out from the line and the voice's pauses. */
async function timesOf({ blob, from, seconds, parts }: Voice, line: string): Promise<Spoken["words"]> {
	try {
		const [{ ensureSTTLoaded, generateSTT }, { alignScriptToTranscript }] = await Promise.all([import("@/lib/editor/service-bridge"), import("@/lib/caption/script-align")]);
		await ensureSTTLoaded();
		const heard = await generateSTT(blob, { download: "never" });
		const words = alignScriptToTranscript(line, heard.words ?? []);
		if (words.length) return words.map(({ text, start, end }) => ({ text, start: Math.max(0, start - from), end: Math.min(end - from, seconds) }));
	} catch (err) {
		console.info("[idea-video] word times worked out from the line:", err instanceof Error ? err.message : err);
	}
	return spokenTimes(line, seconds, parts);
}

export interface Made {
	templateId: string;
	/** In the pipeline's review. */
	queueItemId?: string;
}

/**
 * All of it, from what the draft has already. `kept` is told of the draft after each picture and clip, so
 * what was paid for in GPU time is there when a later step fails. `draft.voice` must name a voice.
 */
export async function makeIdeaVideo(a: { draft: IdeaDraft; note: string; opening: string; pipelineId: string; kept: (draft: IdeaDraft) => Promise<void> }, { signal, on }: Making): Promise<Made> {
	let draft = { ...a.draft, shots: a.draft.shots.filter((s) => s.line) };
	const total = draft.shots.length;
	const put = async (i: number, shot: Shot) => {
		draft = { ...draft, shots: draft.shots.map((s, k) => (k === i ? shot : s)) };
		await a.kept(draft);
	};

	// The voice first: it costs nothing and says how long each shot is.
	const voices: Voice[] = [];
	for (const [i, shot] of draft.shots.entries()) {
		signal.throwIfAborted();
		on({ step: "voice", n: i + 1, total });
		voices.push(await trimmed(await sayLine(draft.voice, shot.line)));
	}
	// Before anything takes GPU time.
	const short = draft.shots.findIndex((s, i) => s.own?.kind === "clip" && !clipLasts(s.own, voices[i].seconds + GAP));
	if (short >= 0) throw new ClipTooShort(a.draft.shots.indexOf(draft.shots[short]) + 1);
	const pictures = draft.shots.flatMap((s, i) => (s.own || hasImage(s, draft.ratio) ? [] : [i]));
	const photos = draft.shots.flatMap((s, i) => (s.own && !hasImage(s, draft.ratio) ? [i] : []));
	for (const [k, i] of photos.entries()) {
		signal.throwIfAborted();
		on({ step: "crop", n: k + 1, total: photos.length });
		await put(i, await makePicture(draft, draft.shots[i], { signal, on }));
	}
	for (const [k, i] of pictures.entries()) {
		signal.throwIfAborted();
		const at = { n: k + 1, total: pictures.length };
		on({ step: "image", ...at });
		await put(i, await makePicture(draft, draft.shots[i], { signal, on: (s) => on({ ...s, ...at }) }));
	}
	const clips = draft.shots.flatMap((s, i) => (hasVideo(s, draft.ratio) ? [] : [i]));
	for (const [k, i] of clips.entries()) {
		signal.throwIfAborted();
		const at = { n: k + 1, total: clips.length };
		on({ step: "video", ...at });
		await put(i, await makeClip(draft, draft.shots[i], voices[i].seconds + GAP, { signal, on: (s) => on({ ...s, ...at }) }));
	}

	signal.throwIfAborted();
	on({ step: "save" });
	const spoken: Spoken[] = [];
	for (const [i, voice] of voices.entries()) {
		const { line } = draft.shots[i];
		const { blob, from, seconds } = voice;
		spoken.push({ url: await keep(blob, fileName(line, `voice.${blob.type.includes("mpeg") ? "mp3" : "wav"}`)), from, seconds, words: await timesOf(voice, line) });
	}
	signal.throwIfAborted();
	const [{ createTemplate, invokeTool }, { assignSavedTemplateToSelectedPipeline }] = await Promise.all([import("../image-to-template-run"), import("../assign-saved-template-pipeline")]);
	const name = wordsOf(draft.post.title || a.opening);
	const templateId = await createTemplate({ name, pipelineId: a.pipelineId, edit: ideaEdit(draft, spoken) });
	draft = { ...draft, templateId };
	await a.kept(draft);
	const { groupId } = await assignSavedTemplateToSelectedPipeline({ templateId, name, ratioId: draft.ratio, pipelineId: a.pipelineId, keepSelection: true });
	if (!groupId) throw new Error("The template was saved but not put on the pipeline.");

	signal.throwIfAborted();
	on({ step: "render" });
	const { getMcpRelayHandler, openPipelineGenerateTab } = await import("../../services/mcp-relay-client");
	if (!(await openPipelineGenerateTab(a.pipelineId))) throw new Error("The pipeline's Generate tab did not open.");
	const render = getMcpRelayHandler("generate_run");
	if (!render) throw new Error("The pipeline's Generate tab did not open.");
	const out = (await render({ pipelineId: a.pipelineId, slots: [{ groupId, ratioId: draft.ratio }] }, (p) => on({ step: "render", detail: p.message ?? p.phase }))) as { videos?: Array<{ queueItemId?: string }> };
	const queueItemId = out.videos?.[0]?.queueItemId;
	if (queueItemId) {
		const { title, hashtags } = draft.post;
		await invokeTool("queue_set_social_meta", { id: queueItemId, platform: "all", title, description: notedCaption(draft, a.note), tags: hashtags });
	}
	return { templateId, queueItemId };
}
