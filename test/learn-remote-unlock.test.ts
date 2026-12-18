/**
 * Paying for a product of an allowed remote learn source (`remote:<host>`):
 * the server picks the remote from the path only when the owner allowed it
 * (`learnRemotes`), sends the product on to that remote's /unlock, and leaves
 * Action Editor's own flow as it was. Also: a source's name in a label.
 * (lib/learn/remote-link.ts, lib/learn/link.ts, app/api/ae/[...path]/route.ts.)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { GET as proxyGet } from "@/app/api/ae/[...path]/route";
import { remoteUnlockUrl } from "@/lib/learn/link";
import { handleRemoteLink, type RemoteLinkDeps, type RemoteLinkTarget } from "@/lib/learn/remote-link";
import { ACTION_EDITOR_SOURCE, DEFAULT_LEARN_REMOTE, learnSourceName } from "@/lib/learn/sources";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "@/lib/site/settings";
import { AppRequest } from "@/src/web/http";

const SITE = "https://shop.example.org";
const REMOTE = "https://courses.example.org";
const PRODUCT = "access_0b9f6c1e-6d2a-4b6e-9a51-3c2f1e0d9a77";

let n = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
	try {
		await fn();
		n++;
	} catch (e) {
		console.error(`FAILED: ${name}`);
		throw e;
	}
}

function settings(learnRemotes: string[], actionEditorReferralCode: string | null = null) {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [], learnRemotes, actionEditorReferralCode });
}

const get = (path: string, headers: Record<string, string> = {}) => new AppRequest(`${SITE}${path}`, { headers });
const viaProxy = (path: string) => proxyGet(get(path), { params: Promise.resolve({ path: path.split("?")[0].replace("/api/ae/", "").split("/") }) });

interface Calls {
	started: { product: string | null; remote: string | undefined }[];
	finished: (string | undefined)[];
	unlocked: [string, string][];
}
function fakes(opts: { userId?: string | null; linked?: boolean; finishProduct?: string | null } = {}): { deps: RemoteLinkDeps; calls: Calls } {
	const calls: Calls = { started: [], finished: [], unlocked: [] };
	const deps: RemoteLinkDeps = {
		userId: async () => (opts.userId === undefined ? "user-1" : opts.userId),
		isLinked: async () => opts.linked === true,
		startLink: async (_userId, _origin, product, remote) => {
			calls.started.push({ product, remote });
			return { url: `${remote}/api/oauth/authorize?client_id=x`, cookie: "signed" };
		},
		finishLink: async (_userId, _cookie, _params, remote) => {
			calls.finished.push(remote);
			return { ok: true, product: opts.finishProduct ?? null };
		},
		unlink: async () => {},
		unlockUrl: (product, remote) => {
			calls.unlocked.push([product, remote]);
			return remoteUnlockUrl(product, remote);
		},
	};
	return { deps, calls };
}
const target = (step: string): RemoteLinkTarget => ({ on: true, remote: REMOTE, name: "courses.example.org", id: "remote:courses.example.org", step });

async function main() {
	// Nothing in these tests may reach the network.
	const realFetch = globalThis.fetch;
	const fetched: string[] = [];
	globalThis.fetch = (async (input: unknown) => {
		fetched.push(String(input));
		throw new TypeError("no network in this test");
	}) as typeof fetch;

	await test("a host the owner did not list is refused, and nothing is sent anywhere", async () => {
		settings([REMOTE]);
		for (const host of ["evil.example.org", "169.254.169.254", "localhost", "courses.example.org.evil.example.net", "courses.example.org:8443", "courses.example.org%2f..", "www.actioneditor.com"]) {
			const start = await viaProxy(`/api/ae/@${host}/link/start?product=${PRODUCT}`);
			assert.equal(start.status, 404, host);
			assert.equal(start.headers.get("location"), null, host);
			const callback = await viaProxy(`/api/ae/@${host}/link/callback?code=x&state=y`);
			assert.equal(callback.status, 404, host);
			assert.equal(callback.headers.get("location"), null, host);
			const state = await viaProxy(`/api/ae/@${host}/link`);
			assert.deepEqual(await state.json(), { on: false, linked: false, remote: null }, host);
			const offers = await viaProxy(`/api/ae/@${host}/access/offers?for=course:x`);
			assert.equal(offers.status, 404, host);
		}
		assert.deepEqual(fetched, []);
		// Removed from the list: refused from then on.
		settings([]);
		assert.equal((await viaProxy(`/api/ae/@courses.example.org/link/start?product=${PRODUCT}`)).status, 404);
		assert.deepEqual(fetched, []);
	});

	await test("the unlock address is built only for a listed https origin and an access product", () => {
		settings([REMOTE]);
		assert.equal(remoteUnlockUrl(PRODUCT, REMOTE), `${REMOTE}/unlock?product=${PRODUCT}`);
		for (const bad of ["https://evil.example.org", "http://courses.example.org", "https://courses.example.org:8443", "https://courses.example.org/path", "https://127.0.0.1", "javascript:alert(1)", ""]) {
			assert.throws(() => remoteUnlockUrl(PRODUCT, bad), /not an allowed source/, bad);
		}
		for (const bad of ["prod_STARTER", "access_../x", `${PRODUCT}&next=https://evil.example.org`, ""]) {
			assert.throws(() => remoteUnlockUrl(bad, REMOTE), /not a product/, bad);
		}
		// The owner's Action Editor referral code never goes to another remote.
		settings([REMOTE], "REF123");
		assert.equal(remoteUnlockUrl(PRODUCT, REMOTE), `${REMOTE}/unlock?product=${PRODUCT}`);
	});

	await test("a listed remote: someone signed out signs in here first, and the product comes back with them", async () => {
		settings([REMOTE]);
		const res = await viaProxy(`/api/ae/@courses.example.org/link/start?product=${PRODUCT}`);
		assert.equal(res.status, 302);
		const to = new URL(res.headers.get("location") ?? "");
		assert.equal(to.origin, SITE);
		assert.equal(to.pathname, "/login");
		assert.equal(to.searchParams.get("next"), `/api/ae/@courses.example.org/link/start?product=${PRODUCT}`);
		// Something that is not an access product id is dropped, not passed on.
		const odd = await viaProxy("/api/ae/@courses.example.org/link/start?product=https://evil.example.org");
		assert.equal(new URL(odd.headers.get("location") ?? "").searchParams.get("next"), "/api/ae/@courses.example.org/link/start");
		assert.deepEqual(fetched, []);
	});

	await test("a listed remote: a linked member goes straight to that remote's checkout with the product", async () => {
		settings([REMOTE]);
		const { deps, calls } = fakes({ linked: true });
		const res = await handleRemoteLink(get(`/api/ae/@courses.example.org/link/start?product=${PRODUCT}`), SITE, target("start"), deps);
		assert.equal(res.status, 302);
		assert.equal(res.headers.get("location"), `${REMOTE}/unlock?product=${PRODUCT}`);
		assert.deepEqual(calls.unlocked, [[PRODUCT, REMOTE]]);
		assert.deepEqual(calls.started, []);
		// No product: only told they are linked.
		const plain = await handleRemoteLink(get("/api/ae/@courses.example.org/link/start"), SITE, target("start"), deps);
		assert.equal(plain.status, 200);
		assert.match(await plain.text(), /already linked/);
	});

	await test("a listed remote: linking carries the product, and the callback goes on to pay there", async () => {
		settings([REMOTE]);
		const { deps, calls } = fakes({ linked: false, finishProduct: PRODUCT });
		const start = await handleRemoteLink(get(`/api/ae/@courses.example.org/link/start?product=${PRODUCT}`), SITE, target("start"), deps);
		assert.equal(start.status, 302);
		assert.equal(start.headers.get("location"), `${REMOTE}/api/oauth/authorize?client_id=x`);
		assert.deepEqual(calls.started, [{ product: PRODUCT, remote: REMOTE }]);
		// The PKCE cookie stays under this remote's own path.
		assert.match(start.headers.get("set-cookie") ?? "", /Path=\/api\/ae\/@courses\.example\.org\/link; .*HttpOnly; Secure; SameSite=Lax/);

		const back = await handleRemoteLink(get("/api/ae/@courses.example.org/link/callback?code=c&state=s"), SITE, target("callback"), deps);
		assert.equal(back.status, 302);
		assert.equal(back.headers.get("location"), `${REMOTE}/unlock?product=${PRODUCT}`);
		assert.deepEqual(calls.finished, [REMOTE]);
		assert.match(back.headers.get("set-cookie") ?? "", /Max-Age=0/);

		// Linked with no product: the popup says so and closes, with no redirect.
		const none = fakes({ finishProduct: null });
		const done = await handleRemoteLink(get("/api/ae/@courses.example.org/link/callback?code=c&state=s"), SITE, target("callback"), none.deps);
		assert.equal(done.status, 200);
		assert.equal(done.headers.get("location"), null);
	});

	await test("a remote dropped from the list between start and callback is not paid on", async () => {
		settings([]);
		const { deps } = fakes({ finishProduct: PRODUCT });
		const back = await handleRemoteLink(get("/api/ae/@courses.example.org/link/callback?code=c&state=s"), SITE, target("callback"), deps);
		assert.equal(back.status, 404);
		assert.equal(back.headers.get("location"), null);
	});

	await test("a write to the link comes from this site's own page only", async () => {
		settings([REMOTE]);
		const { deps } = fakes({ linked: true });
		const del = (origin?: string) =>
			handleRemoteLink(new AppRequest(`${SITE}/api/ae/@courses.example.org/link`, { method: "DELETE", headers: origin ? { origin } : {} }), SITE, target(""), deps);
		assert.equal((await del("https://evil.example.org")).status, 403);
		assert.equal((await del()).status, 403);
		assert.equal((await del(SITE)).status, 200);
	});

	await test("Action Editor's own flow is as it was", () => {
		settings([REMOTE]);
		assert.equal(remoteUnlockUrl(PRODUCT), `${DEFAULT_LEARN_REMOTE}/unlock?product=${PRODUCT}`);
		settings([REMOTE], "REF123");
		assert.equal(remoteUnlockUrl(PRODUCT), `${DEFAULT_LEARN_REMOTE}/unlock?product=${PRODUCT}&ref=REF123`);
		const start = readFileSync("app/api/ae/link/start/route.ts", "utf8");
		assert.match(start, /if \(product\) return Response\.redirect\(remoteUnlockUrl\(product\), 302\)/);
		assert.match(start, /startLink\(session\.internalUserId, origin, product\)/);
		assert.match(readFileSync("app/api/ae/link/callback/route.ts", "utf8"), /Location: remoteUnlockUrl\(result\.product\)/);
		// The proxy hands a `@<host>` link to the shared steps with the target it matched, and names no host.
		const route = readFileSync("app/api/ae/[...path]/route.ts", "utf8");
		assert.match(route, /handleRemoteLink\(request, origin, \{ on: target\.on, remote: target\.remote/);
		assert.doesNotMatch(route, /https:\/\//);
	});

	await test("each source is named by its own name", () => {
		assert.equal(learnSourceName(ACTION_EDITOR_SOURCE), "Action Editor");
		assert.equal(learnSourceName("remote:courses.example.org"), "courses.example.org");
		assert.equal(learnSourceName("remote:www.b.example.net"), "b.example.net");
		for (const none of [undefined, null, "", "site", "remote:", "remote:../x", "remote:127.0.0.1", "other"]) assert.equal(learnSourceName(none), null, String(none));
		// The rail's squares take the name through the message's placeholder, in every language.
		for (const f of ["packages/actioneditor-editor/training/TrainingRailItems.tsx", "packages/actioneditor-editor/community/CommunityRailItems.tsx"]) {
			const src = readFileSync(f, "utf8");
			assert.match(src, /tAccess\("fromSourceLabel", \{ title, source \}\)/, f);
			assert.match(src, /sourceLabel\(\w+\.title, learnSourceName\(\w+\.source\)\)/, f);
			assert.doesNotMatch(src, /fromActionEditorLabel/, f);
		}
		for (const locale of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
			const messages = JSON.parse(readFileSync(`lib/i18n/messages/${locale}/access.json`, "utf8")) as Record<string, unknown>;
			const label = String(messages.fromSourceLabel);
			assert.ok(label.includes("{title}") && label.includes("{source}"), locale);
			assert.ok(!label.includes("Action Editor"), locale);
			assert.equal(messages.fromActionEditorLabel, undefined, locale);
		}
	});

	globalThis.fetch = realFetch;
	console.log(`learn-remote-unlock: ok (${n})`);
}

void main();
