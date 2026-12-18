/**
 * The desktop app as a place work runs (desktop/src/node-host.ts):
 * a browser links with the app's one-time link,
 * reaches it straight, and, signed in, finds the app's new tunnel address on
 * the account when the old one stops answering, at most once an hour.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { mergeAccountRoutes, parseAccountRoutes } from "../lib/browser-ai/account-route-fields";
import { LinkNode, type ToolFn } from "../lib/node-link/node";
import { fileNodeState } from "../lib/node-link/node/files";
import { serveNode } from "../lib/node-link/node/http";
import { pairingLink } from "../lib/node-link/pairing";
import {
	MACHINE_ADDRESSES_MAX,
	PEER_WORK_TOOL,
	parseMachineAddresses,
	parseMachineAddressesText,
	validMachineUrl,
	withMachineAddress,
} from "../lib/node-link/router";

const read = (p: string) => readFileSync(path.join(process.cwd(), p), "utf8");

// ---- a browser's storage, enough for lib/node-link/browser-spaces.ts

const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => void store.set(k, String(v)),
	removeItem: (k: string) => void store.delete(k),
};
(globalThis as Record<string, unknown>).window = globalThis;
(globalThis as Record<string, unknown>).dispatchEvent ??= () => true;
const idbData = new Map<string, unknown>();
function request<T>(fn: () => T) {
	const req: { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void } = {};
	setTimeout(() => {
		req.result = fn();
		req.onupgradeneeded?.();
		req.onsuccess?.();
	});
	return req;
}
(globalThis as Record<string, unknown>).indexedDB = {
	open: () =>
		request(() => ({
			createObjectStore: () => undefined,
			close: () => undefined,
			transaction: () => {
				const tx: { oncomplete?: () => void; objectStore: () => unknown } = {
					objectStore: () => ({
						get: (k: string) => request(() => idbData.get(k)),
						put: (v: unknown, k: string) =>
							request(() => {
								idbData.set(k, v);
								setTimeout(() => tx.oncomplete?.());
								return k;
							}),
					}),
				};
				return tx;
			},
		})),
};

// Loaded after the storage stand-ins above are in place.
let spaces!: typeof import("../lib/node-link/browser-spaces");
before(async () => {
	spaces = await import("../lib/node-link/browser-spaces");
});

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
after(async () => {
	for (const c of closers) await c().catch(() => undefined);
	for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/** The app's node, as node-host.ts builds it, with a stand-in for the editor's tools. */
async function desktopApp() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-node-"));
	dirs.push(dir);
	const tools: Record<string, ToolFn> = { translate: async ({ args }) => ({ result: { text: `[fr] ${(args as { text: string }).text}` } }) };
	const node = new LinkNode({ ...(await fileNodeState(dir)), name: "studio-mac", kind: "desktop", tools, status: () => ({ ready: true }) });
	node.start();
	const served = await serveNode(async (req) => (new URL(req.url).pathname === "/healthz" ? new Response("ok") : node.handle(req)));
	closers.push(async () => {
		await node.stop();
		await served.close();
	});
	return { node, served };
}

test("account addresses: https origins only, newest first, capped, set and taken out", () => {
	assert.equal(validMachineUrl("https://a-b.trycloudflare.com"), "https://a-b.trycloudflare.com");
	assert.equal(validMachineUrl("https://a-b.trycloudflare.com/"), "https://a-b.trycloudflare.com");
	for (const bad of ["http://a.trycloudflare.com", "https://u:p@a.com", "https://a.com/x", "https://a.com/?q=1", "javascript:alert(1)", 5, null]) {
		assert.equal(validMachineUrl(bad), null, String(bad));
	}
	const many: Record<string, unknown> = {};
	for (let i = 0; i < MACHINE_ADDRESSES_MAX + 5; i++) many[`n${i}`] = { u: `https://m${i}.trycloudflare.com`, t: 1000 + i };
	many["bad id!"] = { u: "https://x.trycloudflare.com", t: 9e12 };
	many.nourl = { t: 5 };
	const parsed = parseMachineAddresses(many);
	assert.equal(Object.keys(parsed).length, MACHINE_ADDRESSES_MAX);
	assert.equal(Object.keys(parsed)[0], `n${MACHINE_ADDRESSES_MAX + 4}`);
	assert.equal(parsed.n0, undefined);

	let text = withMachineAddress(null, "abc", "https://one.trycloudflare.com", 10);
	text = withMachineAddress(text, "def", "https://two.trycloudflare.com", 20);
	assert.deepEqual(Object.keys(parseMachineAddressesText(text)), ["def", "abc"]);
	text = withMachineAddress(text, "abc", null);
	assert.deepEqual(parseMachineAddressesText(text), { def: { u: "https://two.trycloudflare.com", t: 20 } });
	assert.deepEqual(parseMachineAddressesText("not json"), {});
});

