/**
 * The isolated AI window (Phase 1d): the wire between the embedded tab and
 * the pop-out, and the places that must consult it.
 *
 * The protocol is pure, so two in-memory ports stand in for a MessageChannel.
 * The rest is source-level: COOP/COEP only on /ai-window, the engine factory
 * routes to the window while it is connected, wllama no longer hard-codes one
 * thread, presence carries the link.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	AI_WINDOW_STALE_MS,
	createRpcPeer,
	HELLO,
	isHelloMessage,
	linkState,
	type PortLike,
	RpcClosedError,
	threadsFor,
} from "../lib/browser-ai/ai-window-protocol";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** Two ports joined back to back; delivery is async like the real thing. */
function pair(): [PortLike, PortLike] {
	const a: PortLike = { onmessage: null, postMessage: (m) => queueMicrotask(() => b.onmessage?.({ data: structuredClone(m) })) };
	const b: PortLike = { onmessage: null, postMessage: (m) => queueMicrotask(() => a.onmessage?.({ data: structuredClone(m) })) };
	return [a, b];
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("hello is accepted only with the type, a realm id and the isolation flag", () => {
	assert.equal(isHelloMessage({ type: HELLO, realmId: "r1", isolated: true, threads: 7 }), true);
	assert.equal(isHelloMessage({ type: HELLO, realmId: "r1" }), false, "no isolated flag");
	assert.equal(isHelloMessage({ type: "ec-ai-window:connect" }), false);
	assert.equal(isHelloMessage(null), false);
	assert.equal(isHelloMessage("hello"), false);
});

test("threads: phones one, the embed leaves the default, the isolated window gets cores minus one up to eight", () => {
	assert.equal(threadsFor({ cores: 10, isolated: true, isMobile: true }), 1);
	assert.equal(threadsFor({ cores: 10, isolated: false, isMobile: false }), null);
	assert.equal(threadsFor({ cores: 10, isolated: true, isMobile: false }), 8);
	assert.equal(threadsFor({ cores: 4, isolated: true, isMobile: false }), 3);
	assert.equal(threadsFor({ cores: 1, isolated: true, isMobile: false }), 1);
});

test("the link is lost when the window closed or stopped beating", () => {
	const now = 100_000;
	assert.equal(linkState(now, { lastBeatAt: now - 1_000, closed: false }), "connected");
	assert.equal(linkState(now, { lastBeatAt: now - AI_WINDOW_STALE_MS - 1, closed: false }), "lost");
	assert.equal(linkState(now, { lastBeatAt: now, closed: true }), "lost");
});

test("a call reaches the handler, progress events come back tied to it, and the result resolves", async () => {
	const [a, b] = pair();
	const host = createRpcPeer(b, {
		"llm.load": async (params, ctx) => {
			ctx.emit("progress", { pct: 50, message: "half" });
			return { modelId: (params as { modelId: string }).modelId, contextSize: 4096 };
		},
	});
	const tab = createRpcPeer(a, {});
	const seen: unknown[] = [];
	const res = await tab.call<{ modelId: string; contextSize: number }>(
		"llm.load",
		{ modelId: "gemma3-270m-it" },
		{ onEvent: (ev) => seen.push(ev.data) },
	);
	assert.deepEqual(res, { modelId: "gemma3-270m-it", contextSize: 4096 });
	assert.deepEqual(seen, [{ pct: 50, message: "half" }]);
	host.close();
	tab.close();
});

test("an unknown method and a throwing handler reject with the message; calls are correlated by id", async () => {
	const [a, b] = pair();
	const host = createRpcPeer(b, {
		slow: () => new Promise((r) => setTimeout(() => r("slow"), 5)),
		fast: () => "fast",
		boom: () => {
			throw new Error("no model");
		},
	});
	const tab = createRpcPeer(a, {});
	const [slow, fast] = await Promise.all([tab.call("slow"), tab.call("fast")]);
	assert.equal(slow, "slow");
	assert.equal(fast, "fast");
	await assert.rejects(tab.call("nope"), /Unknown method: nope/);
	await assert.rejects(tab.call("boom"), /no model/);
	host.close();
	tab.close();
});

test("untied events reach the peer's onEvent; both ends can call each other", async () => {
	const [a, b] = pair();
	const beats: unknown[] = [];
	const tab = createRpcPeer(a, { ping: () => "pong" }, { onEvent: (ev) => beats.push(ev) });
	const host = createRpcPeer(b, {});
	host.emit("heartbeat", { measuredBytes: 123 });
	await tick();
	assert.deepEqual(beats, [{ event: "heartbeat", data: { measuredBytes: 123 } }]);
	assert.equal(await host.call("ping"), "pong");
	host.close();
	tab.close();
});

test("closing rejects every pending call, aborts served work, and later calls fail fast", async () => {
	const [a, b] = pair();
	let aborted = false;
	const host = createRpcPeer(b, {
		forever: (_p, ctx) =>
			new Promise((_r, reject) => {
				ctx.signal.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				});
			}),
	});
	const tab = createRpcPeer(a, {});
	const pending = tab.call("forever");
	await tick();
	tab.close("gone");
	await assert.rejects(pending, (e: unknown) => e instanceof RpcClosedError && /gone/.test((e as Error).message));
	assert.equal(tab.closed, true);
	await assert.rejects(tab.call("forever"), RpcClosedError);
	host.close();
	assert.equal(aborted, true, "the host aborts work it was serving when it closes");
});

