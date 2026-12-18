/**
 * Direct mode turns an export's Opus sound into AAC before the file leaves the
 * Space (workers/browser-editor-space/node-direct/aac-audio.ts). Needs ffmpeg
 * and ffprobe on PATH; skipped without them. The Space image's own wiring
 * (Dockerfile, workflow, editor-tab) is checked as text.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { audioCodecs, ensureAacAudio } from "../workers/browser-editor-space/node-direct/aac-audio";

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
	try {
		await fn();
		console.log(`ok - ${name}`);
	} catch (e) {
		failed++;
		console.error(`not ok - ${name}\n`, e);
	}
}

function has(cmd: string): boolean {
	try {
		execFileSync(cmd, ["-version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function videoHash(file: string): string {
	const out = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v", "-c", "copy", "-f", "data", "-"], { maxBuffer: 64 * 1024 * 1024 });
	return crypto.createHash("sha256").update(out).digest("hex");
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "space-aac-"));
const ff = has("ffmpeg") && has("ffprobe");
const make = (name: string, audio: string[] | null) => {
	const file = path.join(dir, name);
	const args = ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=2"];
	if (audio) args.push("-f", "lavfi", "-i", "sine=frequency=440:duration=2", ...audio);
	args.push("-c:v", "mpeg4", "-shortest", file);
	execFileSync("ffmpeg", args);
	return file;
};

(async () => {
	if (!ff) console.log("skip - ffmpeg/ffprobe not on PATH (conversion tests)");
	else {
		await test("Opus in an MP4 becomes AAC; the picture is copied bit for bit", async () => {
			const file = make("opus.mp4", ["-c:a", "opus", "-strict", "-2"]);
			assert.deepEqual(await audioCodecs(file), ["opus"]);
			const before = videoHash(file);
			const r = await ensureAacAudio(file);
			assert.deepEqual(r, { converted: true, from: "opus" });
			assert.deepEqual(await audioCodecs(file), ["aac"]);
			assert.equal(videoHash(file), before);
			assert.ok(!fs.existsSync(`${file}.aac.mp4`), "temp file removed");
		});
		await test("AAC already: left alone", async () => {
			const file = make("aac.mp4", ["-c:a", "aac"]);
			const stat = fs.statSync(file).mtimeMs;
			const r = await ensureAacAudio(file);
			assert.equal(r.converted, false);
			assert.equal(fs.statSync(file).mtimeMs, stat);
		});
		await test("no audio: left alone", async () => {
			const r = await ensureAacAudio(make("silent.mp4", null));
			assert.deepEqual(r, { converted: false, reason: "no audio" });
		});
		await test("WebM keeps its Opus", async () => {
			const file = path.join(dir, "v.webm");
			fs.writeFileSync(file, "x");
			assert.deepEqual(await ensureAacAudio(file), { converted: false, reason: "not an MP4 or MOV" });
		});
		await test("a failed conversion sends the file as it was", async () => {
			const file = make("opus2.mp4", ["-c:a", "opus", "-strict", "-2"]);
			const bytes = fs.readFileSync(file);
			const lines: string[] = [];
			const r = await ensureAacAudio(file, { ffmpeg: path.join(dir, "no-such-ffmpeg"), log: (l) => lines.push(l) });
			assert.equal(r.converted, false);
			assert.ok(fs.readFileSync(file).equals(bytes));
			assert.ok(!fs.existsSync(`${file}.aac.mp4`));
			assert.match(lines.join("\n"), /sent as it is/);
		});
	}

	await test("editor-tab converts downloads and tab-blob videos before keeping them", () => {
		const src = read("workers/browser-editor-space/node-direct/editor-tab.ts");
		assert.match(src, /import \{ ensureAacAudio \} from "\.\/aac-audio"/);
		assert.match(src, /mime === "video\/mp4" \|\| mime === "video\/quicktime"[\s\S]{0,400}ensureAacAudio\(named/);
		assert.match(src, /ctx\.putOutput\(await this\.aacVideo\(bytes, mime, ctx\), mime\)/);
	});

	await test("the Space image installs the pinned LGPL FFmpeg and checks it has aac", () => {
		const docker = read("workers/browser-editor-space/Dockerfile");
		assert.match(docker, /COPY dist\/ffmpeg\/ \/tmp\/ffmpeg\//);
		assert.match(docker, /install-ffmpeg-lgpl\.sh \/tmp\/ffmpeg\/ffmpeg-8\.1\.3-linux-x64-server\.tar\.xz/);
		assert.match(docker, /LGPL_SCAN_ROOTS=\/opt\/ffmpeg bash \/tmp\/ffmpeg\/check-ffmpeg-lgpl\.sh/);
		assert.match(docker, /-encoders \| grep -Eq .*aac/);
		const wf = read(".github/workflows/build-browser-editor-space.yml");
		assert.match(wf, /cp workers\/ai-image-video\/vendor\/ffmpeg\/ffmpeg-8\.1\.3-linux-x64-server\.tar\.xz/);
		assert.match(wf, /workers\/browser-editor-space\/dist\/ffmpeg\//);
		assert.match(wf, /- "workers\/ai-image-video\/vendor\/ffmpeg\/\*\*"/);
		assert.ok(fs.existsSync(path.join(root, "workers/ai-image-video/vendor/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz")));
	});

	fs.rmSync(dir, { recursive: true, force: true });
	if (failed) {
		console.error(`${failed} failed`);
		process.exit(1);
	}
})();
