/**
 * Asking before a large model download (lib/browser-ai/download-consent.ts).
 * A model already in this browser loads without a question; one that is not
 * shows its size and loads only after Download; Not now stops the load and
 * the retries of the same request; background work and hidden pages never
 * ask; the manager asks before it switches anything out; the engine's own
 * fallbacks may not start a download nobody agreed to. Every surface that
 * loads the Director's model goes through it.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { areUrlsCached, cachedUrls, ggufFileUrls, isGgufCached, isLlmCached } from "../lib/browser-ai/model-storage";
import {
	_hearOtherTabForTests,
	_resetDownloadConsentForTests,
	_setDownloadConsentDepsForTests,
	answerDownloadAsk,
	checkDownload,
	currentDownloadAsk,
	DECLINE_QUIET_MS,
	DownloadConsentError,
	type DownloadAsk,
	type DownloadTarget,
	downloadAllowed,
	downloadAskFor,
	downloadAskLines,
	downloadConsentDeclined,
	forgetDownloadDeclines,
	guardDownload,
	isDownloadConsentError,
	llmDownloadTarget,
	registerDownloadAsker,
	vlmDownloadTarget,
} from "../lib/browser-ai/download-consent";
import { WHISPER_WASM_VARIANT, WHISPER_WEBGPU_VARIANT } from "../lib/browser-ai/families/speech";
import {
	CHATTERBOX_PURPOSE,
	chatterboxDownloadTarget,
	CLIP_PURPOSE,
	clipDownloadTarget,
	KOKORO_PURPOSE,
	kokoroDownloadTarget,
	SPEAKERS_PURPOSE,
	SPEAKERS_WASM_BYTES,
	speakersDownloadTarget,
	TALKING_PORTRAIT_PURPOSE,
	talkingPortraitDownloadTarget,
	TEXT_EMBED_PURPOSE,
	textEmbedDownloadTarget,
	translateDownloadTarget,
	translatePurpose,
	VISION_INDEX_PURPOSE,
	visionIndexDownloadTarget,
	WHISPER_PURPOSE,
	whisperDownloadTarget,
} from "../lib/browser-ai/model-downloads";
import { SharedModelError } from "../lib/browser-ai/shared-models/protocol";
import { formatBytes } from "../lib/browser-ai/types";
import {
	isSpeechModelLoadError,
	SpeechModelLoadError,
	speechLoadReason,
	speechModelFailure,
	toSpeechModelLoadError,
} from "../lib/speech/model-errors";
import { localFailureGoesToCloud } from "../lib/transcript/stt-model";
import { _resetManagerForTests, _setBudgetForTests, acquire, getEntry, registerFamily, setEnforceMode } from "../lib/browser-ai/model-manager";
import { GB } from "../lib/browser-ai/types";
import { getModelById } from "../lib/llm/backends/model-catalog";
import type { LLMBackend } from "../lib/llm/backends/types";
import { BrowserLLMEngine } from "../lib/llm/engine";
import { readSource } from "./helpers/read-source";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");

let clock = 1_000_000;
const confirms: string[] = [];
let confirmAnswer = false;
let page = { hidden: false, box: false, remote: false };

beforeEach(() => {
	_resetDownloadConsentForTests();
	clock = 1_000_000;
	confirms.length = 0;
	confirmAnswer = false;
	page = { hidden: false, box: false, remote: false };
	_setDownloadConsentDepsForTests({
		now: () => clock,
		noPage: () => false,
		boxPage: () => page.box,
		hiddenPage: () => page.hidden,
		remotePage: () => page.remote,
		hasRoomFor: async () => true,
		confirm: (text) => {
			confirms.push(text);
			return confirmAnswer;
		},
	});
});

afterEach(() => {
	_resetDownloadConsentForTests();
	BrowserLLMEngine.setDownloadGuard(null);
	BrowserLLMEngine._setBackendFactoryForTests(null);
	BrowserLLMEngine._resetForTests();
});

function model(present: boolean | null, key = "wllama:qwen3.5-4b"): DownloadTarget & { looks: number } {
	const t = {
		key,
		label: "Qwen 3.5 4B",
		downloadBytes: 2.7 * GB,
		memoryBytes: 3.7 * GB,
		looks: 0,
		present: async () => {
			t.looks++;
			return present;
		},
	};
	return t;
}

async function nextAsk(): Promise<DownloadAsk> {
	for (let i = 0; i < 100; i++) {
		const ask = currentDownloadAsk();
		if (ask) return ask;
		await new Promise((r) => setTimeout(r, 0));
	}
	throw new Error("no question was asked");
}

async function settled(p: Promise<unknown>): Promise<unknown> {
	try {
		await p;
		return "resolved";
	} catch (err) {
		return err;
	}
}

test("a model already in this browser loads without a question", async () => {
	registerDownloadAsker();
	const m = model(true);
	await checkDownload(m, { mode: "ask" });
	assert.equal(currentDownloadAsk(), null);
	assert.equal(await downloadAllowed(m), true);
	// The answer is trusted for a while: no second look at the cache.
	assert.equal(m.looks, 1);
});

test("a model that is not here asks with its size, and Download lets it load from then on", async () => {
	const asker = registerDownloadAsker();
	const m = model(false);
	const asked: string[] = [];
	const load = checkDownload(m, { mode: "ask", purpose: "The AI Director uses it to answer you in this browser.", onAsk: () => asked.push("asked") });
	const ask = await nextAsk();
	assert.equal(downloadAskFor(asker.id), ask, "the mounted dialog draws it");
	assert.equal(ask.label, "Qwen 3.5 4B");
	assert.equal(ask.downloadBytes, 2.7 * GB);
	assert.equal(ask.purpose, "The AI Director uses it to answer you in this browser.");
	assert.deepEqual(asked, ["asked"]);
	assert.equal(await downloadAllowed(m), false, "nothing may load while the question is up");
	answerDownloadAsk(ask.id, true);
	await load;
	assert.equal(currentDownloadAsk(), null);
	assert.equal(await downloadAllowed(m), true);
	await checkDownload(m, { mode: "ask" });
	assert.equal(currentDownloadAsk(), null, "a yes is not asked again");
});

test("Not now stops the load with a clear error; its retries do not ask again; a new click does", async () => {
	registerDownloadAsker();
	const m = model(false);
	const first = settled(checkDownload(m, { mode: "ask" }));
	answerDownloadAsk((await nextAsk()).id, false);
	const err = await first;
	assert.ok(isDownloadConsentError(err));
	assert.equal((err as { declined?: boolean }).declined, true);
	assert.match((err as Error).message, /^Qwen 3\.5 4B was not downloaded \(about 2\.7 GB\), so it did not load\.$/);
	assert.equal(await downloadAllowed(m), false);

	// The same request trying again at once (a retry loop) gets the same no.
	const retry = await settled(checkDownload(m, { mode: "ask" }));
	assert.ok(isDownloadConsentError(retry));
	assert.equal(currentDownloadAsk(), null);

	// Later on, it is a new question.
	clock += DECLINE_QUIET_MS + 1;
	const later = settled(checkDownload(m, { mode: "ask" }));
	answerDownloadAsk((await nextAsk()).id, false);
	assert.ok(isDownloadConsentError(await later));

	// A click or a new Director message asks again straight away.
	forgetDownloadDeclines();
	const clicked = checkDownload(m, { mode: "ask" });
	answerDownloadAsk((await nextAsk()).id, true);
	await clicked;
});

test("background work and hidden pages never ask; a box and the AI window's own load never wait", async () => {
	registerDownloadAsker();
	const m = model(false);
	const idle = await settled(checkDownload(m, { mode: "never" }));
	assert.ok(isDownloadConsentError(idle));
	assert.equal((idle as { declined?: boolean }).declined, false);
	assert.match((idle as Error).message, /is not downloaded in this browser yet \(about 2\.7 GB\)/);
	assert.equal(currentDownloadAsk(), null);

	page.hidden = true;
	assert.ok(isDownloadConsentError(await settled(checkDownload(m, { mode: "ask" }))));
	assert.equal(currentDownloadAsk(), null, "a hidden editor session shows nobody a question");
	page.hidden = false;

	page.box = true;
	await checkDownload(m, { mode: "never" });
	assert.equal(await downloadAllowed(m), true, "a box downloads what its work needs");
	page.box = false;

	await checkDownload(m, { mode: "granted" });
	assert.equal(await downloadAllowed(m), true);
	assert.equal(currentDownloadAsk(), null);
});

test("two loads of one model share a question, and a stopped load takes its question away", async () => {
	registerDownloadAsker();
	const m = model(false);
	const a = checkDownload(m, { mode: "ask" });
	const b = checkDownload(m, { mode: "ask" });
	const ask = await nextAsk();
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(currentDownloadAsk(), ask, "one question for both");
	answerDownloadAsk(ask.id, true);
	await Promise.all([a, b]);

	const other = model(false, "wllama:qwen3.5-2b");
	const stop = new AbortController();
	const waiting = settled(checkDownload(other, { mode: "ask", signal: stop.signal }));
	await nextAsk();
	stop.abort();
	assert.equal(((await waiting) as Error).message, "Stopped");
	assert.equal(currentDownloadAsk(), null);
	assert.equal(await downloadAllowed(other), false, "a stop is not a yes");
});

test("with no dialog on the page the browser's confirm box asks; closing the last dialog answers no", async () => {
	const m = model(false);
	const refused = await settled(checkDownload(m, { mode: "ask", purpose: "It writes text for your videos in this browser." }));
	assert.ok(isDownloadConsentError(refused));
	assert.equal(confirms.length, 1);
	assert.match(confirms[0], /^Download Qwen 3\.5 4B\?\n\nIt writes text/);
	assert.match(confirms[0], /about 2\.7 GB to download/);

	forgetDownloadDeclines();
	confirmAnswer = true;
	await checkDownload(m, { mode: "ask" });
	assert.equal(await downloadAllowed(m), true);

	const second = model(false, "wllama:other");
	const asker = registerDownloadAsker();
	const pending = settled(checkDownload(second, { mode: "ask" }));
	await nextAsk();
	asker.unregister();
	assert.ok(isDownloadConsentError(await pending));
	assert.equal(currentDownloadAsk(), null);
});

test("a page run for someone elsewhere never answers itself: no confirm box, and a dialog going away leaves the question up", async () => {
	page.remote = true;
	// No dialog mounted: the question still waits, for the job's answer.
	const first = settled(checkDownload(model(false), { mode: "ask" }));
	const ask = await nextAsk();
	assert.deepEqual(confirms, [], "no confirm box, which a driven browser answers no at once");
	answerDownloadAsk(ask.id, true);
	assert.equal(await first, "resolved");

	// A dialog that mounts and goes away (a remount) does not answer it no.
	const asker = registerDownloadAsker();
	const second = settled(checkDownload(model(false, "whisper:base"), { mode: "ask" }));
	const ask2 = await nextAsk();
	asker.unregister();
	assert.equal(currentDownloadAsk(), ask2, "still up");
	answerDownloadAsk(ask2.id, true);
	assert.equal(await second, "resolved");
});

test("only the first mounted dialog draws the question", async () => {
	const first = registerDownloadAsker();
	const second = registerDownloadAsker();
	const pending = checkDownload(model(false), { mode: "ask" });
	const ask = await nextAsk();
	assert.equal(downloadAskFor(first.id), ask);
	assert.equal(downloadAskFor(second.id), null);
	first.unregister();
	assert.equal(downloadAskFor(second.id), ask, "the other one takes over");
	answerDownloadAsk(ask.id, true);
	await pending;
});

test("the question names the model, says what it is for, its download size and its memory", () => {
	const qwen = llmDownloadTarget({ modelId: "qwen3.5-4b" });
	assert.ok(qwen);
	assert.equal(qwen.key, "wllama:qwen3.5-4b");
	assert.equal(qwen.label, "Qwen 3.5 4B");
	const { title, lines, warning } = downloadAskLines({ ...qwen, purpose: "The AI Director uses it to answer you in this browser.", lowSpace: true });
	assert.equal(title, "Download Qwen 3.5 4B?");
	assert.deepEqual(lines, [
		"The AI Director uses it to answer you in this browser.",
		"It is about 2.7 GB to download. It downloads once and stays in this browser for next time.",
		"While it runs it uses about 3.7 GB of memory.",
	]);
	assert.match(warning ?? "", /may not have room/);
	for (const line of [title, ...lines, warning ?? ""]) assert.doesNotMatch(line, /[—–]/, "no dashes in the words");

	assert.equal(llmDownloadTarget({ modelId: "qwen3.5-4b", backendId: "remote" }), null, "a model on the GPU box downloads nothing");
	const pasted = llmDownloadTarget({ modelId: "https://example.com/models/My-Model-Q4.gguf" });
	assert.equal(pasted?.label, "My-Model-Q4.gguf");
	assert.equal(pasted?.downloadBytes, null, "a pasted file's size is not known");
	const vlm = vlmDownloadTarget("qwen3-vl-2b");
	assert.ok(vlm);
	assert.equal(vlm.label, "Qwen3-VL 2B");
	assert.match(downloadAskLines({ ...vlm, purpose: null, lowSpace: false }).lines[0], /about 1\.5 GB to download/);
});

test("the manager asks before a load, never for a model already loaded, and a no switches nothing out", async () => {
	_resetManagerForTests();
	_setBudgetForTests({ ramBytes: 8 * GB, vramBytes: 8 * GB, sharedPool: true, policy: "balanced", ramSource: "estimate", vramSource: "class" });
	setEnforceMode("enforce");
	const log: string[] = [];
	let loaded: string | null = null;
	registerFamily({
		family: "llm",
		singleVariant: true,
		estimate: () => ({ ramBytes: 2 * GB, vramBytes: 0 }),
		load: async (variant) => {
			log.push(`load ${variant}`);
			loaded = variant;
		},
		unload: async () => {
			log.push("unload");
			loaded = null;
		},
		isLoaded: () => loaded !== null,
	});
	const ask = (answer: "yes" | "no") => async () => {
		log.push(`ask ${answer}`);
		if (answer === "no") throw new Error("not downloaded");
	};

	(await acquire("llm", { variant: "wllama:a", reason: "test", beforeLoad: ask("yes") })).release();
	assert.deepEqual(log, ["ask yes", "load wllama:a"]);
	(await acquire("llm", { variant: "wllama:a", reason: "test", beforeLoad: ask("yes") })).release();
	assert.deepEqual(log, ["ask yes", "load wllama:a"], "a loaded model is not asked about");

	await assert.rejects(acquire("llm", { variant: "wllama:b", reason: "test", beforeLoad: ask("no") }), /not downloaded/);
	assert.deepEqual(log, ["ask yes", "load wllama:a", "ask no"], "nothing unloaded, nothing loaded");
	assert.equal(getEntry("llm")?.state, "ready");
	assert.equal(getEntry("llm")?.variant, "wllama:a");
	_resetManagerForTests();
});

function fakeEngineBackends(created: string[]) {
	BrowserLLMEngine._setBackendFactoryForTests((backendId) => {
		created.push(backendId);
		return {
			name: backendId,
			notice: null,
			async isWebGPUAvailable() {
				return false;
			},
			async initialize() {
				if (backendId === "webllm") throw new Error("WebGPU is not available here");
			},
			async complete() {
				return "ok";
			},
			async dispose() {},
		} as LLMBackend;
	});
}

test("the engine's fallback model loads only when it is here or agreed to", async () => {
	// A WebGPU model on a computer without WebGPU: the engine used to swap in a
	// similar GGUF model, which was another download nobody was asked about.
	const created: string[] = [];
	fakeEngineBackends(created);
	const guarded: string[] = [];
	BrowserLLMEngine.setDownloadGuard(async (backendId, modelId) => {
		guarded.push(`${backendId}:${modelId}`);
		return false;
	});
	BrowserLLMEngine._resetForTests();
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel("webllm", "Llama-3.2-1B-Instruct-q4f16_1-MLC");
	await assert.rejects(engine.initialize(), /WebGPU is not available here/);
	assert.deepEqual(created, ["webllm"], "no fallback model was started");
	assert.ok(guarded.length >= 1 && guarded.every((g) => g.startsWith("wllama:")));
	assert.equal(engine.status, "error");

	created.length = 0;
	BrowserLLMEngine.setDownloadGuard(async () => true);
	BrowserLLMEngine._resetForTests();
	const again = BrowserLLMEngine.getInstance();
	again.setBackendAndModel("webllm", "Llama-3.2-1B-Instruct-q4f16_1-MLC");
	await again.initialize();
	assert.deepEqual(created, ["wllama"], "agreed or here: the fallback runs as before");
	assert.equal(again.status, "ready");
});

test("every way the Director's model loads goes through the question", () => {
	const session = read("lib/browser-ai/llm-session.ts");
	assert.match(session, /opts\.download \?\? \(opts\.priority === "idle" \? "never" : "ask"\)/, "idle work never asks");
	assert.match(session, /beforeLoad: target\s*\?\s*\(\) =>\s*checkDownload\(target,/, "every candidate asks before its load");
	assert.match(session, /if \(isDownloadConsentError\(err\)\) throw err;[\s\S]{0,200}firstError \?\?= err;/, "a no does not fall through to another model");
	assert.match(session, /download: opts\.download \?\? "never",\s*priority: "background",/, "holdLlm warms only what is here");
	assert.match(session, /BrowserLLMEngine\.setDownloadGuard\(/, "the engine's fallbacks are guarded");

	assert.match(read("lib/browser-ai/families/llm.ts"), /if \(target\) await guardDownload\(target, signal\);\s*engine\.setBackendAndModel/);
	assert.match(read("lib/browser-ai/model-manager.ts"), /await opts\.beforeLoad\(\);[\s\S]{0,200}\/\/ Fast path: already resident/);

	const preload = read("lib/browser-ai/preload.ts");
	assert.equal(preload.match(/download: "never"/g)?.length, 2, "the boot re-warm and the idle preload load only what is here");
	assert.match(read("lib/browser-ai/ai-window-host.ts"), /download: "granted"/);

	const director = read("lib/ai-director/director-complete.ts");
	assert.match(director, /download: opts\.download \?\? "never"/, "showing the menu warms only a downloaded model");
	assert.match(director, /noFallback: true,\s*\/\/ A model that is not downloaded yet shows its size and waits for a yes\.\s*download: "ask",/, "a message asks");
	// ...about a download, and about the master password of a key kept on this device.
	assert.match(director, /if \(turn\) \{\s*forgetDownloadDeclines\(\);\s*forgetUnlockDeclines\(\);\s*\}/, "each new message may ask again");

	const menu = read("packages/actioneditor-editor/editor/ai-director/DirectorModelMenu.tsx");
	assert.match(menu, /ensureDirectorLocalModel\(choice, \(\) => \{\}\)\.catch/, "mount: never downloads");
	assert.match(menu, /ensureDirectorLocalModel\(modelId, \(\) => \{\}, \{ download: "ask" \}\)/, "a pick: asks");

	assert.match(read("packages/actioneditor-editor/tour/TourHub.tsx"), /hold = holdLlm\(\{ task: "director"/, "opening the chat holds through holdLlm");
	assert.match(read("packages/actioneditor-editor/components/browser-ai/BrowserAiBoot.tsx"), /return host \? null : \(\s*<>\s*<ModelDownloadConsent \/>/);

	const picker = read("packages/actioneditor-editor/components/browser-ai/BrowserAiModelPicker.tsx");
	assert.match(picker, /const load = async \(\) => \{\s*\/\/[^\n]*\n\s*forgetDownloadDeclines\(\);\s*if \(onLoad\)/, "a Load click asks again, a panel's own load too");
	assert.equal(picker.match(/setLoadNote\(loadNoteFor\(err, selected\)\);/g)?.length, 2, "a no or a failure is said under the button, a panel's own load too");
	assert.match(picker, /tr\("waitingForAnswer"\)/);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /"waitingForAnswer": "Waiting for your answer…"/);

	// Clip ideas loads the model itself: a click asks, the resume after a reload
	// loads only a downloaded copy, and a no is not a failure (no cloud offer, no crash mark).
	const clipIdeas = read("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx");
	assert.match(clipIdeas, /async \(download: "ask" \| "never" = "ask"\)/);
	assert.match(clipIdeas, /reason: "clip ideas load",\s*force: true,\s*download,/);
	assert.match(clipIdeas, /handleInitLLM\("never"\)\.catch\(/);
	assert.match(clipIdeas, /if \(isDownloadConsentError\(err\)\) \{\s*clearLoadBreadcrumb\(\);\s*throw err;\s*\}\s*console\.error\("LLM init failed:", err\);\s*[^\n]*\n[^\n]*\n\s*setModelLoadFailed\(true\);/);
	assert.match(clipIdeas, /loadModel: \(\) => handleInitLLM\(\),/, "the pipeline drawer's picker hears the no too");

	const understand = read("packages/actioneditor-editor/services/browser-understand.ts");
	assert.match(understand, /beforeLoad: target\s*\?\s*\(\) =>\s*consent\.checkDownload\(target,/, "the picture model asks too");
	assert.match(understand, /if \(consent\.isDownloadConsentError\(err\)\) throw err;\s*if \(!isWorkerPage\(\)\) void promptCloudForDevice/);
});

// ─── Two tabs, and the words of a no ────────────────────────────────────────

test("a load this tab runs for another tab waits for this tab's open question, and goes by its answer", async () => {
	registerDownloadAsker();
	const m = model(false);
	const asking = checkDownload(m, { mode: "ask" });
	const ask = await nextAsk();
	// What the holder's family load does for another tab's lease while the question is up.
	let guarded: unknown = "pending";
	const guard = guardDownload(m).then(
		() => {
			guarded = "loads";
		},
		(err) => {
			guarded = err;
		},
	);
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(guarded, "pending", "it waits for the answer instead of saying not downloaded");
	assert.equal(await downloadAllowed(m), false, "without waiting, nothing may load yet");
	answerDownloadAsk(ask.id, true);
	await asking;
	await guard;
	assert.equal(guarded, "loads");

	const other = model(false, "wllama:other");
	const no = settled(checkDownload(other, { mode: "ask" }));
	const otherAsk = await nextAsk();
	const refused = settled(guardDownload(other));
	answerDownloadAsk(otherAsk.id, false);
	assert.ok(isDownloadConsentError(await no));
	const err = await refused;
	assert.ok(isDownloadConsentError(err));
	assert.equal(downloadConsentDeclined(err), false, "the other tab hears not downloaded, and asks its own person");
	assert.equal(await downloadAllowed(model(true, "wllama:here"), { waitForAnswer: true }), true, "nothing deciding: at once");
});

test("a yes in one tab holds in the others and answers their question about the same model", async () => {
	const posts: unknown[] = [];
	_setDownloadConsentDepsForTests({
		now: () => clock,
		noPage: () => false,
		boxPage: () => false,
		hiddenPage: () => false,
		hasRoomFor: async () => true,
		confirm: () => false,
		openChannel: () => ({ post: (news) => posts.push(news), close: () => {} }),
	});
	registerDownloadAsker();
	const m = model(false);
	const asking = checkDownload(m, { mode: "ask" });
	await nextAsk();
	_hearOtherTabForTests({ type: "agreed", key: m.key });
	await asking;
	assert.equal(currentDownloadAsk(), null, "the question went with the other tab's yes");
	assert.equal(await downloadAllowed(m), true);
	assert.deepEqual(posts, [], "a yes heard from another tab is not sent back");

	const mine = model(false, "wllama:mine");
	const yes = checkDownload(mine, { mode: "ask" });
	answerDownloadAsk((await nextAsk()).id, true);
	await yes;
	assert.deepEqual(posts, [{ type: "agreed", key: "wllama:mine" }], "this tab's yes is told to the others");
});

test("a no to a download is known by its words after it crossed from another tab", () => {
	const qwen = { label: "Qwen 3.5 4B", downloadBytes: 2.7 * GB };
	const declined = new SharedModelError("failed", new DownloadConsentError(qwen, true).message);
	const notHere = new SharedModelError("failed", new DownloadConsentError(qwen, false).message);
	assert.equal(isDownloadConsentError(declined), true);
	assert.equal(downloadConsentDeclined(declined), true);
	assert.equal(downloadConsentDeclined(notHere), false);
	assert.equal(downloadConsentDeclined(new Error("Model failed to load")), null);
	assert.equal(downloadConsentDeclined(new DownloadConsentError(qwen, false)), false);
});

// ─── The other models of 50 MB or more ──────────────────────────────────────

test("Whisper, Kokoro, the translation pairs and the search models ask with their real size and purpose", () => {
	const gpu = whisperDownloadTarget(WHISPER_WEBGPU_VARIANT);
	const cpu = whisperDownloadTarget(WHISPER_WASM_VARIANT);
	assert.notEqual(gpu.key, cpu.key, "two builds, two downloads");
	assert.equal(formatBytes(gpu.downloadBytes ?? 0), "562 MB");
	assert.equal(formatBytes(cpu.downloadBytes ?? 0), "240 MB");
	assert.equal(formatBytes(kokoroDownloadTarget().downloadBytes ?? 0), "89 MB");
	assert.equal(formatBytes(translateDownloadTarget("opus-mt-en-es").downloadBytes ?? 0), "114 MB");
	assert.equal(formatBytes(translateDownloadTarget("m2m100_418M").downloadBytes ?? 0), "610 MB");
	assert.equal(translateDownloadTarget("opus-mt-en-ROMANCE").label, "English to Portuguese translation model");
	assert.equal(translateDownloadTarget("m2m100_418M").label, "M2M100 translation model");
	assert.equal(formatBytes(clipDownloadTarget().downloadBytes ?? 0), "149 MB");
	assert.equal(formatBytes(visionIndexDownloadTarget().downloadBytes ?? 0), "305 MB");
	assert.equal(formatBytes(textEmbedDownloadTarget().downloadBytes ?? 0), "313 MB");
	assert.equal(chatterboxDownloadTarget("q4").downloadBytes, 1_548_314_008, "the hub's file list, q4 language model");
	assert.equal(chatterboxDownloadTarget("q4f16").downloadBytes, 1_499_431_645, "the hub's file list, q4f16 language model");
	assert.equal(formatBytes(chatterboxDownloadTarget("q4").downloadBytes ?? 0), "1.4 GB");
	assert.notEqual(chatterboxDownloadTarget("q4").key, chatterboxDownloadTarget("q4f16").key);
	assert.equal(chatterboxDownloadTarget("q4").label, "Voice clone model");
	const { title, lines } = downloadAskLines({ ...gpu, purpose: WHISPER_PURPOSE, lowSpace: false });
	assert.equal(title, "Download Whisper speech model?");
	assert.deepEqual(lines, [WHISPER_PURPOSE, "It is about 562 MB to download. It downloads once and stays in this browser for next time."]);
	assert.equal(translatePurpose("en", "es"), "It translates English to Spanish in this browser.");
	for (const words of [WHISPER_PURPOSE, KOKORO_PURPOSE, CHATTERBOX_PURPOSE, CLIP_PURPOSE, VISION_INDEX_PURPOSE, TEXT_EMBED_PURPOSE, translatePurpose("en", "es")]) {
		assert.doesNotMatch(words, /[—–]/, "no dashes in the words");
	}
	assert.equal(new DownloadConsentError(cpu, true).message, "Whisper speech model was not downloaded (about 240 MB), so it did not load.");
});

test("a speech or search model is here when every big file is in the browser's cache", async () => {
	const g = globalThis as unknown as { caches?: unknown };
	const had = "caches" in g;
	const prev = g.caches;
	const stored = new Map<string, Set<string>>();
	g.caches = {
		has: async (name: string) => stored.has(name),
		open: async (name: string) => {
			const set = stored.get(name) ?? new Set<string>();
			stored.set(name, set);
			return { match: async (url: string) => (set.has(url) ? {} : undefined) };
		},
	};
	const hub = "https://huggingface.co/onnx-community/whisper-small_timestamped/resolve/main/onnx";
	try {
		const cpu = whisperDownloadTarget(WHISPER_WASM_VARIANT);
		assert.equal(await cpu.present(), false, "nothing cached yet");
		stored.set("transformers-cache", new Set([`${hub}/encoder_model_quantized.onnx`]));
		assert.equal(await cpu.present(), false, "the decoder is missing");
		stored.get("transformers-cache")?.add(`${hub}/decoder_model_merged_quantized.onnx`);
		assert.equal(await cpu.present(), true);
		assert.equal(await whisperDownloadTarget(WHISPER_WEBGPU_VARIANT).present(), false, "the graphics card build is other files");
		assert.equal(await translateDownloadTarget("opus-mt-en-fr").present(), false);
	} finally {
		if (had) g.caches = prev;
		else Reflect.deleteProperty(g, "caches");
	}
	assert.equal(await areUrlsCached("transformers-cache", ["x"]), null, "no Cache Storage: this browser cannot tell");
});

test("a GGUF model is here only when every shard and its projector finished downloading", async () => {
	assert.deepEqual(ggufFileUrls("https://h/m/Big-Q4-00001-of-00003.gguf"), [
		"https://h/m/Big-Q4-00001-of-00003.gguf",
		"https://h/m/Big-Q4-00002-of-00003.gguf",
		"https://h/m/Big-Q4-00003-of-00003.gguf",
	]);
	assert.deepEqual(ggufFileUrls("https://h/m/One.gguf?download=true"), ["https://h/m/One.gguf?download=true"]);

	// wllama's OPFS layout: cache/<sha1(url)>_<file> and its __metadata__ twin.
	const files = new Map<string, { size: number; text: string }>();
	const put = (url: string, size: number, metaSize: number | null, text = "GGUF and the model") => {
		const name = `${createHash("sha1").update(url).digest("hex")}_${url.split("/").pop()}`;
		files.set(name, { size, text });
		if (metaSize === null) files.delete(`__metadata__${name}`);
		else files.set(`__metadata__${name}`, { size: 64, text: JSON.stringify({ originalURL: url, originalSize: metaSize }) });
	};
	const dir = {
		getFileHandle: async (name: string) => {
			const f = files.get(name);
			if (!f) throw new Error("NotFoundError");
			return { getFile: async () => ({ size: f.size, text: async () => f.text, slice: (from: number, to: number) => new Blob([f.text]).slice(from, to) }) };
		},
	};
	const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	Object.defineProperty(globalThis, "navigator", {
		value: { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } },
		configurable: true,
		writable: true,
	});
	try {
		const first = "https://h/m/Big-Q4-00001-of-00002.gguf";
		const second = "https://h/m/Big-Q4-00002-of-00002.gguf";
		put(first, 100, 100);
		assert.equal(await isGgufCached(first), false, "the second shard is missing");
		put(second, 40, 100);
		assert.equal(await isGgufCached(first), false, "the second shard stopped partway");
		put(second, 100, 100);
		assert.equal(await isGgufCached(first), true);
		put("https://h/m/Solo.gguf", 50, null);
		assert.equal(await isGgufCached("https://h/m/Solo.gguf"), false, "no twin yet: still downloading");
		put("https://h/m/Solo.gguf", 50, 50, "<!doctype html>");
		assert.equal(await isGgufCached("https://h/m/Solo.gguf"), false, "an error page that was kept as the model");
		// JSON has no NaN: the twin says null, and the engine downloads such a file again.
		put("https://h/m/Solo.gguf", 50, Number.NaN);
		assert.equal(await isGgufCached("https://h/m/Solo.gguf"), false, "a download whose size nobody noted");

		// A catalog vision model downloads its projector with it.
		const entry = getModelById("qwen3-vl-2b");
		assert.ok(entry?.ggufUrl && entry.mmprojUrl);
		for (const url of ggufFileUrls(entry.ggufUrl)) put(url, 10, 10);
		assert.equal(await isLlmCached({ modelId: entry.id, backendId: "wllama" }), false, "the projector is not here");
		put(entry.mmprojUrl, 10, 10);
		assert.equal(await isLlmCached({ modelId: entry.id, backendId: "wllama" }), true);
	} finally {
		if (before) Object.defineProperty(globalThis, "navigator", before);
		else Reflect.deleteProperty(globalThis, "navigator");
	}
});

// ─── The speech model's own failures ────────────────────────────────────────

test("the speech model's load failures say why in plain words, apart from a no to its download", () => {
	assert.equal(speechLoadReason(new TypeError("Failed to fetch"), true), "offline");
	assert.equal(speechLoadReason(new Error("anything at all"), false), "offline", "the browser says it is offline");
	assert.equal(speechLoadReason(new DOMException("The quota has been exceeded.", "QuotaExceededError"), true), "no-space");
	assert.equal(speechLoadReason(new Error("Stopped"), true), "cancelled");
	assert.equal(speechLoadReason(new Error("no adapter"), true), "failed");

	const whisper = whisperDownloadTarget(WHISPER_WEBGPU_VARIANT);
	const no = new DownloadConsentError(whisper, true);
	assert.equal(speechLoadReason(no), "declined");
	assert.equal(toSpeechModelLoadError(no), no, "a no passes through as it is");

	const offline = toSpeechModelLoadError(new TypeError("Failed to fetch"), true);
	assert.ok(offline instanceof SpeechModelLoadError);
	assert.match(offline.message, /speech model failed to load/i, "the fleet's capability check still reads it");
	assert.equal(offline.message, "The speech model failed to load. It could not be downloaded. Check the internet connection, then try again.");
	assert.equal(
		toSpeechModelLoadError(new DOMException("The quota has been exceeded.", "QuotaExceededError"), true).message,
		"The speech model failed to load. This browser has no room left to save it. Free some disk space, then try again.",
	);
	assert.equal(
		toSpeechModelLoadError(new Error("Timestamped speech model failed to load: no adapter"), true).message,
		"The speech model failed to load: no adapter. Reload the page, then try again.",
	);

	// Across tabs only the words come back: still a load failure, with its reason.
	const crossed = new SharedModelError("failed", offline.message);
	assert.equal(isSpeechModelLoadError(crossed), true);
	assert.equal(speechModelFailure(crossed, { online: true })?.reason, "offline");
	assert.deepEqual(speechModelFailure(new SharedModelError("failed", no.message), { online: true }), {
		reason: "declined",
		message: "The speech model was not downloaded (about 562 MB), so nothing was transcribed. Try again and choose Download to run it in this browser.",
	});
	assert.equal(
		speechModelFailure(new DownloadConsentError(whisper, false), { online: true })?.message,
		"The speech model is not downloaded in this browser yet (about 562 MB). Make captions once in the open editor to download it, then try again.",
	);
	assert.equal(speechModelFailure(new Error("EncodingError: Unable to decode audio data"), { online: true }), null, "bad audio is not the model");
	assert.equal(
		speechModelFailure(new Error("STT engine not loaded. Ensure Whisper scripts are loaded."), { online: true })?.message,
		"The speech model failed to load. Reload the page, then try again.",
	);
	assert.equal(
		speechModelFailure(new SharedModelError("failed", "The speech model failed to load. This browser has no room left to save it. Free some disk space, then try again."), { online: true })?.reason,
		"no-space",
	);
	for (const err of [offline, no, crossed]) assert.doesNotMatch(speechModelFailure(err, { online: true })?.message ?? "", /[—–]/);

	// A no to the translation model a caption run loads after Whisper is that
	// model's no, said in its own words, not "the speech model was not downloaded".
	const translationNo = new DownloadConsentError(translateDownloadTarget("opus-mt-en-es"), true);
	assert.equal(isSpeechModelLoadError(translationNo), false);
	assert.equal(speechModelFailure(translationNo, { online: true }), null);
	assert.equal(speechModelFailure(new SharedModelError("failed", translationNo.message), { online: true }), null, "nor once it crossed tabs");
	assert.equal(toSpeechModelLoadError(translationNo), translationNo);
	assert.match(translationNo.message, /^English to Spanish translation model was not downloaded \(about 114 MB\), so it did not load\.$/);

	assert.equal(localFailureGoesToCloud(no.message), false, "a person's no is not sent to the cloud");
	assert.equal(localFailureGoesToCloud(new DownloadConsentError(whisper, false).message), true, "background work with no model here may still finish in the cloud");
});

test("every way Whisper, Kokoro and the other big models load asks first, or uses only what is here", () => {
	const bridge = read("lib/editor/service-bridge.ts");
	assert.match(bridge, /transcribeBlobWithDesktop\(audioBlob[^;]*\);[\s\S]{0,900}await checkSpeechDownload\("stt", \{/, "generateSTT asks after the desktop app's own program, never before it");
	assert.match(bridge, /await checkSpeechDownload\("tts", \{ mode: options\?\.download, signal: options\?\.signal \}\);/);
	const transcribe = read("lib/transcript/browser.ts");
	assert.match(transcribe, /await checkSpeechDownload\("stt", \{ mode: opts\.download, signal: opts\.signal \}\);/);
	assert.match(transcribe, /await ensureSttLoaded\(onProgress, \{ download, signal \}\);/);
	assert.match(transcribe, /signal: opts\.signal,\s*download: opts\.download,/, "every part of a multi-part source");
	assert.match(transcribe, /return await transcribeLargeFile\(media\.staged\.file, \{ signal, onProgress, download, betweenChunks \}\);/);
	assert.match(transcribe, /mediaType: partType,\s*signal,\s*download,/, "every part of a large file");
	const speech = read("lib/browser-ai/families/speech.ts");
	assert.equal(speech.match(/await guardSpeechDownload\("(?:tts|stt)", variant, signal\);/g)?.length, 2, "Kokoro's and Whisper's own loads never fetch what nobody agreed to");
	for (const f of ["translate", "clip", "text-embed", "vision-index"]) {
		assert.match(read(`lib/browser-ai/families/${f}.ts`), /await guardDownload\(\w+DownloadTarget\(\w*\), signal\);/, f);
	}
	assert.match(read("packages/actioneditor-editor/services/browser-translate/client.ts"), /await checkDownload\(target, \{[\s\S]{0,400}\}\);\s*const \{ runShared \}/, "a translation asks in the tab that asked");
	// CLIP, the index models and the meaning model ask where the work started,
	// before it goes to the tab holding the model; the holder's half only checks.
	const clipClient = read("packages/actioneditor-editor/services/browser-clip/client.ts");
	assert.match(clipClient, /checkDownload\(clipDownloadTarget\(\), \{ mode: "ask"/);
	assert.equal(clipClient.match(/await askClipDownload\(opts\.signal\);\s*(?:const payload[^\n]*\n\s*)?const \{ runShared \}/g)?.length, 2, "embedText and embedImages ask before runShared");
	assert.doesNotMatch(clipClient.slice(clipClient.indexOf("async function withLocalClip"), clipClient.indexOf("export async function embedText")), /askClipDownload/, "the holder's half asks nobody");
	// Sentence windows ask before the lease, so a no is not called a device that cannot hold CLIP.
	assert.match(read("packages/actioneditor-editor/services/browser-segments.ts"), /await askClipDownload\(\);\s*try \{\s*return await acquire\("clip"/);
	const localVision = read("packages/actioneditor-editor/services/local-vision.ts");
	assert.match(localVision, /await askClipDownload\(opts\.signal\);\s*\} catch \(err\) \{\s*console\.warn\("\[local-vision\] looks-like pass skipped:", err\);\s*return null;/, "a no skips the index's look pass only");
	assert.match(localVision, /await askClipDownload\(\);\s*const \{ acquire \} = await import\("@\/lib\/browser-ai\/model-manager"\);\s*const lease = await acquire\("clip", \{ reason: "local vision search", priority: "interactive" \}\);/, "a search asks, and after a no goes on with words and labels");
	const visionClient = read("packages/actioneditor-editor/services/browser-vision-index/client.ts");
	assert.match(visionClient, /checkDownload\(visionIndexDownloadTarget\(\), \{ mode: "ask"/);
	assert.match(visionClient, /export async function indexStill\([^)]*\): Promise<StillResult> \{[\s\S]{0,200}await askBeforeVisionDownload\(\);\s*return runShared/);
	assert.doesNotMatch(visionClient.slice(visionClient.indexOf("async function withVisionLeases"), visionClient.indexOf("async function indexStillHere")), /askBeforeVisionDownload/);
	const embedClient = read("packages/actioneditor-editor/services/browser-text-embed/client.ts");
	assert.match(embedClient, /checkDownload\(textEmbedDownloadTarget\(\), \{ mode: "ask", purpose: TEXT_EMBED_PURPOSE, signal: opts\.signal \}\);\s*\}\s*return runShared/);
	assert.doesNotMatch(embedClient.slice(embedClient.indexOf("async function embedTextsLocal")), /checkDownload/);
	// The question's own reads stay light: nothing that clears the generators' caches comes with them.
	for (const f of ["lib/browser-ai/download-consent.ts", "lib/browser-ai/model-downloads.ts", "lib/browser-ai/model-storage.ts"]) {
		assert.doesNotMatch(read(f), /cache-tools"|browser-txt2img|browser-i2v/, f);
	}
	for (const f of [
		"lib/speech/headtts-bridge.ts",
		"lib/video-template/build-slides-into-editor.ts",
		"lib/video-template/generate-video-template.ts",
		"packages/actioneditor-editor/services/mcp-editor-ops.ts",
	]) {
		assert.match(readSource(f), /generateSTT\(\w+(?:\.\w+)?, \{ download: "never" \}\)/, `${f}: a timing pass uses only a Whisper that is here`);
	}
	assert.match(read("components/transcribe-button.tsx"), /const download = downloadAgreedRef\.current \? "granted" : "ask";/, "the button's own notice is the yes");
	assert.match(
		read("packages/actioneditor-editor/hooks/useVoiceDictation.ts"),
		/if \(!\(await desktopCaptionsReady\(\)\)\) await checkSpeechDownload\("stt"\);[\s\S]*getUserMedia/,
		"dictation asks before the microphone",
	);
	assert.match(read("packages/actioneditor-editor/editor/inspector/ScriptTranslationBox.tsx"), /download: downloadAgreed \? "granted" : "never",/, "the translation box never starts a download on its own");
	assert.match(
		read("lib/browser-ai/llm-session.ts"),
		/downloadConsentDeclined\(err\) !== false\) throw err;\s*await checkDownload\(target, \{\s*mode: "ask",/,
		"a not-downloaded from another tab asks here and tries once more",
	);
	assert.match(read("lib/transcript/stt-model.ts"), /if \(e instanceof Error && \(isDownloadConsentError\(e\) \|\| isSpeechModelLoadError\(e\)\)\) throw e;/);

	// A cloned voice: asked before the work goes to the tab that holds Chatterbox, checked again in its load.
	const chatterbox = read("lib/tts/chatterbox-client.ts");
	assert.match(chatterbox, /throw new DOMException\("Aborted", "AbortError"\);\s*await checkChatterboxDownload\(options\.download, options\.signal\);\s*const \{ runOnGpuTrack \}/);
	assert.match(chatterbox, /heldElsewhere\("chatterbox", null\)\) return [^;]+;\s*await checkChatterboxDownload\(opts\.download, opts\.signal\);/);
	assert.match(chatterbox, /await guardDownload\(await chatterboxTargetHere\(\)\);\s*const result = await send/);
	assert.match(read("packages/actioneditor-editor/editor/ensure-clone-previews.ts"), /download: "never",/, "background clone previews download nothing");
	assert.match(read("packages/actioneditor-editor/hooks/useSpokenReplies.ts"), /await checkChatterboxDownload\("ask"\);[\s\S]*acquire\("chatterbox"/);

	// The scan's transcriptions (project_transcribe) are background work in a person's tab.
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.equal(
		relay.match(/\/\/ The scan's background work: no question, and no download in a\s*\/\/ person's tab \(the always-on worker downloads as before\)\.\s*download: "never",\s*patch,\s*onProgress,\s*signal,\s*\}\);/g)?.length,
		1,
	);
	assert.match(relay, /const result = await transcribeAndPersist\(\{\s*url: link\.fetchUrl,\s*mediaType: mediaType as "video" \| "audio",\s*patch,\s*onProgress,\s*signal,\s*resume,\s*\}\);/, "source_transcribe, asked for, asks in a visible tab");

	// Captions: the model not loading stops the run in its own words; decode and silence are told apart.
	const captions = read("packages/actioneditor-editor/services/caption-generation.ts");
	assert.match(captions, /if \(step === "hear" \|\| isSpeechModelLoadError\(err\)\) \{\s*const failure = speechModelFailure\(err\);\s*if \(failure\) throw new CaptionSpeechModelError/);
	assert.match(captions, /if \(step === "decode"\) undecodable \+= 1;/);
	assert.doesNotMatch(captions, /throw new Error\(\s*skipped\.length/, "the old one line for every failure is gone");
});

// ─── The generators: SD-Turbo, image to video, the talking portrait ─────────

/** Cache Storage with `stored` (cache name → urls); `looked` lists every url a check read. */
async function withCaches<T>(stored: Map<string, Set<string>>, run: (looked: string[]) => Promise<T>): Promise<T> {
	const g = globalThis as unknown as { caches?: unknown };
	const had = "caches" in g;
	const prev = g.caches;
	const looked: string[] = [];
	g.caches = {
		has: async (name: string) => stored.has(name),
		open: async (name: string) => {
			const set = stored.get(name) ?? new Set<string>();
			stored.set(name, set);
			return {
				match: async (url: string) => {
					looked.push(url);
					return set.has(url) ? {} : undefined;
				},
			};
		},
	};
	try {
		return await run(looked);
	} finally {
		if (had) g.caches = prev;
		else Reflect.deleteProperty(g, "caches");
	}
}

