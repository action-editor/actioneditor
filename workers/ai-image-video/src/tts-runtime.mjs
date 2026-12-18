/**
 * PCM16 WAV pad / trim / mix. Duration is exact: pad silence if short, hard-trim
 * if long. Used by the talking-scene sidecar so unit tests need no ffmpeg.
 */

function view(buf) {
	const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
	return { u8, dv: new DataView(u8.buffer, u8.byteOffset, u8.byteLength) };
}

function findChunk(dv, u8, id) {
	let off = 12;
	const want = id.split("").reduce((a, c, i) => a + (c.charCodeAt(0) << (8 * i)), 0);
	while (off + 8 <= u8.length) {
		const tag = dv.getUint32(off, true);
		const size = dv.getUint32(off + 4, true);
		if (tag === want) return { offset: off + 8, size };
		off += 8 + size + (size % 2);
	}
	return null;
}

export function parseWav(buf) {
	const { u8, dv } = view(buf);
	if (u8.length < 44) throw new Error("wav too short");
	const fmt = findChunk(dv, u8, "fmt ");
	const data = findChunk(dv, u8, "data");
	if (!fmt || !data) throw new Error("wav missing fmt/data");
	const audioFormat = dv.getUint16(fmt.offset, true);
	const channels = dv.getUint16(fmt.offset + 2, true);
	const sampleRate = dv.getUint32(fmt.offset + 4, true);
	const bits = dv.getUint16(fmt.offset + 14, true);
	if (audioFormat !== 1 || bits !== 16) {
		throw new Error("only PCM16 wav is supported");
	}
	const samples = new Int16Array(
		u8.buffer,
		u8.byteOffset + data.offset,
		Math.floor(data.size / 2),
	);
	return { channels, sampleRate, samples: new Int16Array(samples) };
}

export function encodeWav(samples, sampleRate, channels = 1) {
	const dataSize = samples.length * 2;
	const out = new Uint8Array(44 + dataSize);
	const dv = new DataView(out.buffer);
	const w = (off, s) => {
		for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
	};
	w(0, "RIFF");
	dv.setUint32(4, 36 + dataSize, true);
	w(8, "WAVE");
	w(12, "fmt ");
	dv.setUint32(16, 16, true);
	dv.setUint16(20, 1, true);
	dv.setUint16(22, channels, true);
	dv.setUint32(24, sampleRate, true);
	dv.setUint32(28, sampleRate * channels * 2, true);
	dv.setUint16(32, channels * 2, true);
	dv.setUint16(34, 16, true);
	w(36, "data");
	dv.setUint32(40, dataSize, true);
	out.set(new Uint8Array(samples.buffer, samples.byteOffset, dataSize), 44);
	return out;
}

export function wavDurationSec(buf) {
	const w = parseWav(buf);
	return w.samples.length / w.channels / w.sampleRate;
}

export function padTrimPcm16Wav(buf, durationSec) {
	const w = parseWav(buf);
	const target = Math.max(1, Math.round(durationSec * w.sampleRate * w.channels));
	const next = new Int16Array(target);
	const copy = Math.min(target, w.samples.length);
	next.set(w.samples.subarray(0, copy));
	return encodeWav(next, w.sampleRate, w.channels);
}

/**
 * Chatterbox often parks ~0.5–1s of silence before the first word. Overlay
 * visemes follow that wav, so the line sounds late even when the mouth is right.
 *
 * @param {Uint8Array | ArrayBuffer} buf
 * @param {{ floor?: number, keepSec?: number }} [opts]
 * @returns {Uint8Array & { trimmedSec: number }}
 */
