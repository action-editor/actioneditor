/**
 * H.264 through the desktop app's own FFmpeg, for an export the browser's
 * encoder cannot write: no WebCodecs VideoEncoder at all, or not at this size.
 *
 * The editor renders each frame as always; this encoder sends it, as raw
 * RGBA, to the app's local server (desktop/src/native/media.ts,
 * `/media/encode/<id>/…`), where FFmpeg encodes it with the computer's own
 * encoder (VideoToolbox, Media Foundation, or Cisco's OpenH264). The H.264
 * comes back as an Annex B stream, is split into frames here
 * (h264-annexb.ts), and mediabunny puts it in the MP4 like any other.
 *
 * Nothing leaves the computer: the server answers only on 127.0.0.1, with a
 * key the app gives the page (lib/desktop/native-media.ts).
 *
 * The editor turns it on with `configureDesktopH264` (the package cannot
 * import the desktop bridge), and the export engine arms it for one export
 * with `armDesktopH264` only when the browser's own encoder says no.
 */
import { type AccessUnit, avcCodecString, concatBytes, splitAccessUnits } from "./h264-annexb";

export interface DesktopH264Endpoint {
	/** `<origin>/media`, as the app answers. */
	url: string;
	key: string;
}

/** The size an export can reach through the app: 4K (VideoToolbox stops at 4096 on the long side). */
export const DESKTOP_H264_MAX_SHORT_SIDE = 2160;
export const DESKTOP_H264_MAX_LONG_SIDE = 4096;
/** Frames sent per request: few enough to keep memory down at 4K (16 × 33 MB is too many). */
const BATCH_BYTES = 64 * 1024 * 1024;
const BATCH_FRAMES = 8;

let endpoint: DesktopH264Endpoint | null = null;
let armed: { width: number; height: number } | null = null;
let registered = false;

/** Set by the editor inside the desktop app when its FFmpeg has an H.264 encoder; null elsewhere. */
export function configureDesktopH264(at: DesktopH264Endpoint | null): void {
	endpoint = at;
}

/** The desktop app can encode H.264 for this page. */
export function desktopH264Ready(): boolean {
	return endpoint !== null;
}

/** Fits what a session takes (lib/desktop/node/media-operations.ts parseEncodeParams). */
export function desktopH264Fits(width: number, height: number): boolean {
	return (
		width % 2 === 0 &&
		height % 2 === 0 &&
		Math.max(width, height) <= DESKTOP_H264_MAX_LONG_SIDE &&
		Math.min(width, height) <= DESKTOP_H264_MAX_SHORT_SIDE
	);
}

/** The browser's own encoder takes this H.264 size. */
async function browserEncodes(width: number, height: number, fps: number): Promise<boolean> {
	if (typeof VideoEncoder === "undefined") return false;
	try {
		const support = await VideoEncoder.isConfigSupported({
			codec: "avc1.640034",
			width,
			height,
			framerate: fps,
			bitrate: 8_000_000,
			avc: { format: "avc" },
		});
		return support.supported === true;
	} catch {
		return false;
	}
}

/**
 * For one export: true when its H.264 goes through the desktop app because
 * the browser cannot encode it. Call `disarmDesktopH264` when the export ends.
 */
export async function armDesktopH264(
	mediabunny: typeof import("mediabunny"),
	width: number,
	height: number,
	fps: number,
): Promise<boolean> {
	armed = null;
	if (!endpoint || !desktopH264Fits(width, height)) return false;
	if (await browserEncodes(width, height, fps)) return false;
	if (!registered) {
		mediabunny.registerEncoder(makeDesktopH264Encoder(mediabunny));
		registered = true;
	}
	armed = { width, height };
	return true;
}

export function disarmDesktopH264(): void {
	armed = null;
}

