/**
 * The conversions the desktop app's FFmpeg does for the editor, as data: each
 * operation's name, the file it makes, and the exact arguments it runs with.
 *
 * A page chooses an operation by name and may pass the few values an
 * operation reads (`t`, a time in seconds); every value is checked here and
 * nothing a page sends is ever placed on the command line as it came.
 *
 * The app ships LGPL builds of FFmpeg, which have no libx264. H.264 comes
 * from the operating system's own encoder where there is one (VideoToolbox
 * on a Mac, Media Foundation on Windows), whose patent licence Apple or
 * Microsoft holds, and from Cisco's OpenH264 binary only where neither works
 * (Linux, and Windows "N" editions without the Media Feature Pack): the app
 * downloads it from Cisco onto the computer (desktop/src/native/openh264.ts),
 * and until then libopenh264 is a stand-in that fails. None of them takes a
 * quality number (CRF), so each operation names a bitrate.
 *
 * Pure: no Electron, no child processes. desktop/src/native/media.ts runs these.
 */

export type MediaOperation =
	| "mp4"
	| "m4a"
	| "audio-m4a"
	| "compatible-mp4"
	| "proxy-low"
	| "proxy-medium"
	| "proxy-high"
	| "frame-jpg"
	| "frame-png";

export interface MediaOperationPlan {
	/** The output's file name inside the request's own folder. */
	output: string;
	type: string;
	/** Arguments placed before `-i <input>`. */
	before: string[];
	/** Arguments placed after it, before the output. */
	after: string[];
}

/**
 * H.264 encoders the operations know how to drive, best first: the system's
 * own (licensed by Apple or Microsoft), then Cisco's OpenH264 binary, loaded
 * in place of the stand-in the build is linked to.
 */
export const H264_ENCODERS = ["h264_videotoolbox", "h264_mf", "libopenh264"] as const;
export type H264Encoder = (typeof H264_ENCODERS)[number];

/** Every known H.264 encoder in `ffmpeg -encoders` output, best first. */
export function listedH264Encoders(encodersOutput: string): H264Encoder[] {
	return H264_ENCODERS.filter((name) => new RegExp(`^\\s*V\\S*\\s+${name}\\s`, "m").test(encodersOutput));
}

/**
 * The first known H.264 encoder in `ffmpeg -encoders` output, or null. Being
 * listed does not prove an encoder works (Media Foundation is missing from
 * Windows "N" editions): chooseH264Encoder tries each one.
 */
export function pickH264Encoder(encodersOutput: string): H264Encoder | null {
	return listedH264Encoders(encodersOutput)[0] ?? null;
}

/**
 * The first listed encoder for which `works` says yes, asked in order, or
 * null. `works` runs h264ProbeArgs; listed but failing encoders are skipped.
 */
export function chooseH264Encoder(encodersOutput: string, works: (encoder: H264Encoder) => boolean): H264Encoder | null {
	for (const encoder of listedH264Encoders(encodersOutput)) if (works(encoder)) return encoder;
	return null;
}

/** A two-frame encode to nowhere: exit 0 means the encoder works on this computer. */
export function h264ProbeArgs(encoder: H264Encoder): string[] {
	return ["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30:d=0.1", "-frames:v", "2", ...h264(encoder, "1M"), "-f", "null", "-"];
}

/** The encoder's arguments at a bitrate; shared with the Local AI upscale (desktop/src/native/realesrgan.ts). */
export function h264EncodeArgs(encoder: H264Encoder, bitrate: string): string[] {
	return h264(encoder, bitrate);
}

function h264(encoder: H264Encoder, bitrate: string): string[] {
	switch (encoder) {
		case "h264_videotoolbox":
			return ["-c:v", "h264_videotoolbox", "-b:v", bitrate, "-allow_sw", "1", "-pix_fmt", "yuv420p"];
		// Microsoft's H.264 encoder (hw_encoding 0: the software one Windows ships, not a graphics chip's).
		case "h264_mf":
			return ["-c:v", "h264_mf", "-b:v", bitrate, "-hw_encoding", "0", "-pix_fmt", "yuv420p"];
		default:
			return ["-c:v", "libopenh264", "-b:v", bitrate, "-pix_fmt", "yuv420p"];
	}
}

