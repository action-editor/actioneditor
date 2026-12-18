/**
 * Exports the browser cannot encode, encoded by the desktop app's own FFmpeg
 * (packages/actioneditor-core/src/export/desktop-h264.ts, h264-annexb.ts;
 * desktop/src/native/media.ts `/media/encode/…`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { avcCodecString, splitAccessUnits } from "../packages/actioneditor-core/src/export/h264-annexb";
import { desktopH264Fits } from "../packages/actioneditor-core/src/export/desktop-h264";
import { encodeSessionArgs, isEncodeId, parseEncodeParams } from "../lib/desktop/node/media-operations";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

const start4 = [0, 0, 0, 1];
const start3 = [0, 0, 1];
const SPS = [...start4, 0x67, 0x64, 0x00, 0x28, 0xac];
const PPS = [...start4, 0x68, 0xee, 0x3c];
const SEI = [...start3, 0x06, 0x05, 0x01];
const idr = (more = 0x11) => [...start3, 0x65, 0x88, more];
/** A P slice; `first` is first_mb_in_slice == 0 (a new picture). */
const p = (first: boolean) => [...start3, 0x41, first ? 0x9a : 0x40, 0x22];

test("frames: split where each new picture starts, with its SPS/PPS/SEI in front", () => {
	const frames = [[...SPS, ...PPS, ...SEI, ...idr()], [...p(true), ...p(false)], [...SEI, ...p(true)], [...SPS, ...PPS, ...idr(0x33)]];
	const stream = new Uint8Array(frames.flat());
	const all = splitAccessUnits(stream, true);
	assert.equal(all.units.length, 4);
	assert.deepEqual(all.units.map((u) => u.key), [true, false, false, true]);
	all.units.forEach((u, i) => assert.deepEqual([...u.data], frames[i], `frame ${i}`));
	assert.equal(avcCodecString(all.units[0].data), "avc1.640028");
	assert.equal(avcCodecString(all.units[1].data), null);

	// Not final: the last frame waits for the next to begin (more slices may come).
	const partial = splitAccessUnits(stream);
	assert.equal(partial.units.length, 3);
	assert.deepEqual([...partial.rest], frames[3]);

	// Bytes arriving in any pieces give the same frames.
	for (const size of [1, 2, 5, 7, 64]) {
		let carry = new Uint8Array(0);
		const got: number[][] = [];
		for (let i = 0; i < stream.length; i += size) {
			const piece = stream.subarray(i, i + size);
			const joined = new Uint8Array(carry.length + piece.length);
			joined.set(carry);
			joined.set(piece, carry.length);
			const out = splitAccessUnits(joined);
			got.push(...out.units.map((u) => [...u.data]));
			carry = out.rest.slice();
		}
		got.push(...splitAccessUnits(carry, true).units.map((u) => [...u.data]));
		assert.deepEqual(got, frames, `pieces of ${size}`);
	}
	assert.equal(splitAccessUnits(new Uint8Array([...SPS, ...PPS])).units.length, 0, "no picture yet");
});

test("session values: checked before they reach FFmpeg's command line", () => {
	const q = (o: Record<string, string>) => new URLSearchParams(o);
	const ok = { width: "1920", height: "1080", fps: "29.97", bitrate: "12000000", keyint: "60" };
	assert.deepEqual(parseEncodeParams(q(ok)), { width: 1920, height: 1080, fps: 29.97, bitrate: 12000000, keyint: 60 });
	assert.ok(parseEncodeParams(q({ ...ok, width: "3840", height: "2160" })));
	for (const bad of [
		{ width: "1921" },
		{ width: "8192" },
		{ width: "4096", height: "4096" },
		{ fps: "0" },
		{ fps: "30;rm" },
		{ bitrate: "1e9" },
		{ keyint: "-1" },
		{ height: "" },
	]) {
		assert.equal(parseEncodeParams(q({ ...ok, ...bad })), null, JSON.stringify(bad));
	}
	const args = encodeSessionArgs("h264_videotoolbox", { width: 1280, height: 720, fps: 30, bitrate: 8000000, keyint: 60 });
	assert.deepEqual(args.slice(args.indexOf("-f"), args.indexOf("-i") + 2), ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", "1280x720", "-r", "30", "-i", "pipe:0"]);
	assert.ok(args.includes("h264_videotoolbox"));
	assert.equal(args[args.indexOf("-bf") + 1], "0", "no B-frames: frames come back in order");
	assert.deepEqual(args.slice(-3), ["-f", "h264", "pipe:1"]);
	assert.equal(isEncodeId("a".repeat(32)), true);
	assert.equal(isEncodeId("../x"), false);
	assert.equal(desktopH264Fits(3840, 2160), true);
	assert.equal(desktopH264Fits(2160, 3840), true);
	assert.equal(desktopH264Fits(4096, 2304), false, "past 4K's short side");
	assert.equal(desktopH264Fits(1921, 1080), false);
});

test("the desktop app's server: keyed, one request at a time, and FFmpeg stopped when the page goes", () => {
	const media = read("desktop/src/native/media.ts");
	assert.match(media, /if \(name\.startsWith\("encode\/"\)\) return handleEncode\(/);
	assert.ok(media.indexOf("if (!hasLocalKey(req))") < media.indexOf('if (name.startsWith("encode/"))'), "the key is checked first");
	assert.match(media, /encodeSessionArgs\(encoder, params\)/, "the command line comes only from checked values");
	assert.match(media, /ENCODE_IDLE_MS = 2 \* 60 \* 1000/);
	assert.match(media, /if \(received !== count \* frameBytes\)/);
	assert.match(media, /return \[\.\.\.availableMediaOperations\(encoder\), "join", \.\.\.\(encoder \? \["encode"\] : \[\]\)\];/);
});

test("the editor: arms it only for H.264 the browser cannot encode, and the export dialog counts it as this computer", () => {
	const engine = read("packages/actioneditor-core/src/export/export-engine.ts");
	assert.match(engine, /fullSettings\.codec === "h264" &&\s*fullSettings\.format !== "webm" &&\s*\(await armDesktopH264\(/);
	assert.match(engine, /if \(typeof Worker !== "undefined" && !viaDesktop\) \{/);
	assert.match(engine, /\} finally \{\n\s*disarmDesktopH264\(\);/);
	const enc = read("packages/actioneditor-core/src/export/desktop-h264.ts");
	assert.ok(enc.indexOf("if (await browserEncodes(width, height, fps)) return false;") < enc.indexOf("armed = { width, height };"));
	const ceiling = read("packages/actioneditor-core/src/device/encode-ceiling.ts");
	assert.ok(ceiling.indexOf("if (desktopH264Ready())") < ceiling.indexOf('if (typeof VideoEncoder === "undefined")'));
	assert.match(read("packages/actioneditor-editor/bridges/media-bridge.ts"), /void desktopH264Endpoint\(\)\.then\(configureDesktopH264\);/);
	assert.match(read("packages/actioneditor-editor/editor/Toolbar.tsx"), /if \(desktopH264Ready\(\)\) return false;/);
});