/** The id of one session: hex, what the server accepts (isEncodeId). */
function sessionId(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function makeDesktopH264Encoder(mb: typeof import("mediabunny")) {
	return class DesktopH264Encoder extends mb.CustomVideoEncoder {
		static override supports(codec: string, config: VideoEncoderConfig): boolean {
			return codec === "avc" && armed !== null && endpoint !== null && config.width === armed.width && config.height === armed.height;
		}

		private at: DesktopH264Endpoint | null = null;
		private id = sessionId();
		private width = 0;
		private height = 0;
		private canvas: OffscreenCanvas | null = null;
		private ctx: OffscreenCanvasRenderingContext2D | null = null;
		private batch: Uint8Array[] = [];
		private batchBytes = 0;
		/** Times of the frames sent whose H.264 has not come back yet, in order. */
		private pending: Array<{ timestamp: number; duration: number }> = [];
		private carry: Uint8Array = new Uint8Array(0);
		private sentConfig = false;
		private sequence = 0;

		override async init(): Promise<void> {
			if (!endpoint) throw new Error("The desktop app's encoder is not available.");
			this.at = endpoint;
			this.width = this.config.width;
			this.height = this.config.height;
			const fps = this.config.framerate && this.config.framerate > 0 ? this.config.framerate : 30;
			const bitrate = Math.round(Math.max(1_000_000, this.config.bitrate ?? this.width * this.height * fps * 0.1));
			const keyint = Math.max(1, Math.round(fps * 2));
			const query = new URLSearchParams({
				width: String(this.width),
				height: String(this.height),
				fps: String(Math.round(fps * 1000) / 1000),
				bitrate: String(bitrate),
				keyint: String(keyint),
			});
			const res = await this.call(`open?${query}`);
			await res.arrayBuffer();
			this.canvas = new OffscreenCanvas(this.width, this.height);
			this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
			if (!this.ctx) throw new Error("No canvas to read the frames from.");
		}

		override async encode(sample: import("mediabunny").VideoSample): Promise<void> {
			const ctx = this.ctx;
			if (!ctx) throw new Error("The encoder was not started.");
			ctx.clearRect(0, 0, this.width, this.height);
			sample.draw(ctx, 0, 0, this.width, this.height);
			const pixels = ctx.getImageData(0, 0, this.width, this.height).data;
			this.batch.push(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength));
			this.batchBytes += pixels.byteLength;
			this.pending.push({ timestamp: sample.timestamp, duration: sample.duration });
			if (this.batch.length >= BATCH_FRAMES || this.batchBytes >= BATCH_BYTES) await this.sendBatch();
		}

		override async flush(): Promise<void> {
			await this.sendBatch();
			const res = await this.call("finish");
			// The app ends the session on finish: nothing is left to cancel.
			this.at = null;
			this.take(new Uint8Array(await res.arrayBuffer()), true);
			if (this.pending.length > 0) {
				throw new Error(`The desktop app's encoder returned ${this.pending.length} frame(s) too few.`);
			}
		}

		override async close(): Promise<void> {
			this.batch = [];
			this.canvas = null;
			this.ctx = null;
			if (this.at) {
				const at = this.at;
				this.at = null;
				await fetch(`${at.url}/encode/${this.id}/cancel`, { method: "POST", headers: { authorization: `Bearer ${at.key}` } }).catch(() => {});
			}
		}

		private async sendBatch(): Promise<void> {
			if (this.batch.length === 0) return;
			const count = this.batch.length;
			const body = new Blob(this.batch as BlobPart[]);
			this.batch = [];
			this.batchBytes = 0;
			const res = await this.call(`frames?count=${count}`, body);
			this.take(new Uint8Array(await res.arrayBuffer()), false);
		}

		private async call(step: string, body?: Blob): Promise<Response> {
			const at = this.at;
			if (!at) throw new Error("The desktop app's encoder was closed.");
			const res = await fetch(`${at.url}/encode/${this.id}/${step}`, {
				method: "POST",
				headers: { authorization: `Bearer ${at.key}`, "content-type": "application/octet-stream" },
				...(body ? { body } : {}),
			});
			if (!res.ok) {
				const text = await res.text().catch(() => "");
				let why = text;
				try {
					why = (JSON.parse(text) as { error?: string }).error ?? text;
				} catch {}
				throw new Error(`The desktop app could not encode the video (${res.status}): ${why.slice(0, 300)}`);
			}
			return res;
		}

		/** Hand every whole frame that has come back to the muxer, with the time of the frame it came from. */
		private take(bytes: Uint8Array, final: boolean): void {
			const { units, rest } = splitAccessUnits(concatBytes(this.carry, bytes), final);
			this.carry = final ? new Uint8Array(0) : rest.slice();
			for (const unit of units) this.emit(unit);
		}

		private emit(unit: AccessUnit): void {
			const timing = this.pending.shift();
			if (!timing) throw new Error("The desktop app's encoder returned more frames than it was sent.");
			const packet = new mb.EncodedPacket(unit.data.slice(), unit.key ? "key" : "delta", timing.timestamp, timing.duration, this.sequence++);
			if (!this.sentConfig) {
				const codec = avcCodecString(unit.data);
				if (!codec || !unit.key) throw new Error("The desktop app's encoder did not start with a keyframe.");
				this.sentConfig = true;
				// No description: the stream is Annex B, which mediabunny converts for the MP4.
				this.onPacket(packet, { decoderConfig: { codec, codedWidth: this.width, codedHeight: this.height } });
				return;
			}
			this.onPacket(packet);
		}
	};
}