/** The editor's three working-copy sizes (PROXY_PRESETS in actioneditor-core), with a bitrate in place of a CRF. */
const PROXIES = {
	"proxy-low": { scale: 0.25, maxWidth: 960, maxHeight: 540, video: "1M", audio: "96k" },
	"proxy-medium": { scale: 0.5, maxWidth: 1280, maxHeight: 720, video: "2500k", audio: "128k" },
	"proxy-high": { scale: 0.75, maxWidth: 1920, maxHeight: 1080, video: "5M", audio: "192k" },
} as const;

/** A time in seconds from a page: a plain non-negative number under a day, or null. */
export function parseSeconds(value: string | null | undefined): number | null {
	if (typeof value !== "string" || !/^\d{1,5}(\.\d{1,6})?$/.test(value)) return null;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 && n < 86400 ? n : null;
}

/**
 * What to run for an operation, or null when this computer cannot do it (no
 * H.264 encoder for an operation that needs one) or a value is not usable.
 */
export function planMediaOperation(
	name: string,
	encoder: H264Encoder | null,
	params: { get(key: string): string | null } = { get: () => null },
): MediaOperationPlan | null {
	const mp4 = { output: "out.mp4", type: "video/mp4" };
	switch (name) {
		// A recording (WebM) as an MP4 every player opens: constant 30 frames a second.
		case "mp4":
			if (!encoder) return null;
			return { ...mp4, before: [], after: ["-r", "30", "-fps_mode", "cfr", ...h264(encoder, "6M"), "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"] };
		// A sound file (WAV, WebM) as M4A.
		case "m4a":
			return { output: "out.m4a", type: "audio/mp4", before: [], after: ["-vn", "-c:a", "aac", "-b:a", "192k"] };
		// The sound of a video, as M4A.
		case "audio-m4a":
			return { output: "out.m4a", type: "audio/mp4", before: [], after: ["-vn", "-c:a", "aac", "-b:a", "128k"] };
		// A video the browser cannot play, as one it can, at its own size and frame rate.
		case "compatible-mp4":
			if (!encoder) return null;
			return { ...mp4, before: [], after: [...h264(encoder, "5M"), "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"] };
		// A smaller working copy of a large video.
		case "proxy-low":
		case "proxy-medium":
		case "proxy-high": {
			if (!encoder) return null;
			const p = PROXIES[name];
			const scale = `scale='min(${p.maxWidth},iw*${p.scale})':'min(${p.maxHeight},ih*${p.scale})':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2`;
			return { ...mp4, before: [], after: ["-vf", scale, ...h264(encoder, p.video), "-c:a", "aac", "-b:a", p.audio, "-movflags", "+faststart"] };
		}
		// One still at a time.
		case "frame-jpg":
		case "frame-png": {
			const at = parseSeconds(params.get("t") ?? "0");
			if (at === null) return null;
			const png = name === "frame-png";
			return {
				output: png ? "frame.png" : "frame.jpg",
				type: png ? "image/png" : "image/jpeg",
				before: ["-ss", String(at)],
				after: ["-frames:v", "1", ...(png ? [] : ["-q:v", "2"])],
			};
		}
		default:
			return null;
	}
}

export const MEDIA_OPERATIONS: MediaOperation[] = ["mp4", "m4a", "audio-m4a", "compatible-mp4", "proxy-low", "proxy-medium", "proxy-high", "frame-jpg", "frame-png"];

/** The operations this computer can do with the encoder it has. */
export function availableMediaOperations(encoder: H264Encoder | null): MediaOperation[] {
	return MEDIA_OPERATIONS.filter((name) => planMediaOperation(name, encoder) !== null);
}

