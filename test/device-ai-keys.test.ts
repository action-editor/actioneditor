/**
 * A person's own AI key kept on this device (lib/llm/own-keys/device.ts, here.ts, unlock.ts):
 * in the browser's vault behind the master password, asked of the provider by the tab itself.
 *
 * What must hold:
 *  - The key is checked and used from the tab. No request goes to our own origin, and the key
 *    is in no storage but the vault (encrypted), in no error and in no choice record.
 *  - Claude takes requests from a browser only with its browser header: sent on this path,
 *    never on the server's. Gemini's revision header is left off in a browser.
 *  - A guest uses a device key for work and for the AI Director without one `/api/` request.
 *  - A choice made on the device wins on the device. Queued jobs never hear of a device key.
 *  - A locked vault asks a person who started the work, once, and never for idle work.
 *  - Reset deletes the keys, the password and the device's choices.
 *
 * The vault is the real one (services/secure-storage.ts) with Node's WebCrypto, over a small
 * in-memory IndexedDB below. `fetch` is a stand-in that records every request.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { anthropicProvider } from "../integrations/anthropic";
import { geminiProvider } from "../integrations/gemini";
import { completeDirectorPrompt, setDirectorTurn } from "../lib/ai-director/director-complete";
import { getDirectorModelChoice, setDirectorModelChoice } from "../lib/ai-director/model-choice";
import { browserModelAnswering } from "../lib/ai-director/agent-loop";
import {
	_resetOwnKeyRoutesForTests,
	isOwnKeyGone,
	ownKeyAnswers,
	ownKeyChoiceFor,
	ownKeyLeaseWanted,
	ownKeySyncChoice,
	openOwnKeyRoute,
} from "../lib/browser-ai/own-key-route";
import { setEditorSessionMode } from "../lib/editor/session";
import { OwnKeyError, setOwnKeysState } from "../lib/llm/own-keys/client";
import {
	_setDeviceVaultForTests,
	DEVICE_KEYS_STORAGE,
	deviceKeysStateSync,
	listDeviceKeyModels,
	loadDeviceKeys,
	lockDeviceVault,
	removeDeviceKey,
	resetDeviceKeys,
	saveDeviceKey,
	saveDeviceKeyUses,
} from "../lib/llm/own-keys/device";
import { _resetOwnKeysHereForTests, ownKeyHere, resolveOwnKeyHere } from "../lib/llm/own-keys/here";
import { forgetRefusedParts } from "../lib/llm/own-keys/provider";
import {
	_resetUnlockAsksForTests,
	answerUnlockAsk,
	forgetUnlockDeclines,
	registerUnlockAsker,
	subscribeUnlockAsks,
	unlockAskFor,
} from "../lib/llm/own-keys/unlock";
import * as vault from "../packages/actioneditor-editor/services/secure-storage";

// ─── A small IndexedDB: only what the vault uses ─────────────────────────────

type Row = Record<string, unknown> & { id: string };
const databases = new Map<string, Map<string, Map<string, Row>>>();
/** Open connections by database, so a delete can tell them to let go (as a browser does). */
const connections = new Map<string, Set<{ onversionchange: (() => void) | null }>>();

function request<T>(run: () => T): { result?: T; error: Error | null; onsuccess: (() => void) | null; onerror: (() => void) | null } {
	const req: { result?: T; error: Error | null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
		error: null,
		onsuccess: null,
		onerror: null,
	};
	queueMicrotask(() => {
		try {
			req.result = run();
			req.onsuccess?.();
		} catch (err) {
			req.error = err as Error;
			req.onerror?.();
		}
	});
	return req;
}