const PICTURE_PURPOSE = "It draws a picture from your words, in this browser.";
const EDIT_PURPOSE = "It redraws a picture you give it, in this browser.";
const TP_BASE = "https://x.supabase.co/storage/v1/object/public/models/_packs/browser-talking-portrait";

test("the talking portrait asks with its real size and purpose", async () => {
	// No Cache Storage here: every file counts, and nothing can be said to be here.
	const preview = await talkingPortraitDownloadTarget(TP_BASE, "preview");
	const quality = await talkingPortraitDownloadTarget(TP_BASE, "quality");
	assert.equal(preview.downloadBytes, 738_870_566, "JoyVASA in 50 MB parts, its tables, LivePortrait and the preview generator");
	assert.equal(quality.downloadBytes, 738_870_539);
	assert.equal(formatBytes(preview.downloadBytes ?? 0), "705 MB");
	assert.notEqual(preview.key, quality.key);
	assert.equal(preview.label, "Talking portrait model");
	const older = await talkingPortraitDownloadTarget(TP_BASE, "quality", "simplified");
	assert.equal(older.downloadBytes, null, "the older layout publishes no sizes");
	assert.equal(older.key, `talking-portrait:${TP_BASE}@simplified`);

	assert.doesNotMatch(TALKING_PORTRAIT_PURPOSE, /[—–]/, "no dashes in the words");
	assert.equal(await preview.present(), null);
	const { title, lines } = downloadAskLines({ ...preview, purpose: TALKING_PORTRAIT_PURPOSE, lowSpace: false });
	assert.equal(title, "Download Talking portrait model?");
	assert.deepEqual(lines, [
		TALKING_PORTRAIT_PURPOSE,
		"It is about 705 MB to download. It downloads once and stays in this browser for next time.",
	]);
	assert.equal(new DownloadConsentError(preview, true).message, "Talking portrait model was not downloaded (about 705 MB), so it did not load.");
	assert.equal(new DownloadConsentError(preview, false).message, "Talking portrait model is not downloaded in this browser yet (about 705 MB).");
});

