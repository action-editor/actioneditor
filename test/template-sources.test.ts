/**
 * Template sources (lib/template/sources/): the built-in starters and the
 * installed packs behind one contract, the registry, and making a template
 * from an item, which goes through one function whatever the source.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { OPENREEL_EXT_MERGE_KEY } from "../lib/editor/extensions";
import { parseTemplatePack, type TemplatePack } from "../lib/template/packs";
import { type BuiltinTemplateRow, createBuiltinSource } from "../lib/template/sources/builtin";
import { outputTypeOfEdit, pageOf, ratiosOfEdit, variablesOfEdit } from "../lib/template/sources/describe";
import { activeTemplateSources, ALL_TEMPLATE_SOURCES, templateSourceFor } from "../lib/template/sources/index";
import { applySourceVariables, instantiateFromSource } from "../lib/template/sources/instantiate";
import { createPackSource } from "../lib/template/sources/pack";
import type { TemplateSource, TemplateSourceItem } from "../lib/template/sources/types";

type Json = Record<string, unknown>;

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const starters = new URL("../scripts/local-templates/", import.meta.url);
const starterEdit = (file: string) => JSON.parse(readFileSync(new URL(file, starters), "utf8")) as Json;

const PLUGIN_EXT = JSON.stringify({ v: 1, pluginClips: [{ id: "p1", kind: "plugin-com-example-meter/progress", v: 1, data: {} }] });

function rows(): BuiltinTemplateRow[] {
	return [
		{ id: ID(1), name: "Quote Card", is_builtin: true, edit: starterEdit("quote-card.json") },
		{ id: ID(2), name: "Product Promo", is_builtin: true, edit: starterEdit("product-promo.json") },
		{ id: ID(3), name: "Lower Third", is_builtin: true, edit: starterEdit("lower-third.json") },
		{ id: ID(4), name: "With a plugin", is_builtin: true, edit: { timeline: { tracks: [] }, output: { format: "mp4", size: { width: 1920, height: 1080 } }, merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: PLUGIN_EXT }] } },
		// Not this source's: someone's own template, and rows with nothing to offer.
		{ id: ID(5), name: "Someone's own", is_builtin: false, edit: starterEdit("quote-card.json") },
		{ id: ID(6), name: "No edit", is_builtin: true, edit: null },
		{ id: "", name: "No id", is_builtin: true, edit: {} },
	];
}

test("every starter in the repo is described from its edit", () => {
	for (const file of readdirSync(starters).filter((f) => f.endsWith(".json"))) {
		const edit = starterEdit(file);
		assert.ok(ratiosOfEdit(edit).length === 1, `${file}: a shape`);
		assert.ok(["video", "image", "audio"].includes(outputTypeOfEdit(edit)), file);
		for (const v of variablesOfEdit(edit)) assert.ok(v.id && v.mergeField && v.label, file);
	}
	assert.deepEqual(ratiosOfEdit({ output: { size: { width: 1080, height: 1920 } } }), ["9:16"]);
	assert.deepEqual(ratiosOfEdit({ output: { aspectRatio: "4:5", size: { width: 10, height: 10 } } }), ["4:5"]);
	assert.deepEqual(ratiosOfEdit({ output: { size: { width: 0, height: 5 } } }), []);
	assert.deepEqual(ratiosOfEdit({}), []);
	assert.equal(outputTypeOfEdit({ output: { format: "png" } }), "image");
	assert.equal(outputTypeOfEdit({ output: { format: "mp3" } }), "audio");
	assert.equal(outputTypeOfEdit({ output: { format: "png" }, merge: [{ find: "__CFS_OUTPUT_TYPE", replace: "video" }] }), "video");
	assert.equal(outputTypeOfEdit(null), "video");
	assert.deepEqual(variablesOfEdit({ merge: [{ find: "__CFS_INPUT_SCHEMA", replace: "{broken" }] }), []);
	assert.deepEqual(variablesOfEdit({ merge: [{ find: "__CFS_INPUT_SCHEMA", replace: '[{"id":"a","mergeField":"A","type":"weird"},{"id":"a","mergeField":"B"},{"label":"none"},7]' }] }), [
		{ id: "a", label: "a", type: "text", mergeField: "A" },
	]);
});

test("the built-in source offers only built-in rows, described", async () => {
	let loads = 0;
	const source = createBuiltinSource(async () => {
		loads++;
		return rows();
	});
	assert.equal(source.id, "builtin");
	assert.equal(source.ownEdits, true);
	const page = await source.list();
	assert.equal(loads, 1);
	assert.deepEqual(page.items.map((i) => i.name), ["Lower Third", "Product Promo", "Quote Card", "With a plugin"]);
	assert.equal(page.nextCursor, null);
	const quote = page.items.find((i) => i.name === "Quote Card");
	assert.ok(quote);
	assert.equal(quote.id, ID(1));
	assert.deepEqual(quote.ratios, ["1:1"]);
	assert.equal(quote.outputType, "image");
	assert.deepEqual(quote.variables.map((v) => v.mergeField), ["QUOTE", "AUTHOR", "BG_COLOR", "ACCENT_COLOR", "TEXT_COLOR"]);
	assert.equal(quote.variables[2].type, "color");
	assert.deepEqual(quote.requires, { clipKinds: [], plugins: [] });
	assert.equal(quote.thumbnailUrl, null);
	const plugin = page.items.find((i) => i.name === "With a plugin");
	assert.deepEqual(plugin?.requires, { clipKinds: ["plugin-com-example-meter/progress"], plugins: ["com-example-meter"] });

	assert.deepEqual((await source.list({ query: "  PROMO " })).items.map((i) => i.name), ["Product Promo"]);
	assert.deepEqual((await source.list({ query: "card quote" })).items.map((i) => i.name), ["Quote Card"]);
	assert.deepEqual((await source.list({ ratio: "9:16" })).items.map((i) => i.name), ["Product Promo"]);
	assert.deepEqual((await source.list({ ratio: "16:9" })).items.map((i) => i.name), ["Lower Third", "With a plugin"]);
	assert.deepEqual((await source.list({ query: "nothing" })).items, []);

	assert.equal((await source.get(ID(2)))?.name, "Product Promo");
	assert.equal(await source.get(ID(5)), null, "someone's own template is not a starter");
	assert.equal(await source.get(ID(6)), null);
	assert.equal(await source.get("not-a-uuid"), null);
	assert.equal(await source.get(""), null);
});

test("a list comes in pages, the cursor is the page after", () => {
	const items = Array.from({ length: 60 }, (_, i) => ({ id: `i${i}`, name: `Item ${String(i).padStart(2, "0")}`, ratios: [i % 2 ? "9:16" : "1:1"] }) as TemplateSourceItem);
	const first = pageOf(items);
	assert.equal(first.items.length, 24);
	assert.equal(first.nextCursor, "24");
	const second = pageOf(items, { cursor: first.nextCursor });
	assert.equal(second.items[0].id, "i24");
	const third = pageOf(items, { cursor: second.nextCursor });
	assert.equal(third.items.length, 12);
	assert.equal(third.nextCursor, null);
	assert.equal(pageOf(items, { cursor: "9999" }).items.length, 0);
	assert.equal(pageOf(items, { cursor: "-5" }).items[0].id, "i0", "a cursor that is not ours starts from the top");
	assert.equal(pageOf(items, { cursor: "abc" }).items[0].id, "i0");
	const tall = pageOf(items, { ratio: "9:16" });
	assert.equal(tall.items.length, 24);
	assert.equal(pageOf(items, { ratio: "9:16", cursor: tall.nextCursor }).items.length, 6);
});

const packEdit = (over: Json = {}): Json => ({
	timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "{{PHOTO}}" }, start: 0, length: 3 }, { asset: { type: "text", text: "{{TITLE}}" }, start: 0, length: 3 }] }] },
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
	merge: [
		{ find: "TITLE", replace: "Hello" },
		{ find: "PHOTO", replace: "https://cdn.example.com/a.png" },
	],
	...over,
});

function goodPack(over: Json = {}): TemplatePack {
	const parsed = parseTemplatePack({
		packVersion: 1,
		id: "acme.starters",
		name: "Acme starters",
		author: "Acme",
		version: "1.0.0",
		templates: [
			{
				id: "promo",
				name: "Promo",
				thumbnail: "https://cdn.example.com/promo.png",
				ratios: ["9:16"],
				outputType: "video",
				variables: [
					{ id: "title", label: "Title", type: "text", mergeField: "TITLE" },
					{ id: "photo", label: "Photo", type: "image", mergeField: "PHOTO" },
					{ id: "accent", label: "Accent", type: "color", mergeField: "ACCENT" },
				],
				edit: packEdit(),
			},
			{ id: "square", name: "Square card", ratios: ["1:1", "4:5"], outputType: "image", variables: [], edit: packEdit({ merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: PLUGIN_EXT }] }) },
		],
		...over,
	});
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("\n"));
	return parsed.pack;
}

test("the pack source offers each installed pack's templates", async () => {
	const second = goodPack({ id: "zeta.more", name: "More" });
	const source = createPackSource(async () => [goodPack(), second]);
	assert.equal(source.id, "pack");
	assert.notEqual(source.ownEdits, true);
	const page = await source.list();
	assert.deepEqual(page.items.map((i) => i.id), ["acme.starters/promo", "acme.starters/square", "zeta.more/promo", "zeta.more/square"]);
	const promo = page.items[0];
	assert.equal(promo.thumbnailUrl, "https://cdn.example.com/promo.png");
	assert.equal(promo.outputType, "video");
	assert.equal(promo.variables.length, 3);
	assert.deepEqual(page.items[1].requires.plugins, ["com-example-meter"]);
	assert.deepEqual((await source.list({ ratio: "4:5" })).items.map((i) => i.id), ["acme.starters/square", "zeta.more/square"]);
	assert.deepEqual((await source.list({ query: "square" })).items.length, 2);

	assert.equal((await source.get("zeta.more/square"))?.name, "Square card");
	for (const bad of ["", "promo", "/promo", "acme.starters/", "acme.starters/nope", "nope.nope/promo", "acme.starters/promo/extra"]) {
		assert.equal(await source.get(bad), null, bad);
	}
	assert.deepEqual((await createPackSource(async () => []).list()).items, []);
});

test("the registry lists both sources and TEMPLATE_SOURCES narrows them", () => {
	assert.deepEqual(ALL_TEMPLATE_SOURCES.map((s) => s.id), ["builtin", "pack"]);
	assert.equal(new Set(ALL_TEMPLATE_SOURCES.map((s) => s.id)).size, ALL_TEMPLATE_SOURCES.length);
	for (const s of ALL_TEMPLATE_SOURCES) assert.ok(s.label && typeof s.list === "function" && typeof s.get === "function");
	assert.deepEqual(activeTemplateSources({}).map((s) => s.id), ["builtin", "pack"]);
	assert.deepEqual(activeTemplateSources({ TEMPLATE_SOURCES: " Builtin " }).map((s) => s.id), ["builtin"]);
	assert.deepEqual(activeTemplateSources({ TEMPLATE_SOURCES: "pack,unknown" }).map((s) => s.id), ["pack"]);
	assert.deepEqual(activeTemplateSources({ TEMPLATE_SOURCES: "none" }), []);
	assert.equal(templateSourceFor("pack", {})?.id, "pack");
	assert.equal(templateSourceFor("pack", { TEMPLATE_SOURCES: "builtin" }), null);
	assert.equal(templateSourceFor("", {}), null);
	assert.equal(templateSourceFor(null, {}), null);
});

// ── making a template ──

interface Call {
	userId: string;
	body: { name: string; edit: Json; parentTemplateId?: string | null };
}

function recorder(result?: { ok: false; status: number; error: string }) {
	const calls: Call[] = [];
	const createTemplate = async (userId: string, body: Call["body"]) => {
		calls.push({ userId, body });
		return result ?? ({ ok: true as const, data: { id: "new-template", name: body.name, edit: body.edit } as Json });
	};
	return { calls, createTemplate };
}

const mergeOf = (edit: Json) => Object.fromEntries((edit.merge as { find: string; replace: string }[]).map((m) => [m.find, m.replace]));

test("a template is made through createTemplate, once, with the checked edit and the person's values", async () => {
	const pack = goodPack();
	const sources = [createBuiltinSource(async () => rows()), createPackSource(async () => [pack])];
	const { calls, createTemplate } = recorder();
	const res = await instantiateFromSource("user-1", "pack", "acme.starters/promo", { title: "Summer sale", PHOTO: "https://cdn.example.com/b.png", accent: "#ff0000" }, { sources, createTemplate });
	assert.ok(res.ok, res.ok ? "" : res.error);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].userId, "user-1");
	assert.equal(calls[0].body.name, "Promo");
	assert.equal(calls[0].body.parentTemplateId, undefined);
	assert.deepEqual(mergeOf(calls[0].body.edit), { TITLE: "Summer sale", PHOTO: "https://cdn.example.com/b.png", ACCENT: "#ff0000" });
	assert.deepEqual(res.requires, { clipKinds: [], plugins: [] });
	assert.equal(res.data.id, "new-template");
	// The pack the source holds was not changed.
	assert.deepEqual(mergeOf(pack.templates[0].edit), { TITLE: "Hello", PHOTO: "https://cdn.example.com/a.png" });
	assert.notEqual(calls[0].body.edit, pack.templates[0].edit);

	// With no values the edit goes as it is; what it needs is told.
	const plain = await instantiateFromSource("user-1", "pack", "acme.starters/square", undefined, { sources, createTemplate });
	assert.ok(plain.ok);
	assert.deepEqual(plain.requires.clipKinds, ["plugin-com-example-meter/progress"]);
	assert.equal(calls.length, 2);
});

test("a starter is copied with its values under both of its names, and names the starter it came from", async () => {
	const sources = [createBuiltinSource(async () => rows())];
	const { calls, createTemplate } = recorder();
	const res = await instantiateFromSource("user-1", "builtin", ID(1), { quote: "Stay curious", bgColor: "#000000" }, { sources, createTemplate });
	assert.ok(res.ok, res.ok ? "" : `${res.error} ${res.problems?.join("; ")}`);
	const merge = mergeOf(calls[0].body.edit);
	assert.equal(merge.QUOTE, "Stay curious");
	assert.equal(merge.BG_COLOR, "#000000");
	if ("quote" in mergeOf(starterEdit("quote-card.json"))) assert.equal(merge.quote, "Stay curious");
	assert.equal(merge.AUTHOR, mergeOf(starterEdit("quote-card.json")).AUTHOR, "a value not given keeps the starter's");
	assert.equal(calls[0].body.parentTemplateId, ID(1));
	assert.equal(calls[0].body.name, "Quote Card");
	// Every starter in the repo passes the check for the site's own rows.
	for (const file of readdirSync(starters).filter((f) => f.endsWith(".json"))) {
		const one = [createBuiltinSource(async () => [{ id: ID(9), name: file, is_builtin: true, edit: starterEdit(file) }])];
		const made = await instantiateFromSource("user-1", "builtin", ID(9), null, { sources: one, createTemplate });
		assert.ok(made.ok, `${file}: ${made.ok ? "" : made.problems?.join("; ")}`);
	}
});

test("nothing is made when the source, the item or the values are wrong", async () => {
	const sources = [createBuiltinSource(async () => rows()), createPackSource(async () => [goodPack()])];
	const { calls, createTemplate } = recorder();
	const run = (sourceId: unknown, itemId: unknown, values?: unknown, userId: unknown = "user-1") =>
		instantiateFromSource(userId as string, sourceId as string, itemId as string, values as Json, { sources, createTemplate });
	const expect = async (res: ReturnType<typeof run>, status: number, code: string, problem?: RegExp) => {
		const r = await res;
		assert.equal(r.ok, false);
		if (r.ok) return;
		assert.equal(r.status, status, r.error);
		assert.equal(r.code, code);
		if (problem) assert.ok(r.problems?.some((p) => problem.test(p)), `${problem} not in ${r.problems?.join("; ")}`);
	};
	await expect(run("pack", "acme.starters/promo", undefined, ""), 400, "bad_request");
	await expect(run("", "x"), 400, "bad_request");
	await expect(run("pack", ""), 400, "bad_request");
	await expect(run("pack", 7), 400, "bad_request");
	await expect(run("pack", "x".repeat(201)), 400, "bad_request");
	await expect(run("remote", "x"), 404, "unknown_source");
	await expect(run("pack", "acme.starters/nope"), 404, "unknown_item");
	await expect(run("builtin", ID(5)), 404, "unknown_item");
	await expect(run("pack", "acme.starters/promo", ["a"]), 400, "invalid_variables");
	await expect(run("pack", "acme.starters/promo", "x"), 400, "invalid_variables");
	await expect(run("pack", "acme.starters/promo", { nope: "x" }), 400, "invalid_variables", /variables\.nope: is not a value/);
	// The editor's own data and the saved history are never a value's to set.
	await expect(run("pack", "acme.starters/promo", { [OPENREEL_EXT_MERGE_KEY]: PLUGIN_EXT }), 400, "invalid_variables");
	await expect(run("pack", "acme.starters/promo", { EDIT_HISTORY: "[]" }), 400, "invalid_variables");
	await expect(run("pack", "acme.starters/promo", { photo: "http://x.example/a.png" }), 400, "invalid_variables", /photo: must be an https/);
	await expect(run("pack", "acme.starters/promo", { photo: "https://169.254.169.254/x" }), 400, "invalid_variables", /private host/);
	await expect(run("pack", "acme.starters/promo", { accent: "red" }), 400, "invalid_variables", /colour/);
	await expect(run("pack", "acme.starters/promo", { title: { a: 1 } }), 400, "invalid_variables", /must be text/);
	await expect(run("pack", "acme.starters/promo", { title: "x".repeat(2001) }), 400, "invalid_variables", /longer/);
	await expect(run("pack", "acme.starters/promo", { title: "a", TITLE: "b" }), 400, "invalid_variables", /given twice/);
	assert.equal(calls.length, 0, "createTemplate was never reached");
});

test("the edit is checked at the choke point whatever the source handed over", async () => {
	const item = (edit: unknown, variables: TemplateSourceItem["variables"] = []): TemplateSourceItem => ({ id: "x", name: "X", thumbnailUrl: null, ratios: ["1:1"], outputType: "video", variables, requires: { clipKinds: [], plugins: [] }, edit: edit as Json });
	const sourceOf = (edit: unknown, own = false, variables: TemplateSourceItem["variables"] = []): TemplateSource => ({
		id: "careless",
		label: "Careless",
		...(own ? { ownEdits: true } : {}),
		list: async () => ({ items: [item(edit, variables)], nextCursor: null }),
		get: async () => item(edit, variables),
	});
	const { calls, createTemplate } = recorder();
	const make = (edit: unknown, own = false) => instantiateFromSource("user-1", "careless", "x", null, { sources: [sourceOf(edit, own)], createTemplate });

	for (const bad of [
		null,
		"x",
		{},
		{ timeline: { tracks: [{ clips: [{ asset: { type: "video", src: "http://x.example/a.mp4" } }] }] } },
		{ timeline: { tracks: [{ clips: [{ asset: { type: "html", html: "<script>x</script>" } }] }] } },
		{ timeline: { tracks: [] }, callback: "https://evil.example/hook" },
		{ timeline: { tracks: [] }, merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: "{broken" }] },
	]) {
		const res = await make(bad);
		assert.equal(res.ok, false, JSON.stringify(bad));
		if (!res.ok) {
			assert.equal(res.code, "invalid_edit");
			assert.equal(res.status, 422);
			assert.ok(res.problems?.length);
		}
	}
	assert.equal(calls.length, 0);

	// What is kept is only what a template is made of, and never the source's own object.
	const loose = { timeline: { tracks: [] }, callback: "https://x.example/hook", disk: "mount", junk: 1, output: { format: "mp4", destinations: [{ provider: "s3" }] }, merge: [{ find: "EDIT_HISTORY", replace: "[1]" }, { find: "A", replace: 5 }] };
	const res = await make(loose, true);
	assert.ok(res.ok);
	assert.deepEqual(calls[0].body.edit, { timeline: { tracks: [] }, output: { format: "mp4" }, merge: [{ find: "A", replace: "5" }] });
	assert.equal(loose.callback, "https://x.example/hook", "the source's edit was not changed");

	// A source cannot offer one of the app's own merge fields as a value.
	const sneaky = sourceOf({ timeline: { tracks: [] } }, false, [{ id: "ext", label: "Ext", type: "text", mergeField: OPENREEL_EXT_MERGE_KEY }]);
	const refused = await instantiateFromSource("user-1", "careless", "x", { ext: PLUGIN_EXT }, { sources: [sneaky], createTemplate });
	assert.equal(refused.ok, false);
	assert.equal(calls.length, 1);
});

test("a failure to make the row is passed on", async () => {
	const { createTemplate } = recorder({ ok: false, status: 500, error: "insert failed" });
	const res = await instantiateFromSource("user-1", "pack", "acme.starters/promo", null, { sources: [createPackSource(async () => [goodPack()])], createTemplate });
	assert.deepEqual(res, { ok: false, status: 500, error: "insert failed", code: "create_failed" });
});

test("values are put into a copy of the edit's merge fields", () => {
	const variables: TemplateSourceItem["variables"] = [{ id: "title", label: "Title", type: "text", mergeField: "TITLE" }, { id: "n", label: "N", type: "number", mergeField: "COUNT" }];
	const edit = { timeline: { tracks: [] }, merge: [{ find: "TITLE", replace: "a" }, { find: "title", replace: "a" }] };
	const out = applySourceVariables({ variables }, edit, { title: "b", n: 3 });
	assert.ok(out.ok);
	assert.deepEqual(out.edit.merge, [{ find: "TITLE", replace: "b" }, { find: "title", replace: "b" }, { find: "COUNT", replace: "3" }]);
	assert.deepEqual(edit.merge, [{ find: "TITLE", replace: "a" }, { find: "title", replace: "a" }]);
	assert.equal(applySourceVariables({ variables }, edit, {}).ok, true);
	assert.equal(applySourceVariables({ variables }, edit, { n: "abc" }).ok, false);
	assert.equal(applySourceVariables({ variables }, edit, { n: Number.NaN }).ok, false);
});

test("no source writes a template row: only createTemplateForUser does, reached from one place", () => {
	const dir = new URL("../lib/template/sources/", import.meta.url);
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
		const text = readFileSync(new URL(file, dir), "utf8");
		assert.doesNotMatch(text, /from\(\s*["']shotstack_templates["']\s*\)/, `${file} reads or writes template rows itself`);
		if (file !== "instantiate.ts") assert.doesNotMatch(text, /createTemplateForUser\s*[(,)]|cloneTemplateForUser/, `${file} makes a template itself`);
	}
	assert.match(readFileSync(new URL("instantiate.ts", dir), "utf8"), /createTemplateForUser/);
	// The built-in source asks the template list's own query.
	assert.match(readFileSync(new URL("builtin.ts", dir), "utf8"), /listTemplatesForUser\(NOBODY/);
	// The template API tells what each template needs.
	const routes = readFileSync(new URL("../lib/editor/template-routes.ts", import.meta.url), "utf8");
	assert.match(routes, /data: rows\.map\(withTemplateRequirements\)/);
	assert.match(routes, /data: withTemplateRequirements\(\{ \.\.\.data, edit \}\)/);
});