test("account addresses: kept on the account with the other Where work runs rows, invalid entries dropped", () => {
	const value = JSON.stringify({ abc: { u: "https://one.trycloudflare.com", t: 10 }, bad: { u: "http://x", t: 1 } });
	const routes = parseAccountRoutes({ peerAddresses: value });
	assert.deepEqual(parseMachineAddressesText(routes.peerAddresses), { abc: { u: "https://one.trycloudflare.com", t: 10 } });
	assert.equal(parseAccountRoutes({ peerAddresses: "{}" }).peerAddresses, undefined);
	assert.ok(typeof mergeAccountRoutes === "function");
});

test("linking: the app's one-time link joins this browser, once, and the app runs its jobs", async () => {
	store.clear();
	const { node, served } = await desktopApp();
	const link = pairingLink("https://www.actioneditor.com", node.invite(served.url, ["translate"]));
	const linked = await spaces.linkMachine(link, "laptop browser");
	assert.equal(linked.kind, "desktop");
	assert.equal(linked.nodeId, node.nodeId);
	assert.equal(linked.url, served.url);
	assert.equal(node.opts.trust.list().length, 1);
	// The same link again is refused.
	await assert.rejects(spaces.linkMachine(link), spaces.MachineLinkError);
	// Not a link at all.
	await assert.rejects(spaces.linkMachine("https://example.com/#nothing"), spaces.MachineLinkError);
	// Linked again (a new link), the app keeps one entry.
	await spaces.linkMachine(pairingLink("https://www.actioneditor.com", node.invite(served.url, ["translate"])));
	assert.equal(spaces.linkedSpaces().filter((s) => s.nodeId === node.nodeId).length, 1);

	const hello = await spaces.wakeSpace(linked, { timeoutMs: 10_000 });
	assert.equal(hello.nodeId, node.nodeId);
	assert.deepEqual(hello.tools, ["translate"]);
});

test("addresses: a desktop app over its tunnel moves to the account's address, asked at most once an hour", async () => {
	store.clear();
	const id = "d".repeat(26);
	spaces.saveLinkedSpace({ url: "https://old.trycloudflare.com", nodeId: id, name: "studio-mac", kind: "desktop" });
	spaces.saveLinkedSpace({ url: "http://127.0.0.1:47633", nodeId: "e".repeat(26), name: "here", kind: "desktop" });
	const account = { text: withMachineAddress(null, id, "https://new.trycloudflare.com", 5) };
	let asked = 0;
	spaces.setMachineAddressLookup(async () => {
		asked++;
		return account.text;
	});
	const t0 = 10 * 60 * 60_000;
	assert.equal(await spaces.lookUpMachineAddress(id, t0), "https://new.trycloudflare.com");
	assert.equal(await spaces.lookUpMachineAddress(id, t0 + 30 * 60_000), null);
	assert.equal(asked, 1);
	assert.equal(await spaces.lookUpMachineAddress(id, t0 + spaces.ADDRESS_LOOKUP_EVERY_MS), "https://new.trycloudflare.com");
	assert.equal(asked, 2);

	// Adopted when the account's copy arrives; the app on this computer keeps its fixed address.
	account.text = withMachineAddress(account.text, "e".repeat(26), "https://elsewhere.trycloudflare.com", 6);
	assert.equal(spaces.adoptMachineAddresses(account.text), true);
	const list = spaces.linkedSpaces();
	assert.equal(list.find((s) => s.nodeId === id)?.url, "https://new.trycloudflare.com");
	assert.equal(list.find((s) => s.nodeId === "e".repeat(26))?.url, "http://127.0.0.1:47633");
	assert.equal(spaces.adoptMachineAddresses(account.text), false);
	spaces.setMachineAddressLookup(null);
});

test("addresses: an unanswered tunnel address is looked up on the account, then the app is reached there", async () => {
	store.clear();
	const { node, served } = await desktopApp();
	const linked = await spaces.linkMachine(pairingLink("https://www.actioneditor.com", node.invite(served.url, ["translate"])));
	// The app restarted its tunnel: the browser still has the old address; the account has the new one.
	const oldUrl = "https://old-tunnel.trycloudflare.com";
	const newUrl = "https://new-tunnel.trycloudflare.com";
	spaces.updateLinkedSpace(linked.url, () => ({ url: oldUrl }));
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith(oldUrl)) throw new TypeError("fetch failed");
		if (url.startsWith(newUrl)) {
			const to = served.url + url.slice(newUrl.length);
			return realFetch(input instanceof Request ? new Request(to, input) : to, init);
		}
		return realFetch(input, init);
	}) as typeof fetch;
	let asked = 0;
	spaces.setMachineAddressLookup(async () => {
		asked++;
		return withMachineAddress(null, node.nodeId, newUrl);
	});
	try {
		const entry = spaces.linkedSpaces().find((s) => s.nodeId === node.nodeId);
		assert.ok(entry);
		const hello = await spaces.wakeSpace(entry, { timeoutMs: 60_000 });
		assert.equal(hello.nodeId, node.nodeId);
		assert.equal(asked, 1);
		assert.equal(entry.url, newUrl);
		assert.equal(spaces.linkedSpaces().find((s) => s.nodeId === node.nodeId)?.url, newUrl);
	} finally {
		globalThis.fetch = realFetch;
		spaces.setMachineAddressLookup(null);
	}
});

