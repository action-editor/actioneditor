/**
 * Learn sources (lib/learn/sources.ts): the registry of where training and
 * community come from, when each is on (the same gating as before the
 * registry), which remotes are allowed, and how the rail's stores read every
 * source and merge the answers (one failing source never blanks another).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	ACTION_EDITOR_SOURCE,
	BUILT_IN_LEARN_SOURCES,
	DEFAULT_LEARN_REMOTE,
	enabledLearnSources,
	fetchLearnSource,
	findLearnSource,
	isLearnRemote,
	isRemoteLearnSource,
	learnLinkBase,
	learnPathOffered,
	learnSourceApiBase,
	learnSourceInfo,
	learnSources,
	loadLearnLists,
	MAX_EXTRA_LEARN_REMOTES,
	normalizeLearnRemote,
	parseLearnSourceInfos,
	remoteLearnSource,
	SITE_SOURCE,
} from "@/lib/learn/sources";
import { learnApiBase, learnProxyPath, tagLearnList } from "@/lib/learn/types";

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

const ON = { actionEditorSource: true };
const OFF = { actionEditorSource: false };
const here = { siteOrigin: "https://shop.example.org", remote: DEFAULT_LEARN_REMOTE };

type Item = { id: string; source?: string };
type Res = { ok: boolean; status: number; json: () => Promise<unknown> };
const json = (body: unknown, status = 200): Res => ({ ok: status >= 200 && status < 300, status, json: async () => body });
function fakeFetch(routes: Record<string, () => Res | Promise<Res>>) {
	const asked: string[] = [];
	const fetch = async (url: string, init: { credentials: "same-origin" }) => {
		assert.equal(init.credentials, "same-origin");
		asked.push(url);
		const answer = routes[url];
		if (!answer) throw new TypeError("fetch failed");
		return answer();
	};
	return { fetch, asked };
}

async function main() {
	await test("the built-in sources are this site and Action Editor, as they were", () => {
		assert.deepEqual(
			BUILT_IN_LEARN_SOURCES.map((s) => [s.id, s.kind, s.apiBase, s.required]),
			[
				[SITE_SOURCE, "local", "/api", true],
				[ACTION_EDITOR_SOURCE, "remote", "/api/ae", false],
			],
		);
		assert.equal(ACTION_EDITOR_SOURCE, "action-editor");
		const [site, ae] = BUILT_IN_LEARN_SOURCES;
		assert.deepEqual(site.capabilities, { training: true, community: true, post: true, moderate: true, progress: true });
		// Owners of this site are never owners on a remote.
		assert.deepEqual(ae.capabilities, { training: true, community: true, post: true, moderate: false, progress: true });
		assert.equal(findLearnSource(null)?.id, SITE_SOURCE);
		assert.equal(findLearnSource(ACTION_EDITOR_SOURCE)?.apiBase, "/api/ae");
		assert.equal(findLearnSource("remote:courses.example.org"), undefined);
	});

	await test("Action Editor is on exactly when it was: the setting, and never on Action Editor itself", () => {
		const before = (settings: { actionEditorSource: boolean }, siteOrigin: string, remote: string) =>
			settings.actionEditorSource && !isLearnRemote(siteOrigin, remote);
		const ae = BUILT_IN_LEARN_SOURCES[1];
		for (const settings of [ON, OFF]) {
			for (const siteOrigin of ["https://shop.example.org", "https://www.actioneditor.com", "https://actioneditor.com", "http://localhost:3000", "not a url"]) {
				for (const remote of [DEFAULT_LEARN_REMOTE, "http://localhost:3000", "https://staging.example.net"]) {
					assert.equal(ae.enabled(settings, { siteOrigin, remote }), before(settings, siteOrigin, remote), `${siteOrigin} ${remote}`);
					assert.equal(BUILT_IN_LEARN_SOURCES[0].enabled(settings, { siteOrigin, remote }), true);
				}
			}
		}
		assert.deepEqual(enabledLearnSources(ON, here).map((s) => s.id), [SITE_SOURCE, ACTION_EDITOR_SOURCE]);
		assert.deepEqual(enabledLearnSources(OFF, here).map((s) => s.id), [SITE_SOURCE]);
		assert.deepEqual(enabledLearnSources(ON, { siteOrigin: "https://actioneditor.com" }).map((s) => s.id), [SITE_SOURCE]);
		// The server reads the same rule (lib/learn/link.ts).
		assert.match(readFileSync("lib/learn/link.ts", "utf8"), /ACTION_EDITOR_LEARN_SOURCE\.enabled\(siteSettings\(\), \{ siteOrigin, remote: learnRemote\(\) \}\)/);
	});

	await test("an allowed remote is a plain https origin of a public host name", () => {
		assert.equal(normalizeLearnRemote("https://Courses.Example.org/"), "https://courses.example.org");
		assert.equal(normalizeLearnRemote(" https://courses.example.org "), "https://courses.example.org");
		for (const bad of [
			"http://courses.example.org",
			"https://courses.example.org:8443",
			"https://user:pw@courses.example.org",
			"https://courses.example.org/api",
			"https://courses.example.org/?x=1",
			"https://127.0.0.1",
			"https://10.0.0.5",
			"https://169.254.169.254",
			"https://[::1]",
			"https://2130706433",
			"https://0x7f.0.0.1",
			"https://localhost",
			"https://intranet",
			"https://printer.local",
			"https://db.internal",
			"https://app.localhost",
			"javascript:alert(1)",
			"courses.example.org",
			"",
			null,
			42,
		]) {
			assert.equal(normalizeLearnRemote(bad), null, String(bad));
			assert.equal(remoteLearnSource(bad), null, String(bad));
		}
	});

	await test("allowed remotes follow the built-in sources, each with its own base and id", () => {
		const all = learnSources(["https://courses.example.org", "https://courses.example.org/", "http://bad.example.org", "https://b.example.net"]);
		assert.deepEqual(all.map((s) => s.id), [SITE_SOURCE, ACTION_EDITOR_SOURCE, "remote:courses.example.org", "remote:b.example.net"]);
		const extra = all[2];
		assert.equal(extra.apiBase, "/api/ae/@courses.example.org");
		assert.equal(extra.origin, "https://courses.example.org");
		assert.equal(extra.kind, "remote");
		assert.equal(extra.required, false);
		assert.equal(extra.capabilities.moderate, false);
		// Never this site itself, never Action Editor twice; the Action Editor setting does not gate it.
		assert.equal(extra.enabled(OFF, here), true);
		assert.equal(extra.enabled(ON, { siteOrigin: "https://www.courses.example.org" }), false);
		assert.equal(remoteLearnSource("https://actioneditor.com")?.enabled(ON, here), false);
		assert.equal(learnSources(Array.from({ length: 30 }, (_, i) => `https://s${i}.example.org`)).length, 2 + MAX_EXTRA_LEARN_REMOTES);
		assert.deepEqual(enabledLearnSources(OFF, here, ["https://courses.example.org"]).map((s) => s.id), [SITE_SOURCE, "remote:courses.example.org"]);
	});

	await test("an item's source alone says where its routes are", () => {
		assert.equal(learnSourceApiBase(undefined), "/api");
		assert.equal(learnSourceApiBase(null), "/api");
		assert.equal(learnSourceApiBase(SITE_SOURCE), "/api");
		assert.equal(learnSourceApiBase(ACTION_EDITOR_SOURCE), "/api/ae");
		assert.equal(learnSourceApiBase("remote:courses.example.org"), "/api/ae/@courses.example.org");
		assert.equal(learnApiBase("remote:courses.example.org"), "/api/ae/@courses.example.org");
		// A source id cannot steer the page to another path or host.
		for (const bad of ["remote:../admin", "remote:a/b", "remote:evil.example.org/x", "remote:127.0.0.1", "remote:", "other", "remote:x.example.org?y"]) {
			assert.equal(learnSourceApiBase(bad), "/api", bad);
			assert.equal(isRemoteLearnSource(bad), false, bad);
		}
		assert.equal(isRemoteLearnSource(undefined), false);
		assert.equal(isRemoteLearnSource(ACTION_EDITOR_SOURCE), true);
		assert.equal(isRemoteLearnSource("remote:courses.example.org"), true);
		assert.equal(learnLinkBase(ACTION_EDITOR_SOURCE), "/api/ae/link");
		assert.equal(learnLinkBase("remote:courses.example.org"), "/api/ae/@courses.example.org/link");
		assert.equal(learnLinkBase(undefined), null);
	});

	await test("sources named by an answer are rebuilt from their ids, never taken as sent", () => {
		const sent = [
			learnSourceInfo(remoteLearnSource("https://courses.example.org") as NonNullable<ReturnType<typeof remoteLearnSource>>),
			{ id: "remote:evil.example.org", label: "x".repeat(500), apiBase: "https://evil.example.org/api", capabilities: { moderate: true, post: false } },
			{ id: "site", apiBase: "/api/admin" },
			{ id: "action-editor" },
			{ id: "remote:../x" },
			"remote:a.example.org",
			null,
		];
		const got = parseLearnSourceInfos(sent);
		assert.deepEqual(got.map((s) => [s.id, s.apiBase]), [
			["remote:courses.example.org", "/api/ae/@courses.example.org"],
			["remote:evil.example.org", "/api/ae/@evil.example.org"],
		]);
		assert.equal(got[1].label.length, 80);
		assert.equal(got[1].capabilities.moderate, false);
		assert.equal(got[1].capabilities.post, false);
		assert.deepEqual(parseLearnSourceInfos("nope"), []);
		assert.equal(parseLearnSourceInfos(Array.from({ length: 40 }, (_, i) => ({ id: `remote:s${i}.example.org` }))).length, MAX_EXTRA_LEARN_REMOTES);
	});

	await test("the proxy's route list holds per remote, narrowed by what the source offers", () => {
		const all = BUILT_IN_LEARN_SOURCES[1].capabilities;
		const lesson = "training/lessons/11111111-1111-4111-8111-111111111111";
		const board = "community/boards/22222222-2222-4222-8222-222222222222";
		for (const [method, path] of [["GET", "training"], ["GET", lesson], ["POST", "training/progress"], ["GET", "community"], ["POST", board], ["GET", "access/offers"]]) {
			assert.equal(learnPathOffered(all, method, path), true, `${method} ${path}`);
		}
		const readOnly = { ...all, post: false, progress: false };
		assert.equal(learnPathOffered(readOnly, "GET", board), true);
		assert.equal(learnPathOffered(readOnly, "POST", board), false);
		assert.equal(learnPathOffered(readOnly, "POST", "training/progress"), false);
		assert.equal(learnPathOffered({ ...all, community: false }, "GET", "community"), false);
		assert.equal(learnPathOffered({ ...all, training: false }, "GET", lesson), false);
		// The fixed list is the same whichever remote: nothing but these routes passes.
		assert.equal(learnProxyPath("GET", ["training", "admin"], ""), null);
		assert.equal(learnProxyPath("GET", ["@courses.example.org", "training"], ""), null);
		assert.equal(learnProxyPath("GET", ["oauth", "token"], ""), null);
		// A remote's list is marked with that remote's id.
		assert.deepEqual(tagLearnList({ courses: [{ id: "a", source: "site" }] }, "courses", false, "remote:courses.example.org").courses, [
			{ id: "a", source: "remote:courses.example.org" },
		]);
		assert.deepEqual(tagLearnList({ courses: [{ id: "a" }] }, "courses", true).courses, [{ id: "a", source: ACTION_EDITOR_SOURCE }]);
	});

	await test("the stores ask each built-in source once and merge them as before", async () => {
		const { fetch, asked } = fakeFetch({
			"/api/training": () => json({ courses: [{ id: "mine" }], signedIn: true, owner: true }),
			"/api/ae/training": () => json({ courses: [{ id: "theirs", source: "site" }], linked: true, owner: true, signedIn: true }),
		});
		const lists = await loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "courses", { fetch });
		assert.deepEqual(asked.sort(), ["/api/ae/training", "/api/training"]);
		// This site's first and unmarked, then Action Editor's, marked whatever the answer said.
		assert.deepEqual(lists.items, [{ id: "mine" }, { id: "theirs", source: ACTION_EDITOR_SOURCE }]);
		assert.equal(lists.signedIn, true);
		assert.equal(lists.owner, true);
		assert.deepEqual(lists.linked, { [ACTION_EDITOR_SOURCE]: true });
		assert.deepEqual(lists.more, []);

		// A remote never makes someone signed in here or an owner here.
		const guest = fakeFetch({
			"/api/community": () => json({ boards: [] }),
			"/api/ae/community": () => json({ boards: [{ id: "b" }], signedIn: true, owner: true, linked: false }),
		});
		const boards = await loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "boards", { fetch: guest.fetch });
		assert.deepEqual(guest.asked.sort(), ["/api/ae/community", "/api/community"]);
		assert.equal(boards.signedIn, false);
		assert.equal(boards.owner, false);
		assert.deepEqual(boards.linked, { [ACTION_EDITOR_SOURCE]: false });
	});

	await test("Action Editor failing never blanks this site's own", async () => {
		const mine = () => json({ courses: [{ id: "mine" }], signedIn: true });
		const failures: Record<string, (() => Res | Promise<Res>) | undefined> = {
			"cannot be reached": undefined,
			"answers an error": () => json({ error: "down" }, 502),
			"answers something that is not JSON": () => ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("bad")) }),
			"answers a list of the wrong shape": () => json({ courses: "nope" }),
			"answers an array": () => json([{ id: "x" }]),
		};
		for (const [why, answer] of Object.entries(failures)) {
			const routes: Record<string, () => Res | Promise<Res>> = { "/api/training": mine };
			if (answer) routes["/api/ae/training"] = answer;
			const lists = await loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "courses", { fetch: fakeFetch(routes).fetch });
			assert.deepEqual(lists.items, [{ id: "mine" }], why);
			assert.equal(lists.signedIn, true, why);
			assert.equal(lists.linked[ACTION_EDITOR_SOURCE], false, why);
		}
	});

	await test("this site's own failing is the error it always was, even when Action Editor answers", async () => {
		const ae = () => json({ courses: [{ id: "theirs" }], linked: true });
		const failMessage = (status: number) => `Training could not be read (${status}).`;
		await assert.rejects(
			loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "courses", {
				fetch: fakeFetch({ "/api/training": () => json({ error: "The database is not updated yet." }, 500), "/api/ae/training": ae }).fetch,
				failMessage,
			}),
			/The database is not updated yet\./,
		);
		await assert.rejects(
			loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "courses", {
				fetch: fakeFetch({ "/api/training": () => json("gone", 503), "/api/ae/training": ae }).fetch,
				failMessage,
			}),
			/Training could not be read \(503\)\./,
		);
		// The request itself failing (offline) rejects too.
		await assert.rejects(loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "courses", { fetch: fakeFetch({ "/api/ae/training": ae }).fetch }), /fetch failed/);
		// An unreadable body from this site's own list reads as an empty list, as before.
		const empty = await loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "courses", {
			fetch: fakeFetch({ "/api/training": () => ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("bad")) }), "/api/ae/training": ae }).fetch,
		});
		assert.deepEqual(empty.items, [{ id: "theirs", source: ACTION_EDITOR_SOURCE }]);
	});

	await test("more remotes are named by Action Editor's answer and read the same tolerant way", async () => {
		const extra = remoteLearnSource("https://courses.example.org");
		assert.ok(extra);
		const first = await loadLearnLists<Item>(BUILT_IN_LEARN_SOURCES, "boards", {
			fetch: fakeFetch({
				// This site's own answer cannot add sources; the proxy's can.
				"/api/community": () => json({ boards: [{ id: "mine" }], sources: [{ id: "remote:evil.example.org" }] }),
				"/api/ae/community": () => json({ boards: [], off: true, sources: [learnSourceInfo(extra), { id: ACTION_EDITOR_SOURCE }] }),
			}).fetch,
		});
		assert.deepEqual(first.more.map((s) => [s.id, s.apiBase]), [["remote:courses.example.org", "/api/ae/@courses.example.org"]]);

		const { fetch, asked } = fakeFetch({
			"/api/ae/@courses.example.org/community": () => json({ boards: [{ id: "far", source: ACTION_EDITOR_SOURCE }], linked: true, owner: true }),
		});
		const second = await loadLearnLists<Item>([...first.more, { id: "remote:down.example.org", apiBase: "/api/ae/@down.example.org" }], "boards", { fetch });
		assert.deepEqual(asked.sort(), ["/api/ae/@courses.example.org/community", "/api/ae/@down.example.org/community"]);
		assert.deepEqual(second.items, [{ id: "far", source: "remote:courses.example.org" }]);
		assert.deepEqual(second.linked, { "remote:courses.example.org": true, "remote:down.example.org": false });
		assert.equal(second.owner, false);

		const one = await fetchLearnSource<Item>({ id: "remote:down.example.org", apiBase: "/api/ae/@down.example.org" }, "courses", { fetch });
		assert.deepEqual(one, { source: "remote:down.example.org", ok: false, items: [], signedIn: false, owner: false, linked: false, more: [] });
	});

	await test("both stores read the registry, not two addresses of their own", () => {
		for (const f of ["packages/actioneditor-editor/training/training-store.ts", "packages/actioneditor-editor/community/community-store.ts"]) {
			const src = readFileSync(f, "utf8");
			assert.match(src, /loadLearnLists<\w+>\(BUILT_IN_LEARN_SOURCES, "(courses|boards)", \{ failMessage \}\)/, f);
			assert.doesNotMatch(src, /fetch\("\/api\/(ae\/)?(training|community)"/, f);
		}
	});

	await test("the Training rail lists a course once when this site already has it, from Action Editor or another remote", async () => {
		const { useTrainingStore } = await import("@/packages/actioneditor-editor/training/training-store");
		const course = (id: string) => ({ id, title: id, lessons: [] });
		const answers: Record<string, unknown> = {
			"/api/training": { courses: [course("own"), course("shared")], signedIn: true },
			"/api/ae/training": {
				courses: [course("shared"), course("ae")],
				linked: true,
				sources: [{ id: "remote:learn.acme.com", label: "Acme", kind: "remote", capabilities: {} }],
			},
			"/api/ae/@learn.acme.com/training": { courses: [course("own"), course("acme")], linked: true },
		};
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (url: string) => Response.json(answers[url] ?? {}, { status: answers[url] ? 200 : 404 })) as unknown as typeof fetch;
		try {
			await useTrainingStore.getState().load(true);
			for (let i = 0; i < 50 && !useTrainingStore.getState().courses.some((c) => c.id === "acme"); i++) await new Promise((r) => setTimeout(r, 5));
		} finally {
			globalThis.fetch = realFetch;
		}
		assert.deepEqual(
			useTrainingStore.getState().courses.map((c) => [c.id, c.source ?? null]),
			[["own", null], ["shared", null], ["ae", ACTION_EDITOR_SOURCE], ["acme", "remote:learn.acme.com"]],
		);
	});

	await test("the proxy treats another remote as untrusted and keeps this site's cookies here", () => {
		const route = readFileSync("app/api/ae/[...path]/route.ts", "utf8");
		const link = readFileSync("lib/learn/link.ts", "utf8");
		// Only an allowed remote is ever a target, and its routes pass the same fixed list.
		assert.match(route, /extraLearnSourceForHost\(origin, segments\[0\]\.slice\(1\)\)/);
		assert.match(route, /learnProxyPath\(request\.method, segments, request\.nextUrl\.search\)/);
		assert.match(route, /learnPathOffered\(target\.source\.capabilities/);
		// Its answers are data: capped lists, a safe content type, nothing that runs on this site.
		assert.match(route, /readJsonCapped\(response, MAX_REMOTE_LIST\)/);
		assert.match(route, /"X-Content-Type-Options": "nosniff"/);
		assert.match(route, /to\.protocol !== "https:"/);
		// Requests to it go through the SSRF guard; no request header of the visitor's is copied but these.
		assert.match(link, /requestPublicUrl\(`\$\{origin\}\$\{path\}`/);
		assert.doesNotMatch(link, /headers\.(Cookie|cookie)\b|request\.headers/);
		assert.doesNotMatch(route, /headers\.get\("cookie"\)/i);
		// A token is sealed for, and read by, one member and one remote.
		assert.match(link, /function aad\(userId: string, remote: string\)/);
		assert.match(link, /\(data\.o \?\? learnRemote\(\)\) !== remote/);
	});

	console.log(`learn-sources: ok (${n})`);
}

void main();