/** Joining pieces: the names the app gives them and the list FFmpeg reads. */
export const JOIN_MAX_SEGMENTS = 2000;
export function joinFormat(value: string | null | undefined): "mp4" | "webm" {
	return value === "webm" ? "webm" : "mp4";
}
export function joinSegmentName(index: number, format: "mp4" | "webm"): string {
	return `seg_${String(index).padStart(4, "0")}.${format}`;
}
export function joinListText(count: number, format: "mp4" | "webm"): string {
	let out = "";
	for (let i = 0; i < count; i++) out += `file '${joinSegmentName(i, format)}'\n`;
	return out;
}
export function isJoinId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9]{8,40}$/.test(id);
}

/**
 * Encoding an export's frames (the editor's desktop H.264 encoder,
 * packages/actioneditor-core/src/export/desktop-h264.ts). The page renders
 * each frame and sends it as raw RGBA; FFmpeg encodes them with this
 * computer's H.264 encoder and answers with the stream as it grows:
 *   POST /media/encode/<id>/open?width=&height=&fps=&bitrate=&keyint=
 *   POST /media/encode/<id>/frames?count=N   N frames of width×height×4 bytes
 *   POST /media/encode/<id>/finish           the rest of the stream
 *   POST /media/encode/<id>/cancel
 * No B-frames, so frames come back in the order they were sent.
 */
export interface EncodeSessionParams {
	width: number;
	height: number;
	fps: number;
	/** Bits per second. */
	bitrate: number;
	/** Frames between keyframes. */
	keyint: number;
}

/** The largest frame a session takes: 4096 on the long side (VideoToolbox's limit), 4K's pixels. */
export const ENCODE_MAX_SIDE = 4096;
export const ENCODE_MAX_PIXELS = 4096 * 2304;
/** Frames in one request, and its bytes. */
export const ENCODE_MAX_BATCH_FRAMES = 16;
export const ENCODE_MAX_BATCH_BYTES = 160 * 1024 * 1024;

/** A session's values from its address, each checked; null when one is missing or out of range. */
export function parseEncodeParams(query: URLSearchParams): EncodeSessionParams | null {
	const int = (name: string, min: number, max: number) => {
		const raw = query.get(name);
		if (!raw || !/^\d{1,9}$/.test(raw)) return null;
		const v = Number(raw);
		return v >= min && v <= max ? v : null;
	};
	const width = int("width", 16, ENCODE_MAX_SIDE);
	const height = int("height", 16, ENCODE_MAX_SIDE);
	const bitrate = int("bitrate", 100_000, 200_000_000);
	const keyint = int("keyint", 1, 1000);
	const fpsRaw = query.get("fps");
	const fps = fpsRaw && /^\d{1,3}(\.\d{1,6})?$/.test(fpsRaw) ? Number(fpsRaw) : null;
	if (!width || !height || !bitrate || !keyint || !fps || fps < 1 || fps > 240) return null;
	if (width % 2 || height % 2 || width * height > ENCODE_MAX_PIXELS) return null;
	return { width, height, fps, bitrate, keyint };
}

/** The whole command line after the program name: raw RGBA frames on stdin, Annex B H.264 on stdout. */
export function encodeSessionArgs(encoder: H264Encoder, p: EncodeSessionParams): string[] {
	return [
		"-hide_banner",
		"-loglevel",
		"error",
		"-f",
		"rawvideo",
		"-pix_fmt",
		"rgba",
		"-s",
		`${p.width}x${p.height}`,
		"-r",
		String(p.fps),
		"-i",
		"pipe:0",
		...h264(encoder, String(p.bitrate)),
		"-bf",
		"0",
		"-g",
		String(p.keyint),
		"-fps_mode",
		"passthrough",
		"-an",
		"-f",
		"h264",
		"pipe:1",
	];
}

/** A session id: what a page names it by, never a path. */
export function isEncodeId(value: string | undefined): value is string {
	return typeof value === "string" && /^[a-f0-9]{16,64}$/.test(value);
}
