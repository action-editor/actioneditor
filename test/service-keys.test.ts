/**
 * A key for a service such as Apify (lib/keys/service-keys.ts), kept in the browser, on the account
 * or both, and shared from the account: what is asked of Apify, what is kept, and who can use it.
 * Apify and the database are stand-ins; nothing leaves the machine.
 */
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { checkApifyKey } from "../integrations/apify";
import { connectProvider, deleteProviderConnection, getProviderSecrets, listProviderConnections } from "../lib/credentials/provider-credentials";
import { ProviderError } from "../lib/generators/types";
import { deleteDeviceServiceKey, getDeviceServiceKey, listDeviceServiceKeys, type ServiceKeyVault, saveDeviceServiceKey } from "../lib/keys/device-service-keys";
import { KEY_LABELS, keyInventory } from "../lib/keys/inventory";
import { SERVICE_KEYS, serviceKey } from "../lib/keys/service-keys";
import { isShareableKey } from "../lib/keys/shareable";
import { addKeyShare, chooseSharedKey, removeKeyShare } from "../lib/keys/shares";
import { fakeTables } from "./helpers/fake-tables";

const OWNER = "11111111-1111-4111-8111-111111111111";
const FRIEND = "22222222-2222-4222-8222-222222222222";
const KEY = "apify_api_OWNERbbbbCCCCddddEEEEffff1234";
const FRIEND_KEY = "apify_api_FRIENDbbbCCCCddddEEEEfff5678";

process.env.CREDENTIALS_KEY = "a-secret-for-tests";
const realFetch = globalThis.fetch;
after(() => {
	globalThis.fetch = realFetch;
});

let asked: Array<{ url: string; key: string }> = [];
/** Answers by path; anything not named is a refused key. */
function apify(answers: Record<string, () => Response>) {
	asked = [];
	const fake = async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		asked.push({ url, key: new Headers(init?.headers).get("authorization") ?? "" });
		return (answers[new URL(url).pathname] ?? (() => Response.json({ error: { type: "user-or-token-not-found" } }, { status: 401 })))();
	};
	globalThis.fetch = fake as typeof fetch;
}
const works = () => apify({ "/v2/users/me": () => Response.json({ data: { id: "u1", username: "olive", email: "olive@example.test", proxy: { password: "proxy-secret" } } }) });
beforeEach(works);

const apifyService = () => {
	const s = serviceKey("apify");
	assert.ok(s);
	return s;
};
const keep = (client: Parameters<typeof connectProvider>[0], userId: string, key: unknown) =>
	connectProvider(client, userId, { descriptor: { credentialFields: [{ key: "apiKey", label: "API key", secret: true }] }, adapter: { id: "apify", verify: (s, f) => apifyService().check(s.apiKey, f) } }, { apiKey: key });
const people = () =>
	fakeTables({
		users: [
			{ id: OWNER, name: "Olive Owner", email: "olive@example.test" },
			{ id: FRIEND, name: "Fred Friend", email: "fred@example.test" },
		],
		user_key_shares: [],
		user_provider_credentials: [],
	});

test("the check sends the key in a header and reads only the account's id and name", async () => {
	assert.deepEqual(await checkApifyKey(KEY), { accountId: "u1", label: "olive" });
	assert.deepEqual(asked, [{ url: "https://api.apify.com/v2/users/me", key: `Bearer ${KEY}` }]);
});

test("a key with limited permissions is accepted through the identity address", async () => {
	apify({ "/v2/users/me": () => Response.json({}, { status: 403 }), "/v2/users/me/identity": () => Response.json({ data: { id: "u1" } }) });
	assert.deepEqual(await checkApifyKey(KEY), { accountId: "u1" });
});

test("a refused key, a busy Apify and no answer are told apart, and none says the key", async () => {
	const code = async () => {
		try {
			await checkApifyKey(KEY);
		} catch (e) {
			assert.ok(e instanceof ProviderError);
			assert.ok(!e.message.includes(KEY));
			return e.code;
		}
		return "accepted";
	};
	apify({});
	assert.equal(await code(), "bad_key");
	apify({ "/v2/users/me": () => Response.json({}, { status: 429 }) });
	assert.equal(await code(), "rate_limited");
	apify({ "/v2/users/me": () => Response.json({}, { status: 503 }) });
	assert.equal(await code(), "unavailable");
	apify({ "/v2/users/me": () => { throw new TypeError("network"); } });
	assert.equal(await code(), "unavailable");
});

