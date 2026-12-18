import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createWpCloud,
	launchAnswerUsable,
	parseLaunchAnswer,
	shouldAttachSession,
	stateFromAnswer,
	wpTierLabel,
} from "../integrations/wordpress/host/cloud-session";
import { parseWpLaunch } from "../integrations/wordpress/host/site-client";

const ORIGIN = "https://www.actioneditor.com";
const REST = "https://site.example/wp-json/action-editor/v1";
const SITE_TOKEN = "a".repeat(64);
const LAUNCH = "eyJpc3MiOiJzaXRlIn0.c2lnbmF0dXJl";
const LAUNCH_2 = "eyJpc3MiOiJzaXRlMiJ9.c2lnbmF0dXJlMg";
const HOUR = 3_600_000;

interface Call {
	url: string;
	method: string;
	header: string | null;
	body: string | null;
}

function answer(token: string | null, extra: Record<string, unknown> = {}) {
	return {
		hostAppId: "wordpress",
		connectionId: "site_1",
		externalId: "https://site.example",
		label: "site.example",
		tier: "site",
		requestedTier: "site",
		hostUser: { id: "7", role: "editor", caps: ["actioneditor_use"] },
		linked: false,
		payer: "site_owner",
		session: token !== null,
		...(token ? { sessionToken: token, sessionHeader: "x-ae-host-session", sessionExpiresAt: NOW + 4 * HOUR } : {}),
		...extra,
	};
}

const NOW = 1_800_000_000_000;

function memoryStorage() {
	const map = new Map<string, string>();
	return {
		map,
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
		removeItem: (k: string) => void map.delete(k),
	};
}

/** A fake server: the launch route hands out `tokens` in order; `routes` answers the rest. */
function fakeServer(opts: {
	tokens?: (string | null)[];
	routes?: (call: Call) => Response | undefined;
	launchStatus?: number;
}) {
	const calls: Call[] = [];
	const tokens = [...(opts.tokens ?? ["sess_1"])];
	const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN);
		const headers = new Headers(init?.headers);
		const call: Call = {
			url: url.href,
			method: (init?.method ?? "GET").toUpperCase(),
			header: headers.get("x-ae-host-session"),
			body: typeof init?.body === "string" ? init.body : null,
		};
		calls.push(call);
		if (url.pathname === "/api/hosts/launch") {
			if (opts.launchStatus && opts.launchStatus !== 200) return Response.json({ error: "x" }, { status: opts.launchStatus });
			return Response.json(answer(tokens.shift() ?? null));
		}
		const routed = opts.routes?.(call);
		if (routed) return routed;
		if (url.pathname === "/api/hosts/session") {
			return Response.json({ monthlyCap: 100, creditsRemaining: 42 });
		}
		return new Response("ok");
	};
	return { calls, fetch };
}

