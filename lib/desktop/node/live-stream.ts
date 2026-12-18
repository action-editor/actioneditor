/**
 * The desktop app sending a livestream out: where it may be sent and the
 * exact FFmpeg arguments it is sent with, as data.
 *
 * The app records its own player window (WebM, as Chromium makes it) and
 * pipes the recording to FFmpeg, which encodes H.264 and AAC and sends FLV to
 * an RTMP address. A page supplies the address, the stream key and the
 * picture size; each is checked here, and nothing else a page sends reaches
 * the command line.
 *
 * Pure: no Electron, no child processes. desktop/src/live.ts runs these.
 */

import type { H264Encoder } from "./media-operations";

/** A playlist saved on this computer (lib/editor/session.ts, LOCAL_LIVESTREAM_PREFIX). */
export function isLivePlaylistId(id: unknown): id is string {
	return typeof id === "string" && /^llive_[a-z0-9]{6,40}$/i.test(id);
}

/** Whether this FFmpeg can send to `rtmp://` at all, and to `rtmps://` (it needs TLS built in). */
export function streamProtocols(protocolsOutput: string): { rtmp: boolean; rtmps: boolean } {
	const output = protocolsOutput.split(/Output:/i)[1] ?? "";
	const names = new Set(output.split(/\s+/).filter(Boolean));
	return { rtmp: names.has("rtmp"), rtmps: names.has("rtmps") };
}

export type StreamTarget =
	| {
			ok: true;
			/** What FFmpeg is given. Holds the stream key: never logged or shown. */
			output: string;
			/** The server alone, for the status line and the log. */
			display: string;
	  }
	| { ok: false; error: string };

/**
 * The address to send to. `url` is the server address a platform gives
 * (rtmp://host/app), `key` the stream key that goes after it; a URL that
 * already ends in the key works with the key left empty.
 */