test("a generator's download is the files not in its cache yet: a quality portrait after a preview is its generator", async () => {
	const { JOYVASA_AUDIO_PARTS, JOYVASA_FILES, LP_WEBGPU_FILES } = await import(
		"../packages/actioneditor-editor/services/browser-talking-portrait/pipeline/model-pack"
	);
	const stored = new Map<string, Set<string>>();
	await withCaches(stored, async () => {
		// Every file the portrait's loaders read for a preview (model-pack.ts), then a quality render.
		const shared = [
			...JOYVASA_AUDIO_PARTS,
			JOYVASA_FILES.denoiser,
			JOYVASA_FILES.conditioning,
			JOYVASA_FILES.schedule,
			LP_WEBGPU_FILES.appearance,
			...LP_WEBGPU_FILES.motionParts,
			LP_WEBGPU_FILES.stitching,
		];
		stored.set(
			"openreel-browser-ai-v1-talking-portrait",
			new Set([...shared, ...LP_WEBGPU_FILES.generatorPreviewParts].map((f) => `${TP_BASE}/${f}`)),
		);
		const preview = await talkingPortraitDownloadTarget(TP_BASE, "preview");
		assert.equal(preview.downloadBytes, 0);
		assert.equal(await preview.present(), true);
		const quality = await talkingPortraitDownloadTarget(TP_BASE, "quality");
		assert.equal(quality.downloadBytes, 210_713_678, "only the quality generator's five parts");
		assert.equal(formatBytes(quality.downloadBytes ?? 0), "201 MB");
		assert.equal(await quality.present(), false);
		// The older layout: here once its files are, by the names the loaders fall back to.
		const older = [
			JOYVASA_FILES.hubertAlias,
			JOYVASA_FILES.denoiser,
			JOYVASA_FILES.conditioning,
			JOYVASA_FILES.schedule,
			LP_WEBGPU_FILES.appearanceAlias,
			LP_WEBGPU_FILES.motionAlias,
			LP_WEBGPU_FILES.spadeAlias,
		];
		stored.set("openreel-browser-ai-v1-talking-portrait", new Set(older.map((f) => `https://self/tp/${f}`)));
		const simplified = await talkingPortraitDownloadTarget("https://self/tp/", "preview", "simplified");
		assert.equal(simplified.downloadBytes, 0);
		assert.equal(await simplified.present(), true);
	});
	const none = await cachedUrls("openreel-browser-ai-v1-talking-portrait", ["x"]);
	assert.equal(none, null, "no Cache Storage: this browser cannot tell");
});