test("an aborted call sends a cancel so the host stops that request", async () => {
	const [a, b] = pair();
	let aborted = false;
	const host = createRpcPeer(b, {
		forever: (_p, ctx) =>
			new Promise((_r, reject) => {
				ctx.signal.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				});
			}),
	});
	const tab = createRpcPeer(a, {});
	const ctl = new AbortController();
	const p = tab.call("forever", undefined, { signal: ctl.signal });
	await tick();
	ctl.abort();
	await assert.rejects(p, /Stopped/);
	await tick();
	await tick();
	assert.equal(aborted, true);
	host.close();
	tab.close();
});

test("COOP/COEP are served on /ai-window and nowhere an iframe route could inherit them", async () => {
	const { pageHeadersFor } = await import("../src/site-rules");
	const ai = pageHeadersFor("/ai-window");
	assert.equal(ai["Cross-Origin-Opener-Policy"], "same-origin");
	assert.equal(ai["Cross-Origin-Embedder-Policy"], "require-corp");
	for (const path of ["/", "/ai-window/x", "/ext/media/editor/t1", "/ext/social", "/host/editor", "/app/media/editor/t1", "/guest", "/recorder"]) {
		const headers = pageHeadersFor(path);
		assert.equal(headers["Cross-Origin-Opener-Policy"], undefined, path);
		assert.equal(headers["Cross-Origin-Embedder-Policy"], undefined, `${path}: a page a frame could hold never gets COEP`);
	}
	// One place sets them, and the static files' rules (vite.config.mts) never do.
	assert.equal(read("src/site-rules.ts").match(/headers\["Cross-Origin-Embedder-Policy"\]/g)?.length, 1);
	assert.doesNotMatch(read("vite.config.mts"), /Cross-Origin-(Opener|Embedder)-Policy/);
});

test("the engine factory hands out the window backend while the window is connected", () => {
	const engine = read("lib/llm/engine.ts");
	assert.match(engine, /if \(id !== "remote" && isAiWindowConnected\(\)\) return new AiWindowBackend\(id\);/);
	assert.match(engine, /import \{ isAiWindowConnected \} from "\.\.\/browser-ai\/ai-window";/);
	const backend = read("lib/llm/backends/ai-window-backend.ts");
	assert.match(backend, /aiWindowCall<LlmLoadResult>\(\s*"llm\.load"/);
	assert.match(backend, /aiWindowCall<string>\("llm\.complete"/);
	// ai-window.ts must not import the engine (the engine imports it).
	assert.ok(!/from "\.\.\/llm-engine"|from "@\/lib\/llm\/engine"/.test(read("lib/browser-ai/ai-window.ts")));
});

test("wllama takes its thread count from the probe instead of a literal", () => {
	const src = read("lib/llm/backends/wllama-backend.ts");
	assert.ok(!/n_threads:\s*1\b/.test(src), "no literal n_threads: 1");
	assert.match(src, /threadsFor\(\{/);
	assert.match(src, /n_threads: threads/);
});

test("the page, the host and the tab guard the origin on every message", () => {
	assert.match(read("src/routes/ai-window.tsx"), /AiWindowHostView/);
	const host = read("lib/browser-ai/ai-window-host.ts");
	assert.match(host, /if \(ev\.origin !== window\.location\.origin\) return;/);
	assert.match(host, /opener\.postMessage\(\{ type: HELLO[^)]*\}, window\.location\.origin\)/);
	const tab = read("lib/browser-ai/ai-window.ts");
	assert.match(tab, /if \(ev\.origin !== window\.location\.origin\) return;/);
	assert.match(tab, /ev\.source !== win/);
	assert.match(tab, /win\.postMessage\(\{ type: CONNECT \}, window\.location\.origin, \[channel\.port2\]\)/);
	// Losing the window frees the tab's LLM entry so the next acquire loads locally.
	assert.match(tab, /manager\.unload\("llm", \{ force: true, reason \}\)/);
});

test("presence reports the link and isolation; the status panel offers the window; the boot reminds on 'always'", () => {
	const presence = read("app/(workspace)/workspace/media/components/use-page-presence.ts");
	assert.match(presence, /out\.aiWindow = aiWindowConnected\?\.\(\) === true;/);
	assert.match(presence, /out\.isolated = /);
	const status = read("packages/actioneditor-editor/components/browser-ai/BrowserAiStatus.tsx");
	assert.match(status, /<AiWindowControls \/>/);
	assert.match(status, /openAiWindow\(\)/);
	assert.match(status, /aiWindow: e\.target\.value/);
	const boot = read("packages/actioneditor-editor/components/browser-ai/BrowserAiBoot.tsx");
	assert.match(boot, /pref\?\.aiWindow === "always"/);
	assert.match(read("lib/browser-ai/types.ts"), /\| "ai-window"$/m);
});
