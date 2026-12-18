/**
 * What a template needs that not every place has: the plugin clip kinds in
 * its edit's `__OPENREEL_EXT__` side-band (lib/template/requires.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { OPENREEL_EXT_MERGE_KEY, serializeExtensions } from "../lib/editor/extensions";
import { pluginClipKindId } from "../lib/desktop/plugin-manifest";
import {
	assertTemplateRendersAnywhere,
	isBuiltinClipKind,
	pluginClipKindsIn,
	requirementsMessage,
	shortPluginIdOfKind,
	TEMPLATE_NEEDS_PLUGIN,
	TemplateNeedsPluginError,
	templateRendersAnywhere,
	templateRequirements,
	UNKNOWN_CLIP_KIND,
	withTemplateRequirements,
} from "../lib/template/requires";

const clip = (id: string, kind: unknown) => ({ id, trackId: "g1", startTime: 0, duration: 2, kind, v: 1, data: {} });

function editWith(pluginClips: unknown[], extra: Record<string, unknown> = {}) {
	return {
		timeline: { tracks: [] },
		merge: [
			{ find: "TITLE", replace: "Hello" },
			{ find: OPENREEL_EXT_MERGE_KEY, replace: JSON.stringify({ v: 1, pluginClips, ...extra }) },
		],
	};
}

const METER = pluginClipKindId("com.example.meter", "progress");

test("a kind id says whether it is built in and which plugin it comes from", () => {
	assert.equal(METER, "plugin-com-example-meter/progress");
	assert.equal(isBuiltinClipKind("builtin/countdown"), true);
	assert.equal(isBuiltinClipKind("builtin/"), false);
	assert.equal(isBuiltinClipKind("builtin"), false);
	assert.equal(isBuiltinClipKind("builtins/countdown"), false);
	assert.equal(isBuiltinClipKind(METER), false);
	assert.equal(shortPluginIdOfKind(METER), "com-example-meter");
	assert.equal(shortPluginIdOfKind("builtin/countdown"), null);
	assert.equal(shortPluginIdOfKind("plugin-/x"), null);
	assert.equal(shortPluginIdOfKind("plugin-abc"), null);
	assert.equal(shortPluginIdOfKind("acme/thing"), null);
});

test("an edit with no side-band, or none that can be read, needs nothing", () => {
	for (const edit of [null, undefined, 7, "x", [], {}, { merge: null }, { merge: "x" }, { merge: [] }, { merge: [null, 3, { find: 1 }] }, { timeline: { tracks: [] }, merge: [{ find: "A", replace: "b" }] }]) {
		assert.deepEqual(templateRequirements(edit), { clipKinds: [], plugins: [] });
		assert.equal(templateRendersAnywhere(edit), true);
	}
	// Broken, empty and wrongly shaped blobs.
	for (const replace of ["", "{}", "{not json", "[]", "null", '{"v":1}', '{"v":1,"pluginClips":{}}', '{"v":1,"pluginClips":"x"}', '{"v":1,"pluginClips":[]}', '{"v":1,"pluginClips":[null,3,"x",[]]}']) {
		const edit = { merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace }] };
		assert.deepEqual(templateRequirements(edit), { clipKinds: [], plugins: [] }, replace);
	}
	// A blob that is not text is not a blob.
	assert.equal(templateRendersAnywhere({ merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: { pluginClips: [clip("a", METER)] } }] }), true);
});

test("built-in kinds are not requirements", () => {
	const edit = editWith([clip("a", "builtin/countdown"), clip("b", "builtin/lottie")]);
	assert.deepEqual(pluginClipKindsIn(edit), ["builtin/countdown", "builtin/lottie"]);
	assert.deepEqual(templateRequirements(edit), { clipKinds: [], plugins: [] });
	assert.equal(templateRendersAnywhere(edit), true);
	assert.doesNotThrow(() => assertTemplateRendersAnywhere(edit));
});

test("plugin kinds are requirements: sorted, each once, with their plugins", () => {
	const other = pluginClipKindId("org.zeta.charts", "bar");
	const edit = editWith([clip("a", other), clip("b", "builtin/countdown"), clip("c", METER), clip("d", METER), clip("e", pluginClipKindId("com.example.meter", "gauge"))]);
	assert.deepEqual(templateRequirements(edit), {
		clipKinds: ["plugin-com-example-meter/gauge", "plugin-com-example-meter/progress", "plugin-org-zeta-charts/bar"],
		plugins: ["com-example-meter", "org-zeta-charts"],
	});
	assert.equal(templateRendersAnywhere(edit), false);
});

test("a kind that is neither built in nor a plugin's is still a requirement, with no plugin named", () => {
	assert.deepEqual(templateRequirements(editWith([clip("a", "acme/thing")])), { clipKinds: ["acme/thing"], plugins: [] });
	// Not text, or empty: nothing can draw it.
	for (const kind of [undefined, null, 7, "", "   ", {}]) {
		assert.deepEqual(templateRequirements(editWith([clip("a", kind)])), { clipKinds: [UNKNOWN_CLIP_KIND], plugins: [] });
	}
	// A kind is read trimmed; a name that only looks built in is not.
	assert.deepEqual(templateRequirements(editWith([clip("a", " builtin/countdown ")])), { clipKinds: [], plugins: [] });
	assert.deepEqual(templateRequirements(editWith([clip("a", "Builtin/countdown")])).clipKinds, ["Builtin/countdown"]);
});

test("other buckets and newer blobs do not confuse it", () => {
	const edit = editWith([clip("a", METER)], { v: 99, lottieClips: [{ id: "l1", kind: "plugin-x-y/z" }], fromTheFuture: { pluginClips: [clip("z", "plugin-a-b/c")] } });
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.deepEqual(templateRequirements(edit), { clipKinds: [METER], plugins: ["com-example-meter"] });
	} finally {
		console.warn = warn;
	}
	// The words in some other field are not the bucket.
	const decoy = { merge: [{ find: "NOTE", replace: '{"pluginClips":[{"kind":"plugin-a-b/c"}]}' }] };
	assert.equal(templateRendersAnywhere(decoy), true);
});

test("the blob as the editor writes it is read", () => {
	const replace = serializeExtensions({ v: 1, pluginClips: [clip("a", METER) as never] });
	const edit = { merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace }] };
	assert.deepEqual(templateRequirements(edit).clipKinds, [METER]);
	// The key inside a longer field name, as lib/clip/copies.ts also accepts.
	assert.deepEqual(templateRequirements({ merge: [{ find: `{{${OPENREEL_EXT_MERGE_KEY}}}`, replace }] }).clipKinds, [METER]);
});

test("a server render is refused with the kinds named", () => {
	const edit = editWith([clip("a", METER)]);
	assert.throws(
		() => assertTemplateRendersAnywhere(edit),
		(err: unknown) => {
			assert.ok(err instanceof TemplateNeedsPluginError);
			assert.equal(err.code, TEMPLATE_NEEDS_PLUGIN);
			assert.equal(err.status, 422);
			assert.deepEqual(err.requires, { clipKinds: [METER], plugins: ["com-example-meter"] });
			assert.match(err.message, /plugin-com-example-meter\/progress/);
			return true;
		},
	);
	assert.equal(requirementsMessage({ clipKinds: [], plugins: [] }), "");
	const many = requirementsMessage({ clipKinds: ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6", "a/7"], plugins: [] });
	assert.match(many, /a\/5 and 2 more/);
	assert.doesNotMatch(many, /a\/6/);
});

test("a row gets `requires` beside its own fields, and is not changed", () => {
	const row = { id: "t1", name: "A", edit: editWith([clip("a", METER)]) };
	const out = withTemplateRequirements(row);
	assert.deepEqual(out.requires, { clipKinds: [METER], plugins: ["com-example-meter"] });
	assert.equal(out.edit, row.edit);
	assert.equal("requires" in row, false);
	const noEdit: { id: string; edit?: unknown } = { id: "t2" };
	assert.deepEqual(withTemplateRequirements(noEdit).requires, { clipKinds: [], plugins: [] });
});
