/**
 * Measure a finished video in the browser for the render gate (lib/render/gate.ts):
 * its container duration, the luma of a few frames, and the audio level.
 *
 * Mediabunny reads the file the export just wrote (the same demuxer and
 * WebCodecs decoders the export used), so a headless box answers the way a
 * tab does, without a second <video> element. Anything that cannot be
 * measured comes back `null`, which the gate treats as unknown, never as a
 * failure.
 */

import {
	type AudioLevel,
	type FrameLuma,
	lumaStats,
	mergeLevels,
	type RenderProbe,
	renderGateSampleTimes,
	sampleLevels,
} from "./gate";

/** Audio past this much is not decoded: the gate needs to hear sound, not all of it. */
const AUDIO_SCAN_MAX_SEC = 600;
/** Stop decoding once the track is clearly not silent and enough has been heard. */
const AUDIO_LOUD_PEAK = 0.05;
const AUDIO_LOUD_AFTER_SEC = 10;

type MediabunnyInput = import("mediabunny").Input;

async function frameLumas(input: MediabunnyInput, durationSec: number): Promise<FrameLuma[]> {
	const { CanvasSink } = await import("mediabunny");
	const track = await input.getPrimaryVideoTrack();
	if (!track || !(await track.canDecode())) return [];
	const sink = new CanvasSink(track, { width: 64, height: 64, fit: "fill" });
	const times = renderGateSampleTimes(durationSec);
	const out: FrameLuma[] = [];
	let i = 0;
	for await (const wrapped of sink.canvasesAtTimestamps(times)) {
		const time = times[i++] ?? 0;
		if (!wrapped) continue;
		const ctx = (wrapped.canvas as HTMLCanvasElement | OffscreenCanvas).getContext("2d", {
			willReadFrequently: true,
		}) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
		if (!ctx) continue;
		const { data } = ctx.getImageData(0, 0, 64, 64);
		out.push({ time, ...lumaStats(data) });
	}
	return out;
}

async function audioLevel(input: MediabunnyInput): Promise<AudioLevel | null> {
	const { AudioSampleSink } = await import("mediabunny");
	const track = await input.getPrimaryAudioTrack();
	if (!track) return { hasTrack: false, peak: null, rms: null };
	if (!(await track.canDecode())) return { hasTrack: true, peak: null, rms: null };
	const sink = new AudioSampleSink(track);
	let levels = { peak: 0, rms: 0, count: 0 };
	let heardSec = 0;
	for await (const sample of sink.samples(0, AUDIO_SCAN_MAX_SEC)) {
		try {
			const channels = Math.max(1, sample.numberOfChannels);
			for (let plane = 0; plane < channels; plane++) {
				const bytes = sample.allocationSize({ format: "f32-planar", planeIndex: plane });
				const floats = new Float32Array(bytes / 4);
				sample.copyTo(floats, { format: "f32-planar", planeIndex: plane });
				levels = mergeLevels(levels, sampleLevels(floats));
			}
			heardSec += sample.duration;
		} finally {
			sample.close();
		}
		if (levels.peak >= AUDIO_LOUD_PEAK && heardSec >= AUDIO_LOUD_AFTER_SEC) break;
	}
	if (levels.count === 0) return { hasTrack: true, peak: null, rms: null };
	return { hasTrack: true, peak: levels.peak, rms: levels.rms };
}

/** What a finished video file holds, read back from the file itself. */
export interface WrittenVideo {
	width: number | null;
	height: number | null;
	/** Frames per second, from the first packets' timestamps. */
	frameRate: number | null;
	/** The picture's length: the video track's last frame end. */
	durationSec: number | null;
	/**
	 * The longest track's end as mediabunny reads it. Past `durationSec` when
	 * the audio runs on after the picture. mediabunny does not read the end of
	 * an audio edit list, so for a file given one (mp4-audio-edit-list.ts) this
	 * still counts the trimmed tail, which players do not play.
	 */
	fileDurationSec: number | null;
}

/** Packets read to measure the frame rate; enough for a constant-rate export. */
const RATE_PACKETS = 120;

/**
 * Frames per second from the presentation timestamps of a run of frames:
 * the gaps between them (frames − 1) over the time from the first to the
 * last. Not frames over first start to last end (mediabunny's
 * averagePacketRate): a WebM block carries no duration, so its last frame
 * added nothing to that span and 60 frames at 30 fps read as 30.5 (120 as
 * 30.25). A single frame is 1 / its duration when it has one, else unknown.
 *
 * `timeResolution` is the file's clock (a WebM counts whole milliseconds):
 * a rate within that rounding of a whole number, or of an NTSC rate (÷1.001),
 * is that rate, so a 30 fps WebM reads as 30 rather than 29.995. The whole
 * number wins when both are that close.
 */
