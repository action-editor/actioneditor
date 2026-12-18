/**
 * The panel's forms, turned into the jobs the app's worker runs.
 *
 * The app sends editor_interview, editor_animate_image, editor_upscale_video
 * and the rest to an ai-image-video box, whose controller hands each to
 * interview-job.mjs, comfy-jobs.mjs or upscale-job.mjs. The panel calls the
 * same functions, so a job made here is the job the app makes.
 *
 * Those functions take pictures and voices by URL (an http(s) URL, as the
 * app's storage gives them). A file on this machine is passed as a local
 * URL (localFileUrl) that never leaves the process: the panel's fetchBytes
 * reads it from disk.
 */

const LOCAL_ORIGIN = "http://panel.local";
const LOCAL_PREFIX = `${LOCAL_ORIGIN}/file`;

/** A file on this machine, as a URL the worker's jobs accept. */
export function localFileUrl(path) {
	const text = String(path || "");
	if (!text.startsWith("/")) return "";
	return `${LOCAL_PREFIX}${text.split("/").map(encodeURIComponent).join("/")}`;
}

/** The file a local URL names, or null for any other URL. */
export function localFilePath(url) {
	const text = String(url || "");
	if (!text.startsWith(`${LOCAL_PREFIX}/`)) return null;
	const path = text
		.slice(LOCAL_PREFIX.length)
		.split("/")
		.map((part) => decodeURIComponent(part))
		.join("/");
	// No climbing out of the folder the URL names.
	if (path.split("/").includes("..")) return null;
	return path;
}

/** A path or URL as something the worker's jobs read: an http(s) URL. */
export function asJobUrl(value) {
	const text = String(value || "").trim();
	if (!text) return "";
	if (/^https?:\/\//i.test(text)) return text;
	if (text.startsWith("/")) return localFileUrl(text);
	return "";
}

function side(row) {
	const value = row && typeof row === "object" ? row : {};
	return {
		prompt: String(value.prompt || "").trim(),
		voice: String(value.voice || "af_heart").trim() || "af_heart",
		engine: value.engine === "chatterbox" ? "chatterbox" : "kokoro",
		imageUrl: asJobUrl(value.imagePath || value.imageUrl),
		refAudioUrl: asJobUrl(value.refAudio || value.refAudioUrl),
	};
}

/**
 * The panel's Street Interview form as editor_interview args (the flat keys
 * the editor panel and the MCP tool send). `lines` and `priorLines` carry a
 * one-line redo: the earlier clips come back by URL.
 */
export function appInterviewArgs(inputs) {
	const input = inputs && typeof inputs === "object" ? inputs : {};
	const left = side(input.left);
	const right = side(input.right);
	const background = input.background && typeof input.background === "object" ? input.background : {};
	const beats = (Array.isArray(input.beats) ? input.beats : []).map((beat) => {
		const row = { ...beat };
		const bg = asJobUrl(beat?.backgroundPath || beat?.backgroundUrl);
		delete row.backgroundPath;
		if (bg) row.backgroundUrl = bg;
		else delete row.backgroundUrl;
		return row;
	});
	/** @type {Record<string, any>} */
	const args = {
		leftPrompt: left.prompt,
		leftVoice: left.voice,
		leftEngine: left.engine,
		rightPrompt: right.prompt,
		rightVoice: right.voice,
		rightEngine: right.engine,
		backgroundPrompt: String(background.prompt || "").trim(),
		beats,
	};
	if (left.imageUrl) args.leftImageUrl = left.imageUrl;
	if (left.refAudioUrl) args.leftRefAudioUrl = left.refAudioUrl;
	if (right.imageUrl) args.rightImageUrl = right.imageUrl;
	if (right.refAudioUrl) args.rightRefAudioUrl = right.refAudioUrl;
	const bgUrl = asJobUrl(background.imagePath || background.imageUrl || input.backgroundPath);
	if (bgUrl) args.backgroundUrl = bgUrl;
	for (const key of ["aspectRatio", "width", "height", "openingSec", "jcut", "plateCandidates", "stillCache", "seed"]) {
		if (input[key] != null && input[key] !== "") args[key] = input[key];
	}
	// One machine: no other box to hand lines to.
	args.parallel = false;
	const plate = asJobUrl(input.plateUrl);
	if (plate) args.plateUrl = plate;
	const opening = asJobUrl(input.openingUrl);
	if (opening) args.openingUrl = opening;
	if (Array.isArray(input.lines) && input.lines.length) args.lines = input.lines;
	if (Array.isArray(input.priorLines) && input.priorLines.length) {
		args.priorLines = input.priorLines.map((row) => ({
			...row,
			clips: (Array.isArray(row?.clips) ? row.clips : []).map((clip) => ({ ...clip, url: asJobUrl(clip?.url || clip?.path) })),
		}));
	}
	return args;
}

/** A part the interview hands back (`interview-left`, `line-2-0`), as a safe file name. */
export function partFileName(part, ext) {
	const name =
		String(part || "part")
			.replace(/\.\.+/g, "")
			.replace(/[^a-z0-9._-]+/gi, "-")
			.replace(/^[-.]+|-+$/g, "") || "part";
	const suffix = String(ext || "bin").replace(/[^a-z0-9]+/gi, "") || "bin";
	return `${name}.${suffix}`;
}