test("the portrait's cache name and pinned revision (drift)", async () => {
	assert.match(
		read("packages/actioneditor-editor/services/browser-ai/model-cache.ts"),
		/const CACHE_PREFIX = "openreel-browser-ai-v1";[\s\S]*const cacheName = `\$\{CACHE_PREFIX\}-\$\{track\}`;/,
		"the portrait cache is named per track",
	);
	const stack = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(stack, /revision: "a201b681c8f96672b5c3f624e32d4dc932f150af"/, "the portrait's sizes are for this revision");
});

test("a GPU track job asks in the tab it started in before it goes anywhere, and a no ends it with the answer", async () => {
	const { onceMoreIfAllowedHere, registerGpuTrackDownload, runOnGpuTrack } = await import(
		"../packages/actioneditor-editor/services/browser-ai/gpu-arbitration"
	);
	const picture: DownloadTarget = {
		key: "track:test:picture",
		label: "Test picture model",
		downloadBytes: 2_513_917_681,
		memoryBytes: null,
		present: async () => false,
	};
	registerGpuTrackDownload("talking-portrait", async () => ({ target: picture, purpose: PICTURE_PURPOSE }));
	let ran = 0;
	const progress: unknown[] = [];
	const job = (download?: "ask" | "never") =>
		runOnGpuTrack<{ ok: boolean; message?: string }>({
			owner: "talking-portrait",
			task: "generate",
			payload: {},
			reason: "test",
			local: async () => {
				ran++;
				return { ok: true };
			},
			onProgress: (p) => progress.push(p),
			failed: (message, aborted) => ({ ok: false, message: aborted ? "Aborted" : message }),
			download,
		});

	assert.deepEqual(await job(), {
		ok: false,
		message: "Test picture model was not downloaded (about 2.3 GB), so it did not load.",
	});
	assert.equal(ran, 0, "nothing ran, here or in another tab");
	assert.equal(confirms.length, 1);
	assert.match(confirms[0], /^Download Test picture model\?\n\nIt draws a picture from your words, in this browser\.\n\nIt is about 2\.3 GB to download\./);
	assert.deepEqual(progress, [{ phase: "waiting", message: "Waiting for your answer about the download…" }], "the job says what it waits for");

	assert.deepEqual(await job("never"), {
		ok: false,
		message: "Test picture model is not downloaded in this browser yet (about 2.3 GB).",
	});
	assert.equal(confirms.length, 1, "background work never asks");

	forgetDownloadDeclines();
	confirmAnswer = true;
	assert.deepEqual(await job(), { ok: true });
	assert.equal(ran, 1);
	assert.equal(confirms.length, 2);
	assert.deepEqual(await job(), { ok: true });
	assert.equal(confirms.length, 2, "a yes holds for the page's life");

	// The tab holding the model had not heard this tab's yes when it looked: once more.
	const notHere = new DownloadConsentError(picture, false).message;
	let runs = 0;
	const twice = await onceMoreIfAllowedHere(picture, undefined, async () =>
		++runs === 1 ? { ok: false, message: notHere } : { ok: true, message: "" },
	);
	assert.deepEqual(twice, { ok: true, message: "" });
	runs = 0;
	assert.equal(
		await onceMoreIfAllowedHere(picture, undefined, async () => {
			if (++runs === 1) throw new SharedModelError("failed", notHere);
			return "drawn";
		}),
		"drawn",
		"a task's thrown words too (the portrait's)",
	);
	runs = 0;
	await onceMoreIfAllowedHere(picture, undefined, async () => {
		runs++;
		return { ok: false, message: notHere };
	});
	assert.equal(runs, 2, "once more, not again and again");
	runs = 0;
	const declined = new DownloadConsentError(picture, true).message;
	await onceMoreIfAllowedHere(picture, undefined, async () => {
		runs++;
		return { ok: false, message: declined };
	});
	assert.equal(runs, 1, "a no is not tried again");
	runs = 0;
	const other = new DownloadConsentError({ label: "Test edit model", downloadBytes: 68_430_468 }, false).message;
	await onceMoreIfAllowedHere(picture, undefined, async () => {
		runs++;
		return { ok: false, message: `tokenizer failed | fallback: ${other}` };
	});
	assert.equal(runs, 1, "another model's words are that model's answer");
});