async function settle() {
	for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

test("the fragment's launch token is read when present and well formed, and left out otherwise", () => {
	const base = `#rest=${encodeURIComponent(REST)}&token=${SITE_TOKEN}&attachment=12&site=My%20Site`;
	const without = parseWpLaunch(base);
	assert.ok(without);
	assert.equal(without.launchToken, undefined);
	assert.equal(without.site, "My Site");
	assert.equal(without.attachment, 12);

	const withLaunch = parseWpLaunch(`${base}&launch=${LAUNCH}`);
	assert.equal(withLaunch?.launchToken, LAUNCH);

	// Not a site-signed token: ignored, the launch itself still stands.
	const bad = parseWpLaunch(`${base}&launch=${encodeURIComponent("<script>")}`);
	assert.ok(bad);
	assert.equal(bad.launchToken, undefined);
	assert.equal(parseWpLaunch(`${base}&launch=${"a".repeat(5000)}.b`)?.launchToken, undefined);

	// No site token: still not a launch, whatever `launch` says.
	assert.equal(parseWpLaunch(`#rest=${encodeURIComponent(REST)}&launch=${LAUNCH}`), null);
});

test("the header goes only to allowed same-origin paths, and only with a session", () => {
	assert.equal(shouldAttachSession("/api/hosts/session", ORIGIN, "tok"), true);
	assert.equal(shouldAttachSession(`${ORIGIN}/api/hosts/link/start`, ORIGIN, "tok"), true);
	assert.equal(shouldAttachSession("/api/hosts/session", ORIGIN, null), false);
	assert.equal(shouldAttachSession("/api/hosts/session", ORIGIN, ""), false);
	assert.equal(shouldAttachSession("/api/mcp", ORIGIN, "tok"), false);
	assert.equal(shouldAttachSession("/api/hosts/sessionx", ORIGIN, "tok"), false);
	assert.equal(shouldAttachSession("/api/hosts/links", ORIGIN, "tok"), false);
	assert.equal(shouldAttachSession("https://evil.example/api/hosts/session", ORIGIN, "tok"), false);
	assert.equal(shouldAttachSession(`${REST}/session`, ORIGIN, "tok"), false);
	assert.equal(shouldAttachSession("//evil.example/api/hosts/session", ORIGIN, "tok"), false);
});

test("a launch is posted once; the header follows the allow-list and never leaves the origin", async () => {
	const server = fakeServer({ tokens: ["sess_1"] });
	const storage = memoryStorage();
	const cloud = createWpCloud({
		fetch: server.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => assert.fail("no refresh expected"),
		storage,
		now: () => NOW,
	});
	const state = await cloud.start(LAUNCH);
	await settle();
	const launches = server.calls.filter((c) => c.url.endsWith("/api/hosts/launch"));
	assert.equal(launches.length, 1);
	assert.equal(launches[0].method, "POST");
	assert.deepEqual(JSON.parse(launches[0].body ?? "{}"), { token: LAUNCH });
	assert.equal(launches[0].header, null);
	assert.equal(state.tier, "site");
	assert.equal(cloud.state().creditsRemaining, 42);
	assert.equal(cloud.state().monthlyCap, 100);
	// Kept for a reload of this tab, without the launch token.
	const kept = storage.map.get("ec.host.cloud") ?? "";
	assert.match(kept, /sess_1/);
	assert.doesNotMatch(kept, new RegExp(LAUNCH));

	server.calls.length = 0;
	await cloud.fetch("/api/hosts/session");
	await cloud.fetch("/api/mcp", { method: "POST", headers: { "X-AE-Host-Session": "sess_1" } });
	await cloud.fetch("https://evil.example/api/hosts/session", { headers: { "x-ae-host-session": "sess_1" } });
	await cloud.fetch(`${REST}/media`);
	assert.deepEqual(
		server.calls.map((c) => [new URL(c.url).host + new URL(c.url).pathname, c.header]),
		[
			["www.actioneditor.com/api/hosts/session", "sess_1"],
			["www.actioneditor.com/api/mcp", null],
			["evil.example/api/hosts/session", null],
			["site.example/wp-json/action-editor/v1/media", null],
		],
	);
});

test("a 401 asks the site for a fresh launch token once, and retries once", async () => {
	let sessionCalls = 0;
	const server = fakeServer({
		tokens: ["sess_1", "sess_2"],
		routes: (call) => {
			if (new URL(call.url).pathname !== "/api/hosts/link/start") return undefined;
			sessionCalls++;
			return call.header === "sess_2" ? Response.json({ url: "/host/link?t=x" }) : Response.json({ error: "unauthorized" }, { status: 401 });
		},
	});
	const asked: unknown[] = [];
	const cloud = createWpCloud({
		fetch: server.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async (opts) => {
			asked.push(opts);
			return LAUNCH_2;
		},
		storage: memoryStorage(),
		now: () => NOW,
	});
	await cloud.start(LAUNCH);
	await settle();
	const res = await cloud.fetch("/api/hosts/link/start", { method: "POST", body: "{}" });
	assert.equal(res.status, 200);
	assert.equal(sessionCalls, 2);
	assert.equal(asked.length, 1);
	assert.equal(cloud.sessionToken(), "sess_2");

	// Still refused with the fresh session: one refresh, one retry, then the 401 stands.
	const server2 = fakeServer({
		tokens: ["sess_1", "sess_2", "sess_3"],
		routes: (call) =>
			new URL(call.url).pathname === "/api/hosts/link/start" ? Response.json({}, { status: 401 }) : undefined,
	});
	let refreshes = 0;
	const cloud2 = createWpCloud({
		fetch: server2.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => {
			refreshes++;
			return LAUNCH_2;
		},
		storage: memoryStorage(),
		now: () => NOW,
	});
	await cloud2.start(LAUNCH);
	await settle();
	const res2 = await cloud2.fetch("/api/hosts/link/start", { method: "POST", body: "{}" });
	assert.equal(res2.status, 401);
	assert.equal(refreshes, 1);
	assert.equal(server2.calls.filter((c) => c.url.endsWith("/link/start")).length, 2);
});

test("a 401 on a route outside the allow-list never refreshes", async () => {
	const server = fakeServer({
		routes: (call) => (new URL(call.url).pathname === "/api/mcp" ? new Response("", { status: 401 }) : undefined),
	});
	let refreshes = 0;
	const cloud = createWpCloud({
		fetch: server.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => {
			refreshes++;
			return LAUNCH_2;
		},
		storage: memoryStorage(),
		now: () => NOW,
	});
	await cloud.start(LAUNCH);
	await settle();
	const res = await cloud.fetch("/api/mcp", { method: "POST" });
	assert.equal(res.status, 401);
	assert.equal(refreshes, 0);
});

test("without a launch token or a kept session nothing is sent anywhere", async () => {
	const server = fakeServer({});
	const cloud = createWpCloud({
		fetch: server.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => assert.fail("the site is not asked"),
		storage: memoryStorage(),
		now: () => NOW,
	});
	const state = await cloud.start(undefined);
	await settle();
	assert.equal(server.calls.length, 0);
	assert.equal(state.active, false);
	assert.equal(state.tier, "free");
	// The guard's pass-through blocks everything when inactive, the launch route included.
	assert.equal(cloud.passThrough("/api/hosts/launch", { method: "POST" }, server.fetch), null);
	assert.equal(cloud.passThrough("/api/hosts/session", undefined, server.fetch), null);
	// Plain fetch still adds nothing.
	await cloud.fetch("/api/hosts/session");
	assert.equal(server.calls[0].header, null);
});

test("a failed launch falls back to free and keeps nothing", async () => {
	const server = fakeServer({ launchStatus: 401 });
	const storage = memoryStorage();
	const cloud = createWpCloud({
		fetch: server.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => null,
		storage,
		now: () => NOW,
	});
	const state = await cloud.start(LAUNCH);
	assert.equal(state.active, false);
	assert.equal(storage.map.size, 0);
	assert.equal(cloud.passThrough("/api/hosts/session", undefined, server.fetch), null);
});

test("a reload reuses the kept session until it ends, then asks the site; a 404 there means free", async () => {
	const storage = memoryStorage();
	const first = fakeServer({ tokens: ["sess_1"] });
	await createWpCloud({ fetch: first.fetch, origin: ORIGIN, rest: REST, launchToken: async () => null, storage, now: () => NOW }).start(LAUNCH);
	await settle();

	// Same tab, an hour later: no launch, no site call.
	const again = fakeServer({ tokens: [] });
	let asked = 0;
	const reloaded = createWpCloud({
		fetch: again.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => {
			asked++;
			return null;
		},
		storage,
		now: () => NOW + HOUR,
	});
	const state = await reloaded.start(undefined);
	assert.equal(state.tier, "site");
	assert.equal(asked, 0);
	await settle();
	assert.equal(again.calls.filter((c) => c.url.endsWith("/launch")).length, 0);
	await reloaded.fetch("/api/hosts/session");
	assert.equal(again.calls.at(-1)?.header, "sess_1");

	// A kept session for another site is not used.
	const otherSite = fakeServer({});
	const other = createWpCloud({
		fetch: otherSite.fetch,
		origin: ORIGIN,
		rest: "https://other.example/wp-json/action-editor/v1",
		launchToken: async () => assert.fail("not asked"),
		storage,
		now: () => NOW + HOUR,
	});
	assert.equal((await other.start(undefined)).active, false);
	assert.equal(otherSite.calls.length, 0);

	// Five hours later the session has ended: the site is asked, and a fresh launch replaces it.
	const late = fakeServer({ tokens: ["sess_9"] });
	const refreshed = createWpCloud({
		fetch: late.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => LAUNCH_2,
		storage,
		now: () => NOW + 5 * HOUR,
	});
	await refreshed.start(undefined);
	assert.equal(refreshed.sessionToken(), "sess_9");
	assert.deepEqual(JSON.parse(late.calls[0].body ?? "{}"), { token: LAUNCH_2 });

	// Ended again and the site's plugin has no launch-token route (404 → null): free, nothing kept.
	const old = fakeServer({});
	const gone = createWpCloud({
		fetch: old.fetch,
		origin: ORIGIN,
		rest: REST,
		launchToken: async () => null,
		storage,
		now: () => NOW + 10 * HOUR,
	});
	const freeState = await gone.start(undefined);
	assert.equal(freeState.active, false);
	assert.equal(freeState.tier, "free");
	assert.equal(storage.map.has("ec.host.cloud"), false);
	assert.equal(old.calls.length, 0);
});

test("stored-session expiry keeps a minute's margin; a visitor's answer has nothing to expire", () => {
	const a = parseLaunchAnswer(answer("sess_1"));
	assert.ok(a);
	assert.equal(launchAnswerUsable(a, NOW), true);
	assert.equal(launchAnswerUsable(a, NOW + 4 * HOUR - 30_000), false);
	assert.equal(launchAnswerUsable(a, NOW + 4 * HOUR + 1), false);
	const visitor = parseLaunchAnswer(answer(null, { hostUser: { id: "0", role: "visitor", caps: [] }, tier: "free" }));
	assert.ok(visitor);
	assert.equal(launchAnswerUsable(visitor, NOW + 100 * HOUR), true);
	assert.equal(stateFromAnswer(visitor).canLink, false);
	assert.equal(parseLaunchAnswer({ tier: "gold", connectionId: "x" }), null);
	assert.equal(parseLaunchAnswer(null), null);
});

test("linking is offered to a signed-in user not on their own account, unless the site refuses", () => {
	const free = parseLaunchAnswer(answer("s", { tier: "free", payer: null }));
	assert.ok(free);
	assert.equal(stateFromAnswer(free).canLink, true);
	const own = parseLaunchAnswer(answer("s", { tier: "own", linked: true, payer: "linked_user" }));
	assert.ok(own);
	assert.equal(stateFromAnswer(own).canLink, false);
	const refused = parseLaunchAnswer(answer("s", { tier: "free", linkAllowed: false }));
	assert.ok(refused);
	assert.equal(stateFromAnswer(refused).canLink, false);
	const siteOnly = parseLaunchAnswer(answer("s", { accountMode: "site" }));
	assert.ok(siteOnly);
	assert.equal(stateFromAnswer(siteOnly).canLink, false);
});

test("an unverified site: verified is read, linking is not offered, older answers say nothing", () => {
	const unverified = parseLaunchAnswer(answer("s", { tier: "site", payer: "site_owner", verified: false, linkAllowed: false }));
	assert.ok(unverified);
	assert.equal(unverified.verified, false);
	const state = stateFromAnswer(unverified);
	assert.equal(state.verified, false);
	assert.equal(state.canLink, false);
	assert.equal(state.tier, "site", "the site tier still works");
	// verified: false alone (no linkAllowed) still refuses linking.
	const bare = parseLaunchAnswer(answer("s", { tier: "free", verified: false }));
	assert.ok(bare);
	assert.equal(stateFromAnswer(bare).canLink, false);
	const ok = parseLaunchAnswer(answer("s", { tier: "free", verified: true }));
	assert.ok(ok);
	assert.equal(stateFromAnswer(ok).verified, true);
	assert.equal(stateFromAnswer(ok).canLink, true);
	const older = parseLaunchAnswer(answer("s", { tier: "free" }));
	assert.ok(older);
	assert.equal(older.verified, undefined);
	assert.equal(stateFromAnswer(older).verified, null);
	const junk = parseLaunchAnswer(answer("s", { tier: "free", verified: "no" }));
	assert.equal(junk?.verified, undefined, "only a boolean counts");
});

test("the guard pass-through: the launch route bare, the allowed routes with a session, nothing else", async () => {
	const server = fakeServer({ tokens: ["sess_1"] });
	const cloud = createWpCloud({ fetch: server.fetch, origin: ORIGIN, rest: REST, launchToken: async () => null, storage: memoryStorage(), now: () => NOW });
	await cloud.start(LAUNCH);
	await settle();
	server.calls.length = 0;
	assert.equal(cloud.passThrough("/api/mcp", { method: "POST" }, server.fetch), null);
	assert.equal(cloud.passThrough("https://evil.example/api/hosts/session", undefined, server.fetch), null);
	const passed = cloud.passThrough("/api/hosts/session", undefined, server.fetch);
	assert.ok(passed);
	await passed;
	assert.equal(server.calls[0].header, "sess_1");
});

test("the account line per tier", () => {
	assert.equal(wpTierLabel({ tier: "free", creditsRemaining: null }, "My Site"), "Free — runs in this browser");
	assert.equal(wpTierLabel({ tier: "site", creditsRemaining: 42 }, "My Site"), "Site account (paid by My Site) · 42 credits left this month");
	assert.equal(wpTierLabel({ tier: "site", creditsRemaining: null }, "My Site"), "Site account (paid by My Site)");
	assert.equal(wpTierLabel({ tier: "own", creditsRemaining: null }, "My Site"), "Your Action Editor account");
	assert.equal(
		wpTierLabel({ tier: "own", creditsRemaining: null, accountEmail: "jo@example.com" }, "My Site"),
		"Your Action Editor account (jo@example.com)",
	);
});
