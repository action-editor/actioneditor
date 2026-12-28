import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	AWAKE_FOR_MS,
	defaultOrder,
	movePlace,
	orderFor,
	type PeerInfo,
	peerAwake,
	peerCan,
	runPlan,
	smoothedMs,
	spacePlace,
} from "../lib/node-link/router";
import { wordsInWindow } from "../packages/actioneditor-editor/services/cloud-caption-words";
import { wordsFromCues } from "../packages/actioneditor-editor/services/peer-captions";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const A: PeerInfo = { url: "https://a-x.hf.space", nodeId: "a".repeat(26), name: "a-x" };
const B: PeerInfo = { url: "https://b-x.hf.space", nodeId: "b".repeat(26), name: "b-x" };

test("router: with no order set, this device first, then each Space as linked, then the cloud", () => {
	assert.deepEqual(defaultOrder([A, B]), ["device", spacePlace(A.nodeId), spacePlace(B.nodeId), "cloud"]);
	assert.deepEqual(orderFor(null, [A]), ["device", spacePlace(A.nodeId), "cloud"]);
});

test("router: the person's order is kept; unlinked Spaces drop out, new ones go before the cloud", () => {
	const stored = [spacePlace(B.nodeId), "cloud", "space:gone", "device"];
	assert.deepEqual(orderFor(stored, [A, B]), [spacePlace(B.nodeId), spacePlace(A.nodeId), "cloud", "device"]);
	// device and cloud are always in it once, even if the stored order lost them.
	assert.deepEqual(orderFor([spacePlace(A.nodeId), spacePlace(A.nodeId)], [A]), [spacePlace(A.nodeId), "device", "cloud"]);
	assert.deepEqual(orderFor(["junk"], []), ["device", "cloud"]);
});

test("router: the plan follows the order, leaving out what cannot take the job and what is turned off", () => {
	const order = orderFor([spacePlace(A.nodeId), "device", "cloud", spacePlace(B.nodeId)], [A, B]);
	const places = (steps: ReturnType<typeof runPlan>) => steps.map((s) => (s.place === "space" ? s.peer.name : s.place));
	assert.deepEqual(places(runPlan("export", order, { deviceCan: true, cloud: true, peers: [A, B] })), ["a-x", "device", "cloud", "b-x"]);
	// No encoder here, no account: the device and the cloud are skipped.
	assert.deepEqual(places(runPlan("export", order, { deviceCan: false, cloud: false, peers: [A, B] })), ["a-x", "b-x"]);
	// Turned off by the person.
	assert.deepEqual(places(runPlan("export", order, { deviceCan: true, cloud: true, peers: [A, B], off: [spacePlace(A.nodeId), "cloud"] })), ["device", "b-x"]);
	// A Space whose last hello did not list the tool is skipped; one not yet asked is taken on trust.
	const noCaptions = { ...A, tools: ["editor_export_video"] };
	assert.equal(peerCan(noCaptions, "captions"), false);
	assert.equal(peerCan(noCaptions, "export"), true);
	assert.equal(peerCan(B, "captions"), true);
	assert.deepEqual(places(runPlan("captions", order, { deviceCan: true, cloud: false, peers: [noCaptions, B] })), ["device", "b-x"]);
	assert.deepEqual(runPlan("export", ["cloud"], { deviceCan: false, cloud: false, peers: [] }), []);
});

test("router: moving a place, awake, and the smoothed job time", () => {
	const order = defaultOrder([A]);
	assert.deepEqual(movePlace(order, "cloud", -1), ["device", "cloud", spacePlace(A.nodeId)]);
	assert.deepEqual(movePlace(order, "device", -1), order);
	assert.equal(peerAwake({ readyAt: 1000 }, 1000 + AWAKE_FOR_MS - 1), true);
	assert.equal(peerAwake({ readyAt: 1000 }, 1000 + AWAKE_FOR_MS), false);
	assert.equal(peerAwake({}, 5), false);
	assert.equal(smoothedMs(undefined, 9000), 9000);
	assert.equal(smoothedMs(9000, 3000), 7000);
	assert.equal(smoothedMs(9000, 0), 9000);
});

test("captions from a Space: words out of the cues, in order, each once", () => {
	const cues = [
		{ words: [{ text: "two", start: 1, end: 1.4 }, { text: "one", start: 0.2, end: 0.6 }] },
		{ words: [{ text: "two", start: 1, end: 1.4 }, { text: " ", start: 2, end: 2.1 }, { text: "bad", start: 3, end: 2 }] },
		{ text: "no words" },
	];
	assert.deepEqual(wordsFromCues(cues), [
		{ text: "one", start: 0.2, end: 0.6 },
		{ text: "two", start: 1, end: 1.4 },
	]);
	assert.deepEqual(wordsFromCues(null), []);
});

