/**
 * lib/site/app-origin.ts: the install's own public origin, never a guessed one.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AppOriginUnsetError, appOrigin, isOwnAddress, linkOrigin, namedOrigin, requireAppOrigin, shownOrigin, siteUrl, withAskedOrigin } from "../lib/site/app-origin";
import { publicSiteOrigin, publicSiteUrl, setPublicSite } from "../lib/site/public-site";
import { avatarInviteUrl } from "../lib/avatar/invites";
import { machineAppBaseUrl, missingForMachines, noMachinesYet, ownCloudAppBaseUrl } from "../lib/fleet/own-cloud";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { toolServerRedirectUrl } from "../lib/tool-servers/service";
import { askedAt, BY_HTTPS, onSite, type SiteSetup } from "./helpers/site-setup";

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("nothing set: no origin, and requireAppOrigin names the variable", () => {
	assert.equal(appOrigin({ env: {} }), null);
	assert.throws(() => requireAppOrigin({ env: {} }, "Share links"), (e: unknown) => {
		assert.ok(e instanceof AppOriginUnsetError);
		assert.match((e as Error).message, /PUBLIC_APP_URL/);
		assert.match((e as Error).message, /Share links/);
		return true;
	});
});

test("order: PUBLIC_APP_URL, PUBLIC_SITE_URL, Vercel's production address, the request", () => {
	const request = { url: "https://req.example.org/api/x", headers: new Headers() };
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "https://a.example.com/", PUBLIC_SITE_URL: "https://b.example.com" } }), "https://a.example.com");
	assert.equal(appOrigin({ env: { PUBLIC_SITE_URL: "https://b.example.com/path" } }), "https://b.example.com");
	assert.equal(appOrigin({ env: { VERCEL_PROJECT_PRODUCTION_URL: "c.example.com" } }), "https://c.example.com");
	assert.equal(appOrigin({ env: {}, request }), "https://req.example.org");
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "https://a.example.com" }, request }), "https://a.example.com");
});

test("worker: WORKER_APP_BASE_URL first; httpsOnly drops http and junk", () => {
	const env = { WORKER_APP_BASE_URL: "https://boxes.example.com", PUBLIC_APP_URL: "https://a.example.com" };
	assert.equal(appOrigin({ env, worker: true }), "https://boxes.example.com");
	assert.equal(appOrigin({ env }), "https://a.example.com");
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "http://localhost:3000" } }), "http://localhost:3000");
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "http://localhost:3000" }, httpsOnly: true }), null);
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "not a url at all" } }), null);
});

test("the address the owner entered in /admin stands before the one a request came in on, and after the variables", () =>
	onSite({ settings: { address: "https://video.example.com" } }, () => {
		const request = askedAt("evil.example", BY_HTTPS);
		assert.equal(appOrigin({ request }), "https://video.example.com");
		assert.equal(withAskedOrigin("https://evil.example", () => appOrigin()), "https://video.example.com");
		assert.equal(namedOrigin(), "https://video.example.com");
		process.env.PUBLIC_APP_URL = "https://first.example.com";
		assert.equal(appOrigin({ request }), "https://first.example.com");
	}));

test("with no address named, each request's links name the address it came in on, also while another one is answered", () =>
	onSite({}, async () => {
		const turn = () => new Promise((r) => setImmediate(r));
		const answer = (origin: string) =>
			withAskedOrigin(origin, async () => {
				const seen: unknown[] = [];
				for (let i = 0; i < 3; i++) {
					// What the root route gives a page as it makes it: the same for all of them.
					setPublicSite({ origin: namedOrigin(), hosts: null, name: "Site", supportEmail: null });
					await turn();
					seen.push(appOrigin(), siteUrl("/share"), publicSiteOrigin(), publicSiteUrl("/api/mcp"));
				}
				return new Set(seen);
			});
		const [a, b] = await Promise.all([answer("https://a.example"), answer("https://b.example")]);
		assert.deepEqual([...a], ["https://a.example", "https://a.example/share", "https://a.example/api/mcp"]);
		assert.deepEqual([...b], ["https://b.example", "https://b.example/share", "https://b.example/api/mcp"]);
		// Nothing of either is left for what runs without a request.
		assert.deepEqual([appOrigin(), publicSiteOrigin(), process.env.PUBLIC_APP_URL], [null, "", undefined]);
	}));

// Who asks at which address, on a site set up how: where a sign-in email's link leads (null: the code alone), what an
// address for somebody else is, and the address the person asking is shown to pass on.
const NAMED: SiteSetup = { env: { PUBLIC_APP_URL: "https://video.example.com" } };
const IN_ADMIN: SiteSetup = { settings: { address: "https://video.example.com", forwardHosts: ["old.example.net", "shop.example.net:8443"] } };
const TWO_DOMAINS: SiteSetup = { env: { PUBLIC_APP_URL: "https://brand-a.example" }, workers: true };
const VIDEO = "https://video.example.com";
for (const [what, setup, host, headers, link, forOthers, shown] of [
	["the site's own address", NAMED, "video.example.com", BY_HTTPS, VIDEO, VIDEO, VIDEO],
	["a proxy that does not say how the browser came", NAMED, "video.example.com", {}, VIDEO, VIDEO, VIDEO],
	["the same with www.", NAMED, "www.video.example.com", BY_HTTPS, "https://www.video.example.com", VIDEO, "https://www.video.example.com"],
	["a host somebody made up", NAMED, "evil.example", BY_HTTPS, VIDEO, VIDEO, VIDEO],
	["the site's name with a port of somebody else's", NAMED, "video.example.com:8080", {}, VIDEO, VIDEO, VIDEO],
	["a host that only begins like the site's", NAMED, "video.example.com.evil.example", BY_HTTPS, VIDEO, VIDEO, VIDEO],
	["a made-up host behind this computer's own", NAMED, "localhost:3000", { "x-forwarded-host": "evil.example", ...BY_HTTPS }, VIDEO, VIDEO, VIDEO],
	["this very computer", NAMED, "localhost:3000", {}, "http://localhost:3000", VIDEO, VIDEO],
	["the address in /admin", IN_ADMIN, "video.example.com", BY_HTTPS, VIDEO, VIDEO, VIDEO],
	["a made-up host, with the address in /admin", IN_ADMIN, "evil.example", BY_HTTPS, VIDEO, VIDEO, VIDEO],
	["another domain of the site", IN_ADMIN, "old.example.net", BY_HTTPS, "https://old.example.net", VIDEO, "https://old.example.net"],
	["another domain of the site, by its port", IN_ADMIN, "shop.example.net:8443", BY_HTTPS, "https://shop.example.net:8443", VIDEO, "https://shop.example.net:8443"],
	["that domain at another port", IN_ADMIN, "old.example.net:8443", BY_HTTPS, VIDEO, VIDEO, VIDEO],
	["no address named", {}, "video.example.com", BY_HTTPS, null, null, VIDEO],
	["no address named, on this very computer", {}, "127.0.0.1:3000", {}, "http://127.0.0.1:3000", null, "http://127.0.0.1:3000"],
	["the first of two domains on AI Studio", TWO_DOMAINS, "brand-a.example", BY_HTTPS, "https://brand-a.example", "https://brand-a.example", "https://brand-a.example"],
	["the second of two domains on AI Studio", TWO_DOMAINS, "brand-b.example", BY_HTTPS, "https://brand-b.example", "https://brand-a.example", "https://brand-b.example"],
	["AI Studio with no address named", { workers: true }, "brand-b.example", BY_HTTPS, "https://brand-b.example", "https://brand-b.example", "https://brand-b.example"],
	["Vercel, which checks the host too", { env: { VERCEL: "1", PUBLIC_APP_URL: VIDEO } }, "brand-b.example", BY_HTTPS, "https://brand-b.example", VIDEO, "https://brand-b.example"],
] as [string, SiteSetup, string, Record<string, string>, string | null, string | null, string][]) {
	test(`asked at ${host} (${what})`, () =>
		onSite(setup, () => {
			const request = askedAt(host, headers);
			assert.equal(linkOrigin({ request }), link, "a sign-in email's link");
			assert.equal(appOrigin({ request, forOthers: true }), forOthers, "for somebody else");
			assert.equal(shownOrigin(request), shown, "shown to the person asking");
		}));
}

test("a file under the site's own address is known by its host, on any of the site's domains and by http too", async () => {
	const own = (address: string) => isOwnAddress(new URL(address));
	await onSite(IN_ADMIN, () => {
		for (const address of ["https://video.example.com/api/f", "http://video.example.com/api/f", "https://www.video.example.com/f", "https://old.example.net/f"]) assert.equal(own(address), true, address);
		for (const address of ["https://evil.example/f", "https://video.example.com:8080/f"]) assert.equal(own(address), false, address);
		// Where the owner named an address, whoever writes another host into his request does not make it the site's.
		assert.equal(withAskedOrigin("https://evil.example", () => own("https://evil.example/f")), false);
	});
	await onSite({}, () => {
		assert.equal(own("https://video.example.com/f"), false);
		assert.equal(withAskedOrigin("https://video.example.com", () => own("http://video.example.com/f")), true);
	});
	await onSite(TWO_DOMAINS, () => assert.equal(withAskedOrigin("https://brand-b.example", () => own("https://brand-b.example/f")), true));
});

test("every request gets the address the browser asked for before anything reads one, and its links have it to themselves", () => {
	const server = read("src/server.ts");
	const entry = server.slice(server.indexOf("async fetch("), server.indexOf("async function answer("));
	assert.match(entry, /const request = withHeaders\(arrived, requestPublicHref\(arrived\), undefined\);/);
	assert.match(entry, /return withAskedOrigin\(new URL\(request\.url\)\.origin, async \(\) =>/);
	assert.match(entry, /answer\(request, \.\.\.rest\)/);
	// The page is told the address the owner named, never the one this request came in on.
	assert.match(read("src/routes/__root.tsx"), /publicSite: \{ origin: namedOrigin\(\),/);
});

test("what goes to somebody else, or is shown to be passed on, asks for an address that is surely the site's", () => {
	for (const rel of [
		"app/api/pages/report/route.ts",
		"integrations/highlevel-chat/service.ts",
		"lib/business/plan-mail.ts",
		"lib/business/plan-readings.ts",
		"lib/community/store.ts",
		"lib/fleet/env.ts",
		"lib/fleet/ops.ts",
		"lib/fleet/own-cloud.ts",
		"lib/generators/external-job.ts",
		"lib/livestream/worker.ts",
		"lib/mcp/salad-trigger.ts",
		"lib/payments/prepaid-reminder.ts",
		"lib/team/seat-notice.ts",
	]) {
		const text = read(rel);
		const calls = text.split("\n").filter((line) => /\b(appOrigin|requireAppOrigin|siteUrl)\(/.test(line));
		assert.ok(calls.length > 0, rel);
		// What several calls of a file share stands in one constant.
		const shared = new Map([...text.matchAll(/^const (\w+) = (\{.*\}) as const;$/gm)].map((m) => [m[1], m[2]]));
		for (const line of calls) assert.match(line.replace(/\.\.\.(\w+)/g, (spread, name) => shared.get(name) ?? spread), /forOthers: true/, `${rel}: ${line.trim()}`);
	}
	for (const rel of ["app/api/affiliates/route.ts", "app/api/pipeline-merge-ingest/route.ts", "integrations/firstpromoter/routes/postbacks.ts", "src/screens/site-page.tsx"]) {
		assert.match(read(rel), /\bshownOrigin\(/, rel);
		assert.doesNotMatch(read(rel), /nextUrl\.origin|request(Public)?Origin\(/, rel);
	}
	// A person's links for their clients to connect with: on each domain of the site, that domain's.
	for (const rel of ["app/api/social-connections/route.ts", "app/api/posting/connections/route.ts"]) assert.match(read(rel), /\bownConnectLinks\(supabase, [\w.]+, shownOrigin\(request\)\)/, rel);
	// The owner's notice of a claim: anybody who claims sets it off.
	assert.match(read("lib/access/claims.ts"), /async function tellOwners\([\s\S]*?appOrigin\(\{ request, forOthers: true \}\)[\s\S]*?async function tellBuyer/);
});

test("callers use the install's address and refuse without one", () => {
	assert.equal(avatarInviteUrl("tok", { PUBLIC_APP_URL: "https://mine.example.com" }), "https://mine.example.com/avatar-invite/tok");
	assert.throws(() => avatarInviteUrl("tok", {}), AppOriginUnsetError);
	assert.equal(
		toolServerRedirectUrl({ PUBLIC_APP_URL: "https://mine.example.com" }),
		"https://mine.example.com/api/user/tool-servers/oauth/callback",
	);
	assert.throws(() => toolServerRedirectUrl({}), AppOriginUnsetError);
	const WORKER_TOKEN_SECRET = "example-secret";
	assert.equal(ownCloudAppBaseUrl({ WORKER_APP_BASE_URL: "https://boxes.example.com", WORKER_TOKEN_SECRET }), "https://boxes.example.com");
	assert.throws(() => ownCloudAppBaseUrl({ WORKER_APP_BASE_URL: "https://boxes.example.com" }), /Set WORKER_TOKEN_SECRET/);
	assert.throws(() => ownCloudAppBaseUrl({ WORKER_TOKEN_SECRET }), AppOriginUnsetError);
	// A machine that is there already links without the secret, and never to a guessed address.
	assert.equal(machineAppBaseUrl({ WORKER_APP_BASE_URL: "https://boxes.example.com" }), "https://boxes.example.com");
	assert.throws(() => machineAppBaseUrl({ WORKER_TOKEN_SECRET }), AppOriginUnsetError);
	assert.throws(() => ownCloudAppBaseUrl({ PUBLIC_APP_URL: "http://plain.example.com", WORKER_TOKEN_SECRET }), AppOriginUnsetError);
});

test("what a site needs before a machine can work for it: an https address, from a variable or from /admin, and the secret", () => {
	const WORKER_TOKEN_SECRET = "example-secret";
	assert.deepEqual(missingForMachines({}), ["PUBLIC_APP_URL", "WORKER_TOKEN_SECRET"]);
	assert.deepEqual(missingForMachines({ PUBLIC_APP_URL: "http://plain.example.com", WORKER_TOKEN_SECRET }), ["PUBLIC_APP_URL"]);
	assert.deepEqual(missingForMachines({ PUBLIC_APP_URL: "https://video.example.com" }), ["WORKER_TOKEN_SECRET"]);
	assert.deepEqual(missingForMachines({ WORKER_APP_BASE_URL: "https://boxes.example.com", WORKER_TOKEN_SECRET }), []);

	const names = ["WORKER_APP_BASE_URL", "PUBLIC_APP_URL", "PUBLIC_SITE_URL", "VERCEL_PROJECT_PRODUCTION_URL", "WORKER_TOKEN_SECRET"];
	const before = names.map((name) => process.env[name]);
	for (const name of names) delete process.env[name];
	try {
		assert.equal(noMachinesYet(), "No machine can work for this site until its owner sets PUBLIC_APP_URL (the site's public https address) and WORKER_TOKEN_SECRET (a long random string).");
		// The host of a request, which anybody can write into it on a server of one's own, makes no site ready.
		assert.deepEqual(withAskedOrigin("https://stranger.example", () => missingForMachines()), ["PUBLIC_APP_URL", "WORKER_TOKEN_SECRET"]);
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, address: "https://video.example.com" });
		assert.equal(noMachinesYet(), "No machine can work for this site until its owner sets WORKER_TOKEN_SECRET (a long random string).");
		process.env.WORKER_TOKEN_SECRET = WORKER_TOKEN_SECRET;
		assert.deepEqual([noMachinesYet(), ownCloudAppBaseUrl()], [null, "https://video.example.com"]);
	} finally {
		setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
		names.forEach((name, i) => {
			if (before[i] === undefined) delete process.env[name];
			else process.env[name] = before[i];
		});
	}
});

test("no runtime fallback to the operator's own hosts in the files that build outbound links", () => {
	for (const rel of [
		"lib/share/links.ts",
		"integrations/s3/account-store.ts",
		"lib/storage/output-destination.ts",
		"lib/posting/connect-link.ts",
		"lib/avatar/invites.ts",
		"lib/tool-servers/service.ts",
		"lib/generators/external-job.ts",
		"lib/mcp/tools/links.ts",
		"lib/mcp/tools/accounts.ts",
		"lib/mcp/tools/handoff.ts",
		"lib/fleet/own-cloud.ts",
		"lib/fleet/ops.ts",
		"lib/payments/prepaid-reminder.ts",
		"app/api/social-connections/route.ts",
		"app/api/cron/fleet-rerent/route.ts",
		"scripts/highlevel-workflow-modules.ts",
	]) {
		assert.doesNotMatch(read(rel), /https:\/\/(www\.)?(actioneditor|contentrewardsai|extensiblecontent|extendcontent)\.com/, rel);
	}
});

test("the shared HighLevel location is never written into runtime code", () => {
	for (const rel of [
		"lib/ghl/shared-location.ts",
		"lib/pipeline/selected-files.ts",
		"lib/ghl/index.ts",
		"app/api/ghl/locations/mine/route.ts",
		"packages/actioneditor-editor/editor/SocialAccountsPanel.tsx",
	]) {
		assert.doesNotMatch(read(rel), /testSharedLocation01/, rel);
	}
});
