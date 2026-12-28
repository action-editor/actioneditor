/**
 * Sharing a key kept on the site with other people (lib/keys/shares.ts): the owner adds and
 * removes, the other person chooses to use it, and only then does their work reach the provider
 * with it. Through the real stores (own AI keys, HeyGen/Higgsfield, Hugging Face) on tables in memory.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { getProviderSecrets, listProviderConnections, markProviderNeedsReconnect, workingProviderConnection } from "../lib/credentials/provider-credentials";
import { listComputeConnections, workingHuggingFace } from "../lib/compute/store";
import { seal } from "../lib/credentials/seal";
import { keyInventory } from "../lib/keys/inventory";
import { isShareableKey } from "../lib/keys/shareable";
import { addKeyShare, chooseSharedKey, keyOwnerFor, keysSharedWith, listKeyShares, recordSharedKeyUse, removeKeyShare, setShareExtra, sharedBucketAllowed } from "../lib/keys/shares";
import { gateFleetUsers, splitFleetJobs } from "../lib/fleet/entitlement-gate";
import { filterForMachine, machineMayServeUser } from "../lib/fleet/machine-owner";
import { holdForOwnCloud, ownCloudControlTargets, sweepOwnCloudHolds, usableCloudConnections } from "../lib/fleet/own-cloud";
import { withSpaceBorrowers } from "../lib/fleet/shared-space";
import { workerJobAccess } from "../lib/fleet/worker-job-access";
import { completeForUser, OwnKeyAccountError, openOwnKeyForShare, ownKeyChoicesFor, readOwnKeysState, removeOwnKey, saveOwnKey, setOwnKeyUses } from "../lib/llm/own-keys";
import { fakeTables } from "./helpers/fake-tables";

const OWNER = "11111111-1111-4111-8111-111111111111";
const FRIEND = "22222222-2222-4222-8222-222222222222";
const STRANGER = "33333333-3333-4333-8333-333333333333";
const OWNER_KEY = "sk-ant-api03-OWNERbbbbCCCCddddEEEEffff1234";
const FRIEND_KEY = "sk-ant-api03-FRIENDbbbCCCCddddEEEEffff5678";
const MODEL = "claude-opus-5-5";

process.env.CREDENTIALS_KEY = "a-secret-for-tests";
const realFetch = globalThis.fetch;
after(() => {
	globalThis.fetch = realFetch;
});

let refuse = false;
function begin() {
	const used: string[] = [];
	refuse = false;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		used.push(new Headers(init?.headers).get("x-api-key") ?? "");
		if (refuse) return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
		if (String(input).includes("/v1/models")) return Response.json({ data: [{ type: "model", id: MODEL, display_name: "Claude Opus 5.5" }], has_more: false });
		return Response.json({ content: [{ type: "text", text: "the answer" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } });
	}) as typeof fetch;
	const db = fakeTables({
		users: [
			{ id: OWNER, name: "Olive Owner", email: "olive@example.test" },
			{ id: FRIEND, name: "Fred Friend", email: "fred@example.test" },
			{ id: STRANGER, name: "Sam Stranger", email: "sam@example.test" },
		],
		user_key_shares: [],
	});
	return { db, client: db.client, used };
}

const ask = (client: ReturnType<typeof begin>["client"], userId: string) =>
	completeForUser(client, userId, "director", { prompt: "hi" });

async function shared(client: ReturnType<typeof begin>["client"], provider = "anthropic") {
	const added = await addKeyShare(client, OWNER, provider, "fred@example.test");
	assert.ok(added.ok, JSON.stringify(added));
	return added.value.id;
}

test("which keys may be shared: AI keys, Hugging Face and media accounts, never one that rents machines", () => {
	for (const p of ["anthropic", "openai", "gemini", "huggingface", "heygen", "higgsfield"]) assert.equal(isShareableKey(p), true, p);
	for (const p of ["runpod", "modal", "aws", "clore", "salad", "fredirect", "nothing"]) assert.equal(isShareableKey(p), false, p);
});

test("a shared AI key answers only after the other person chooses it, and ending the share stops it", async () => {
	const { db, client, used } = begin();
	await saveOwnKey(client, OWNER, "anthropic", OWNER_KEY);
	const id = await shared(client);

	// Shared, not chosen: nothing of the friend's reaches the owner's account.
	assert.equal(await keyOwnerFor(client, FRIEND, "anthropic"), FRIEND);
	assert.equal((await readOwnKeysState(client, FRIEND)).providers.find((p) => p.id === "anthropic")?.connected, false);
	await assert.rejects(setOwnKeyUses(client, FRIEND, { director: { provider: "anthropic", model: MODEL } }), OwnKeyAccountError);

	assert.ok((await chooseSharedKey(client, FRIEND, id, true)).ok);
	const state = await setOwnKeyUses(client, FRIEND, { director: { provider: "anthropic", model: MODEL } });
	const claude = state.providers.find((p) => p.id === "anthropic");
	assert.equal(claude?.sharedBy, "Olive Owner");
	assert.equal(claude?.ownKey, false);
	assert.equal(claude?.hint, null, "the owner's key hint is not shown");
	assert.doesNotMatch(JSON.stringify(state), /1234/);
	assert.equal((await ownKeyChoicesFor(client, [FRIEND], "director")).get(FRIEND)?.provider, "anthropic");

	used.length = 0;
	await ask(client, FRIEND);
	assert.deepEqual(used, [OWNER_KEY]);
	const usage = db.tables.provider_usage.at(-1);
	assert.equal(usage?.user_id, FRIEND);
	assert.equal(usage?.key_owner_id, OWNER);
	const people = await listKeyShares(client, OWNER, "anthropic");
	assert.ok(people.ok);
	assert.deepEqual([people.value[0].user_name, people.value[0].in_use, people.value[0].uses], ["Fred Friend", true, 1]);

	assert.ok((await removeKeyShare(client, OWNER, id)).ok);
	used.length = 0;
	await assert.rejects(ask(client, FRIEND));
	assert.deepEqual(used, [], "no call goes out once the share is gone");
	assert.equal((await ownKeyChoicesFor(client, [FRIEND], "director")).size, 0);
});

test("a key of one's own: put aside while a shared one is in use, back when it stops or a new one is saved", async () => {
	const { client, used } = begin();
	await saveOwnKey(client, OWNER, "anthropic", OWNER_KEY);
	await saveOwnKey(client, FRIEND, "anthropic", FRIEND_KEY);
	await setOwnKeyUses(client, FRIEND, { director: { provider: "anthropic", model: MODEL } });
	const id = await shared(client);
	const last = async () => {
		await ask(client, FRIEND);
		return used.at(-1);
	};
	assert.equal(await last(), FRIEND_KEY);
	await chooseSharedKey(client, FRIEND, id, true);
	assert.equal(await last(), OWNER_KEY);
	await chooseSharedKey(client, FRIEND, id, false);
	assert.equal(await last(), FRIEND_KEY);
	await chooseSharedKey(client, FRIEND, id, true);
	await saveOwnKey(client, FRIEND, "anthropic", FRIEND_KEY);
	assert.equal(await last(), FRIEND_KEY);
	// Removing one's own key while a shared one answers keeps the chosen uses.
	await chooseSharedKey(client, FRIEND, id, true);
	const state = await removeOwnKey(client, FRIEND, "anthropic");
	assert.equal(state.uses.director?.provider, "anthropic");
	assert.equal(await last(), OWNER_KEY);
});

test("a refused shared key is marked on its owner's row, not on the other person's own", async () => {
	const { db, client } = begin();
	await saveOwnKey(client, OWNER, "anthropic", OWNER_KEY);
	await saveOwnKey(client, FRIEND, "anthropic", FRIEND_KEY);
	await setOwnKeyUses(client, FRIEND, { director: { provider: "anthropic", model: MODEL } });
	await chooseSharedKey(client, FRIEND, await shared(client), true);
	refuse = true;
	await assert.rejects(ask(client, FRIEND));
	const status = (id: string) => db.tables.user_llm_keys.find((r) => r.user_id === id)?.status;
	assert.equal(status(OWNER), "refused");
	assert.equal(status(FRIEND), "ok");
});

test("only the owner shares; a shared key is not passed on, linked to workflows or taken by a stranger", async () => {
	const { client } = begin();
	await saveOwnKey(client, OWNER, "anthropic", OWNER_KEY);
	const id = await shared(client);
	await chooseSharedKey(client, FRIEND, id, true);

	const on = await addKeyShare(client, FRIEND, "anthropic", "sam@example.test");
	assert.equal(on.ok, false);
	await assert.rejects(openOwnKeyForShare(client, FRIEND, "anthropic"));
	const self = await addKeyShare(client, OWNER, "anthropic", "olive@example.test");
	assert.equal(self.ok === false && self.status, 400);
	const machine = await addKeyShare(client, OWNER, "runpod", "fred@example.test");
	assert.equal(machine.ok === false && machine.status, 400);

	for (const answer of [await chooseSharedKey(client, STRANGER, id, true), await removeKeyShare(client, STRANGER, id)]) {
		assert.equal(answer.ok === false && answer.status, 404);
	}
	// The owner cannot take it up in the friend's name either.
	assert.equal((await chooseSharedKey(client, OWNER, id, true)).ok, false);
	assert.deepEqual(await keysSharedWith(client, STRANGER), []);
	// The person it is shared with may leave.
	assert.ok((await removeKeyShare(client, FRIEND, id)).ok);
	assert.deepEqual(await keysSharedWith(client, FRIEND), []);
});

test("one shared key per provider is in use at a time", async () => {
	const { db, client } = begin();
	await saveOwnKey(client, OWNER, "anthropic", OWNER_KEY);
	await saveOwnKey(client, STRANGER, "anthropic", FRIEND_KEY);
	const first = await shared(client);
	const second = await addKeyShare(client, STRANGER, "anthropic", "fred@example.test");
	assert.ok(second.ok);
	await chooseSharedKey(client, FRIEND, first, true);
	await chooseSharedKey(client, FRIEND, second.value.id, true);
	assert.deepEqual(db.tables.user_key_shares.filter((r) => r.in_use).map((r) => r.owner_id), [STRANGER]);
});

test("HeyGen: work reads the owner's row, and the card shows neither hint nor account", async () => {
	const { db, client } = begin();
	db.tables.user_provider_credentials = [
		{ user_id: OWNER, provider: "heygen", connection: "", is_default: true, ciphertext: seal("provider-credentials", `${OWNER}:heygen`, JSON.stringify({ apiKey: "hg-owner-key" })), hint: "…-key", account: { label: "olive@heygen.test", balance: { amount: 9, unit: "credits" } }, status: "ok" },
	];
	const id = await shared(client, "heygen");
	assert.equal(await getProviderSecrets(client, FRIEND, "heygen"), null);
	assert.equal(await workingProviderConnection(client, FRIEND, "heygen", null), null);
	await chooseSharedKey(client, FRIEND, id, true);
	assert.deepEqual(await getProviderSecrets(client, FRIEND, "heygen"), { apiKey: "hg-owner-key" });
	const info = await workingProviderConnection(client, FRIEND, "heygen", null);
	assert.equal(info?.sharedBy, "Olive Owner");
	assert.doesNotMatch(JSON.stringify(info), /-key|olive@|credits/);
	assert.deepEqual(await listProviderConnections(client, FRIEND), [], "the friend's own list stays empty");

	await recordSharedKeyUse(client, FRIEND, "heygen", "generate", "avatar");
	await recordSharedKeyUse(client, OWNER, "heygen", "generate", "avatar");
	assert.deepEqual(db.tables.provider_usage.map((r) => [r.user_id, r.key_owner_id]), [[FRIEND, OWNER]]);

	await markProviderNeedsReconnect(client, FRIEND, "heygen", "revoked");
	assert.equal(db.tables.user_provider_credentials[0].status, "needs_reconnect");
});

test("Hugging Face: generation finds the shared sign-in, the person's own list does not", async () => {
	const { db, client } = begin();
	db.tables.compute_connections = [{ user_id: OWNER, provider: "huggingface", method: "key", hint: "…abcd", account: { name: "olive" }, status: "ok" }];
	const id = await shared(client, "huggingface");
	assert.equal(await workingHuggingFace(client, FRIEND), null);
	await chooseSharedKey(client, FRIEND, id, true);
	assert.deepEqual(await workingHuggingFace(client, FRIEND), { ownerId: OWNER, status: "ok" });
	assert.deepEqual(await listComputeConnections(client, FRIEND), []);

	const call = readFileSync("lib/compute/hf-studio-call.ts", "utf8");
	assert.match(call, /\{ token: connection\.token, bucket: null, savedBucket: null, shared: true \}/);
	assert.match(call, /if \(connection\.shared\) return connection\.bucket;/, "no bucket is made for a shared sign-in");
	for (const own of ["lib/compute/hf-keep-index.ts", "lib/fleet/own-cloud.ts"]) assert.doesNotMatch(readFileSync(own, "utf8"), /hfWorkConnection|keyOwnerFor/, own);
});

test("the owner's bucket: off at first, theirs alone to add, and added only for a person who chooses the key again", async () => {
	const { client } = begin();
	client.from("compute_connections").insert({ user_id: OWNER, provider: "huggingface", method: "key", status: "ok" }).then(() => {});
	await new Promise((r) => setTimeout(r, 5));
	const id = await shared(client, "huggingface");
	await chooseSharedKey(client, FRIEND, id, true);
	assert.equal(await sharedBucketAllowed(client, FRIEND, OWNER), false);
	assert.equal((await setShareExtra(client, FRIEND, id, "bucket", true)).ok, false, "the person cannot add it themselves");
	assert.ok((await setShareExtra(client, OWNER, id, "bucket", true)).ok);
	assert.equal(await keyOwnerFor(client, FRIEND, "huggingface"), FRIEND, "their next job does not go there unasked");
	assert.equal(await sharedBucketAllowed(client, FRIEND, OWNER), false);
	assert.equal((await keysSharedWith(client, FRIEND))[0].bucket, true);
	await chooseSharedKey(client, FRIEND, id, true);
	assert.equal(await sharedBucketAllowed(client, FRIEND, OWNER), true);
	assert.ok((await setShareExtra(client, OWNER, id, "bucket", false)).ok);
	assert.equal(await sharedBucketAllowed(client, FRIEND, OWNER), false);
	assert.equal(await keyOwnerFor(client, FRIEND, "huggingface"), OWNER, "taking it out leaves the minutes");

	await saveOwnKey(client, OWNER, "anthropic", OWNER_KEY);
	assert.equal((await setShareExtra(client, OWNER, await shared(client), "bucket", true)).ok, false, "only a Hugging Face share has a bucket");
	const route = readFileSync("app/api/compute/huggingface/studio/route.ts", "utf8");
	assert.match(route, /if \(!\(await hfWorkConnection\(userId\)\)\?\.shared\) await failHfKeepCopy/, "a person it is shared with never turns the owner's saving off");
});

/** The owner's Hugging Face with a Space that is up, shared with the friend; both keep the rest. */
async function withSpace() {
	const begun = begin();
	const now = Date.now();
	const space = `hfspace-${OWNER}`;
	Object.assign(begun.db.tables, {
		compute_connections: [{ user_id: OWNER, provider: "huggingface", method: "key", account: { name: "olive" }, status: "ok" }],
		own_cloud_connections: [{ user_id: OWNER, host: "hf_space", instance_id: space, wake_url: "https://olive-editor.hf.space", idle_minutes: 15, enabled: true }],
		worker_instances: [{ instance_id: space, provider: "hf_space", dedicated_user_id: OWNER, status: "ready", enabled: true, last_seen_at: new Date(now).toISOString(), llm_tier: "light", image_family: "browser-editor", control_token: "token-for-tests" }],
		machine_capabilities: [],
		mcp_jobs: [],
	});
	const id = await shared(begun.client, "huggingface");
	const machine = async () => (await withSpaceBorrowers(begun.client, [{ instanceId: space, provider: "hf_space", dedicatedUserId: OWNER } as { instanceId: string; provider: string; dedicatedUserId: string; sharedWith?: string[] }]))[0];
	const hold = (userId: string) => holdForOwnCloud(begun.client, { userId, tool: "source_transcribe", args: {} });
	return { ...begun, id, space, machine, hold };
}

