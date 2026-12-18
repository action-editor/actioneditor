/**
 * The controller's console output also goes to a file the box can read over
 * SSH (workers/ai-image-video/src/log-file.mjs), and the Chrome pool logs each page
 * lifecycle step with its caller (context-pool.mjs poolEvent / callerChain).
 * Added 2026-11-19: the tty log hid why box pages died after a transcription
 * claim.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatLogLine,
	installLogFile,
	uninstallLogFile,
} from "../workers/ai-image-video/src/log-file.mjs";

async function main() {
	const dir = mkdtempSync(join(tmpdir(), "ctl-log-"));
	try {
		// Line format: time, level, console-style formatting, continuation indent.
		const line = formatLogLine("warn", ["[drain] %s pending", 3, { a: 1 }], new Date("2026-11-19T10:01:28Z"));
		assert.equal(line, "2026-11-19T10:01:28.000Z WARN [drain] 3 pending { a: 1 }\n");
		assert.equal(formatLogLine("log", ["a\nb"], new Date(0)), "1970-01-01T00:00:00.000Z LOG a\n    b\n");

		// Tee: the original console still gets each call; the file gets a line.
		const seen: string[] = [];
		const fake = {
			log: (...a: unknown[]) => seen.push(`log:${a.join(" ")}`),
			info: (...a: unknown[]) => seen.push(`info:${a.join(" ")}`),
			warn: (...a: unknown[]) => seen.push(`warn:${a.join(" ")}`),
			error: (...a: unknown[]) => seen.push(`error:${a.join(" ")}`),
		};
		const path = join(dir, "logs", "controller.log");
		assert.equal(installLogFile({ path, maxBytes: 400, target: fake as never }), path);
		assert.equal(installLogFile({ path: join(dir, "other.log"), target: fake as never }), path, "idempotent");
		fake.warn("[ctx:u] close skipped");
		fake.error("boom");
		assert.deepEqual(seen, ["warn:[ctx:u] close skipped", "error:boom"]);
		const text = readFileSync(path, "utf8");
		assert.match(text, /INFO \[log-file\] controller pid \d+ logging to /);
		assert.match(text, /WARN \[ctx:u\] close skipped\n/);
		assert.match(text, /ERROR boom\n/);

		// Rotation past maxBytes keeps one old file.
		for (let i = 0; i < 10; i++) fake.log(`line ${i} ${"x".repeat(40)}`);
		assert.ok(existsSync(`${path}.1`), "rotated");
		assert.ok(readFileSync(path, "utf8").length <= 400);
		uninstallLogFile();
		fake.log("after");
		assert.ok(!readFileSync(path, "utf8").includes("after"), "uninstall stops the tee");

		// "off" disables it.
		assert.equal(installLogFile({ path: "off", target: fake as never }), null);
	} finally {
		uninstallLogFile();
		rmSync(dir, { recursive: true, force: true });
	}

	// Pool events: a one-line JSON record and a short caller chain.
	const { poolEvent, callerChain } = await import("../workers/ai-image-video/src/context-pool.mjs");
	const stack = [
		"Error",
		"    at callerChain (file:///app/src/context-pool.mjs:50:10)",
		"    at ContextPool.close (file:///app/src/context-pool.mjs:742:3)",
		"    at drainOnce (file:///app/src/controller.mjs:439:16)",
		"    at async tick (/app/src/controller.mjs:900:5)",
	].join("\n");
	assert.equal(
		callerChain(1, 3, stack),
		"ContextPool.close (context-pool.mjs:742:3) < drainOnce (controller.mjs:439:16) < tick (controller.mjs:900:5)",
	);
	const logged: string[] = [];
	const orig = console.log;
	console.log = (s: string) => logged.push(s);
	try {
		poolEvent("close", { userId: "u", force: false, activeJobs: 0 });
	} finally {
		console.log = orig;
	}
	assert.deepEqual(logged, ['[pool-event] close {"userId":"u","force":false,"activeJobs":0}']);

	// Every path that ends a page says so.
	const pool = readFileSync(new URL("../workers/ai-image-video/src/context-pool.mjs", import.meta.url), "utf8");
	for (const kind of ["launch-start", "launch-online", "launch-failed", "close", "close-skipped", "shutdown", "rebind", "page-crash", "page-close", "context-close", "active-read-failed", "reload-pages"]) {
		assert.ok(pool.includes(`"${kind}"`), `pool logs ${kind}`);
	}
	const controller = readFileSync(new URL("../workers/ai-image-video/src/controller.mjs", import.meta.url), "utf8");
	assert.ok(controller.indexOf("installLogFile();") < controller.indexOf("assertConfig();", controller.indexOf("async function main()")), "log file first in main");
	assert.ok(controller.includes('poolEvent("pack-restart"'), "pack restart logged");

	console.log("controller-log-file: ok");
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