test("wiring: captions run as one loop over the person's order; no Realtime and no idle polling in node-link", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /const plan = captionsPlan\(getEditorHost\(\)\.compute\.cloud && \(await siteCloudForMe\("transcribe"\)\)\);/);
	assert.match(ops, /if \(failure\?\.reason === "declined"\) throw worded;/);
	assert.match(ops, /return await viaSpace\(step\.space\);/);
	assert.match(ops, /return await viaCloud\(/);
	// The Space's cues carry their words on request.
	assert.match(ops, /args\.words === true && c\.words\?\.length/);
	const pc = read("packages/actioneditor-editor/services/peer-captions.ts");
	assert.match(pc, /editor_captions_io", \{ op: "list", words: true \}/);
	assert.doesNotMatch(pc, /fetch\(["'`]\/api/);
	for (const f of ["lib/node-link/router.ts", "lib/node-link/browser-spaces.ts", "packages/actioneditor-editor/services/peer-captions.ts"]) {
		const src = read(f);
		assert.doesNotMatch(src, /supabase|\.channel\(|setInterval\(/i, `${f} keeps no standing channel or timer`);
	}
	const routes = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(routes, /<MachineRoutes \/>/);
});

test("the Captions button's cloud place: a file's words cut to the clip's window, in window seconds", () => {
	const words = [
		{ text: "before", start: 0, end: 0.9 },
		{ text: "edge", start: 1.8, end: 2.3 },
		{ text: "inside", start: 3, end: 3.5 },
		{ text: "tail", start: 4.8, end: 5.6 },
		{ text: "after", start: 6, end: 6.4 },
	];
	const round = (list: { text: string; start: number; end: number }[]) =>
		list.map((w) => ({ ...w, start: Math.round(w.start * 1000) / 1000, end: Math.round(w.end * 1000) / 1000 }));
	assert.deepEqual(round(wordsInWindow(words, 2, 3)), [
		{ text: "edge", start: 0, end: 0.3 },
		{ text: "inside", start: 1, end: 1.5 },
		{ text: "tail", start: 2.8, end: 3 },
	]);
	assert.deepEqual(wordsInWindow(words, 10, 2), []);
});

test("wiring: the Captions button follows the captions order; a Space that does not answer is left after a few tries", () => {
	const gen = read("packages/actioneditor-editor/services/caption-generation.ts");
	assert.match(gen, /const hearing = makeHearing\(captionsPlan\(cloud\), \{/);
	assert.match(gen, /heard = await hearing\.hear\(wav, \{/);
	assert.match(gen, /if \(step\.place === "device"\) return await onDevice\(wav\);/);
	assert.match(gen, /const words = await onSpace\(step\.space, wav, what\);/);
	assert.match(gen, /if \(step\.place === "cloud"\) return await onCloud\(what\);/);
	// A no to the download stays an answer: nowhere else is tried.
	assert.match(gen, /if \(failure\?\.reason === "declined"\) throw new CaptionSpeechModelError/);
	assert.doesNotMatch(gen, /await ensureSTTLoaded\(\);\n\n\tconst words/, "the speech model loads only when this device's turn comes");
	const spaces = read("lib/node-link/browser-spaces.ts");
	assert.match(spaces, /if \(unreachable >= UNREACHABLE_TRIES\) throw new SpaceUnreachableError\(space\.url, false, desktop\);/);
	assert.match(spaces, /err instanceof SpaceUnreachableError\) throw err;/);
	assert.match(spaces, /const timer = setTimeout\(stopTry, WAKE_TRY_MS\);/);
});

test("a Space job's download question is answered from this browser, once, and the job then finishes", async () => {
	const { runSpaceJob } = await import("../packages/actioneditor-editor/services/space-render");
	// Loaded first: the runner imports it when the question comes, and the job here is done 20 ms later.
	await import("../lib/browser-ai/download-consent");
	const answers: Array<{ askId: number; yes: boolean }> = [];
	const view = (version: number, extra: Record<string, unknown>) =>
		({ jobId: "j", tool: "editor_captions_from_audio", state: "running", version, attempts: 1, createdAt: 0, updatedAt: 0, ...extra }) as never;
	const ask = { askId: 7, text: "Download Whisper?", data: { key: "whisper:base", label: "Whisper speech model", purpose: null, downloadBytes: 1, memoryBytes: null, text: "?" } };
	const client = {
		submit: async () => ({}),
		cancel: async () => ({}),
		answer: async (_job: string, askId: number, yes: boolean) => {
			answers.push({ askId, yes });
			return {};
		},
		waitDone: async (_job: string, opts: { onChange?: (v: unknown) => void }) => {
			opts.onChange?.(view(1, { ask }));
			opts.onChange?.(view(2, { ask }));
			await new Promise((r) => setTimeout(r, 20));
			const done = view(3, { state: "done", result: { ok: true, value: {} } });
			opts.onChange?.(done);
			return done;
		},
	};
	const done = (await runSpaceJob(client as never, "editor_captions_from_audio", {}, () => {})) as unknown as { state: string };
	assert.equal(done.state, "done");
	// No page here, so the question answers itself yes (lib/browser-ai/download-consent.ts); asked once.
	assert.deepEqual(answers, [{ askId: 7, yes: true }]);
});

test("a Space job that failed before the yes reached it runs again once, carrying the yes for that model", async () => {
	const { runSpaceJob } = await import("../packages/actioneditor-editor/services/space-render");
	const submitted: Array<Record<string, unknown>> = [];
	const ask = { askId: 1, text: "Download Whisper?", data: { key: "whisper:base", label: "Whisper speech model", purpose: null, downloadBytes: 1, memoryBytes: null, text: "?" } };
	const view = (extra: Record<string, unknown>) =>
		({ jobId: "j", tool: "editor_captions_from_audio", version: 1, attempts: 1, createdAt: 0, updatedAt: 0, ...extra }) as never;
	const client = {
		submit: async (job: { args: Record<string, unknown> }) => {
			submitted.push(job.args);
			return {};
		},
		cancel: async () => ({}),
		answer: async () => {
			throw new Error("That question is not open.");
		},
		waitDone: async (_job: string, opts: { onChange?: (v: unknown) => void }) => {
			// First run: the Space's tab gave up on the question at once.
			const v =
				submitted.length === 1
					? view({ state: "failed", ask, result: { ok: false, error: "The speech model was not downloaded." } })
					: view({ state: "done", result: { ok: true, value: {} } });
			opts.onChange?.(v);
			return v;
		},
	};
	const done = (await runSpaceJob(client as never, "editor_captions_from_audio", { clipId: "c1" }, () => {})) as unknown as { state: string };
	assert.equal(done.state, "done");
	assert.deepEqual(submitted, [{ clipId: "c1" }, { clipId: "c1", allowDownload: "whisper:base" }]);
});

test("router: stored rows keep only real places and kinds, and come back as one string within the cap", async () => {
	const { formatWorkRows, parseWorkRows, parseWorkRowsText, WORK_ROWS_MAX_CHARS } = await import("../lib/node-link/router");
	const raw = {
		captions: { order: ["cloud", "space:abc123", "device", "device", "space:bad id", 7], off: ["device"] },
		export: { order: ["space:abc123", "device", "cloud"] },
		dance: { order: ["device"] },
	};
	assert.deepEqual(parseWorkRows(raw), {
		captions: { order: ["cloud", "space:abc123", "device"], off: ["device"] },
		export: { order: ["space:abc123", "device", "cloud"] },
	});
	const text = formatWorkRows(raw as never);
	assert.equal(text, '{"export":{"order":["space:abc123","device","cloud"]},"captions":{"order":["cloud","space:abc123","device"],"off":["device"]}}');
	assert.deepEqual(parseWorkRowsText(text), parseWorkRows(raw));
	assert.deepEqual(parseWorkRowsText("not json"), {});
	const many = { export: { order: Array.from({ length: 400 }, (_, i) => `space:${"a".repeat(20)}${i}`) } };
	assert.equal(formatWorkRows(many), null, `over ${WORK_ROWS_MAX_CHARS} characters is not kept`);
});

test("router: a new order keeps the Spaces linked only on another device where they were", async () => {
	const { keepUnlinked } = await import("../lib/node-link/router");
	// Laptop's Space L sat after the device; this browser moved the cloud up.
	assert.deepEqual(keepUnlinked(["device", "space:L", "space:P", "cloud"], ["cloud", "device", "space:P"]), ["cloud", "device", "space:L", "space:P"]);
	// First in the saved order: stays first.
	assert.deepEqual(keepUnlinked(["space:L", "device", "cloud"], ["cloud", "device"]), ["space:L", "cloud", "device"]);
	// Nothing unlinked: the new order as given.
	assert.deepEqual(keepUnlinked(["device", "cloud"], ["cloud", "device"]), ["cloud", "device"]);
});

test("the exports and captions order is an account field, checked like the others, and the editor saves it there", async () => {
	const { ACCOUNT_ROUTE_FIELDS, parseAccountRoutes } = await import("../lib/browser-ai/account-route-fields");
	assert.ok((ACCOUNT_ROUTE_FIELDS as readonly string[]).includes("peerOrder"));
	const good = '{"export":{"order":["device","cloud"]}}';
	assert.deepEqual(parseAccountRoutes({ peerOrder: good }), { peerOrder: good });
	assert.deepEqual(parseAccountRoutes({ peerOrder: "{}" }), {});
	assert.deepEqual(parseAccountRoutes({ peerOrder: '{"export":{"order":["evil"]}}' }), { peerOrder: '{"export":{"order":[]}}' });
	const { normalizeBrowserAiPreference } = await import("../lib/browser-ai/browser-ai-preference");
	assert.equal(normalizeBrowserAiPreference({ peerOrder: good }, { isMobile: false, ramBudgetBytes: null })?.peerOrder, good);
	const store = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/stores/settings-store.ts"), "utf8");
	assert.match(store, /setWorkRowsSaver\(\(text\) => \{\s*if \(getEditorHost\(\)\.storage\.account\) useSettingsStore\.getState\(\)\.setBrowserAiRoutes\(\{ peerOrder: text \}\)/);
	assert.match(store, /if \(text && getEditorHost\(\)\.storage\.account\) adoptWorkRows\(text\)/);
});

test("router: GIF, narration and translation are kinds of work; translation keeps an account's cloud first", async () => {
	const { defaultOrder, orderFor, PEER_WORK, PEER_WORK_TOOL, runPlan } = await import("../lib/node-link/router");
	assert.deepEqual([...PEER_WORK], ["export", "gif", "captions", "narration", "translation"]);
	assert.equal(PEER_WORK_TOOL.gif, "editor_render_gif");
	assert.equal(PEER_WORK_TOOL.narration, "editor_add_voiceover");
	assert.equal(PEER_WORK_TOOL.translation, "translate");
	const peers = [{ nodeId: "s1" }];
	assert.deepEqual(defaultOrder(peers, "narration"), ["device", "space:s1", "cloud"]);
	assert.deepEqual(defaultOrder(peers, "translation"), ["cloud", "device", "space:s1"]);
	// A Space linked after a cloud-first order was set goes at the end, not ahead of the cloud's place.
	assert.deepEqual(orderFor(["cloud", "device"], [{ nodeId: "s1" }, { nodeId: "s2" }], "translation"), ["cloud", "device", "space:s1", "space:s2"]);
	// A guest (no cloud) with a model here: the tab, then the Space.
	const space = { url: "https://x.hf.space", nodeId: "s1", name: "x", tools: ["translate"] };
	assert.deepEqual(
		runPlan("translation", defaultOrder(peers, "translation"), { deviceCan: true, cloud: false, peers: [space] }).map((s) => s.place),
		["device", "space"],
	);
	// A Space whose hello did not list the GIF tool is left out.
	assert.deepEqual(runPlan("gif", ["space:s1", "device"], { deviceCan: true, cloud: false, peers: [space] }).map((s) => s.place), ["device"]);
});

test("a GIF goes to the Space as editor_render_gif's own arguments, and the editor's GIF, narration and translation follow the order", async () => {
	const { spaceGifArgs } = await import("../packages/actioneditor-editor/services/space-render");
	assert.deepEqual(spaceGifArgs({ width: 480, height: 270, frameRate: 12, startTime: 2, endTime: 6 }), {
		startTime: 2,
		endTime: 6,
		frameRate: 12,
		width: 480,
		height: 270,
	});
	const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
	const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.match(toolbar, /workPlan\("gif", \{ deviceCan: true, cloud: false \}\)/);
	assert.match(toolbar, /renderOnSpace\(\{\s*space,\s*gif: request\.settings,/);
	const voice = read("packages/actioneditor-editor/services/voiceover-jobs.ts");
	assert.match(voice, /workPlan\("narration", \{ deviceCan: !phoneRefusedMessage\("kokoro"\), cloud: false \}\)/);
	assert.match(voice, /narrateOnSpace\(\{/);
	const peer = read("packages/actioneditor-editor/services/peer-work.ts");
	assert.match(peer, /"editor_add_voiceover",\s*\{ script: opts\.script, voiceId: opts\.voiceId,[\s\S]{0,80}captions: false \}/);
	assert.match(peer, /"editor_export_audio", \{ format: "mp3" \}/);
	assert.match(peer, /runSpaceJob\(\s*client,\s*"translate",/);
});