const fakeIndexedDB = {
	open(name: string) {
		const fresh = !databases.has(name);
		const stores = databases.get(name) ?? new Map<string, Map<string, Row>>();
		databases.set(name, stores);
		const db = {
			objectStoreNames: { contains: (store: string) => stores.has(store) },
			createObjectStore: (store: string) => void stores.set(store, new Map()),
			transaction: (store: string) => ({
				objectStore: () => {
					// Read through the name each time: a deleted database has no rows for an old connection.
					const rows = databases.get(name) === stores ? stores.get(store) : undefined;
					if (!rows) throw new Error(`no store ${store}`);
					return {
						get: (id: string) => request(() => rows.get(id)),
						put: (row: Row) => request(() => void rows.set(row.id, structuredClone(row))),
						delete: (id: string) => request(() => void rows.delete(id)),
						getAll: () => request(() => [...rows.values()]),
					};
				},
			}),
			close: () => void connections.get(name)?.delete(db),
			onclose: null,
			onversionchange: null as (() => void) | null,
		};
		connections.set(name, (connections.get(name) ?? new Set()).add(db));
		const req: { result: typeof db; error: null; onsuccess: (() => void) | null; onerror: null; onupgradeneeded: ((e: unknown) => void) | null } = {
			result: db,
			error: null,
			onsuccess: null,
			onerror: null,
			onupgradeneeded: null,
		};
		queueMicrotask(() => {
			if (fresh) req.onupgradeneeded?.({ target: req });
			req.onsuccess?.();
		});
		return req;
	},
	deleteDatabase(name: string) {
		return request(() => {
			// A connection still open hears "versionchange" and closes; the vault locks when it does.
			for (const db of [...(connections.get(name) ?? [])]) db.onversionchange?.();
			databases.delete(name);
		});
	},
};

/** Every byte the vault holds, as text: the place a key in the clear would show. */
function vaultBytes(): string {
	const out: string[] = [];
	for (const stores of databases.values()) {
		for (const rows of stores.values()) {
			for (const row of rows.values()) {
				for (const value of Object.values(row)) {
					out.push(value instanceof ArrayBuffer ? Buffer.from(value).toString("latin1") : ArrayBuffer.isView(value) ? Buffer.from(value.buffer).toString("latin1") : String(value));
				}
			}
		}
	}
	return out.join("\n");
}

// ─── The page ────────────────────────────────────────────────────────────────

type Call = { url: string; method: string; headers: Headers; body: Record<string, unknown> | null };
type Reply = { status: number; body: unknown };

const g = globalThis as unknown as { window?: Record<string, unknown>; indexedDB?: unknown; fetch: typeof fetch };
const realFetch = g.fetch;
const local = new Map<string, string>();
const DIRECTOR_KEY = "ec.directorModel";
const PASSWORD = "correct horse battery";
const CLAUDE_KEY = "sk-ant-api03-DEVICEaaaaBBBBccccDDDDeeee9876";
const GEMINI_KEY = "AIzaSyDEVICE-aaaaBBBBccccDDDDeeeeFFFF5432";

const CLAUDE_MODELS = { data: [{ type: "model", id: "claude-test-1", display_name: "Claude Test" }], has_more: false, last_id: "claude-test-1" };
const CLAUDE_ANSWER = (text: string) => ({ content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } });
const GEMINI_MODELS = { models: [{ name: "models/gemini-test-1", displayName: "Gemini Test", supportedGenerationMethods: ["generateContent"] }] };
const GEMINI_ANSWER = (text: string) => ({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text }] }], usage: { total_input_tokens: 3, total_output_tokens: 2 } });

/** A fresh page: empty vault, empty storage, and a fetch that answers by host and path. */
function page(routes: Record<string, Reply | ((call: Call) => Reply)>, opts: { guest?: boolean; box?: boolean } = {}): Call[] {
	const calls: Call[] = [];
	databases.clear();
	connections.clear();
	local.clear();
	g.indexedDB = fakeIndexedDB;
	g.window = {
		localStorage: {
			getItem: (k: string) => local.get(k) ?? null,
			setItem: (k: string, v: string) => void local.set(k, String(v)),
			removeItem: (k: string) => void local.delete(k),
		},
		location: { pathname: opts.guest ? "/guest" : "/workspace/media", origin: "https://actioneditor.com" },
		...(opts.box ? { __isSaladWorker: true } : {}),
	};
	setEditorSessionMode(opts.guest ? "guest" : "account");
	setOwnKeysState(null);
	_setDeviceVaultForTests(vault);
	_resetOwnKeysHereForTests();
	_resetUnlockAsksForTests();
	_resetOwnKeyRoutesForTests();
	g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const call: Call = {
			url,
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
		};
		calls.push(call);
		const key = url.split("?")[0];
		const reply = routes[key];
		if (!reply) throw new Error(`unexpected fetch: ${url}`);
		const answer = typeof reply === "function" ? reply(call) : reply;
		return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch;
	return calls;
}