test("a claim that would load a GPU track's model checks first without asking, and waits for a question open in this tab", async () => {
	const { acquireBrowserAi, getBrowserAiOwner, registerGpuTrackDownload, releaseBrowserAi } = await import(
		"../packages/actioneditor-editor/services/browser-ai/gpu-arbitration"
	);
	_setDownloadConsentDepsForTests({
		now: () => clock,
		noPage: () => false,
		boxPage: () => page.box,
		hiddenPage: () => page.hidden,
		remotePage: () => page.remote,
		hasRoomFor: async () => true,
		confirm: (text) => {
			confirms.push(text);
			return confirmAnswer;
		},
		openChannel: () => null,
	});
	const edit: DownloadTarget = {
		key: "track:test:edit",
		label: "Test edit model",
		downloadBytes: 68_430_468,
		memoryBytes: null,
		present: async () => false,
	};
	registerGpuTrackDownload("chatterbox", async () => ({ target: edit, purpose: EDIT_PURPOSE }));
	const g = globalThis as unknown as { window?: unknown };
	const had = "window" in g;
	const prev = g.window;
	g.window = {};
	try {
		await assert.rejects(acquireBrowserAi("chatterbox", { timeoutMs: 1_000 }), (err: unknown) => {
			assert.ok(err instanceof DownloadConsentError);
			assert.equal(err.message, "Test edit model is not downloaded in this browser yet (about 65 MB).");
			return true;
		});
		assert.equal(getBrowserAiOwner(), "none", "nothing was claimed");
		assert.equal(confirms.length, 0, "the claim asks nobody");

		// Another tab's job arrives while this tab's own question is open: it waits for the answer.
		registerDownloadAsker();
		const asked = checkDownload(edit, { mode: "ask" });
		const ask = await nextAsk();
		let claimed = false;
		const claim = acquireBrowserAi("chatterbox", { timeoutMs: 1_000, forOtherTab: true }).then(() => {
			claimed = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(claimed, false, "waiting for the answer");
		answerDownloadAsk(ask.id, true);
		await asked;
		await claim;
		assert.equal(getBrowserAiOwner(), "chatterbox");
		await releaseBrowserAi("chatterbox");
	} finally {
		if (had) g.window = prev;
		else Reflect.deleteProperty(g, "window");
	}
});

test("every way the generators load asks first where the work started, and their loads only check (source)", () => {
	const arb = read("packages/actioneditor-editor/services/browser-ai/gpu-arbitration.ts");
	const runTrack = arb.slice(arb.indexOf("export async function runOnGpuTrack<T>("));
	assert.ok(runTrack.indexOf("checkGpuTrackDownload(o.owner") < runTrack.indexOf("runShared<T>({"), "asked before the job goes to the tab holding the model");
	const claim = arb.slice(arb.indexOf("export async function acquireBrowserAi("), arb.indexOf("export async function releaseBrowserAi("));
	assert.ok(claim.indexOf("await guardGpuTrackDownload(owner);") > 0);
	assert.ok(claim.indexOf("await guardGpuTrackDownload(owner);") < claim.indexOf("const queued = transition.then(handover, handover);"), "checked before the queue: an open question holds no other claim");
	// The tab's image animation draws a warp and loads no model: nothing to ask.
	assert.doesNotMatch(read("packages/actioneditor-editor/services/browser-i2v/client.ts"), /checkDownload|guardDownload|runOnGpuTrack/);

	// The talking portrait: asked before the voice is made; the voice's own model goes by the same mode; the neural load checks.
	const tp = read("packages/actioneditor-editor/services/browser-talking-portrait/client.ts");
	const job = tp.slice(tp.indexOf("async function runGenerateTalkingPortrait("));
	assert.ok(job.indexOf("await checkPortraitDownload(params, onProgress)") < job.indexOf("await ensureTTSLoaded();"));
	assert.match(job, /signal,\s*download: params\.download,\s*\}\);/);
	assert.match(job, /if \(isDownloadConsentError\(err\)\) return \{ ok: false, message: err\.message \};/, "a no is said, not drawn as the lite preview");
	assert.match(tp, /await guardPortraitDownload\(params\);\s*await acquireBrowserAi\("talking-portrait"\);/);
	assert.match(tp, /out = await onceMoreIfAllowedHere\(target, params\.signal, \(\) =>\s*runOnGpuTrack<NeuralFrames>/);

	// Not now: the clip stays editable and the person is told why; the job ends, so the work bar is Ready again.
	assert.match(read("packages/actioneditor-editor/services/talking-portrait-jobs.ts"), /if \(consent\.isDownloadConsentError\(new Error\(res\.message\)\)\) \{\s*patchTalkingPortrait\(clipId, \{ status: "idle" \}\);\s*toast\.info\(libraryTextText\("talkingPortrait\.notMade"\), res\.message\);/);
	assert.match(read("packages/actioneditor-editor/editor/inspector/AiSceneInspectorSection.tsx"), /forgetDownloadDeclines\(\);\s*const \{ jobId: id \} = await generateAiSceneHop/);
});

test("the who-is-talking models ask with their real size, and their load only checks", () => {
	const target = speakersDownloadTarget();
	// Two model files (5,992,913 + 40,257,283) and the program that runs them.
	assert.equal(SPEAKERS_WASM_BYTES, statSync(path.join(ROOT, "public/lib/sherpa-speakers/sherpa-speakers.wasm")).size);
	assert.equal(target.downloadBytes, 5_992_913 + 40_257_283 + SPEAKERS_WASM_BYTES);
	assert.equal(formatBytes(target.downloadBytes ?? 0), "56 MB");
	assert.equal(target.label, "Who is talking model");
	assert.ok(!/[—–]/.test(SPEAKERS_PURPOSE));
	const client = read("packages/actioneditor-editor/services/browser-speakers/client.ts");
	assert.match(client, /const MODEL_CACHE = "speaker-models-v1";/, "the target looks in the cache the client fills");
	assert.match(client, /await checkDownload\(speakersDownloadTarget\(\), \{\s*mode: "ask",[\s\S]{0,200}\}\);[\s\S]{0,400}await acquire\("speakers"/, "asked before the family is claimed");
	const family = read("lib/browser-ai/families/speakers.ts");
	assert.match(family, /await guardDownload\(speakersDownloadTarget\(\), signal\);[\s\S]{0,200}loadSpeakerModels/);
});

test("the question and its refusal are in the page's language", () => {
	const g = globalThis as { document?: unknown };
	const before = g.document;
	try {
		g.document = { documentElement: { lang: "fr" } };
		const target = translateDownloadTarget("opus-mt-en-es");
		const ask = downloadAskLines({ ...target, purpose: translatePurpose("en", "es"), lowSpace: true });
		assert.equal(ask.title, "Télécharger « Modèle de traduction anglais → espagnol » ?");
		assert.equal(ask.lines[0], "Il traduit du texte (anglais → espagnol) dans ce navigateur.");
		assert.match(ask.lines[1], /^Le téléchargement fait environ \d+(,\d)? Mo\./);
		assert.match(ask.warning ?? "", /^Ce navigateur n’a peut-être pas assez de place/);
		// A model's own name is not translated.
		assert.equal(downloadAskLines({ label: "Qwen 3.5 4B", purpose: null, downloadBytes: null, memoryBytes: null, lowSpace: false }).title, "Télécharger « Qwen 3.5 4B » ?");
		const declined = new DownloadConsentError({ label: "Whisper speech model", downloadBytes: 300 * 1024 * 1024 }, true);
		assert.equal(declined.message, "Modèle vocal Whisper n’a pas été téléchargé (environ 300 Mo), il n’a donc pas été chargé.");
		// Recognized by its words alone, as after crossing from another tab.
		const words = new Error(declined.message);
		assert.ok(isDownloadConsentError(words));
		assert.equal(downloadConsentDeclined(words), true);
		assert.equal(downloadConsentDeclined(new Error(new DownloadConsentError({ label: "Whisper speech model", downloadBytes: null }, false).message)), false);
	} finally {
		g.document = before;
	}
});

test("a press in the Cards panel asks about a refused download again, and the row says it waits for the answer", () => {
	const cards = read("packages/actioneditor-editor/editor/CardsExplorer.tsx");
	assert.equal(cards.match(/const start = async \(\) => \{\s*\/\/[^\n]*\n\s*forgetDownloadDeclines\(\);/g)?.length, 2, "Write them now and Make searchable by meaning, and their Try again");
	assert.match(cards, /useSyncExternalStore\(subscribeDownloadAsks, downloadQuestionUp, \(\) => false\)/);
	assert.match(cards, /asking \? tStatus\("downloadWait"\) : meaningWaitLine\(t, row\.model\)/, "under the question the row does not claim the model is loading");
	assert.match(read("lib/i18n/messages/en/statusText.json"), /"downloadWait": "Waiting for your answer about the download…"/);
	const whole = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	assert.match(whole, /if \(run\.running\) return;\s*\/\/[^\n]*\n\s*forgetDownloadDeclines\(\);/, "Make this file fully searchable too");
});

test("the meaning run says how far the model's load is", async () => {
	const { loadFraction } = await import("../packages/actioneditor-editor/services/browser-text-embed/client");
	assert.equal(loadFraction({ loaded: 50, total: 200 }), 0.25);
	assert.equal(loadFraction({ pct: 0.5 }), 0.5);
	assert.equal(loadFraction({ loaded: 300, total: 200 }), 1, "never past the end");
	assert.equal(loadFraction({ message: "model.onnx" }), null, "a line with no size says nothing");
	assert.equal(loadFraction(null), null);
	const client = read("packages/actioneditor-editor/services/browser-text-embed/client.ts");
	assert.match(client, /onProgress: onLoad \? \(data\) => onLoad\(data as LoadProgress\) : undefined/, "a load another tab runs is reported too");
	assert.match(client, /sharedLocalOnly: true,\s*signal,\s*onProgress: onLoad,/, "and this tab's own load");
	for (const file of ["cards-meaning.ts", "local-card-meaning.ts"]) {
		assert.match(read(`packages/actioneditor-editor/services/${file}`), /\{ kind: "passage", signal, onModelProgress: opts\.onModelProgress \}/, file);
	}
	const cards = read("packages/actioneditor-editor/editor/CardsExplorer.tsx");
	assert.match(cards, /model !== null && model < 1 \? t\("meaning\.loading", \{ percent: Math\.floor\(model \* 100\) \}\) : t\("meaning\.gettingReady"\)/);
	assert.match(read("packages/actioneditor-editor/editor/FullySearchableButton.tsx"), /onModelProgress: \(model\) => setDetail\(meaningWaitLine\(tc, model\)\)/);
});
