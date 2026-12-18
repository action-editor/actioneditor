/**
 * A guest's Storyline is kept in this browser (services/local-storylines.ts):
 * the same routes the panel calls on the server are answered from IndexedDB,
 * and a scene comes back prepared for the page to run on the guest's own
 * compute, never queued for our cloud GPU.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	storylineFetch,
	storylineKeptHere,
	storylinesKeptHereFor,
} from "@/packages/actioneditor-editor/services/local-storylines";
import * as host from "@/packages/editor-host";

// A small in-memory IndexedDB: open, one object store, get/getAll/put/delete.
const stores = new Map<string, Map<string, unknown>>();
const done = (tx: { oncomplete?: () => void }, result: unknown) => {
	queueMicrotask(() => tx.oncomplete?.());
	return { result };
};
(globalThis as Record<string, unknown>).indexedDB = {
	open(name: string) {
		const req: Record<string, unknown> & { onupgradeneeded?: (e: unknown) => void; onsuccess?: (e: unknown) => void } = {};
		queueMicrotask(() => {
			req.result = {
				objectStoreNames: { contains: (n: string) => stores.has(`${name}:${n}`) },
				createObjectStore: (n: string) => (stores.set(`${name}:${n}`, new Map()), { createIndex: () => undefined }),
				transaction(n: string) {
					const key = `${name}:${n}`;
					if (!stores.has(key)) stores.set(key, new Map());
					const map = stores.get(key) as Map<string, unknown>;
					const tx: { oncomplete?: () => void; objectStore?: () => unknown } = {};
					tx.objectStore = () => ({
						get: (k: string) => done(tx, structuredClone(map.get(k))),
						getAll: () => done(tx, [...map.values()].map((v) => structuredClone(v))),
						put: (v: { id: string }) => (map.set(v.id, structuredClone(v)), done(tx, v.id)),
						delete: (k: string) => (map.delete(k), done(tx, undefined)),
					});
					return tx;
				},
			};
			req.onupgradeneeded?.({ target: req });
			req.onsuccess?.({ target: req });
		});
		return req;
	},
};

// The store is opened on the first call, after the fake above is in place.

const asGuest = () =>
	host.setEditorHost({
		...host.getEditorHost(),
		kind: "guest",
		storage: { account: false },
		libraries: { account: false },
	} as unknown as ReturnType<typeof host.getEditorHost>);

async function call(url: string, method = "GET", body?: unknown) {
	const res = await storylineFetch(url, {
		method,
		headers: { "Content-Type": "application/json" },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	return { ok: res.ok, status: res.status, json: (await res.json()) as Record<string, any> };
}

test("a guest's storyline: saved here, each scene prepared for their own compute, chained by its last frame", async () => {
	asGuest();
	const created = await call("/api/storylines", "POST", { name: "Mine" });
	assert.ok(created.ok);
	const id = created.json.storyline.id as string;
	assert.match(id, /^lstory_/);

	const put = await call(`/api/storylines/${id}/scenes`, "PUT", {
		scenes: [
			{ sortOrder: 0, motionPrompt: "walks in", durationSec: 3, lines: [], startFrameUrl: "local://still-a", endFrameUrl: null },
			{ sortOrder: 1, motionPrompt: "turns", durationSec: 3, lines: [{ script: "Hello there", startSec: 0, voiceId: "af_heart" }], startFrameUrl: null, endFrameUrl: null },
		],
	});
	const [s0, s1] = put.json.scenes as Array<{ id: string }>;
	assert.equal(put.json.scenes.length, 2);

	const list = await call("/api/storylines");
	assert.deepEqual(list.json.storylines.map((s: { id: string }) => s.id), [id]);

	// The first scene: its own still, no script, kept off the timeline, run by the page.
	const first = await call("/api/ai-content/generate", "POST", {
		storylineId: id,
		storylineSceneId: s0.id,
		motionPrompt: "walks in",
		lines: [],
		durationSec: 3,
		startFrameUrl: "local://still-a",
		endFrameUrl: "",
	});
	assert.ok(first.ok, first.json.error);
	assert.equal(first.json.result.status, "tab");
	assert.equal(first.json.result.tool, "editor_animate_scene");
	assert.equal(first.json.result.args.image, "local://still-a");
	assert.equal(first.json.result.args.add, false);
	assert.equal(first.json.result.args.script, undefined);
	assert.equal(first.json.jobId, null);
	const gen = first.json.generationId as string;

	const finished = await call(`/api/ai-content/generations/${gen}`, "PATCH", {
		op: "finish",
		segmentId: first.json.segmentId,
		outputUrl: "https://example.test/a.mp4",
		lastFrameUrl: "https://example.test/a.png",
	});
	assert.equal(finished.json.status, "done");

	// The next scene carries on from that clip's last frame, with its line and voice.
	const second = await call(`/api/ai-content/generations/${gen}`, "PATCH", {
		op: "expand",
		sortOrder: 1,
		storylineSceneId: s1.id,
		motionPrompt: "turns",
		lines: [{ script: "Hello there", startSec: 0, voiceId: "af_heart" }],
		durationSec: 3,
		endFrameUrl: "",
	});
	assert.ok(second.ok, second.json.error);
	assert.equal(second.json.result.args.image, "https://example.test/a.png");
	assert.equal(second.json.result.args.script, "Hello there");
	assert.equal(second.json.result.args.voiceId, "af_heart");

	const pack = await call(`/api/storylines/${id}`);
	assert.equal(pack.json.scenes[0].outputUrl, "https://example.test/a.mp4");
	assert.equal(pack.json.scenes[1].status, "running");
	assert.equal(pack.json.generationId, gen);

	// A take finishes once; a failed one leaves the next scene nothing to carry on from.
	await call(`/api/ai-content/generations/${gen}`, "PATCH", { op: "finish", segmentId: second.json.segmentId, failed: true });
	const again = await call(`/api/ai-content/generations/${gen}`, "PATCH", { op: "finish", segmentId: second.json.segmentId, failed: true });
	assert.equal(again.ok, false);
	const third = await call(`/api/ai-content/generations/${gen}`, "PATCH", { op: "expand", sortOrder: 2, motionPrompt: "leaves", lines: [], durationSec: 3, endFrameUrl: "" });
	assert.equal(third.ok, false);
	assert.match(third.json.error, /previous clip/);

	// Reorder and delete move the takes with their scenes.
	await call(`/api/ai-content/generations/${gen}`, "PATCH", { op: "reorder", order: [1, 0] });
	const takes = (await call(`/api/ai-content/generations/${gen}`)).json.segments as Array<{ id: string; sort_order: number }>;
	assert.equal(takes.find((t) => t.id === first.json.segmentId)?.sort_order, 1);
	await call(`/api/ai-content/generations/${gen}`, "PATCH", { op: "delete", sortOrder: 0 });
	const left = (await call(`/api/ai-content/generations/${gen}`)).json.segments as Array<{ id: string; sort_order: number }>;
	assert.deepEqual(left.map((t) => [t.id, t.sort_order]), [[first.json.segmentId, 0]]);

	// What needs an account says so, and nothing is sent anywhere.
	const pin = await call(`/api/storylines/${id}/pin`, "POST", {});
	assert.equal(pin.ok, false);
	assert.match(pin.json.error, /account/);

	// Deleting one with no stills of its own (the fake store has no media store behind it).
	const spare = (await call("/api/storylines", "POST", { name: "Spare" })).json.storyline.id as string;
	assert.ok((await call(`/api/storylines/${spare}`, "DELETE")).ok);
	assert.equal((await call(`/api/storylines/${spare}`)).status, 404);
});

test("a scene with only an end still is refused, as on the server", async () => {
	asGuest();
	const id = (await call("/api/storylines", "POST", {})).json.storyline.id as string;
	const res = await call("/api/ai-content/generate", "POST", {
		storylineId: id,
		motionPrompt: "flies",
		lines: [],
		durationSec: 3,
		startFrameUrl: "",
		endFrameUrl: "local://end",
	});
	assert.equal(res.ok, false);
});

test("the Storyline panel goes through the stand-in, and a guest's scenes never go to the cloud", async () => {
	const { readFileSync } = await import("node:fs");
	const panel = readFileSync("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx", "utf8");
	// Every route the panel calls, through storylineFetch: the server for an account, this browser for a guest.
	assert.doesNotMatch(panel, /(?<![A-Za-z])fetch\(/);
	// Kept here: a guest's, or an account's on a pipeline kept on this device.
	assert.match(panel, /const keptHere = storylinesKeptHereFor\(pipelineId\);/);
	assert.match(panel, /const own = keptHere \|\| !sceneOnSite\(nextCard\);/);
	assert.match(panel, /if \(keptHere && sceneOnSite\(nextCard\)\) \{/);
	assert.match(panel, /t\(guest \? "scene\.tabNone" : "scene\.tabNoneDevice"\)/);
	// Share, pin, replay and Run later need the server.
	assert.match(panel, /pipelineId && !keptHere \?/);
	assert.match(panel, /\{keptHere \? null : storylineRole === "owner" \?/);
	assert.match(panel, /card\.outputUrl && card\.segmentId && !keptHere \?/);
	assert.match(panel, /\{keptHere \? null : <RunLater/);
	// A guest's stills and clips show from this browser.
	assert.doesNotMatch(panel, /<img|<video/);
	// The server never counts a browser still: only the stand-in and a guest's page turn it on.
	const chain = readFileSync("lib/ai-content/chain.ts", "utf8");
	assert.match(chain, /let browserStills = false;/);
	assert.doesNotMatch(readFileSync("lib/ai-content/run.ts", "utf8"), /acceptBrowserStills/);
});

test("an account's storyline on a pipeline kept on this device stays here; one on an account pipeline goes to the server", () => {
	const before = host.getEditorHost();
	host.setEditorHost({
		...before,
		kind: "account",
		storage: { account: true },
		libraries: { account: true },
	} as unknown as ReturnType<typeof host.getEditorHost>);
	try {
		assert.equal(storylinesKeptHereFor("lpipe_fdf714c7e0b24e28"), true);
		assert.equal(storylinesKeptHereFor("3f1c2a9e-0000-4000-8000-000000000000"), false);
		assert.equal(storylinesKeptHereFor(null), false);
		assert.equal(storylineKeptHere("/api/storylines?pipelineId=lpipe_abc"), true);
		assert.equal(storylineKeptHere("/api/storylines", { method: "POST", body: JSON.stringify({ pipelineId: "lpipe_abc" }) }), true);
		assert.equal(storylineKeptHere("/api/storylines/lstory_abc"), true);
		assert.equal(storylineKeptHere("/api/ai-content/generations/lgen_abc", { method: "PATCH", body: "{}" }), true);
		assert.equal(storylineKeptHere("/api/storylines?pipelineId=3f1c2a9e"), false);
		assert.equal(storylineKeptHere("/api/ai-content/generations/9b2e", { method: "PATCH", body: "{}" }), false);
	} finally {
		host.setEditorHost(before);
	}
	asGuest();
	assert.equal(storylineKeptHere("/api/storylines?pipelineId=3f1c2a9e"), true);
	assert.equal(storylinesKeptHereFor("3f1c2a9e"), true);
});

test("stills a guest keeps in this browser are shown through MediaImg, never a raw <img> the browser cannot load", async () => {
	const { readFileSync } = await import("node:fs");
	for (const file of [
		"packages/actioneditor-editor/editor/inspector/AiSceneInspectorSection.tsx",
		"packages/actioneditor-editor/editor/generate/MergeAiStorylineEditor.tsx",
	]) {
		const src = readFileSync(file, "utf8");
		assert.doesNotMatch(src, /<img\b/, `${file} has no raw <img>`);
		assert.match(src, /import \{ MediaImg \} from "\.\.\/LocalMediaElements"/);
	}
});
