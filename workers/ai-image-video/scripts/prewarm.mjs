/**
 * prewarm.mjs — Populate the template Chrome profile with cached model weights.
 *
 * Transformers.js / wllama cache downloaded weights (Kokoro, Whisper, GGUF) in
 * the browser's Cache Storage / IndexedDB, which lives inside the Chrome
 * user-data-dir. By exercising each engine once against a persistent profile at
 * `CHROME_TEMPLATE_PROFILE`, we bake a warm profile the ContextPool copies per
 * user — so real jobs don't pay a cold multi-hundred-MB download.
 *
 * Run this once against staging/prod after deploy (or during image build via a
 * build stage with network + secrets), then the warm dir ships in the image or a
 * Salad volume.
 *
 *   WORKER_APP_BASE_URL=https://your-app \
 *   WORKER_TOKEN_SECRET=... \
 *   PREWARM_USER_ID=<internal-user-id> \
 *   CHROME_TEMPLATE_PROFILE=/data/chrome-template \
 *   node scripts/prewarm.mjs
 */

import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import { config, chromeArgs, chromeLaunchEnv } from "../src/config.mjs";
import { buildAuthorizeUrl } from "../src/worker-token.mjs";
import { chromeIgnoreHttpsErrors } from "../src/box-guards.mjs";
import { installHfCache } from "../src/hf-cache.mjs";
import { installLocalModels } from "../src/local-models.mjs";

const userId = process.env.PREWARM_USER_ID || config.defaultUserId;

async function main() {
	if (!config.appBaseUrl) throw new Error("WORKER_APP_BASE_URL required");
	if (!userId) throw new Error("PREWARM_USER_ID (or WORKER_DEFAULT_USER_ID) required");

	await mkdir(config.templateProfileDir, { recursive: true });
	console.log("[prewarm] using template profile", config.templateProfileDir);

	const context = await chromium.launchPersistentContext(config.templateProfileDir, {
		headless: config.headless,
		args: chromeArgs(),
		env: chromeLaunchEnv(),
		viewport: { width: 1280, height: 720 },
		// Only for a loopback app (src/box-guards.mjs).
		ignoreHTTPSErrors: chromeIgnoreHttpsErrors(config.appBaseUrl),
	});
	await installHfCache(context);
	await installLocalModels(context);
	const page = context.pages()[0] ?? (await context.newPage());
	page.on("console", (m) => {
		if (m.type() === "error") console.warn("[prewarm:page]", m.text());
	});

	const authorizeUrl = buildAuthorizeUrl({ userId });
	await page.goto(authorizeUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await page.waitForFunction(() => window.__workerReady === true, null, { timeout: config.readyTimeoutMs });
	await page.waitForFunction(() => window.__workerBridgeReady === true, null, {
		timeout: config.bridgeTimeoutMs,
	});

	console.log("[prewarm] warming Kokoro TTS…");
	const tts = await page.evaluate(() => window.__worker.tts("Warm up the text to speech engine."));

	console.log("[prewarm] warming Whisper STT…");
	await page.evaluate(
		(a) => window.__worker.stt({ audioBase64: a.audioBase64, mime: a.mime }),
		tts,
	);

	console.log("[prewarm] warming local LLM…");
	await page.evaluate(() => window.__worker.llm("Write one short sentence.", { maxTokens: 32 }));

	// Warm the per-task models (clipping + svgGraphics) via the bridge.
	for (const task of ["clipping", "svgGraphics"]) {
		console.log(`[prewarm] warming ${task} model…`);
		await page
			.evaluate((t) => window.__worker.warm(t), task)
			.catch((e) => console.warn(`[prewarm] ${task} warm skipped:`, String(e)));
	}

	// The talking portrait is where a missing weight is invisible: it answers
	// with a lesser render rather than an error. Warming them here reports `ready` per category, so a deployment
	// that would silently fall back says so at prewarm time instead of in a
	// customer's clip.
	if (process.env.PREWARM_GENERATIVE !== "0") {
		for (const task of ["talkingPortrait"]) {
			console.log(`[prewarm] warming ${task}…`);
			try {
				const out = await page.evaluate((t) => window.__worker.warm(t), task);
				if (out?.ready === false) {
					console.warn(
						`[prewarm] ${task}: models not published here — jobs will take the fallback path${
							out.missing?.length ? ` (missing: ${out.missing.join(", ")})` : ""
						}`,
					);
				} else {
					console.log(`[prewarm] ${task}: ready`);
				}
			} catch (e) {
				console.warn(`[prewarm] ${task} warm skipped:`, String(e));
			}
		}
	}

	// Let any background cache writes flush.
	await page.waitForTimeout(3000);
	await context.close();
	console.log("[prewarm] done — template profile is warm.");
}

main().catch((e) => {
	console.error("[prewarm] failed:", e);
	process.exit(1);
});