test("on the account: sealed, listed by its last four characters, and never kept when refused", async () => {
	const { client, tables } = people();
	assert.equal((await keep(client, OWNER, KEY)).status, 200);
	assert.doesNotMatch(JSON.stringify(tables.user_provider_credentials), /OWNERbbbb|proxy-secret|olive@/);
	const [info] = await listProviderConnections(client, OWNER);
	assert.deepEqual([info.provider, info.hint, info.account?.label], ["apify", "…1234", "olive"]);
	assert.deepEqual(await getProviderSecrets(client, OWNER, "apify"), { apiKey: KEY });
	await deleteProviderConnection(client, OWNER, "apify");
	apify({});
	assert.equal((await keep(client, OWNER, KEY)).status, 400);
	assert.equal(tables.user_provider_credentials.length, 0);
});

test("shared: used only once the other person chooses it, until they save their own or the share ends", async () => {
	const { client } = people();
	assert.equal(isShareableKey("apify"), true);
	assert.equal((await addKeyShare(client, OWNER, "apify", "fred@example.test")).ok, false, "there is no key to share yet");
	await keep(client, OWNER, KEY);
	const share = await addKeyShare(client, OWNER, "apify", "fred@example.test");
	assert.ok(share.ok);
	assert.equal(await getProviderSecrets(client, FRIEND, "apify"), null);
	await chooseSharedKey(client, FRIEND, share.value.id, true);
	assert.deepEqual(await getProviderSecrets(client, FRIEND, "apify"), { apiKey: KEY });
	assert.deepEqual(await listProviderConnections(client, FRIEND), [], "it is not among the friend's own keys");
	await keep(client, FRIEND, FRIEND_KEY);
	assert.deepEqual(await getProviderSecrets(client, FRIEND, "apify"), { apiKey: FRIEND_KEY });
	await chooseSharedKey(client, FRIEND, share.value.id, true);
	await removeKeyShare(client, OWNER, share.value.id);
	assert.deepEqual(await getProviderSecrets(client, FRIEND, "apify"), { apiKey: FRIEND_KEY });
});

test("in this browser: asked of Apify only, kept in the vault, unreadable while it is locked", async (t) => {
	const kept = new Map<string, { label: string; value: string }>();
	let open = false;
	const vault: ServiceKeyVault = {
		isMasterPasswordSet: async () => true,
		listSecrets: async () => [...kept].map(([id, r]) => ({ id, label: r.label })),
		saveSecret: async (id, label, value) => void kept.set(id, { label, value }),
		getSecret: async (id) => kept.get(id)?.value ?? null,
		deleteSecret: async (id) => void kept.delete(id),
		isSessionUnlocked: () => open,
	};
	const page = globalThis as { window?: unknown };
	page.window = { __isSaladWorker: true };
	t.after(() => delete page.window);
	await assert.rejects(saveDeviceServiceKey(vault, apifyService(), KEY), /cannot be kept on this page/, "never on a worker box");
	page.window = {};
	await assert.rejects(saveDeviceServiceKey(vault, apifyService(), KEY), /Unlock/);
	assert.equal(asked.length, 0, "nothing is asked while the vault is locked");
	open = true;
	await saveDeviceServiceKey(vault, apifyService(), ` ${KEY} `);
	assert.deepEqual(asked.map((a) => new URL(a.url).host), ["api.apify.com"]);
	assert.equal(await getDeviceServiceKey(vault, "apify"), KEY);
	open = false;
	assert.deepEqual(await listDeviceServiceKeys(vault), [{ provider: "apify", hint: "1234", connection: "", name: null, inUse: true }]);
	assert.equal(await getDeviceServiceKey(vault, "apify"), null);
	open = true;
	await deleteDeviceServiceKey(vault, "apify");
	assert.deepEqual(await listDeviceServiceKeys(vault), []);
	apify({});
	await assert.rejects(saveDeviceServiceKey(vault, apifyService(), KEY));
	assert.equal(kept.size, 0, "a refused key is not kept");
});

test("Settings → Keys: a row in each place, and one's own put aside while a shared one is used", () => {
	const [browser, site] = keyInventory({
		deviceService: [{ provider: "apify", hint: "1234", locked: true }],
		accountService: [{ provider: "apify", hint: "…1234", account: { label: "olive" }, status: "ok" }],
		sharedWithMe: [{ provider: "apify", sharedBy: "Omar", inUse: true }],
	});
	assert.deepEqual([browser.rows[0].uses, site.rows[0].uses], [["webDataBrowser"], ["webData"]], "only a key on the account is used");
	assert.deepEqual([browser.rows[0].id, browser.rows[0].status, browser.rows[0].hint], ["device-service:me:apify", "locked", "…1234"]);
	assert.deepEqual([site.rows[0].id, site.rows[0].account, site.rows[0].pausedFor], ["account-service:me:apify", "olive", "Omar"]);
	for (const s of SERVICE_KEYS) assert.ok(KEY_LABELS[s.id], `${s.id} has a name`);
});

test("without an Apify account: the project's affiliate link, marked as one", () => {
	assert.deepEqual(apifyService().signupPage, { url: "https://www.apify.com?fpr=actioneditor", affiliate: true });
});