export function parseStreamTarget(url: unknown, key: unknown, protocols: { rtmps: boolean }): StreamTarget {
	const address = typeof url === "string" ? url.trim() : "";
	const streamKey = typeof key === "string" ? key.trim() : "";
	// Printable, no spaces or quotes: nothing here can be read as a second argument or an option.
	const clean = (value: string) => /^[\x21-\x7e]*$/.test(value) && !/["'`\\]/.test(value);
	if (!address) return { ok: false, error: "Enter the server address (it starts with rtmp://)." };
	if (!clean(address) || !clean(streamKey) || address.length > 1024 || streamKey.length > 1024) {
		return { ok: false, error: "The server address or stream key has characters that cannot be in one." };
	}
	let parsed: URL;
	try {
		parsed = new URL(address);
	} catch {
		return { ok: false, error: "That is not a server address. It looks like rtmp://host/app." };
	}
	if (parsed.protocol !== "rtmp:" && parsed.protocol !== "rtmps:") {
		return { ok: false, error: "The server address starts with rtmp:// (or rtmps://)." };
	}
	if (parsed.protocol === "rtmps:" && !protocols.rtmps) {
		return {
			ok: false,
			error: "This build of the app cannot send to rtmps:// addresses. Use the platform's rtmp:// address, or stream with OBS.",
		};
	}
	if (!parsed.hostname) return { ok: false, error: "The server address has no host name." };
	const base = address.replace(/\/+$/, "");
	return {
		ok: true,
		output: streamKey ? `${base}/${streamKey}` : base,
		display: `${parsed.protocol}//${parsed.host}`,
	};
}

/** How many addresses one playlist can be sent to at once. */
export const MAX_STREAM_TARGETS = 5;

export type StreamTargets =
	| { ok: true; targets: { output: string; display: string }[] }
	| { ok: false; error: string };

/**
 * Every address one playlist is sent to. The picture is encoded once and the
 * same stream goes to each, so they are checked together: none twice, and
 * with more than one, none holding a character FFmpeg's list of outputs reads
 * as its own (`|`, `[`, `]`).
 */
export function parseStreamTargets(list: unknown, protocols: { rtmps: boolean }): StreamTargets {
	const rows = (Array.isArray(list) ? list : []).filter((row) => row && typeof row === "object") as { url?: unknown; key?: unknown }[];
	if (rows.length === 0) return { ok: false, error: "Enter the server address (it starts with rtmp://)." };
	if (rows.length > MAX_STREAM_TARGETS) return { ok: false, error: `A playlist can be sent to ${MAX_STREAM_TARGETS} addresses at most.` };
	const targets: { output: string; display: string }[] = [];
	for (const [i, row] of rows.entries()) {
		const label = rows.length > 1 ? `Destination ${i + 1}: ` : "";
		const target = parseStreamTarget(row.url, row.key, protocols);
		if (!target.ok) return { ok: false, error: `${label}${target.error}` };
		if (rows.length > 1 && /[|[\]]/.test(target.output)) {
			return { ok: false, error: `${label}the server address or stream key has a character (| [ ]) that cannot be used when sending to several addresses.` };
		}
		if (targets.some((t) => t.output === target.output)) return { ok: false, error: `${label}this address and stream key are entered twice.` };
		targets.push({ output: target.output, display: target.display });
	}
	return { ok: true, targets };
}

/**
 * How many playlists this computer is let send at the same time. Each one is
 * a window drawn, recorded and encoded on its own, so it goes by the number
 * of processor cores. A guess that errs low: the app also watches each stream
 * and says when the computer is falling behind.
 */
export function maxConcurrentStreams(cores: number): number {
	if (!Number.isFinite(cores) || cores < 8) return 2;
	return cores >= 12 ? 4 : 3;
}

/** The picture sent: the playlist's canvas, even numbers, no more than 1080 on the short side. */
export function streamPictureSize(width: unknown, height: unknown): { width: number; height: number } {
	const w = typeof width === "number" && Number.isFinite(width) && width >= 16 ? width : 1920;
	const h = typeof height === "number" && Number.isFinite(height) && height >= 16 ? height : 1080;
	const scale = Math.min(1, 1080 / Math.min(w, h));
	const even = (n: number) => Math.max(16, Math.round((n * scale) / 2) * 2);
	return { width: even(w), height: even(h) };
}

/** A bitrate the common platforms accept for the size, in kbit/s. */
export function streamVideoKbps(size: { width: number; height: number }): number {
	const pixels = size.width * size.height;
	if (pixels >= 1920 * 1080) return 6000;
	if (pixels >= 1280 * 720) return 4000;
	return 2500;
}

/** Thirty frames a second, a keyframe every two seconds: what YouTube, Twitch and Facebook ask for. */
const FPS = 30;

/** FFmpeg's arguments: the recording on standard input, FLV to `output`. */
export function liveStreamArgs(opts: {
	/** One address, or several: the same encoded stream is then copied to each. */
	output: string | string[];
	size: { width: number; height: number };
	encoder: H264Encoder;
}): string[] {
	const outputs = Array.isArray(opts.output) ? opts.output : [opts.output];
	// Several: FFmpeg's tee output. One address failing leaves the others running
	// (onfail=ignore), and FLV needs the codec headers kept apart (+global_header).
	const destination =
		outputs.length === 1
			? ["-f", "flv", outputs[0]]
			: ["-flags", "+global_header", "-f", "tee", outputs.map((o) => `[f=flv:onfail=ignore]${o}`).join("|")];
	const { width, height } = opts.size;
	const kbps = streamVideoKbps(opts.size);
	const video =
		opts.encoder === "h264_videotoolbox"
			? ["-c:v", "h264_videotoolbox", "-realtime", "1", "-allow_sw", "1", "-profile:v", "high"]
			: opts.encoder === "h264_mf"
				? // Windows' own encoder, set for a live stream at a constant bitrate.
					["-c:v", "h264_mf", "-hw_encoding", "0", "-scenario", "live_streaming", "-rate_control", "cbr"]
				: ["-c:v", "libopenh264", "-allow_skip_frames", "1"];
	return [
		"-hide_banner",
		"-loglevel",
		"warning",
		"-nostdin",
		"-fflags",
		"+genpts",
		"-f",
		"matroska",
		"-i",
		"pipe:0",
		"-map",
		"0:v:0",
		"-map",
		"0:a:0?",
		"-vf",
		`scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,fps=${FPS},format=yuv420p`,
		...video,
		"-b:v",
		`${kbps}k`,
		"-maxrate",
		`${kbps}k`,
		"-bufsize",
		`${kbps * 2}k`,
		"-g",
		String(FPS * 2),
		"-c:a",
		"aac",
		"-b:a",
		"160k",
		"-ar",
		"44100",
		"-ac",
		"2",
		...destination,
	];
}

/** FFmpeg's last words with the stream key taken out, for the log and the status line. */
export function redactStreamOutput(
	text: string,
	target: { output: string; display: string } | { output: string; display: string }[],
): string {
	let out = text;
	// Longest first: one address can be the start of another.
	for (const t of [...(Array.isArray(target) ? target : [target])].sort((a, b) => b.output.length - a.output.length)) {
		out = out.split(t.output).join(t.display);
	}
	return out;
}

/**
 * Which of several addresses FFmpeg has given up on, by position, with its
 * reason ("Slave muxer #1 failed: Connection refused, continuing with 1/2 slaves.").
 */
export function failedStreamTargets(stderr: string): Map<number, string> {
	const failed = new Map<number, string>();
	for (const m of stderr.matchAll(/Slave muxer #(\d+) failed(?:: ([^\n]*?))?(?:, (?:continuing|aborting)|\.?\s*$)/gm)) {
		failed.set(Number(m[1]), (m[2] ?? "").trim());
	}
	return failed;
}

/** Why the stream ended, in words for the person, from FFmpeg's last lines. */
export function streamFailureMessage(stderrTail: string): string {
	const tail = stderrTail.toLowerCase();
	if (/connection refused|failed to connect|cannot open connection/.test(tail)) {
		return "The server did not accept the connection. Check the server address, and that the server is running.";
	}
	if (/failed to resolve hostname|name or service not known|nodename nor servname/.test(tail)) {
		return "The server's name could not be found. Check the server address and the internet connection.";
	}
	if (/timed out|timeout/.test(tail)) return "The server did not answer in time.";
	if (/broken pipe|connection reset|end of file|error writing trailer/.test(tail)) {
		return "The server closed the connection. Check the stream key, and that the platform is expecting a stream.";
	}
	if (/input\/output error|i\/o error/.test(tail)) return "The connection to the server was lost.";
	return "The stream stopped. The app's log has the details (Help → Show Logs).";
}