export function trimLeadingSilence(buf, opts = {}) {
	const w = parseWav(buf);
	const rmsFloor = Number.isFinite(Number(opts.floor)) ? Number(opts.floor) : 0.012;
	const keepSec = Number.isFinite(Number(opts.keepSec)) ? Number(opts.keepSec) : 0.04;
	const ch = w.channels;
	const n = w.samples.length;
	const win = Math.max(ch, Math.round(0.01 * w.sampleRate * ch));
	let first = 0;
	let found = false;
	for (let i = 0; i < n; i += win) {
		const end = Math.min(n, i + win);
		let sum = 0;
		for (let j = i; j < end; j++) {
			const a = w.samples[j];
			sum += a * a;
		}
		const rms = Math.sqrt(sum / Math.max(1, end - i)) / 32768;
		if (rms >= rmsFloor) {
			first = i;
			found = true;
			break;
		}
	}
	if (!found) {
		const empty = encodeWav(new Int16Array(ch), w.sampleRate, ch);
		empty.trimmedSec = 0;
		return empty;
	}
	const keepN = Math.round(keepSec * w.sampleRate) * ch;
	const start = Math.max(0, first - keepN);
	const aligned = start - (start % ch);
	if (aligned <= 0) {
		const out = encodeWav(w.samples, w.sampleRate, ch);
		out.trimmedSec = 0;
		return out;
	}
	const out = encodeWav(w.samples.subarray(aligned), w.sampleRate, ch);
	out.trimmedSec = aligned / ch / w.sampleRate;
	return out;
}

/** Drop the line at startSec; silence before and after; hard-trim to clipSec. */
export function placeSpeechInClip(speechBuf, clipSec, startSec = 0) {
	const clip = Math.max(0.25, Number(clipSec) || 0.25);
	const start = Math.min(Math.max(0, Number(startSec) || 0), clip);
	const w = parseWav(speechBuf);
	const clipN = Math.max(1, Math.round(clip * w.sampleRate * w.channels));
	const startN = Math.min(
		clipN,
		Math.max(0, Math.round(start * w.sampleRate * w.channels)),
	);
	const out = new Int16Array(clipN);
	const copy = Math.min(w.samples.length, clipN - startN);
	if (copy > 0) out.set(w.samples.subarray(0, copy), startN);
	return encodeWav(out, w.sampleRate, w.channels);
}

export function clampSpeechStartSec(clipSec, startSec) {
	const clip = Math.max(0.25, Number(clipSec) || 0.25);
	const start = Number(startSec);
	if (!Number.isFinite(start) || start <= 0) return 0;
	return Math.min(start, Math.max(0, clip - 0.25));
}

export function concatWavs(bufs) {
	if (!bufs.length) return encodeWav(new Int16Array(1), 24000, 1);
	const parsed = bufs.map(parseWav);
	const sr = parsed[0].sampleRate;
	const ch = parsed[0].channels;
	let total = 0;
	for (const p of parsed) {
		if (p.sampleRate !== sr || p.channels !== ch) {
			throw new Error("concatWavs requires matching format");
		}
		total += p.samples.length;
	}
	const samples = new Int16Array(total);
	let off = 0;
	for (const p of parsed) {
		samples.set(p.samples, off);
		off += p.samples.length;
	}
	return encodeWav(samples, sr, ch);
}

export function mixWavs(bufs, durationSec) {
	if (!bufs.length) {
		const sr = 24000;
		const n = Math.max(1, Math.round(durationSec * sr));
		return encodeWav(new Int16Array(n), sr, 1);
	}
	const parsed = bufs.map(parseWav);
	const sr = parsed[0].sampleRate;
	const ch = parsed[0].channels;
	const target = Math.max(1, Math.round(durationSec * sr * ch));
	const acc = new Float32Array(target);
	for (const p of parsed) {
		if (p.sampleRate !== sr || p.channels !== ch) {
			throw new Error("mixWavs requires matching format");
		}
		const n = Math.min(target, p.samples.length);
		for (let i = 0; i < n; i++) acc[i] += p.samples[i];
	}
	const out = new Int16Array(target);
	for (let i = 0; i < target; i++) {
		out[i] = Math.max(-32768, Math.min(32767, Math.round(acc[i])));
	}
	return encodeWav(out, sr, ch);
}

export function silenceWav(durationSec, sampleRate = 24000, channels = 1) {
	const n = Math.max(1, Math.round(durationSec * sampleRate * channels));
	return encodeWav(new Int16Array(n), sampleRate, channels);
}