test("the owner's Space: used only after the person accepted its warning, and not a day longer than the share", async () => {
	const { db, client, id, space, machine, hold } = await withSpace();
	// The minutes alone never open the Space.
	assert.ok((await chooseSharedKey(client, FRIEND, id, true)).ok);
	assert.deepEqual(await usableCloudConnections(client, FRIEND), []);
	assert.equal(await hold(FRIEND), null);
	assert.equal(machineMayServeUser(await machine(), FRIEND, { pinnedHere: true }), false);

	assert.equal((await setShareExtra(client, FRIEND, id, "space", true)).ok, false, "only the owner adds it");
	assert.ok((await setShareExtra(client, OWNER, id, "space", true)).ok);
	assert.equal(await keyOwnerFor(client, FRIEND, "huggingface"), FRIEND, "the person chooses again");
	assert.equal((await keysSharedWith(client, FRIEND))[0].space, true);
	const unwarned = await chooseSharedKey(client, FRIEND, id, true);
	assert.equal(unwarned.ok === false && unwarned.status, 409, "not without the warning");
	assert.equal(await hold(FRIEND), null);
	assert.ok((await chooseSharedKey(client, FRIEND, id, true, true)).ok);

	const held = await hold(FRIEND);
	assert.deepEqual([held?.args.__instanceId, held?.borrowed, held?.up], [space, true, true]);
	assert.deepEqual(db.tables.provider_usage.map((r) => [r.user_id, r.key_owner_id, r.capability]), [[FRIEND, OWNER, "space"]]);
	assert.equal((await hold(OWNER))?.borrowed, false);
	assert.equal(await hold(STRANGER), null);

	const m = await machine();
	const pinned = { userId: FRIEND, args: held?.args };
	assert.deepEqual(filterForMachine(m, [pinned, { userId: FRIEND, args: {} }, { userId: STRANGER, args: held?.args }]), [pinned], "only what is held for it, only theirs");
	const row = { user_id: FRIEND, args: held?.args, instance_id: space };
	assert.equal(workerJobAccess({ instanceId: space, machine: m }, row), "ok");
	// The site neither charges nor refuses it, as for the owner's own work.
	const job = { id: "j1", userId: FRIEND, tool: "source_transcribe", args: held?.args ?? {} };
	const noPlan = async () => false;
	const split = await splitFleetJobs([job], m, noPlan, noPlan, () => false, async (jobs) => ({ offered: jobs, keyed: new Set() }));
	assert.deepEqual([split.allowed.length, split.refused.length, split.trialJobIds.size], [1, 0, 0]);
	assert.equal((await gateFleetUsers([{ userId: FRIEND }], m, noPlan)).length, 1);
	// Calls to the Space carry the owner's Hugging Face sign-in, never asked of the friend.
	const asked: string[] = [];
	const targets = await ownCloudControlTargets(client, FRIEND, Date.now(), async (u) => (asked.push(u), null));
	assert.deepEqual([targets.map((t) => t.instanceId), asked], [[space], [OWNER]]);

	// Taken off the share: the next job, call and sign-in stop, and a waiting one is given back.
	db.tables.mcp_jobs = [{ id: "waiting", user_id: FRIEND, tool: "source_transcribe", status: "pending", args: { ...held?.args }, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
	assert.ok((await setShareExtra(client, OWNER, id, "space", false)).ok);
	const after = await machine();
	assert.equal(workerJobAccess({ instanceId: space, machine: after }, row), "refused");
	assert.equal(machineMayServeUser(after, FRIEND, { pinnedHere: true }), false);
	assert.equal(machineMayServeUser(after, OWNER), true);
	assert.equal(await hold(FRIEND), null);
	assert.deepEqual(await ownCloudControlTargets(client, FRIEND, Date.now(), async () => null), []);
	await sweepOwnCloudHolds(client);
	assert.equal((db.tables.mcp_jobs[0].args as Record<string, unknown>).__instanceId, undefined);
});

test("a person's own machine comes before a borrowed Space, and only a Space is ever shared", async () => {
	const { db, client, id, hold } = await withSpace();
	await setShareExtra(client, OWNER, id, "space", true);
	await chooseSharedKey(client, FRIEND, id, true, true);
	db.tables.own_cloud_connections.push({ user_id: FRIEND, host: "hf_space", instance_id: `hfspace-${FRIEND}`, wake_url: "https://fred-editor.hf.space", enabled: true, last_wake_at: new Date().toISOString() });
	assert.equal((await hold(FRIEND))?.args.__instanceId, `hfspace-${FRIEND}`);
	// The owner's pod is not part of the share, whatever a machine row claims.
	db.tables.own_cloud_connections = [{ user_id: OWNER, host: "runpod", instance_id: `runpod-${OWNER}`, enabled: true }];
	assert.equal(await hold(FRIEND), null);
	for (const provider of ["runpod", "modal", "own_gpu"]) {
		assert.equal(machineMayServeUser({ instanceId: "m", provider, dedicatedUserId: OWNER, sharedWith: [FRIEND] }, FRIEND, { pinnedHere: true }), false, provider);
	}
	// With no Space there is nothing to add.
	await setShareExtra(client, OWNER, id, "space", false);
	const none = await setShareExtra(client, OWNER, id, "space", true);
	assert.equal(none.ok === false && none.status, 409);
});

test("a site whose database has no shares table yet works as before", async () => {
	const { client } = begin();
	const missing = { data: null, error: { code: "PGRST205", message: "no table" } };
	const query: Record<string, unknown> = {};
	for (const m of ["select", "eq", "in", "order", "update", "insert", "single", "maybeSingle"]) query[m] = () => query;
	// biome-ignore lint/suspicious/noThenProperty: a query is awaited, as Supabase's is
	query.then = (ok: (v: typeof missing) => unknown) => Promise.resolve(missing).then(ok);
	const old = { from: (table: string) => (table === "user_key_shares" ? query : client.from(table)) } as typeof client;
	const state = await saveOwnKey(old, OWNER, "anthropic", OWNER_KEY);
	assert.equal(state.providers.find((p) => p.id === "anthropic")?.connected, true);
	assert.deepEqual(await keysSharedWith(old, OWNER), []);
	const add = await addKeyShare(old, OWNER, "anthropic", "fred@example.test");
	assert.equal(add.ok === false && add.status, 503);
});

test("Settings → Keys: the shared key carries the uses, one's own beside it is put aside", () => {
	const claude = { id: "anthropic", connected: true, hint: "5678", status: "ok" as const, lastError: null, sharedBy: "Olive", ownKey: true };
	const rows = keyInventory({ accountAi: { providers: [claude], uses: { director: { provider: "anthropic", model: MODEL } } }, sharedWithMe: [] }).find((g) => g.place === "site")?.rows ?? [];
	const theirs = rows.find((r) => r.sharedBy === "Olive");
	const mine = rows.find((r) => r.pausedFor === "Olive");
	assert.equal(rows.length, 2);
	assert.notEqual(theirs?.id, mine?.id);
	assert.deepEqual([theirs?.hint, theirs?.uses, theirs?.shareable], [null, ["director"], false]);
	assert.deepEqual([mine?.hint, mine?.uses, mine?.shareable], ["…5678", ["notChosen"], true]);
	const none = keyInventory({ accountAi: { providers: [{ ...claude, ownKey: false }], uses: {} } }).find((g) => g.place === "site")?.rows;
	assert.equal(none?.length, 1, "no row of one's own when there is no key of one's own");
});

test("the table: service role only, one share per person, gone with the key", () => {
	const sql = readFileSync("supabase/migrations/20261227200000_user_key_shares.sql", "utf8");
	assert.match(sql, /enable row level security/);
	assert.match(sql, /revoke all on table public\.user_key_shares from public, anon, authenticated/);
	assert.doesNotMatch(sql, /create policy/i);
	assert.match(sql, /unique \(owner_id, provider, user_id\)/);
	assert.match(sql, /\(user_id, provider\) where in_use/);
	for (const store of ["user_llm_keys", "compute_connections", "user_provider_credentials"]) assert.match(sql, new RegExp(`after delete on public\\.${store}\\b`), store);
	assert.match(sql, /check \(not \(share_bucket or share_space\) or provider = 'huggingface'\)/);
	const route = readFileSync("app/api/keys/shares/route.ts", "utf8");
	assert.equal(route.match(/ownKeyRouteUser\(request\)/g)?.length, 4, "every method asks for the person's own session");
});
