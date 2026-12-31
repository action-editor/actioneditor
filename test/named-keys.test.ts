/**
 * Several keys of one kind, each with a name (lib/keys/named.ts), in every place a key is kept:
 * on the account (AI keys, machines, services) and in this browser. One is in use; adding never
 * replaces; and a share, a workflow or a job under way stays on the key it was made with.
 * Through the real stores, on tables in memory.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { spaceAccountOf } from "../lib/compute/hf-studio-call";
import { chooseDeviceComputeConnection, type ComputeVault, deleteDeviceComputeConnection, getDeviceComputeSecrets, listAllDeviceComputeConnections, listDeviceComputeConnections, renameDeviceComputeConnection, saveDeviceComputeKey, saveDeviceHuggingFaceOAuth } from "../lib/compute/device";
import { getComputeSecrets, listAllComputeConnections, listComputeConnections, saveComputeKey, saveHuggingFaceOAuth } from "../lib/compute/store";
import { deleteProviderConnection, getProviderSecrets, listProviderConnections, markProviderNeedsReconnect, saveProviderConnection, workingKeyRef } from "../lib/credentials/provider-credentials";
import { chooseDeviceServiceKey, deleteDeviceServiceKey, getDeviceServiceKey, listDeviceServiceKeys, renameDeviceServiceKey, type ServiceKeyVault, saveDeviceServiceKey } from "../lib/keys/device-service-keys";
import { keyInventory } from "../lib/keys/inventory";
import { MAX_KEYS_PER_PROVIDER } from "../lib/keys/key-names";
import { chooseKey, NamedKeyError, renameKey } from "../lib/keys/named";
import { serviceKey } from "../lib/keys/service-keys";
import { addKeyShare, chooseSharedKey, keyRefFor, keysSharedWith, listKeyShares, recordSharedKeyUse, removeKeyShare } from "../lib/keys/shares";
import { completeForUser, openOwnKeyForShare, readOwnKeysState, removeOwnKey, saveOwnKey, setOwnKeyUses } from "../lib/llm/own-keys";
import { fakeTables } from "./helpers/fake-tables";

const OWNER = "11111111-1111-4111-8111-111111111111";
const FRIEND = "22222222-2222-4222-8222-222222222222";
const FIRST = "apify_api_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH1111";
const SECOND = "apify_api_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH2222";
const MODEL = "claude-opus-5-5";
const claude = (tail: string) => `sk-ant-api03-AAAAbbbbCCCCddddEEEEffff${tail}`;

process.env.CREDENTIALS_KEY = "a-secret-for-tests";
const realFetch = globalThis.fetch;
after(() => {
	globalThis.fetch = realFetch;
});

const used: string[] = [];
beforeEach(() => {
	used.length = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		used.push(headers.get("x-api-key") ?? headers.get("authorization") ?? "");
		if (String(input).includes("/v1/models")) return Response.json({ data: [{ type: "model", id: MODEL, display_name: "Opus" }], has_more: false });
		if (String(input).includes("api.apify.com")) return Response.json({ data: { id: "u1", username: "someone" } });
		return Response.json({ content: [{ type: "text", text: "the answer" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } });
	}) as typeof fetch;
});

const begin = () => {
	const db = fakeTables({
		users: [
			{ id: OWNER, name: "Olive Owner", email: "olive@example.test" },
			{ id: FRIEND, name: "Fred Friend", email: "fred@example.test" },
		],
		user_key_shares: [],
	}, {}, Object.fromEntries(["user_llm_keys", "compute_connections", "user_provider_credentials"].map((t) => [t, { connection: "", name: null, parked: false }])));
	return { db, client: db.client };
};
type Client = ReturnType<typeof begin>["client"];

const apify = async (client: Client, key: string, as?: { name?: string; use?: boolean; connection?: string }) => (await saveProviderConnection(client, OWNER, "apify", { apiKey: key }, {}, "", as)).connection;
const apifyKey = async (client: Client, userId: string) => (await getProviderSecrets(client, userId, "apify"))?.apiKey ?? null;
const share = async (client: Client, connection: string) => {
	const made = await addKeyShare(client, OWNER, "apify", "fred@example.test", connection);
	assert.ok(made.ok, JSON.stringify(made));
	return made.value.id;
};

test("a second Apify key is added beside the first: both are kept, one is in use, and the person switches", async () => {
	const { client } = begin();
	const first = await apify(client, FIRST, {});
	const second = await apify(client, SECOND, { name: "Client A" });
	assert.equal(first, "");
	assert.notEqual(second, "");
	const all = await listProviderConnections(client, OWNER, { all: true });
	assert.deepEqual(all.map((c) => [c.name, c.hint, c.inUse]), [[null, "…1111", false], ["Client A", "…2222", true]]);
	assert.equal((await listProviderConnections(client, OWNER)).length, 1, "a reader that knows of one key sees the one in use");
	assert.equal(await apifyKey(client, OWNER), SECOND);
	await chooseKey(client, OWNER, "apify", "");
	assert.equal(await apifyKey(client, OWNER), FIRST);
	const third = await apify(client, "apify_api_third3333", { name: "", use: false });
	assert.equal(await apifyKey(client, OWNER), FIRST, "added without being used");
	assert.equal((await listProviderConnections(client, OWNER, { all: true })).find((c) => c.connection === third)?.name, "Key 3");
});

test("replacing a key keeps its name and place; saving without saying which replaces the one in use, as before", async () => {
	const { client } = begin();
	await apify(client, FIRST, { name: "Mine" });
	const second = await apify(client, SECOND, { name: "Client A", use: false });
	await apify(client, "apify_api_second9999", { connection: second });
	await apify(client, "apify_api_first8888");
	assert.deepEqual((await listProviderConnections(client, OWNER, { all: true })).map((c) => [c.name, c.hint, c.inUse]), [["Mine", "…8888", true], ["Client A", "…9999", false]]);
	await assert.rejects(apify(client, "apify_api_x", { connection: "gone" }), NamedKeyError);
});

test("names: one of each, up to 40 characters, and an end to how many", async () => {
	const { client } = begin();
	await apify(client, "apify_api_1", { name: "Client A" });
	await assert.rejects(apify(client, "apify_api_2", { name: " client a " }), /already a key named/);
	await assert.rejects(apify(client, "apify_api_2", { name: "x".repeat(41) }), /1 to 40/);
	const second = await apify(client, "apify_api_2", { name: "Client B" });
	await assert.rejects(renameKey(client, OWNER, "apify", second, "CLIENT A"), /already a key named/);
	assert.equal(await renameKey(client, OWNER, "apify", second, "  Client   C "), "Client C");
	assert.equal(await renameKey(client, OWNER, "apify", second, "client c"), "client c", "its own name again");
	for (let n = 3; n <= MAX_KEYS_PER_PROVIDER; n++) await apify(client, `apify_api_${n}`, { name: "" });
	await assert.rejects(apify(client, "apify_api_last", { name: "" }), /You can keep 20/);
});

test("removing the key in use leaves none in use until the person chooses: the others may bill someone else", async () => {
	const { client } = begin();
	await apify(client, FIRST, {});
	const second = await apify(client, SECOND, { name: "Client A" });
	await deleteProviderConnection(client, OWNER, "apify", second);
	assert.equal(await apifyKey(client, OWNER), null);
	assert.equal((await listProviderConnections(client, OWNER, { all: true })).length, 1);
	await chooseKey(client, OWNER, "apify", "");
	assert.equal(await apifyKey(client, OWNER), FIRST);
});

test("sharing one key: the friend stays on it whichever the owner uses, adds or renames", async () => {
	const { client } = begin();
	await apify(client, FIRST, { name: "Mine" });
	const second = await apify(client, SECOND, { name: "Client A", use: false });
	const id = await share(client, second);
	assert.deepEqual((await keysSharedWith(client, FRIEND)).map((k) => [k.provider, k.name, k.inUse]), [["apify", "Client A", false]]);
	assert.equal(await apifyKey(client, FRIEND), null, "nothing runs on it until they choose it");
	assert.ok((await chooseSharedKey(client, FRIEND, id, true)).ok);
	assert.equal(await apifyKey(client, FRIEND), SECOND, "kept out of use by its owner, it still answers");
	await chooseKey(client, OWNER, "apify", second);
	await chooseKey(client, OWNER, "apify", "");
	await apify(client, "apify_api_third3333", { name: "New" });
	await renameKey(client, OWNER, "apify", second, "Client B");
	assert.equal(await apifyKey(client, FRIEND), SECOND);
	assert.equal(await apifyKey(client, OWNER), "apify_api_third3333");
	assert.equal((await keysSharedWith(client, FRIEND))[0].name, "Client B");
});

test("each key has its own people and its own count, and several may be shared with one person", async () => {
	const { client, db } = begin();
	await apify(client, FIRST, { name: "Mine" });
	const second = await apify(client, SECOND, { name: "Client A", use: false });
	const one = await share(client, "");
	const two = await share(client, second);
	await chooseSharedKey(client, FRIEND, one, true);
	await recordSharedKeyUse(client, FRIEND, "apify", "posts", "run");
	await chooseSharedKey(client, FRIEND, two, true);
	await recordSharedKeyUse(client, FRIEND, "apify", "posts", "run");
	await recordSharedKeyUse(client, FRIEND, "apify", "posts", "run");
	assert.equal(db.tables.user_key_shares.filter((s) => s.in_use).length, 1, "one shared key in use at a time");
	const people = async (connection: string) => {
		const got = await listKeyShares(client, OWNER, "apify", connection);
		assert.ok(got.ok);
		return got.value.map((s) => [s.user_name, s.in_use]);
	};
	assert.deepEqual(await people(""), [["Fred Friend", false]]);
	assert.deepEqual(await people(second), [["Fred Friend", true]]);
	assert.deepEqual(db.tables.provider_usage.map((u) => u.key_connection ?? ""), ["", second, second]);
	const again = await addKeyShare(client, OWNER, "apify", "fred@example.test", "nothing-here");
	assert.equal(again.ok, false, "only a key that is there");
});

test("choosing a key of one's own, or adding one to use, ends the use of a shared one; adding one to keep does not", async () => {
	const { client } = begin();
	await apify(client, "apify_api_owner1111", {});
	const id = await share(client, "");
	await chooseSharedKey(client, FRIEND, id, true);
	await saveProviderConnection(client, FRIEND, "apify", { apiKey: "apify_api_friend1" }, {}, "", { name: "Own", use: false });
	assert.equal(await apifyKey(client, FRIEND), "apify_api_owner1111");
	await saveProviderConnection(client, FRIEND, "apify", { apiKey: "apify_api_friend2" }, {}, "", { name: "Own 2" });
	assert.equal(await apifyKey(client, FRIEND), "apify_api_friend2");
});

test("a job under way is asked after with the key it was sent with, while the person may still use that key", async () => {
	const { client } = begin();
	const save = (key: string, as: { name?: string }) => saveProviderConnection(client, OWNER, "heygen", { apiKey: key }, {}, "", as);
	await save("hg_first", {});
	const started = await workingKeyRef(client, OWNER, "heygen");
	assert.deepEqual(started, { ownerId: OWNER, connection: "" });
	await save("hg_second", { name: "Client A" });
	assert.equal((await getProviderSecrets(client, OWNER, "heygen"))?.apiKey, "hg_second");
	assert.equal((await getProviderSecrets(client, OWNER, "heygen", "", started))?.apiKey, "hg_first");
	await markProviderNeedsReconnect(client, OWNER, "heygen", "refused", "", started);
	assert.deepEqual((await listProviderConnections(client, OWNER, { all: true })).map((c) => c.status), ["needs_reconnect", "ok"], "a refusal is marked on the key that was refused");

	const made = await addKeyShare(client, OWNER, "heygen", "fred@example.test", (await workingKeyRef(client, OWNER, "heygen"))?.connection ?? "");
	assert.ok(made.ok);
	await chooseSharedKey(client, FRIEND, made.value.id, true);
	const theirs = await workingKeyRef(client, FRIEND, "heygen");
	assert.equal(theirs?.ownerId, OWNER);
	await chooseSharedKey(client, FRIEND, made.value.id, false);
	assert.equal((await getProviderSecrets(client, FRIEND, "heygen", "", theirs))?.apiKey, "hg_second", "put down, still shared: its job is still finished");
	await removeKeyShare(client, OWNER, made.value.id);
	assert.equal(await getProviderSecrets(client, FRIEND, "heygen", "", theirs), null, "no longer shared: the key is not read for them");
	assert.equal(await getProviderSecrets(client, FRIEND, "heygen", "", { ownerId: OWNER, connection: "" }), null, "a stamp opens nothing that was never shared");
});

test("AI keys: the uses stay with the provider, work runs on the key in use, and a workflow on the key it was linked to", async () => {
	const { client } = begin();
	await saveOwnKey(client, OWNER, "anthropic", claude("1111"));
	await setOwnKeyUses(client, OWNER, { director: { provider: "anthropic", model: MODEL } });
	const state = await saveOwnKey(client, OWNER, "anthropic", claude("2222"), undefined, { name: "Client A" });
	const second = state.providers[0].keys?.find((k) => k.name === "Client A")?.connection ?? "";
	assert.deepEqual(state.providers[0].keys?.map((k) => [k.name, k.hint, k.inUse]), [[null, "1111", false], ["Client A", "2222", true]]);
	assert.equal(state.providers[0].hint, "2222");
	await completeForUser(client, OWNER, "director", { prompt: "hi" });
	assert.equal(used.at(-1), claude("2222"));
	assert.equal(await openOwnKeyForShare(client, OWNER, "anthropic", ""), claude("1111"));
	const left = await removeOwnKey(client, OWNER, "anthropic", second);
	assert.equal(left.providers[0].connected, false);
	assert.equal(left.providers[0].keys?.length, 1);
	await chooseKey(client, OWNER, "anthropic", "");
	await completeForUser(client, OWNER, "director", { prompt: "hi" });
	assert.equal(used.at(-1), claude("1111"), "the choice of Claude for the Director outlived the removed key");
	assert.equal((await removeOwnKey(client, OWNER, "anthropic")).uses.director, null, "with the last key it goes");
	assert.doesNotMatch(JSON.stringify(await readOwnKeysState(client, OWNER)), /sk-ant/);
});

const whoami = (name: string) => (async () => Response.json({ name, auth: { type: "oauth" } })) as unknown as typeof fetch;
const tokens = (t: string) => ({ accessToken: `hf_${t}`, refreshToken: null, expiresAt: null, scopes: [] }) as never;

test("Hugging Face: signing in to the same account renews its key, to another adds one beside it", async () => {
	const { client } = begin();
	await saveHuggingFaceOAuth(client, OWNER, tokens("ann1"), whoami("ann"));
	await saveHuggingFaceOAuth(client, OWNER, tokens("team1"), whoami("team"));
	assert.deepEqual((await listAllComputeConnections(client, OWNER)).map((c) => [c.name, c.account?.name, c.inUse]), [[null, "ann", false], ["team", "team", true]]);
	await saveHuggingFaceOAuth(client, OWNER, tokens("ann2"), whoami("ann"));
	assert.deepEqual((await listAllComputeConnections(client, OWNER)).map((c) => [c.account?.name, c.inUse]), [["ann", true], ["team", false]], "signed in again to use it");
	assert.equal((await getComputeSecrets(client, OWNER, "huggingface"))?.secrets.accessToken, "hf_ann2");
	const team = (await listAllComputeConnections(client, OWNER)).find((c) => c.name === "team")?.connection;
	assert.equal((await getComputeSecrets(client, OWNER, "huggingface", { connection: team }))?.secrets.accessToken, "hf_team1");
	assert.equal((await listComputeConnections(client, OWNER)).length, 1);
	assert.equal((await keyRefFor(client, OWNER, "huggingface")).connection, null);
});

test("a person's Space is opened by the account it is in", () => {
	assert.equal(spaceAccountOf("https://huggingface.co/spaces/Ann-B/editor", ["ann", "ann-b"]), "ann-b");
	assert.equal(spaceAccountOf("https://ann-b-editor.hf.space", ["ann", "ann-b"]), "ann-b");
	assert.equal(spaceAccountOf("https://ann-editor.hf.space", ["ann-b", "ann"]), "ann");
	assert.equal(spaceAccountOf("https://someone-editor.hf.space", ["ann"]), null);
	assert.equal(spaceAccountOf("https://ann.example.com", ["ann"]), null);
});

test("before the database is updated: one key reads, saves and is removed as ever, and a second is refused in words", async () => {
	const db = fakeTables();
	const missing = { code: "42703", message: "column connection does not exist" };
	// The old table: no connection, name or parked, to read or to write.
	const old = {
		from(table: string) {
			const q = db.client.from(table);
			if (table !== "compute_connections") return q;
			const refuse = { data: null, error: missing };
			const refused: Record<string, unknown> = { eq: () => refused, in: () => refused, then: (ok: (v: unknown) => unknown) => Promise.resolve(refuse).then(ok) };
			return new Proxy(q, {
				get(target, key) {
					const real = Reflect.get(target, key);
					if (key === "select") return (cols: string) => (/connection|parked/.test(cols) ? refused : target.select(cols));
					if (key === "insert" || key === "update") return (row: object) => (["connection", "name", "parked"].some((c) => c in row) ? refused : Reflect.apply(real, target, [row]));
					return typeof real === "function" ? real.bind(target) : real;
				},
			});
		},
	} as never;
	const ok = (async () => Response.json({ data: { myself: { id: "x" } } })) as unknown as typeof fetch;
	const save = (key: string, as?: object) => saveComputeKey(old, OWNER, "runpod", { apiKey: key }, ok, as);
	const kept = async () => (await getComputeSecrets(old, OWNER, "runpod"))?.secrets.apiKey;
	assert.equal((await save("rpa_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1111")).status, 200);
	assert.equal((await save("rpa_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2222")).status, 200);
	assert.equal(await kept(), "rpa_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2222");
	await assert.rejects(save("rpa_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA3333", { name: "Two" }), /until its database is updated/);
	assert.equal(await kept(), "rpa_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2222");
});

test("in this browser: several Apify keys, listed while locked, and still there when the names are lost", async (t) => {
	const kept = new Map<string, { label: string; value: string }>();
	const mem = new Map<string, string>();
	let open = true;
	const vault: ServiceKeyVault = {
		isMasterPasswordSet: async () => true,
		listSecrets: async () => [...kept].map(([id, r]) => ({ id, label: r.label })),
		saveSecret: async (id, label, value) => void kept.set(id, { label, value }),
		getSecret: async (id) => kept.get(id)?.value ?? null,
		deleteSecret: async (id) => void kept.delete(id),
		isSessionUnlocked: () => open,
	};
	const page = globalThis as { window?: unknown };
	const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	page.window = {};
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) } });
	t.after(() => {
		delete page.window;
		if (real) Object.defineProperty(globalThis, "localStorage", real);
		else delete (globalThis as { localStorage?: unknown }).localStorage;
	});
	const service = serviceKey("apify");
	assert.ok(service);
	const list = async () => (await listDeviceServiceKeys(vault)).map((k) => [k.name, k.hint, k.inUse]);
	await saveDeviceServiceKey(vault, service, FIRST, { name: "" });
	await saveDeviceServiceKey(vault, service, SECOND, { name: "Client A" });
	open = false;
	assert.deepEqual(await list(), [[null, "1111", false], ["Client A", "2222", true]]);
	open = true;
	assert.equal(await getDeviceServiceKey(vault, "apify"), SECOND);
	await chooseDeviceServiceKey(vault, "apify", "");
	await renameDeviceServiceKey(vault, "apify", "", "Mine");
	assert.equal(await getDeviceServiceKey(vault, "apify"), FIRST);
	await assert.rejects(renameDeviceServiceKey(vault, "apify", "", "client a"), /already a key named/);
	assert.doesNotMatch(JSON.stringify([...mem]), /apify_api/, "names only, never a key");
	mem.clear();
	assert.deepEqual(await list(), [[null, "1111", true], [null, "2222", false]]);
	await deleteDeviceServiceKey(vault, "apify");
	assert.equal(await getDeviceServiceKey(vault, "apify"), null, "the other waits to be chosen");
	assert.equal(kept.size, 1);
});

test("in this browser: machine keys, and Hugging Face by account", async () => {
	const secrets = new Map<string, string>();
	const vault: ComputeVault = { saveSecret: async (id, _l, v) => void secrets.set(id, v), getSecret: async (id) => secrets.get(id) ?? null, deleteSecret: async (id) => void secrets.delete(id), isSessionUnlocked: () => true };
	const mem = new Map<string, string>();
	const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
	const signIn = (t: string, name: string) => saveDeviceHuggingFaceOAuth(vault, tokens(t), { name } as never, store);
	await signIn("ann1", "ann");
	await signIn("team1", "team");
	await signIn("ann2", "ann");
	assert.deepEqual(listAllDeviceComputeConnections(store).map((c) => [c.name ?? null, !c.parked]).sort(), [["team", false], [null, true]].sort());
	assert.equal(listDeviceComputeConnections(store)[0].account?.name, "ann");
	const team = listAllDeviceComputeConnections(store).find((c) => c.name === "team")?.connection ?? "";
	assert.deepEqual(await getDeviceComputeSecrets(vault, "huggingface", team), { accessToken: "hf_team1" });
	await saveDeviceComputeKey(vault, "huggingface", { token: "hf_pasted" }, null, store, 1, { connection: team });
	renameDeviceComputeConnection("huggingface", team, "Team token", store);
	chooseDeviceComputeConnection("huggingface", team, store);
	assert.deepEqual(listDeviceComputeConnections(store).map((c) => [c.name, c.method]), [["Team token", "key"]]);
	await deleteDeviceComputeConnection(vault, "huggingface", store);
	assert.deepEqual([listDeviceComputeConnections(store).length, listAllDeviceComputeConnections(store).length, secrets.size], [0, 1, 1]);
});

test("Settings → Keys: a row for each key; uses, sharing and workflows are on the right one", () => {
	const site = keyInventory({
		accountAi: {
			providers: [{ id: "anthropic", connected: true, hint: "2222", status: "ok", lastError: null, keys: [
				{ connection: "", name: "Mine", hint: "1111", status: "ok", lastError: null, inUse: false },
				{ connection: "k2", name: "Client A", hint: "2222", status: "ok", lastError: null, inUse: true },
			] }],
			uses: { director: { provider: "anthropic", model: MODEL } },
		},
		accountService: [{ provider: "apify", hint: "…1", connection: "", inUse: false }, { provider: "apify", hint: "…2", connection: "k9", name: "Two", inUse: true }, { provider: "heygen", hint: "…3" }],
		sharedWithMe: [{ provider: "apify", sharedBy: "Omar", inUse: true }],
		workflow: [{ scope: "location", provider: "anthropic", accountName: null, hint: "", status: "ok", message: null, details: {}, linked: { name: "Pat", you: true, connection: "" } }],
	})[1].rows;
	const row = (id: string) => site.find((r) => r.id === id);
	assert.deepEqual(row("account-ai:me:anthropic:k2")?.uses, ["director"]);
	assert.deepEqual(row("account-ai:me:anthropic")?.uses, ["notChosen"]);
	assert.deepEqual(row("account-ai:me:anthropic")?.runsWorkflowsFor, ["location"], "kept out of use, it still runs the workflows linked to it");
	assert.deepEqual(row("account-ai:me:anthropic:k2")?.runsWorkflowsFor, []);
	assert.deepEqual([row("account-service:me:apify")?.pausedFor, row("account-service:me:apify:k9")?.pausedFor], [undefined, "Omar"]);
	assert.deepEqual(row("account-service:me:heygen")?.uses, ["aiMedia"]);
	assert.equal(new Set(site.map((r) => r.id)).size, site.length);
});

test("the database update: each store by connection, shares of one key, nothing written for the keys there are", () => {
	const sql = readFileSync(new URL("../supabase/migrations/20270104100000_named_keys.sql", import.meta.url), "utf8");
	for (const table of ["user_llm_keys", "compute_connections"]) assert.match(sql, new RegExp(`${table}_pkey primary key \\(user_id, provider, connection\\)`));
	assert.match(sql, /unique \(owner_id, provider, connection, user_id\)/);
	assert.match(sql, /provider = old\.provider and connection = old\.connection/);
	assert.doesNotMatch(sql, /^\s*update /im);
	assert.doesNotMatch(sql, /^\s*(begin|commit);/im);
});