test("desktop app: listens on this computer only, takes the router's tools, every call checked", () => {
	const src = read("desktop/src/node-host.ts");
	assert.match(src, /srv\.listen\(NODE_PORT, "127\.0\.0\.1"/);
	for (const tool of Object.values(PEER_WORK_TOOL)) assert.ok(src.includes(`"${tool}"`), tool);
	assert.ok(src.includes('"editor_export_video"') && src.includes('"editor_captions_from_audio"'));
	const handlers = src.split('ipcMain.handle("desktop:node-').slice(1);
	assert.equal(handlers.length, 6);
	for (const h of handlers) assert.match(h.slice(0, 200), /trustedSender\(event\)/);
	// Jobs run in their own hidden window and storage, never in the person's editor.
	assert.match(src, /PARTITION = "persist:node-jobs"/);
	assert.match(src, /show: false/);
	// Off until switched on.
	assert.match(src, /if \(!saved\.enabled\) return;/);
	// The desktop keeps nothing in the browser's Hugging Face bucket.
	assert.match(read("packages/actioneditor-editor/services/space-render.ts"), /space\.kind !== "desktop"/);
	// A signed-in editor saves the tunnel's address; lookups only through the account read.
	const settings = read("packages/actioneditor-editor/stores/settings-store.ts");
	assert.match(settings, /setBrowserAiRoutes\(\{ peerAddresses: withMachineAddress/);
	assert.match(settings, /setMachineAddressLookup\(async \(\) => \{[\s\S]{0,120}const signedIn = getEditorHost\(\)\.storage\.account;\s*if \(!signedIn\) return null;/);
});

test("desktop app: the job window pairs, and a refused /api/ address does not refuse where it redirects", () => {
	// The app leaves the agent question out (it is its own bridge), except in its job window,
	// which EditorTab marks before the page loads: without it the window never pairs.
	const page = read("components/guest-editor/guest-editor-page.tsx");
	assert.match(page, /agentBridgeEnabled\(\) \|\| desktopJobWindow\(\) \? <AgentConnect \/> : null/);
	assert.match(page, /process\.env\.PUBLIC_DESKTOP === "1" && typeof window !== "undefined" && \(window as \{ __askRemotePerson\?: boolean \}\)\.__askRemotePerson === true/);
	assert.match(read("workers/browser-editor-space/node-direct/editor-tab.ts"), /window\.__askRemotePerson=true/);
	// As in Playwright, routes see a request's first address only: Hugging Face redirects model
	// files to huggingface.co/api/resolve-cache/…, which EditorTab's /api/ route would refuse.
	const src = read("desktop/src/node-host.ts");
	assert.match(src, /const redirected = this\.seen\.has\(details\.id\);/);
	assert.match(src, /const route = u && !redirected \? this\.routes\.find/);
	assert.match(src, /webRequest\.onCompleted\(done\)/);
	assert.match(src, /webRequest\.onErrorOccurred\(done\)/);
});

test("desktop app: link and wake texts are translated, and the app's texts name the app, not a Space", () => {
	const spaces = read("lib/node-link/browser-spaces.ts");
	assert.doesNotMatch(spaces, /new (?:MachineLinkError|SpaceSetupError)\("/);
	assert.doesNotMatch(spaces, /["`][^"`\n]*(?:AE_TRUSTED_KEYS variable|Waking your Space|did not get ready in time)/);
	assert.match(spaces, /libraryTextText\(`machineLink\.\$\{desktop \? "app" : "space"\}\.\$\{key\}`/);
	for (const loc of ["en", "es", "fr", "it", "pt", "hi", "ja", "zh"]) {
		const m = JSON.parse(read(`lib/i18n/messages/${loc}/libraryText.json`)).machineLink;
		const keys = ["unreachable", "notFound", "different", "starting", "wrongKey", "unknownBrowser", "notReady", "notReadyWhy", "waking"];
		for (const k of ["notALink", "linkUsed", "noAnswer", "wrongMachine", "foundNewAddress"]) assert.ok(m[k], `${loc} ${k}`);
		for (const k of keys) {
			assert.ok(m.space[k] && m.app[k], `${loc} ${k}`);
			assert.doesNotMatch(m.app[k], /Space|AE_TRUSTED_KEYS|AE_NODE_KEY/, `${loc} app.${k}`);
		}
	}
});