export function frameRateFromTimestamps(
	timestamps: readonly number[],
	opts: { singleFrameDuration?: number | null; timeResolution?: number | null } = {},
): number | null {
	const times = [...new Set(timestamps.filter((t) => Number.isFinite(t)))].sort((a, b) => a - b);
	let raw: number | null = null;
	let span = 0;
	if (times.length >= 2) {
		span = times[times.length - 1] - times[0];
		if (span > 0) raw = (times.length - 1) / span;
	} else if ((opts.singleFrameDuration ?? 0) > 0) {
		span = opts.singleFrameDuration as number;
		raw = 1 / span;
	}
	if (raw == null || !Number.isFinite(raw) || raw <= 0) return null;
	// Each end of the span is off by up to half a tick of the clock.
	const tick = (opts.timeResolution ?? 0) > 0 ? 1 / (opts.timeResolution as number) : 0.001;
	const tolerance = tick / span + 1e-6;
	const near = (rate: number) => rate > 0 && Math.abs(raw - rate) / rate <= tolerance;
	const whole = Math.round(raw);
	if (near(whole)) return whole;
	const ntsc = Math.round(raw * 1.001) / 1.001;
	if (near(ntsc)) return Math.round(ntsc * 1000) / 1000;
	return Math.round(raw * 1000) / 1000;
}

/**
 * The size, frame rate and length of the video track of a file just written,
 * so a render result reports the file rather than the request. Each field is
 * null when it cannot be read; the whole result is null when the file cannot
 * be opened or has no video track.
 */
export async function probeWrittenVideo(blob: Blob): Promise<WrittenVideo | null> {
	let input: MediabunnyInput | null = null;
	try {
		// A blob Chrome could not store (a nearly full disk) fails every read.
		// Find that out from 8 bytes here: mediabunny's read-ahead has no caller
		// to hand its error to and throws it unhandled.
		await blob.slice(0, 8).arrayBuffer();
		const { Input, ALL_FORMATS, BlobSource } = await import("mediabunny");
		input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
		const track = await input.getPrimaryVideoTrack();
		if (!track) return null;
		const finite = (value: number) => (Number.isFinite(value) && value > 0 ? value : null);
		const { EncodedPacketSink } = await import("mediabunny");
		const videoTrack = track;
		// The first frames' timestamps, in file order. Past the count, keep reading
		// while a packet lands before the latest seen: with reordered (B) frames the
		// frames between are still to come, and a gap there would read as a lower rate.
		const firstTimestamps = async () => {
			const times: number[] = [];
			let firstDuration: number | null = null;
			let latest = Number.NEGATIVE_INFINITY;
			const sink = new EncodedPacketSink(videoTrack);
			for await (const packet of sink.packets(undefined, undefined, { metadataOnly: true })) {
				if (times.length >= RATE_PACKETS && packet.timestamp >= latest) break;
				times.push(packet.timestamp);
				if (firstDuration == null) firstDuration = packet.duration;
				latest = Math.max(latest, packet.timestamp);
			}
			return { times, firstDuration };
		};
		const [width, height, rateRead, timeResolution, duration, fileDuration] = await Promise.all([
			track.getDisplayWidth().catch(() => Number.NaN),
			track.getDisplayHeight().catch(() => Number.NaN),
			firstTimestamps().catch(() => null),
			track.getTimeResolution().catch(() => null),
			track.computeDuration().catch(() => Number.NaN),
			input.computeDuration().catch(() => Number.NaN),
		]);
		return {
			width: finite(width),
			height: finite(height),
			frameRate: rateRead
				? frameRateFromTimestamps(rateRead.times, {
						singleFrameDuration: rateRead.firstDuration,
						timeResolution,
					})
				: null,
			durationSec: finite(duration),
			fileDurationSec: finite(fileDuration),
		};
	} catch (err) {
		console.warn("[render-probe] could not read the written video (treated as unknown):", err);
		return null;
	} finally {
		input?.dispose();
	}
}

/**
 * Probe a rendered file. `frames: false` skips the frame sample (a caller that
 * already has stills measures them itself).
 */
export async function probeRenderedVideo(
	blob: Blob,
	opts: { frames?: boolean } = {},
): Promise<RenderProbe> {
	const empty: RenderProbe = { durationSec: null, frames: [], audio: null };
	let input: MediabunnyInput | null = null;
	try {
		const { Input, ALL_FORMATS, BlobSource } = await import("mediabunny");
		input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
		let durationSec: number | null = null;
		try {
			const d = await input.computeDuration();
			durationSec = Number.isFinite(d) && d > 0 ? d : null;
		} catch {
			durationSec = null;
		}
		let frames: FrameLuma[] = [];
		if (opts.frames !== false && durationSec != null) {
			try {
				frames = await frameLumas(input, durationSec);
			} catch (err) {
				console.warn("[render-probe] frame sample failed (treated as unknown):", err);
			}
		}
		let audio: AudioLevel | null = null;
		try {
			audio = await audioLevel(input);
		} catch (err) {
			console.warn("[render-probe] audio level failed (treated as unknown):", err);
		}
		return { durationSec, frames, audio };
	} catch (err) {
		console.warn("[render-probe] could not open the render (treated as unknown):", err);
		return empty;
	} finally {
		input?.dispose();
	}
}
