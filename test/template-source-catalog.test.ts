/**
 * What the HTTP routes (app/api/template-sources/**) and the MCP tools
 * (template_sources_list, template_from_source) share:
 * lib/template/sources/catalog.ts. Listing, paging, the refusals, and making
 * a template through the one function that makes them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OPENREEL_EXT_MERGE_KEY } from "../lib/editor/extensions";
import { getTool } from "../lib/mcp/registry";
import { type BuiltinTemplateRow, createBuiltinSource } from "../lib/template/sources/builtin";
import {
	catalogItemOf,
	listTemplateSourceItems,
	listTemplateSources,
	TEMPLATE_CATALOG_PAGE_MAX,
	templateFromSource,
} from "../lib/template/sources/catalog";
import { durationOfEdit } from "../lib/template/sources/describe";
import { createPackSource } from "../lib/template/sources/pack";
import { offeredTemplatePacks, type TemplatePackRows, TemplatePacksNotSetUpError } from "../lib/template/sources/pack-store";
import { TEMPLATE_SOURCE_PAGE_SIZE, type TemplateSource, type TemplateSourceItem } from "../lib/template/sources/types";

type Json = Record<string, unknown>;

const USER = "11111111-1111-4111-8111-111111111111";
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const PLUGIN_EXT = JSON.stringify({ v: 1, pluginClips: [{ id: "p1", kind: "plugin-com-example-meter/progress", v: 1, data: {} }] });
const INPUTS = JSON.stringify([{ id: "headline", label: "Headline", type: "text", mergeField: "HEADLINE", default: "Hello" }]);

function editOf(width: number, height: number, extra: Json[] = []): Json {
	return {
		timeline: { tracks: [{ clips: [{ asset: { type: "html", html: "<p>{{ HEADLINE }}</p>" }, start: 0, length: 4 }, { asset: { type: "html", html: "<p>b</p>" }, start: 4, length: 2.5 }] }] },
		output: { format: "mp4", size: { width, height } },
		merge: [{ find: "HEADLINE", replace: "Hello" }, { find: "__CFS_INPUT_SCHEMA", replace: INPUTS }, ...extra],
	};
}

function starterRows(count: number): BuiltinTemplateRow[] {
	const rows: BuiltinTemplateRow[] = [];
	for (let i = 1; i <= count; i++) {
		rows.push({
			id: ID(i),
			name: `Starter ${String(i).padStart(2, "0")}${i % 2 ? " tall" : " wide"}`,
			is_builtin: true,
			thumbnail_url: i === 1 ? "https://cdn.example.com/one.png" : null,
			edit: i % 2 ? editOf(1080, 1920) : editOf(1920, 1080),
		});
	}
	// Someone's own row: never this source's to offer, whatever the loader returned.
	rows.push({ id: ID(900), name: "Starter of another account", is_builtin: false, edit: editOf(1080, 1920) });
	return rows;
}

const builtin = (count = 30) => createBuiltinSource(async () => starterRows(count));

function created() {
	const calls: { userId: string; body: Json }[] = [];
	const createTemplate = async (userId: string, body: { name: string; edit: Json; parentTemplateId?: string | null }) => {
		calls.push({ userId, body: body as Json });
		return { ok: true as const, data: { id: ID(5000 + calls.length), name: body.name, user_id: userId } as Json };
	};
	return { calls, createTemplate };
}

test("the sources are listed for an account, with what each can do", async () => {
	const pack = createPackSource(async () => []);
	const res = await listTemplateSources(USER, { sources: [builtin(), pack] });
	assert.ok(res.ok);
	assert.deepEqual(res.sources, [
		{ id: "builtin", label: "Starter templates", capabilities: { search: true, ratio: true, starters: true } },
		{ id: "pack", label: "Template packs", capabilities: { search: true, ratio: true, starters: false } },
	]);
	assert.deepEqual((await listTemplateSources(USER, { sources: [] })), { ok: true, sources: [] });
});

test("no account, no answer: every function refuses with the template routes' 401", async () => {
	let read = 0;
	const watched: TemplateSource = {
		id: "builtin",
		label: "Starter templates",
		list: async () => {
			read++;
			return { items: [], nextCursor: null };
		},
		get: async () => {
			read++;
			return null;
		},
	};
	const made = created();
	for (const nobody of ["", null, undefined]) {
		for (const res of [
			await listTemplateSources(nobody, { sources: [watched] }),
			await listTemplateSourceItems(nobody, {}, { sources: [watched] }),
			await templateFromSource(nobody, { sourceId: "builtin", itemId: ID(1) }, { sources: [watched], createTemplate: made.createTemplate }),
		]) {
			assert.equal(res.ok, false);
			if (!res.ok) assert.deepEqual([res.status, res.code, res.error], [401, "unauthorized", "Unauthorized"]);
		}
	}
	assert.equal(read, 0, "nothing is read for nobody");
	assert.equal(made.calls.length, 0);
});

test("a page of items: compact, bounded, and paged by the source's cursor", async () => {
	const deps = { sources: [builtin(30)] };
	const first = await listTemplateSourceItems(USER, {}, deps);
	assert.ok(first.ok);
	assert.equal(first.sourceId, "builtin", "no source asked: the first one here");
	assert.equal(first.items.length, TEMPLATE_SOURCE_PAGE_SIZE);
	assert.equal(first.nextCursor, String(TEMPLATE_SOURCE_PAGE_SIZE));
	const one = first.items[0];
	assert.deepEqual(Object.keys(one).sort(), ["description", "duration", "id", "outputType", "ratio", "ratios", "requires", "thumbnail", "title", "variables"]);
	assert.equal("edit" in one, false, "the edit is never listed");
	assert.deepEqual(
		{ id: one.id, title: one.title, description: one.description, thumbnail: one.thumbnail, ratio: one.ratio, duration: one.duration, outputType: one.outputType },
		{ id: ID(1), title: "Starter 01 tall", description: null, thumbnail: "https://cdn.example.com/one.png", ratio: "9:16", duration: 6.5, outputType: "video" },
	);
	assert.deepEqual(one.variables, [{ id: "headline", label: "Headline", type: "text", default: "Hello" }]);
	assert.deepEqual(one.requires, { clipKinds: [], plugins: [] });

	const second = await listTemplateSourceItems(USER, { sourceId: "builtin", cursor: first.nextCursor }, deps);
	assert.ok(second.ok);
	assert.equal(second.items.length, 30 - TEMPLATE_SOURCE_PAGE_SIZE);
	assert.equal(second.nextCursor, null);
	const seen = new Set([...first.items, ...second.items].map((i) => i.id));
	assert.equal(seen.size, 30, "every starter once, across the pages");
	assert.ok(!seen.has(ID(900)), "a row that is not a starter is never listed");

	// A source that hands back more than it should is cut at the ceiling.
	const many: TemplateSourceItem[] = (await builtin(30).list()).items;
	const greedy: TemplateSource = { id: "greedy", label: "Greedy", list: async () => ({ items: [...many, ...many, ...many], nextCursor: "x".repeat(500) }), get: async () => null };
	const cut = await listTemplateSourceItems(USER, { sourceId: "greedy" }, { sources: [greedy] });
	assert.ok(cut.ok);
	assert.equal(cut.items.length, TEMPLATE_CATALOG_PAGE_MAX);
	assert.equal(cut.nextCursor, null, "a cursor too long to send back is dropped");
});

test("filters: words in the title, the shape, and both", async () => {
	const deps = { sources: [builtin(30)] };
	const wide = await listTemplateSourceItems(USER, { ratio: "16:9" }, deps);
	assert.ok(wide.ok);
	assert.equal(wide.items.length, 15);
	assert.ok(wide.items.every((i) => i.ratio === "16:9"));
	const found = await listTemplateSourceItems(USER, { query: "  STARTER 07 " }, deps);
	assert.ok(found.ok);
	assert.deepEqual(found.items.map((i) => i.title), ["Starter 07 tall"]);
	const none = await listTemplateSourceItems(USER, { query: "starter 07", ratio: "16:9" }, deps);
	assert.ok(none.ok);
	assert.deepEqual(none.items, []);
	assert.equal(none.nextCursor, null);
});

test("every input is checked before a source is asked", async () => {
	let asked = 0;
	const watched: TemplateSource = {
		id: "builtin",
		label: "Starter templates",
		list: async () => {
			asked++;
			return { items: [], nextCursor: null };
		},
		get: async () => null,
	};
	const deps = { sources: [watched] };
	const bad: Json[] = [
		{ ratio: "wide" },
		{ ratio: "0:1" },
		{ query: "x".repeat(101) },
		{ query: 7 },
		{ cursor: "9".repeat(201) },
		{ cursor: {} },
		{ sourceId: "../etc" },
		{ sourceId: ["builtin"] },
		{ sourceId: "b".repeat(65) },
	];
	for (const input of bad) {
		const res = await listTemplateSourceItems(USER, input, deps);
		assert.equal(res.ok, false, JSON.stringify(input));
		if (!res.ok) assert.deepEqual([res.status, res.code], [400, "bad_request"], JSON.stringify(input));
	}
	assert.equal(asked, 0);
	const unknown = await listTemplateSourceItems(USER, { sourceId: "nowhere" }, deps);
	assert.equal(unknown.ok, false);
	if (!unknown.ok) assert.deepEqual([unknown.status, unknown.code], [404, "unknown_source"]);
	// No source at all (TEMPLATE_SOURCES=none) is an empty answer, not an error.
	assert.deepEqual(await listTemplateSourceItems(USER, {}, { sources: [] }), { ok: true, sources: [], sourceId: null, items: [], nextCursor: null });
	// A source whose store is down is a 503 that says so, never an empty page.
	const down: TemplateSource = { id: "pack", label: "Template packs", list: async () => Promise.reject(new Error("connection refused at 10.0.0.1")), get: async () => null };
	const res = await listTemplateSourceItems(USER, { sourceId: "pack" }, { sources: [down] });
	assert.equal(res.ok, false);
	if (!res.ok) {
		assert.deepEqual([res.status, res.code], [503, "source_unavailable"]);
		assert.doesNotMatch(res.error, /10\.0\.0\.1|refused/, "the store's own error is not shown");
	}
});

test("a database without the template_packs table offers no packs, with no error", async () => {
	const missing = (): never => {
		throw new TemplatePacksNotSetUpError();
	};
	const rows = { approved: async () => missing() } as unknown as TemplatePackRows;
	assert.deepEqual(await offeredTemplatePacks(rows), []);
	const pack = createPackSource(() => offeredTemplatePacks(rows));
	const res = await listTemplateSourceItems(USER, { sourceId: "pack" }, { sources: [builtin(2), pack] });
	assert.deepEqual(res, { ok: true, sources: res.ok ? res.sources : [], sourceId: "pack", items: [], nextCursor: null });
	const taken = await templateFromSource(USER, { sourceId: "pack", itemId: "acme.pack/one" }, { sources: [pack], createTemplate: created().createTemplate });
	assert.equal(taken.ok, false);
	if (!taken.ok) assert.deepEqual([taken.status, taken.code], [404, "unknown_item"]);
	// Any other failure of the store is still a failure.
	const broken = { approved: async () => Promise.reject(new Error("timeout")) } as unknown as TemplatePackRows;
	await assert.rejects(() => offeredTemplatePacks(broken), /timeout/);
	// The store names the two codes a missing table answers with, and only reads degrade.
	const store = read("lib/template/sources/pack-store.ts");
	assert.match(store, /error\.code === "42P01" \|\| error\.code === "PGRST205"\) throw new TemplatePacksNotSetUpError\(\)/);
	assert.equal(store.match(/instanceof TemplatePacksNotSetUpError/g)?.length, 1, "only what is offered treats a missing table as empty");
});

test("taking a template: one row, for the caller, through createTemplate", async () => {
	const made = created();
	const deps = { sources: [builtin(4)], createTemplate: made.createTemplate };
	const res = await templateFromSource(USER, { sourceId: " Builtin ", itemId: ID(2), variables: { headline: "Sale today" } }, deps);
	assert.ok(res.ok);
	assert.equal(res.templateId, ID(5001));
	assert.equal(res.name, "Starter 02 wide");
	assert.equal(res.editorPath, `/app/media/editor/${ID(5001)}`);
	assert.deepEqual(res.requires, { clipKinds: [], plugins: [] });
	assert.equal(made.calls.length, 1);
	assert.equal(made.calls[0].userId, USER, "the row is the caller's");
	assert.equal(made.calls[0].body.parentTemplateId, ID(2), "a copy of a starter names its starter");
	const merge = (made.calls[0].body.edit as { merge: { find: string; replace: string }[] }).merge;
	assert.equal(merge.find((m) => m.find === "HEADLINE")?.replace, "Sale today");
	assert.deepEqual(Object.keys(made.calls[0].body).sort(), ["edit", "name", "parentTemplateId"], "nothing but a name, an edit and where it came from");
});

test("values go only into the merge fields the item declares", async () => {
	const made = created();
	const deps = { sources: [builtin(4)], createTemplate: made.createTemplate };
	for (const variables of [{ __OPENREEL_EXT__: "{}" }, { [OPENREEL_EXT_MERGE_KEY]: PLUGIN_EXT }, { __CFS_INPUT_SCHEMA: "[]" }, { NOT_DECLARED: "x" }, { headline: { a: 1 } }]) {
		const res = await templateFromSource(USER, { sourceId: "builtin", itemId: ID(1), variables }, deps);
		assert.equal(res.ok, false, JSON.stringify(variables));
		if (!res.ok) {
			assert.deepEqual([res.status, res.code], [400, "invalid_variables"], JSON.stringify(variables));
			assert.ok(res.problems?.length, "each refused value is named");
		}
	}
	for (const variables of [[], "headline=x", 7]) {
		const res = await templateFromSource(USER, { sourceId: "builtin", itemId: ID(1), variables }, deps);
		assert.equal(res.ok, false);
		if (!res.ok) assert.deepEqual([res.status, res.code], [400, "invalid_variables"]);
	}
	const big = await templateFromSource(USER, { sourceId: "builtin", itemId: ID(1), variables: { headline: "x".repeat(300_000) } }, deps);
	assert.equal(big.ok, false);
	assert.equal(made.calls.length, 0, "a refused value makes no row");
});

test("what cannot be taken: bad ids, unknown items, another account's rows", async () => {
	const made = created();
	const deps = { sources: [builtin(4)], createTemplate: made.createTemplate };
	const cases: [Json, number, string][] = [
		[{}, 400, "bad_request"],
		[{ sourceId: "builtin" }, 400, "bad_request"],
		[{ sourceId: "builtin", itemId: 5 }, 400, "bad_request"],
		[{ sourceId: "builtin", itemId: "x".repeat(201) }, 400, "bad_request"],
		[{ sourceId: "bad id", itemId: ID(1) }, 400, "bad_request"],
		[{ sourceId: "nowhere", itemId: ID(1) }, 404, "unknown_source"],
		[{ sourceId: "builtin", itemId: ID(77) }, 404, "unknown_item"],
		// A row the loader returned that is not a starter: someone's own template.
		[{ sourceId: "builtin", itemId: ID(900) }, 404, "unknown_item"],
		[{ sourceId: "builtin", itemId: "not-a-uuid" }, 404, "unknown_item"],
	];
	for (const [input, status, code] of cases) {
		const res = await templateFromSource(USER, input, deps);
		assert.equal(res.ok, false, JSON.stringify(input));
		if (!res.ok) assert.deepEqual([res.status, res.code], [status, code], JSON.stringify(input));
	}
	for (const notAnObject of [null, "x", [1]]) {
		const res = await templateFromSource(USER, notAnObject as never, deps);
		assert.equal(res.ok, false);
	}
	assert.equal(made.calls.length, 0);
});

test("a refusal from making the template is passed on as it is: no way around a limit", async () => {
	let calls = 0;
	const refusing = async () => {
		calls++;
		return { ok: false as const, status: 403, error: "You have reached your plan's template limit." };
	};
	const res = await templateFromSource(USER, { sourceId: "builtin", itemId: ID(1) }, { sources: [builtin(2)], createTemplate: refusing });
	assert.deepEqual(res, { ok: false, status: 403, code: "create_failed", error: "You have reached your plan's template limit." });
	assert.equal(calls, 1);
	// A row that comes back without an id is not reported as made.
	const noId = await templateFromSource(USER, { sourceId: "builtin", itemId: ID(1) }, { sources: [builtin(2)], createTemplate: async () => ({ ok: true as const, data: {} }) });
	assert.equal(noId.ok, false);
	// The file makes no row of its own and reads no table: the template-sources test holds every file in the folder to that.
	const text = read("lib/template/sources/catalog.ts");
	assert.doesNotMatch(text, /getServiceSupabase|\.from\(|\.insert\(/);
	assert.match(text, /instantiateFromSource\(userId, sourceId, itemId/);
});

test("an item that needs a plugin says so, and an agent's page leaves data: thumbnails out", async () => {
	const item: TemplateSourceItem = {
		id: "acme.pack/meter",
		name: "Meter",
		thumbnailUrl: "data:image/png;base64,AAAA",
		ratios: ["1:1", "9:16"],
		outputType: "video",
		variables: [],
		requires: { clipKinds: ["plugin-com-example-meter/progress"], plugins: ["com-example-meter"] },
		edit: { timeline: { tracks: [{ clips: [{ start: 0, length: "auto" }] }] } },
	};
	assert.equal(catalogItemOf(item).thumbnail, "data:image/png;base64,AAAA");
	const compact = catalogItemOf(item, { httpsThumbnailsOnly: true });
	assert.equal(compact.thumbnail, null);
	assert.deepEqual(compact.requires, item.requires);
	assert.deepEqual([compact.ratio, compact.duration], ["1:1", null]);
	assert.equal(durationOfEdit({ timeline: { tracks: [{ clips: [{ start: 1, length: 2 }, { start: "auto", length: 9 }] }] } }), 9);
	assert.equal(durationOfEdit(null), null);
});

test("the routes and the MCP tools are the same two functions", () => {
	for (const [path, fn] of [
		["app/api/template-sources/route.ts", "listTemplateSources(auth.internalUserId"],
		["app/api/template-sources/items/route.ts", "listTemplateSourceItems(auth.internalUserId"],
		["app/api/template-sources/instantiate/route.ts", "templateFromSource(auth.internalUserId"],
	] as const) {
		const text = read(path);
		assert.ok(text.includes(fn), `${path} calls ${fn}`);
		// Signed in exactly as the template routes are, before anything is read.
		assert.match(text, /const auth = await getSessionUserForRequest\(request\);\n\tif \(!auth\.ok\) return auth\.response;/, path);
		assert.doesNotMatch(text, /getServiceSupabase|createTemplateForUser\(|instantiateFromSource\(/, `${path} goes through the shared function`);
	}
	const tools = read("lib/mcp/tools/templates.ts");
	assert.match(tools, /listTemplateSourceItems\(\s*ctx\.userId/);
	assert.match(tools, /templateFromSource\(ctx\.userId/);
	for (const name of ["template_sources_list", "template_from_source"]) {
		const tool = getTool(name);
		assert.ok(tool, name);
		assert.equal(tool.runtime, "server");
		assert.equal(typeof tool.handler, "function");
		assert.match(tool.description, /Returns \{ /);
	}
	assert.deepEqual(getTool("template_from_source")?.inputSchema.required, ["sourceId", "itemId"]);
	// The seam's header and .env.example say who reads it now.
	const header = read("lib/template/sources/index.ts");
	assert.match(header, /\/api\/template-sources/);
	assert.match(header, /template_sources_list/);
	assert.match(read(".env.example"), /^# TEMPLATE_SOURCES=/m);
});
