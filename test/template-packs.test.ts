/**
 * Template packs (lib/template/packs.ts): the strict check of a pack file,
 * the check of each edit (lib/template/sources/edit.ts), and sending and
 * reviewing packs on a site (lib/template/sources/pack-store.ts), with the
 * rows held in memory.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { schemaHasRls, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";
import { OPENREEL_EXT_MERGE_KEY } from "../lib/editor/extensions";
import {
	compareTemplatePackVersions,
	isTemplatePackId,
	parseTemplatePack,
	serializeTemplatePack,
	TEMPLATE_PACK_LIMITS,
	variableValueRefusal,
} from "../lib/template/packs";
import { httpsUrlRefusal, normalizeSourceEdit } from "../lib/template/sources/edit";
import {
	offeredTemplatePacks,
	reviewTemplatePack,
	submitTemplatePack,
	TEMPLATE_PACK_QUEUE_MAX,
	TemplatePackError,
	type TemplatePackMeta,
	type TemplatePackRow,
	type TemplatePackRows,
	templatePackForReview,
	templatePackReviewList,
} from "../lib/template/sources/pack-store";

type Json = Record<string, unknown>;

const edit = (over: Json = {}): Json => ({
	timeline: {
		background: "#000000",
		tracks: [
			{ clips: [{ asset: { type: "text", text: "{{TITLE}} — see http://plain.example", background: "rgba(0,0,0,0.5)" }, start: 0, length: 3 }] },
			{ clips: [{ asset: { type: "video", src: "https://cdn.example.com/a.mp4" }, start: 0, length: 3 }] },
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
	merge: [{ find: "TITLE", replace: "Hello" }],
	...over,
});

const template = (over: Json = {}): Json => ({
	id: "promo",
	name: "Promo",
	thumbnail: "https://cdn.example.com/promo.png",
	ratios: ["9:16"],
	outputType: "video",
	variables: [{ id: "title", label: "Title", type: "text", mergeField: "TITLE", default: "Hello" }],
	edit: edit(),
	...over,
});

const pack = (over: Json = {}): Json => ({ packVersion: 1, id: "acme.starters", name: "Acme starters", author: "Acme", version: "1.0.0", templates: [template()], ...over });

function errorsOf(input: unknown): string[] {
	const res = parseTemplatePack(input);
	assert.equal(res.ok, false, "expected the pack to be refused");
	return res.ok ? [] : res.errors;
}

function has(errors: string[], pattern: RegExp): void {
	assert.ok(errors.some((e) => pattern.test(e)), `no error like ${pattern} in:\n  ${errors.join("\n  ")}`);
}

test("a good pack is read, from text or from JSON, as a fresh copy", () => {
	const source = pack();
	const fromObject = parseTemplatePack(source);
	const fromText = parseTemplatePack(JSON.stringify(source));
	assert.ok(fromObject.ok && fromText.ok);
	assert.deepEqual(fromObject.pack, fromText.pack);
	const t = fromObject.pack.templates[0];
	assert.equal(fromObject.pack.id, "acme.starters");
	assert.equal(t.id, "promo");
	assert.deepEqual(t.ratios, ["9:16"]);
	assert.deepEqual(t.requires, { clipKinds: [], plugins: [] });
	// The edit is a copy, with the text background in the template format's shape.
	assert.notEqual(t.edit, (source.templates as Json[])[0].edit);
	const asset = ((t.edit.timeline as Json).tracks as Json[])[0].clips as Json[];
	assert.deepEqual((asset[0].asset as Json).background, { color: "#000000", opacity: 0.5 });
	// The input was not changed.
	assert.equal((((((source.templates as Json[])[0].edit as Json).timeline as Json).tracks as Json[])[0].clips as Json[])[0].asset !== undefined, true);
	assert.equal(((((((source.templates as Json[])[0].edit as Json).timeline as Json).tracks as Json[])[0].clips as Json[])[0].asset as Json).background, "rgba(0,0,0,0.5)");
	// It goes back to a file and reads the same again.
	const again = parseTemplatePack(serializeTemplatePack(fromObject.pack));
	assert.ok(again.ok);
	assert.deepEqual(again.pack, fromObject.pack);
});

test("what is not a pack is refused", () => {
	for (const bad of [null, undefined, 3, "x", "[]", [], "{not json"]) assert.equal(parseTemplatePack(bad).ok, false);
	has(errorsOf(pack({ packVersion: 2 })), /packVersion: must be 1/);
	has(errorsOf(pack({ packVersion: "1" })), /packVersion/);
	for (const id of ["acme", "Acme.starters", "acme.starters.more", "acme..x", "-a.b", "a.b-", "a b.c", "", 7, `${"a".repeat(40)}.b`]) {
		has(errorsOf(pack({ id })), /pack\.id/);
	}
	has(errorsOf(pack({ name: "" })), /pack\.name: is required/);
	has(errorsOf(pack({ name: "x".repeat(81) })), /pack\.name: is longer/);
	has(errorsOf(pack({ name: "two\nlines" })), /pack\.name: must be plain text/);
	has(errorsOf(pack({ author: "abc\u202edef" })), /pack\.author/);
	has(errorsOf(pack({ author: 5 })), /pack\.author/);
	for (const version of ["1", "1.0", "v1.0.0", "1.0.0-beta", "01.0.0", 1]) has(errorsOf(pack({ version })), /pack\.version/);
	has(errorsOf(pack({ templates: [] })), /at least one template/);
	has(errorsOf(pack({ templates: "x" })), /at least one template/);
	assert.equal(isTemplatePackId("acme.starters"), true);
	assert.equal(compareTemplatePackVersions("1.10.0", "1.9.9"), 1);
	assert.equal(compareTemplatePackVersions("1.0.0", "1.0.0"), 0);
	assert.equal(compareTemplatePackVersions("0.9.0", "1.0.0"), -1);
});

test("unknown fields are refused at every level of the pack", () => {
	has(errorsOf(pack({ scripts: ["x.js"] })), /pack\.scripts: is not a field/);
	has(errorsOf(pack({ templates: [template({ code: "alert(1)" })] })), /templates\.0\.code: is not a field/);
	has(errorsOf(pack({ templates: [template({ requires: { clipKinds: [], plugins: [] } })] })), /templates\.0\.requires/);
	has(errorsOf(pack({ templates: [template({ variables: [{ id: "a", label: "A", type: "text", mergeField: "A", onChange: "x" }] })] })), /variables\.0\.onChange/);
	has(errorsOf(pack({ templates: [template({ edit: edit({ callback: "https://evil.example/hook" }) })] })), /edit\.callback/);
	has(errorsOf(pack({ templates: [template({ edit: edit({ disk: "mount" }) })] })), /edit\.disk/);
	has(errorsOf(pack({ templates: [template({ edit: edit({ extra: 1 }) })] })), /edit\.extra: is not a field/);
});

test("the size caps hold", () => {
	// More than 100 templates.
	const many = Array.from({ length: TEMPLATE_PACK_LIMITS.maxTemplates + 1 }, (_, i) => template({ id: `t${i}` }));
	has(errorsOf(pack({ templates: many })), /more than 100 templates/);
	assert.equal(parseTemplatePack(pack({ templates: many.slice(0, 100) })).ok, true);
	// More than 5 MB, as text and as an object.
	const big = pack({ templates: [template({ edit: edit({ merge: [{ find: "TITLE", replace: "x".repeat(TEMPLATE_PACK_LIMITS.maxBytes) }] }) })] });
	has(errorsOf(big), /larger than 5 MB/);
	has(errorsOf(JSON.stringify(big)), /larger than 5 MB/);
	// A data: thumbnail over 200 KB, and one just under.
	const head = "data:image/png;base64,";
	const under = head + "A".repeat(200 * 1024 - head.length - (200 * 1024 - head.length) % 4);
	assert.equal(parseTemplatePack(pack({ templates: [template({ thumbnail: under })] })).ok, true);
	has(errorsOf(pack({ templates: [template({ thumbnail: `${head}${"A".repeat(200 * 1024)}` })] })), /200 KB at most/);
	// Too many ratios and variables.
	has(errorsOf(pack({ templates: [template({ ratios: ["1:1", "1:2", "1:3", "1:4", "1:5", "1:6", "1:7", "1:8", "1:9"] })] })), /more than 8 shapes/);
	const vars = Array.from({ length: 51 }, (_, i) => ({ id: `v${i}`, label: "V", type: "text", mergeField: `V${i}` }));
	has(errorsOf(pack({ templates: [template({ variables: vars })] })), /more than 50 values/);
});

test("template fields are checked", () => {
	const one = (over: Json) => errorsOf(pack({ templates: [template(over)] }));
	for (const id of ["", "Promo", "a b", "-a", "a/b", "a.b", 7]) has(one({ id }), /templates\.0\.id/);
	has(errorsOf(pack({ templates: [template(), template()] })), /templates\.1\.id: promo is given twice/);
	has(one({ name: "" }), /templates\.0\.name/);
	for (const ratios of [[], "9:16", ["9x16"], ["0:1"], ["9:16", "9:16"], [916]]) has(one({ ratios }), /templates\.0\.ratios/);
	for (const outputType of ["gif", "", undefined, 3]) has(one({ outputType }), /outputType: must be one of video, image, audio/);
	has(one({ variables: undefined }), /variables: must be a list/);
	has(one({ variables: [{ id: "1a", label: "A", type: "text", mergeField: "A" }] }), /variables\.0\.id/);
	has(one({ variables: [{ id: "a", label: "A", type: "file", mergeField: "A" }] }), /variables\.0\.type/);
	has(one({ variables: [{ id: "a", label: "A", type: "text", mergeField: "A" }, { id: "a", label: "B", type: "text", mergeField: "B" }] }), /a is given twice/);
	has(one({ variables: [{ id: "a", label: "A", type: "text", mergeField: "A" }, { id: "b", label: "B", type: "text", mergeField: "A" }] }), /A is given twice/);
	// The app's own merge fields are never a variable's.
	for (const mergeField of [OPENREEL_EXT_MERGE_KEY, "EDIT_HISTORY", "edit_history", "CAPTION_SRT_0", "__CFS_INPUT_SCHEMA"]) {
		has(one({ variables: [{ id: "a", label: "A", type: "text", mergeField }] }), /variables\.0\.mergeField/);
	}
	has(one({ variables: [{ id: "a", label: "A", type: "color", mergeField: "A", default: "red" }] }), /default: must be a colour/);
	has(one({ variables: [{ id: "a", label: "A", type: "image", mergeField: "A", default: "http://x.example/a.png" }] }), /default: must be an https/);
	has(one({ variables: [{ id: "a", label: "A", type: "number", mergeField: "A", default: "abc" }] }), /default: must be a number/);
	assert.equal(variableValueRefusal("color", "#fff"), null);
	assert.equal(variableValueRefusal("text", "javascript:alert(1)"), null, "text is text");
	assert.equal(variableValueRefusal("url", "javascript:alert(1)") !== null, true);
});

test("thumbnails: https or a small raster data: picture, nothing else", () => {
	const one = (thumbnail: unknown) => parseTemplatePack(pack({ templates: [template({ thumbnail })] }));
	assert.equal(one("https://cdn.example.com/a.png").ok, true);
	assert.equal(one("data:image/png;base64,iVBORw0KGgo=").ok, true);
	assert.equal(one(undefined).ok, true, "a template may have no picture");
	const noThumb = one(null);
	assert.ok(noThumb.ok && noThumb.pack.templates[0].thumbnail === null);
	for (const bad of [
		"http://cdn.example.com/a.png",
		"//cdn.example.com/a.png",
		"/a.png",
		"a.png",
		"javascript:alert(1)",
		"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
		"data:text/html;base64,PGI+",
		"data:image/png,notbase64",
		"data:image/png;base64,@@@",
		"https://user:pass@cdn.example.com/a.png",
		"https://localhost/a.png",
		"https://127.0.0.1/a.png",
		"https://169.254.169.254/latest",
		"https://10.0.0.8/a.png",
		"https://[::1]/a.png",
		"https://2130706433/a.png",
		"",
		5,
		{},
	]) {
		assert.equal(one(bad).ok, false, String(bad));
	}
});

test("media addresses in an edit must be https", () => {
	const withSrc = (src: unknown, type = "video") =>
		parseTemplatePack(pack({ templates: [template({ edit: edit({ timeline: { tracks: [{ clips: [{ asset: { type, src }, start: 0, length: 1 }] }] } }) })] }));
	assert.equal(withSrc("https://cdn.example.com/a.mp4").ok, true);
	assert.equal(withSrc("{{VIDEO}}").ok, true, "a merge field stands for an address");
	for (const bad of [
		"http://cdn.example.com/a.mp4",
		"//cdn.example.com/a.mp4",
		"/uploads/a.mp4",
		"a.mp4",
		"data:video/mp4;base64,AAAA",
		"blob:https://x.example/1",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"ftp://x.example/a.mp4",
		"https://localhost/a.mp4",
		"https://192.168.1.4/a.mp4",
		"https://metadata.google.internal/x",
		"HTTP://cdn.example.com/a.mp4",
		"http:/cdn.example.com/a.mp4",
		"https:cdn.example.com/a.mp4",
		" java\tscript:alert(1)",
		"\njavascript:alert(1)",
	]) {
		const res = withSrc(bad);
		assert.equal(res.ok, false, bad);
	}
	// Anywhere in the edit, not only under `src`.
	const deep = (extra: Json) => parseTemplatePack(pack({ templates: [template({ edit: edit(extra) })] }));
	assert.equal(deep({ timeline: { tracks: [], soundtrack: { src: "http://x.example/a.mp3" } } }).ok, false);
	assert.equal(deep({ timeline: { tracks: [], fonts: [{ src: "http://x.example/a.ttf" }] } }).ok, false);
	assert.equal(deep({ timeline: { tracks: [], fonts: [{ src: "https://x.example/a.ttf" }] } }).ok, true);
	assert.equal(deep({ timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "https://x.example/a.png", meta: { original: "http://x.example/a.png" } }, start: 0, length: 1 }] }] } }).ok, false);
	assert.equal(deep({ merge: [{ find: "IMG", replace: "http://x.example/a.png" }] }).ok, false);
	assert.equal(deep({ merge: [{ find: "IMG", replace: "https://x.example/a.png" }] }).ok, true);
	assert.equal(deep({ timeline: { tracks: [], note: "java\tscript:alert(1)" } }).ok, false, "under any field");
	// Words a person reads are not addresses.
	assert.equal(deep({ merge: [{ find: "TITLE", replace: "Note: visit us" }] }).ok, true);
	// An output may not name where a render is sent: it is dropped, not kept.
	const dest = deep({ output: { format: "mp4", destinations: [{ provider: "s3", options: { bucket: "theirs" } }] } });
	assert.ok(dest.ok);
	assert.equal("destinations" in (dest.pack.templates[0].edit.output as Json), false);
});

test("markup in an edit: https references only, no scripts", () => {
	const html = (markup: string, key = "html") =>
		parseTemplatePack(pack({ templates: [template({ edit: edit({ timeline: { tracks: [{ clips: [{ asset: { type: "html", [key]: markup }, start: 0, length: 1 }] }] } }) })] }));
	assert.equal(html('<p style="color:red">Hi</p>').ok, true);
	assert.equal(html('<img src="https://cdn.example.com/a.png">').ok, true);
	assert.equal(html('<svg><use href="#a"/></svg>', "src").ok, true);
	assert.equal(html("p { background: url(https://cdn.example.com/a.png) }", "css").ok, true);
	for (const bad of [
		'<img src="http://cdn.example.com/a.png">',
		"<img src=//cdn.example.com/a.png>",
		'<img src="/a.png">',
		'<script>alert(1)</script>',
		'<p onclick="x()">Hi</p>',
		'<a href="javascript:alert(1)">x</a>',
		'<iframe src="https://x.example"></iframe>',
		'<svg><foreignObject></foreignObject></svg>',
		'<svg><image xlink:href="http://x.example/a.png"/></svg>',
	]) {
		assert.equal(html(bad).ok, false, bad);
		assert.equal(html(bad, "src").ok, false, `src: ${bad}`);
	}
	assert.equal(html("p { background: url(http://cdn.example.com/a.png) }", "css").ok, false);
	assert.equal(html('@import "http://x.example/a.css";', "css").ok, false);
});

test("the editor's own data in an edit is checked too, and the plugin kinds are worked out from it", () => {
	const ext = (value: unknown) => edit({ merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: typeof value === "string" ? value : JSON.stringify(value) }] });
	const one = (value: unknown) => parseTemplatePack(pack({ templates: [template({ edit: ext(value) })] }));
	const good = one({ v: 1, pluginClips: [{ id: "p1", kind: "plugin-com-example-meter/progress", v: 1, data: {} }], stickerClips: [{ id: "s1", src: "https://cdn.example.com/s.png" }] });
	assert.ok(good.ok);
	assert.deepEqual(good.pack.templates[0].requires, { clipKinds: ["plugin-com-example-meter/progress"], plugins: ["com-example-meter"] });
	assert.equal(one({ v: 1, stickerClips: [{ id: "s1", src: "http://cdn.example.com/s.png" }] }).ok, false);
	assert.equal(one({ v: 1, object3dClips: [{ id: "o1", modelSrc: "file:///c:/model.glb" }] }).ok, false);
	assert.equal(one("{not json").ok, false);
	assert.equal(one("[1,2]").ok, false);
	// Saved undo history is someone else's: it is left out.
	const hist = parseTemplatePack(pack({ templates: [template({ edit: edit({ merge: [{ find: "TITLE", replace: "Hi" }, { find: "EDIT_HISTORY", replace: "[{\"big\":1}]" }] }) })] }));
	assert.ok(hist.ok);
	assert.deepEqual(hist.pack.templates[0].edit.merge, [{ find: "TITLE", replace: "Hi" }]);
});

test("an edit must be shaped like one", () => {
	const one = (e: unknown) => parseTemplatePack(pack({ templates: [template({ edit: e })] }));
	for (const bad of [null, "x", [], {}, { timeline: {} }, { timeline: { tracks: "x" } }, { timeline: { tracks: [{}] } }, { timeline: { tracks: [{ clips: [3] }] } }, { timeline: { tracks: [{ clips: [{}] }] } }, { timeline: { tracks: [{ clips: [{ asset: {} }] }] } }]) {
		assert.equal(one(bad).ok, false, JSON.stringify(bad));
	}
	assert.equal(one({ timeline: { tracks: [] } }).ok, true);
	assert.equal(one(edit({ merge: {} })).ok, false);
	assert.equal(one(edit({ merge: [{ replace: "x" }] })).ok, false);
	assert.equal(one(edit({ merge: [{ find: "A", replace: {} }] })).ok, false);
	assert.equal(one(edit({ merge: [{ find: "A", replace: "1" }, { find: "A", replace: "2" }] })).ok, false);
	assert.equal(one(edit({ output: "mp4" })).ok, false);
	// A key that would reach an object's prototype.
	assert.equal(parseTemplatePack(JSON.stringify(pack()).replace('"background":"#000000"', '"__proto__":{"x":1}')).ok, false);
	// Too deep.
	let deep: Json = { src: "https://x.example/a.png" };
	for (let i = 0; i < 80; i++) deep = { inner: deep };
	assert.equal(one(edit({ timeline: { tracks: [], deep } })).ok, false);
});

test("the site's own rows are checked less strictly, but never let a script address through", () => {
	const own = normalizeSourceEdit(edit({ timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "/starters/a.png" }, start: 0, length: 1 }, { asset: { type: "image", src: "data:image/png;base64,AAAA" }, start: 0, length: 1 }] }] }, callback: "https://x.example/hook", extra: 1 }));
	assert.ok(own.ok);
	assert.deepEqual(Object.keys(own.edit).sort(), ["merge", "output", "timeline"], "callback and unknown fields are dropped");
	assert.equal(normalizeSourceEdit(edit({ timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "javascript:alert(1)" }, start: 0, length: 1 }] }] } })).ok, false);
	assert.equal(normalizeSourceEdit(edit({ timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "file:///etc/passwd" }, start: 0, length: 1 }] }] } })).ok, false);
	assert.equal(httpsUrlRefusal("https://cdn.example.com/a.png"), null);
	assert.equal(normalizeSourceEdit(edit(), { maxBytes: 50 }).ok, false);
});

// ── sending and reviewing ──

function memoryRows(): TemplatePackRows & { rows: TemplatePackRow[] } {
	const rows: TemplatePackRow[] = [];
	const meta = ({ pack: _pack, ...rest }: TemplatePackRow): TemplatePackMeta => rest;
	return {
		rows,
		async versionsOf(id) {
			return rows.filter((r) => r.id === id).map((r) => ({ version: r.version, sha256: r.sha256, submitted_by: r.submitted_by, review: r.review }));
		},
		async waiting() {
			return rows.filter((r) => r.review === "submitted").length;
		},
		async insert(row) {
			if (rows.some((r) => r.id === row.id && r.version === row.version)) throw new Error("duplicate key");
			rows.push(structuredClone(row));
		},
		async all() {
			return rows.map(meta);
		},
		async one(id, version) {
			return rows.find((r) => r.id === id && r.version === version) ?? null;
		},
		async approved(limit) {
			return rows.filter((r) => r.review === "approved").slice(0, limit);
		},
		async setReview(id, version, patch) {
			const row = rows.find((r) => r.id === id && r.version === version);
			if (!row) return false;
			Object.assign(row, patch);
			return true;
		},
	};
}

const nobody = { userId: null, owner: false };
const member = { userId: "u1", owner: false };
const other = { userId: "u2", owner: false };
const owner = { userId: "o1", owner: true };

async function refused(run: Promise<unknown>, status: number, message?: RegExp): Promise<TemplatePackError> {
	try {
		await run;
	} catch (err) {
		assert.ok(err instanceof TemplatePackError, String(err));
		assert.equal(err.status, status, err.message);
		if (message) assert.match(err.message, message);
		return err;
	}
	throw new assert.AssertionError({ message: `expected a refusal with status ${status}` });
}

test("who may send a pack: the site's setting, and never without an account", async () => {
	const rows = memoryRows();
	await refused(submitTemplatePack("off", member, pack(), "", rows), 403);
	await refused(submitTemplatePack("members", nobody, pack(), "", rows), 401);
	await refused(submitTemplatePack("anyone", nobody, pack(), "", rows), 401, /Sign in/);
	assert.equal(rows.rows.length, 0);
	const sent = await submitTemplatePack("members", member, pack(), "  first try  ", rows);
	assert.deepEqual(sent, { id: "acme.starters", name: "Acme starters", version: "1.0.0", review: "submitted", templates: 1, requires: { clipKinds: [], plugins: [] } });
	assert.equal(rows.rows[0].note, "first try");
	assert.equal(rows.rows[0].submitted_by, "u1");
	assert.equal(rows.rows[0].reviewed_at, null);
	assert.match(rows.rows[0].sha256, /^[0-9a-f]{64}$/);
	assert.equal(rows.rows[0].summary[0].id, "promo");
	// The owner always may, and the owner's own is approved at once.
	const own = await submitTemplatePack("off", owner, pack({ id: "site.own" }), "", rows);
	assert.equal(own.review, "approved");
	assert.equal(rows.rows[1].reviewed_by, "o1");
});

test("a pack that does not pass is refused with what was found, and nothing is kept", async () => {
	const rows = memoryRows();
	const err = await refused(submitTemplatePack("members", member, pack({ extra: 1, version: "x" }), "", rows), 400);
	assert.ok(err.problems.length >= 2);
	assert.equal(rows.rows.length, 0);
});

test("a pack id belongs to who first sent it; a version is sent once", async () => {
	const rows = memoryRows();
	await submitTemplatePack("members", member, pack(), "", rows);
	await refused(submitTemplatePack("members", other, pack({ version: "1.0.1" }), "", rows), 403, /Another person/);
	await refused(submitTemplatePack("members", member, pack(), "", rows), 409, /already sent/);
	await refused(submitTemplatePack("members", member, pack({ name: "Changed" }), "", rows), 409, /Raise the pack's version/);
	assert.equal((await submitTemplatePack("members", member, pack({ version: "1.0.1" }), "", rows)).review, "submitted");
	// The owner may send a version of anyone's pack.
	assert.equal((await submitTemplatePack("members", owner, pack({ version: "2.0.0" }), "", rows)).review, "approved");
});

test("the queue is capped for everyone but the owner", async () => {
	const rows = memoryRows();
	for (let i = 0; i < TEMPLATE_PACK_QUEUE_MAX; i++) await submitTemplatePack("members", member, pack({ id: `acme.p${i}` }), "", rows);
	await refused(submitTemplatePack("members", member, pack({ id: "acme.onemore" }), "", rows), 429);
	assert.equal((await submitTemplatePack("members", owner, pack({ id: "site.own" }), "", rows)).review, "approved");
});

test("only approved versions are offered, the newest of each pack, checked again on the way out", async () => {
	const rows = memoryRows();
	await submitTemplatePack("members", member, pack(), "", rows);
	assert.deepEqual(await offeredTemplatePacks(rows), [], "a waiting pack is not offered");

	await refused(reviewTemplatePack("o1", { id: "acme.starters", version: "1.0.0", action: "reject" }, rows), 400, /reason/);
	await refused(reviewTemplatePack("o1", { id: "acme.starters", version: "9.9.9", action: "approve" }, rows), 404);
	await refused(reviewTemplatePack("o1", { id: "../x", version: "1.0.0", action: "approve" }, rows), 404);
	await refused(reviewTemplatePack("o1", { id: "acme.starters", version: "1.0.0", action: "block" as never }, rows), 400);

	await reviewTemplatePack("o1", { id: "acme.starters", version: "1.0.0", action: "approve" }, rows);
	assert.equal(rows.rows[0].review, "approved");
	assert.equal(rows.rows[0].reviewed_by, "o1");
	let offered = await offeredTemplatePacks(rows);
	assert.deepEqual(offered.map((p) => `${p.id}@${p.version}`), ["acme.starters@1.0.0"]);
	assert.deepEqual(offered[0].templates[0].requires, { clipKinds: [], plugins: [] });

	// A newer version waits; the approved one stays offered until it is approved too.
	await submitTemplatePack("members", member, pack({ version: "1.10.0", name: "Acme starters 2" }), "", rows);
	await submitTemplatePack("members", member, pack({ version: "1.9.0" }), "", rows);
	assert.equal((await offeredTemplatePacks(rows))[0].version, "1.0.0");
	await reviewTemplatePack("o1", { id: "acme.starters", version: "1.9.0", action: "approve" }, rows);
	await reviewTemplatePack("o1", { id: "acme.starters", version: "1.10.0", action: "approve" }, rows);
	offered = await offeredTemplatePacks(rows);
	assert.deepEqual(offered.map((p) => `${p.id}@${p.version}`), ["acme.starters@1.10.0"], "1.10.0 is newer than 1.9.0");

	// Rejecting it takes it out; the one before is offered again.
	await reviewTemplatePack("o1", { id: "acme.starters", version: "1.10.0", action: "reject", note: "Broken picture" }, rows);
	assert.equal((await offeredTemplatePacks(rows))[0].version, "1.9.0");

	// A row changed behind the check's back is not offered, and cannot be approved.
	const row = rows.rows.find((r) => r.version === "1.9.0");
	assert.ok(row);
	((row.pack as Json).templates as Json[])[0].edit = edit({ callback: "https://evil.example/hook" });
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.equal((await offeredTemplatePacks(rows))[0].version, "1.0.0");
	} finally {
		console.warn = warn;
	}
	await reviewTemplatePack("o1", { id: "acme.starters", version: "1.9.0", action: "reject", note: "Changed" }, rows);
	const err = await refused(reviewTemplatePack("o1", { id: "acme.starters", version: "1.9.0", action: "approve" }, rows), 409);
	assert.ok(err.problems.length > 0);
});

test("the owner's list: waiting versions first, and one version whole", async () => {
	const rows = memoryRows();
	await submitTemplatePack("members", owner, pack({ id: "site.own" }), "", rows);
	await submitTemplatePack("members", member, pack(), "", rows);
	const list = await templatePackReviewList(rows);
	assert.equal(list.waiting, 1);
	assert.deepEqual(list.packs.map((p) => p.id), ["acme.starters", "site.own"]);
	assert.equal("pack" in list.packs[0], false, "the list carries no edits");
	const whole = await templatePackForReview("acme.starters", "1.0.0", rows);
	assert.ok(whole && (whole.pack as Json).id === "acme.starters");
	assert.equal(await templatePackForReview("acme.starters", "3.0.0", rows), null);
	assert.equal(await templatePackForReview("not an id", "1.0.0", rows), null);
});

test("the table is closed to the browser's roles and the routes are the owner's and members'", () => {
	const sql = schemaTableStatements("template_packs");
	assert.ok(schemaHasRls("template_packs"));
	assert.equal(schemaPrivileges("template_packs"), 'GRANT ALL ON TABLE "public"."template_packs" TO "service_role";');
	assert.doesNotMatch(sql, /create policy/i);
	assert.ok(sql.includes(`CHECK (("review" = ANY (ARRAY['submitted'::"text", 'approved'::"text", 'rejected'::"text"])))`));
	const review = readFileSync(new URL("../app/api/site/template-packs/review/route.ts", import.meta.url), "utf8");
	// Both handlers ask who the owner is before anything else.
	assert.equal(review.match(/const owner = await siteOwnerForRequest\(request\);\n\tif \(!owner\.ok\) return owner\.response;/g)?.length, 2);
	const submit = readFileSync(new URL("../app/api/site/template-packs/route.ts", import.meta.url), "utf8");
	assert.equal(submit.match(/if \(!who\.userId\) return Response\.json\(/g)?.length, 2);
});