async function leave(): Promise<void> {
	vault.lockSession();
	await vault.resetSecureStorage().catch(() => {});
	g.fetch = realFetch;
	setDirectorTurn(null);
	setOwnKeysState(null);
	setEditorSessionMode("account");
	_setDeviceVaultForTests(null);
	_resetOwnKeysHereForTests();
	_resetUnlockAsksForTests();
	_resetOwnKeyRoutesForTests();
	forgetRefusedParts();
	// Let the reads the reset started finish, then have the vault let go of its connection.
	await new Promise((resolve) => setTimeout(resolve, 5));
	for (const open of connections.values()) for (const db of [...open]) db.onversionchange?.();
	delete g.window;
	delete g.indexedDB;
}

/** Nothing went to our own origin: every request is to a provider's own host. */
function assertOnlyProviders(calls: Call[]): void {
	for (const call of calls) {
		assert.match(call.url, /^https:\/\/(api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com)\//, `a request left for ${call.url}`);
		assert.doesNotMatch(call.url, /\/api\//, `a request went to one of our routes: ${call.url}`);
	}
}

async function thrown(run: () => Promise<unknown>): Promise<Error> {
	try {
		await run();
	} catch (err) {
		return err as Error;
	}
	throw new Error("expected a failure");
}

const CLAUDE = { "https://api.anthropic.com/v1/models": { status: 200, body: CLAUDE_MODELS }, "https://api.anthropic.com/v1/messages": { status: 200, body: CLAUDE_ANSWER("from the tab") } };

/** A Claude key on this device, chosen for these uses, vault open. */
async function withClaude(uses: Array<"director" | "clipping" | "contentWriting" | "svgGraphics">): Promise<void> {
	await vault.setupMasterPassword(PASSWORD);
	await saveDeviceKey("anthropic", CLAUDE_KEY);
	await saveDeviceKeyUses(Object.fromEntries(uses.map((use) => [use, { provider: "anthropic", model: "claude-test-1" }])));
}

// ─── Kept on the device, asked from the tab ──────────────────────────────────

test("a device key is checked from the tab, kept only in the vault, and answers with no request to our origin", async () => {
	const calls = page(CLAUDE);
	try {
		// Nothing can be kept before the master password is set.
		const early = await thrown(() => saveDeviceKey("anthropic", CLAUDE_KEY));
		assert.ok(early instanceof OwnKeyError);
		assert.equal(calls.length, 0, "a locked vault is found out before the provider is asked");

		await vault.setupMasterPassword(PASSWORD);
		const state = await saveDeviceKey("anthropic", `  ${CLAUDE_KEY}  `);
		assert.equal(calls.length, 1, "the key is checked once, with the provider");
		assert.equal(calls[0].url, "https://api.anthropic.com/v1/models?limit=1000");
		assert.equal(calls[0].headers.get("x-api-key"), CLAUDE_KEY);
		const claude = state.providers.find((p) => p.id === "anthropic");
		assert.deepEqual({ connected: claude?.connected, hint: claude?.hint, status: claude?.status }, { connected: true, hint: "9876", status: "ok" });
		assert.equal(state.unlocked, true);

		// Encrypted in the vault; nowhere else in this browser.
		assert.ok(!vaultBytes().includes(CLAUDE_KEY), "the vault holds the key in the clear");
		assert.ok(!vaultBytes().includes(CLAUDE_KEY.slice(0, 16)));
		assert.equal(await vault.getSecret("ai-key:anthropic"), CLAUDE_KEY);
		await saveDeviceKeyUses({ clipping: { provider: "anthropic", model: "claude-test-1" } });
		const stored = [...local.entries()].map(([k, v]) => `${k}=${v}`).join("\n");
		assert.ok(local.has(DEVICE_KEYS_STORAGE), "the device's choices are kept in this browser's storage");
		assert.ok(!stored.includes(CLAUDE_KEY) && !stored.includes("sk-ant"), "the key is in localStorage");
		assert.deepEqual(JSON.parse(local.get(DEVICE_KEYS_STORAGE) ?? "{}").uses.clipping, { provider: "anthropic", model: "claude-test-1" });

		// The models come from the tab too.
		assert.deepEqual(await listDeviceKeyModels("anthropic"), [{ id: "claude-test-1", label: "Claude Test" }]);

		// One answer: straight to the provider, with the browser header and no cookies.
		const answer = ownKeyHere("clipping");
		assert.deepEqual(answer, { provider: "anthropic", model: "claude-test-1", place: "device" });
		const route = openOwnKeyRoute("clipping", answer as NonNullable<typeof answer>);
		assert.equal(await route.complete("find clips", { maxTokens: 50 }), "from the tab");
		route.close();
		const sent = calls[calls.length - 1];
		assert.equal(sent.url, "https://api.anthropic.com/v1/messages");
		assert.equal(sent.headers.get("anthropic-dangerous-direct-browser-access"), "true");
		assert.equal(sent.headers.get("x-api-key"), CLAUDE_KEY);
		assertOnlyProviders(calls);
	} finally {
		await leave();
	}
});

test("a key the provider refuses is not kept, and a wrong-looking key is not sent anywhere", async () => {
	const calls = page({ "https://api.anthropic.com/v1/models": { status: 401, body: { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${CLAUDE_KEY}` } } } });
	try {
		await vault.setupMasterPassword(PASSWORD);
		const shape = await thrown(() => saveDeviceKey("anthropic", "hunter2"));
		assert.ok(shape instanceof OwnKeyError);
		assert.equal(calls.length, 0);
		const refused = await thrown(() => saveDeviceKey("anthropic", CLAUDE_KEY));
		assert.ok(refused instanceof OwnKeyError);
		assert.equal((refused as OwnKeyError).code, "key_refused");
		assert.equal(await vault.getSecret("ai-key:anthropic"), null);
		assert.equal(deviceKeysStateSync()?.providers.find((p) => p.id === "anthropic")?.connected, false);
		// The provider echoed the key in its error: it is not in ours.
		for (const err of [shape, refused]) {
			const all = `${err.message}\n${err.stack ?? ""}\n${JSON.stringify(err)}`;
			assert.ok(!all.includes(CLAUDE_KEY) && !all.includes(CLAUDE_KEY.slice(0, 14)), "the key is in a thrown error");
		}
	} finally {
		await leave();
	}
});

test("the key is in no error an answer throws, and a refused key stops answering until it is replaced", async () => {
	let refuse = false;
	const calls = page({
		"https://api.anthropic.com/v1/models": { status: 200, body: CLAUDE_MODELS },
		"https://api.anthropic.com/v1/messages": () =>
			refuse
				? { status: 401, body: { type: "error", error: { type: "authentication_error", message: `key ${CLAUDE_KEY} was revoked` } } }
				: { status: 529, body: { type: "error", error: { type: "overloaded_error", message: `overloaded while serving ${CLAUDE_KEY}` } } },
	});
	try {
		await withClaude(["contentWriting"]);
		const answer = ownKeyHere("contentWriting");
		assert.equal(answer?.place, "device");
		const route = openOwnKeyRoute("contentWriting", answer as NonNullable<typeof answer>);
		const busy = await thrown(() => route.complete("write"));
		assert.ok(busy instanceof OwnKeyError);
		assert.equal(isOwnKeyGone(busy), false, "a busy provider is not a lost key");
		refuse = true;
		const gone = await thrown(() => route.complete("write"));
		assert.ok(isOwnKeyGone(gone));
		assert.match(gone.message, /^Claude \(Anthropic\) refused your AI key/);
		const asked = calls.length;
		assert.ok(isOwnKeyGone(await thrown(() => route.complete("write"))));
		assert.equal(calls.length, asked, "a lost key is not asked again in the same job");
		route.close();
		for (const err of [busy, gone]) {
			const all = `${err.message}\n${err.stack ?? ""}\n${JSON.stringify(err)}`;
			assert.ok(!all.includes(CLAUDE_KEY) && !all.includes(CLAUDE_KEY.slice(0, 14)), "the key is in a thrown error");
		}
		// Refused: the choice record says so (without the key), and the use falls back.
		await loadDeviceKeys(true);
		assert.equal(deviceKeysStateSync()?.providers.find((p) => p.id === "anthropic")?.status, "refused");
		assert.ok(!(local.get(DEVICE_KEYS_STORAGE) ?? "").includes(CLAUDE_KEY));
		assert.equal(ownKeyHere("contentWriting"), null);
		assertOnlyProviders(calls);
	} finally {
		await leave();
	}
});

// ─── The browser's headers ───────────────────────────────────────────────────

test("Claude's browser header is sent from the tab and never from the server; Gemini's revision header only from the server", async () => {
	const calls = page({
		...CLAUDE,
		"https://generativelanguage.googleapis.com/v1beta/models": { status: 200, body: GEMINI_MODELS },
		"https://generativelanguage.googleapis.com/v1beta/interactions": { status: 200, body: GEMINI_ANSWER("hi") },
	});
	try {
		const HEADER = "anthropic-dangerous-direct-browser-access";
		// The server's adapter: what /api/llm/own-key/complete and the queued jobs use.
		await anthropicProvider.listModels(CLAUDE_KEY);
		await anthropicProvider.complete(CLAUDE_KEY, "claude-test-1", { prompt: "p" });
		assert.deepEqual(calls.map((c) => c.headers.get(HEADER)), [null, null]);
		// The tab's.
		assert.ok(anthropicProvider.inBrowser, "Claude has a browser adapter");
		await anthropicProvider.inBrowser.listModels(CLAUDE_KEY);
		await anthropicProvider.inBrowser.complete(CLAUDE_KEY, "claude-test-1", { prompt: "p" });
		assert.deepEqual(calls.slice(2).map((c) => c.headers.get(HEADER)), ["true", "true"]);
		assert.equal(calls[3].headers.get("anthropic-version"), calls[1].headers.get("anthropic-version"));
		assert.deepEqual(calls[3].body, calls[1].body, "the same request either way");

		// Gemini answers a browser's preflight only without its revision header.
		calls.length = 0;
		await geminiProvider.complete(GEMINI_KEY, "gemini-test-1", { prompt: "p" });
		assert.ok(geminiProvider.inBrowser, "Gemini has a browser adapter");
		await geminiProvider.inBrowser.listModels(GEMINI_KEY);
		await geminiProvider.inBrowser.complete(GEMINI_KEY, "gemini-test-1", { prompt: "p" });
		assert.ok(calls[0].headers.get("api-revision"), "the server pins the revision");
		assert.deepEqual(calls.slice(1).map((c) => c.headers.get("api-revision")), [null, null]);
		assert.deepEqual(calls[2].body, calls[0].body);
		for (const call of calls) assert.equal(call.headers.get(HEADER), null);

		// The adapters decide by who calls, never by sniffing the page: both are plain objects.
		const source = readFileSync(path.join(import.meta.dirname, "..", "integrations/anthropic/index.ts"), "utf8");
		assert.doesNotMatch(source, /typeof window|navigator\./);
	} finally {
		await leave();
	}
});

// ─── A guest ─────────────────────────────────────────────────────────────────

test("a guest adds a device key and uses it for work and the AI Director with no request to our routes", async () => {
	const calls = page(CLAUDE, { guest: true });
	try {
		// Before any key: no account is asked for, and the Director is the browser model.
		assert.equal(ownKeyAnswers("clipping"), false);
		assert.notEqual(getDirectorModelChoice(), "ownkey");
		await withClaude(["director", "clipping", "contentWriting", "svgGraphics"]);
		for (const scope of ["clipping", "contentWriting", "svgGraphics"] as const) {
			assert.equal(ownKeyAnswers(scope), true, `${scope} is answered by the key`);
			assert.equal(ownKeySyncChoice(scope)?.place, "device");
			assert.equal(ownKeyLeaseWanted(scope), true);
			const choice = await ownKeyChoiceFor(scope);
			assert.equal(choice?.place, "device");
			const route = openOwnKeyRoute(scope, choice as NonNullable<typeof choice>);
			assert.equal(await route.complete("work"), "from the tab");
			route.close();
		}

		// The Director: the key is a choice a guest can make, and it answers from the tab.
		setDirectorModelChoice("ownkey");
		assert.equal(local.get(DIRECTOR_KEY), "ownkey");
		assert.equal(getDirectorModelChoice(), "ownkey");
		setDirectorTurn({ threadId: "t1", turn: 1 });
		const statuses: string[] = [];
		const text = await completeDirectorPrompt({ prompt: "make a title", systemPrompt: "S", maxTokens: 100, onStatus: (s) => statuses.push(s) });
		assert.equal(text, "from the tab");
		assert.deepEqual(statuses, ["Asking Claude (Anthropic)…"]);
		// A guest's tools run in the tab, so the browser's paths stay.
		assert.equal(browserModelAnswering(false), true);

		assert.ok(calls.length >= 5);
		assertOnlyProviders(calls);
		for (const call of calls) assert.equal(call.headers.get("anthropic-dangerous-direct-browser-access"), "true");

		// The key goes: the guest's Director is the browser model again, never Built In AI.
		await removeDeviceKey("anthropic");
		assert.equal(ownKeyAnswers("clipping"), false);
		assert.notEqual(getDirectorModelChoice(), "ownkey");
		assert.notEqual(getDirectorModelChoice(), "builtin");
		assertOnlyProviders(calls);
	} finally {
		await leave();
	}
});

// ─── Which key answers ───────────────────────────────────────────────────────

const ACCOUNT = (use: string, status: "ok" | "refused" = "ok") => ({
	configured: true,
	providers: [{ id: "openai", label: "OpenAI", keyUrl: "", connected: true, hint: "acct", status, lastError: null }],
	uses: { [use]: { provider: "openai", model: "gpt-account" } },
});

test("the device's choice wins on the device; the account's answers what the device leaves alone", async () => {
	const calls = page({ ...CLAUDE, "/api/llm/own-key/complete": { status: 200, body: { text: "from the server" } } });
	try {
		setOwnKeysState(ACCOUNT("clipping"));
		await loadDeviceKeys();
		assert.deepEqual(ownKeyHere("clipping"), { provider: "openai", model: "gpt-account", place: "account" });

		await withClaude(["clipping"]);
		assert.deepEqual(ownKeyHere("clipping"), { provider: "anthropic", model: "claude-test-1", place: "device" });
		assert.deepEqual(await resolveOwnKeyHere("clipping"), { provider: "anthropic", model: "claude-test-1", place: "device" });
		// A use the device has no choice for stays with the account.
		setOwnKeysState({ ...ACCOUNT("clipping"), uses: { clipping: { provider: "openai", model: "gpt-account" }, contentWriting: { provider: "openai", model: "gpt-account" } } });
		assert.equal(ownKeyHere("contentWriting")?.place, "account");
		assert.equal(ownKeyHere("clipping")?.place, "device");

		// Each place is asked its own way.
		const onDevice = openOwnKeyRoute("clipping", ownKeyHere("clipping") as NonNullable<ReturnType<typeof ownKeyHere>>);
		assert.equal(await onDevice.complete("p"), "from the tab");
		onDevice.close();
		const onAccount = openOwnKeyRoute("contentWriting", ownKeyHere("contentWriting") as NonNullable<ReturnType<typeof ownKeyHere>>);
		assert.equal(await onAccount.complete("p"), "from the server");
		onAccount.close();
		const last = calls[calls.length - 1];
		assert.equal(last.url, "/api/llm/own-key/complete");
		assert.equal(last.headers.get("x-api-key"), null);
		assert.ok(!JSON.stringify(last.body).includes(CLAUDE_KEY), "the device key went to our server");
		for (const call of calls) {
			if (call.url.startsWith("/")) assert.ok(!JSON.stringify([call.body, [...call.headers]]).includes("sk-ant"), "the device key went to our server");
		}

		// Locked, with nobody to ask: the device's choice is passed over and the account answers.
		lockDeviceVault();
		await loadDeviceKeys(true);
		assert.equal(ownKeyHere("clipping")?.place, "account");
		assert.equal((await resolveOwnKeyHere("clipping", { ask: true }))?.place, "account");
	} finally {
		await leave();
	}
});

test("queued jobs never hear of a device key", () => {
	const root = path.join(import.meta.dirname, "..");
	// The server's side of own keys: the gate, the job runner, the routes and the server index.
	for (const file of [
		"lib/llm/own-keys/job-gate.ts",
		"lib/llm/own-keys/job-tools.ts",
		"lib/llm/own-keys/index.ts",
		"lib/llm/own-keys/session.ts",
		"lib/llm/own-keys/job-pass.ts",
		"app/api/llm/own-key/job-complete/route.ts",
		"app/api/llm/own-key/complete/route.ts",
		"app/api/user/ai-keys/route.ts",
	]) {
		const source = readFileSync(path.join(root, file), "utf8");
		assert.doesNotMatch(source, /own-keys\/(device|here|unlock|page)["']|from "\.\/(device|here|unlock)"/, `${file} imports the device's side`);
		assert.doesNotMatch(source, /secure-storage|inBrowser|ownKeyProviderInBrowser|deviceKeys|DeviceKey/, `${file} knows about device keys`);
	}
	// And the device's side asks nothing of our server.
	for (const file of ["lib/llm/own-keys/device.ts", "lib/llm/own-keys/unlock.ts", "lib/llm/own-keys/page.ts"]) {
		const source = readFileSync(path.join(root, file), "utf8");
		assert.doesNotMatch(source, /\/api\/|credentials: "include"|sendBeacon|console\./, `${file} reaches for our server or a log`);
	}
});

// ─── A locked vault ──────────────────────────────────────────────────────────

/** The dialog's part: one mounted asker that records each question. */
function asker(): { asks: Array<{ id: number; provider: string | null }>; stop: () => void } {
	const handle = registerUnlockAsker();
	const asks: Array<{ id: number; provider: string | null }> = [];
	const stop = subscribeUnlockAsks(() => {
		const ask = unlockAskFor(handle.id);
		if (ask && !asks.some((a) => a.id === ask.id)) asks.push({ id: ask.id, provider: ask.provider });
	});
	return {
		asks,
		stop: () => {
			stop();
			handle.unregister();
		},
	};
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a locked vault asks the person who started the work, once, and the work goes on", async () => {
	const calls = page(CLAUDE, { guest: true });
	const dialog = asker();
	try {
		await withClaude(["clipping", "contentWriting"]);
		lockDeviceVault();
		await loadDeviceKeys(true);
		// A locked key still counts while a person can be asked: the gates let the work start.
		assert.equal(ownKeyAnswers("clipping"), true);

		// Two pieces of the same work wait on one question.
		const first = resolveOwnKeyHere("clipping", { ask: true });
		const second = resolveOwnKeyHere("contentWriting", { ask: true });
		await tick();
		assert.equal(dialog.asks.length, 1, "one question for everything waiting");
		assert.equal(dialog.asks[0].provider, "Claude");
		// The dialog opens the vault itself with what the person types, then answers.
		assert.equal(await vault.unlockSession(PASSWORD), true);
		answerUnlockAsk(dialog.asks[0].id, true);
		assert.equal((await first)?.place, "device");
		assert.equal((await second)?.place, "device");
		const route = openOwnKeyRoute("clipping", (await first) as NonNullable<Awaited<typeof first>>);
		assert.equal(await route.complete("p"), "from the tab");
		route.close();
		// Open now: nothing asks again.
		assert.equal((await resolveOwnKeyHere("clipping", { ask: true }))?.place, "device");
		assert.equal(dialog.asks.length, 1);
		assertOnlyProviders(calls);
	} finally {
		dialog.stop();
		await leave();
	}
});

test("closing the question stops the work with words about unlocking, and is not asked again at once", async () => {
	page(CLAUDE, { guest: true });
	const dialog = asker();
	try {
		await withClaude(["clipping"]);
		lockDeviceVault();
		await loadDeviceKeys(true);
		const waiting = thrown(() => resolveOwnKeyHere("clipping", { ask: true }));
		await tick();
		answerUnlockAsk(dialog.asks[0].id, false);
		const err = await waiting;
		assert.ok(err instanceof OwnKeyError);
		assert.equal((err as OwnKeyError).code, "locked");
		assert.match(err.message, /locked/);
		assert.match(err.message, /[Uu]nlock it with your master password/);
		assert.ok(isOwnKeyGone(err));
		// The retries of the same request do not put the question up again.
		assert.equal(((await thrown(() => resolveOwnKeyHere("clipping", { ask: true }))) as OwnKeyError).code, "locked");
		assert.equal(dialog.asks.length, 1);
		// A new click does.
		forgetUnlockDeclines();
		const again = thrown(() => resolveOwnKeyHere("clipping", { ask: true }));
		await tick();
		assert.equal(dialog.asks.length, 2);
		answerUnlockAsk(dialog.asks[1].id, false);
		await again;
	} finally {
		dialog.stop();
		await leave();
	}
});

test("idle and background work never asks: a locked device key is passed over", async () => {
	const calls = page(CLAUDE, { guest: true });
	const dialog = asker();
	try {
		await withClaude(["clipping"]);
		lockDeviceVault();
		await loadDeviceKeys(true);
		const before = calls.length;
		// Idle work may not spend a key at all.
		assert.equal(ownKeyLeaseWanted("clipping", { priority: "idle" }), false);
		assert.equal(ownKeyLeaseWanted("clipping", { force: true }), false);
		// Work nobody is waiting on does not ask: no key answers, and the caller goes on without one.
		assert.equal(await resolveOwnKeyHere("clipping"), null);
		assert.equal(await ownKeyChoiceFor("clipping"), null);
		assert.equal(await ownKeyChoiceFor("clipping", { ask: false }), null);
		await tick();
		assert.equal(dialog.asks.length, 0, "a question was put for work nobody started");
		assert.equal(vault.isSessionUnlocked(), false);
		assert.equal(calls.length, before);
	} finally {
		dialog.stop();
		await leave();
	}
});

test("a worker box's page and a hidden session neither use nor ask for a device key", async () => {
	page(CLAUDE);
	const dialog = asker();
	try {
		await withClaude(["clipping"]);
		assert.equal(ownKeyHere("clipping")?.place, "device");
		lockDeviceVault();
		await loadDeviceKeys(true);

		// A hidden editor session: nobody is looking, so nobody is asked.
		(g.window as Record<string, unknown>).__editorRealmRole = "session";
		assert.equal(ownKeyHere("clipping"), null);
		assert.equal(await resolveOwnKeyHere("clipping", { ask: true }), null);
		delete (g.window as Record<string, unknown>).__editorRealmRole;

		// A box page: no key at all, open vault or not.
		await vault.unlockSession(PASSWORD);
		(g.window as Record<string, unknown>).__isSaladWorker = true;
		assert.equal(ownKeyHere("clipping"), null);
		assert.equal(ownKeyAnswers("clipping"), false);
		assert.equal(ownKeyLeaseWanted("clipping"), false);
		assert.equal(await resolveOwnKeyHere("clipping", { ask: true }), null);
		await tick();
		assert.equal(dialog.asks.length, 0);
	} finally {
		dialog.stop();
		await leave();
	}
});

test("a vault locked in the middle of a job stops it like a lost key, with words about unlocking", async () => {
	const calls = page(CLAUDE);
	try {
		await withClaude(["contentWriting"]);
		const route = openOwnKeyRoute("contentWriting", ownKeyHere("contentWriting") as NonNullable<ReturnType<typeof ownKeyHere>>);
		assert.equal(await route.complete("one"), "from the tab");
		const asked = calls.length;
		lockDeviceVault();
		const err = await thrown(() => route.complete("two"));
		assert.ok(isOwnKeyGone(err), "a locked key fails the job the way a removed one does");
		assert.equal((err as OwnKeyError).code, "locked");
		assert.match(err.message, /^Your Claude \(Anthropic\) key on this device was locked, so this stopped\. Unlock it in Settings/);
		assert.equal(calls.length, asked, "nothing was sent without the key");
		assert.ok(isOwnKeyGone(await thrown(() => route.complete("three"))));
		route.close();
	} finally {
		await leave();
	}
});

// ─── Forgot the password ─────────────────────────────────────────────────────

test("reset deletes the keys, the master password and the device's choices, and a new password can be set", async () => {
	const calls = page(CLAUDE, { guest: true });
	try {
		await withClaude(["director", "clipping"]);
		local.set(DIRECTOR_KEY, "ownkey");
		lockDeviceVault();
		// From the locked state, with no password.
		const state = await resetDeviceKeys();
		assert.deepEqual({ passwordSet: state.passwordSet, unlocked: state.unlocked }, { passwordSet: false, unlocked: false });
		assert.ok(state.providers.every((p) => !p.connected && p.hint === null));
		assert.deepEqual(state.uses, { director: null, clipping: null, contentWriting: null, svgGraphics: null });
		assert.equal(local.has(DEVICE_KEYS_STORAGE), false, "the device's choices are still in storage");
		assert.equal(await vault.isMasterPasswordSet(), false);
		assert.equal(vaultBytes(), "");
		assert.equal(ownKeyHere("clipping"), null);
		assert.notEqual(getDirectorModelChoice(), "ownkey");
		// The old password opens nothing; a new one starts again.
		await assert.rejects(vault.unlockSession(PASSWORD));
		assert.equal(vault.isSessionUnlocked(), false);
		await vault.setupMasterPassword("a brand new password");
		await saveDeviceKey("anthropic", CLAUDE_KEY);
		assert.equal((await loadDeviceKeys(true)).providers.find((p) => p.id === "anthropic")?.connected, true);
		assertOnlyProviders(calls);
	} finally {
		await leave();
	}
});
