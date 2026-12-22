/**
 * photo-tools.test.ts — the tool that exposes layered photo editing.
 *
 * The feature has a shape that misleads: almost every op changes state that no
 * exporter reads, and exactly one op produces output — `export`, which turns the
 * composite into a media item. A tool surface that presents the other twenty ops
 * as equals invites an agent to report success after changing nothing a viewer
 * can see, so the description says so and these tests hold it to that.
 *
 * The enums are checked against the core unions member by member, because a
 * blend mode spelled `soft-light` instead of `softLight` is refused by
 * requireOneOf at call time and reads to the caller as an unsupported feature.
 *
 * The composite itself is asserted on real pixels in
 * test/browser/photo-composite.spec.ts.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { editorTools } from "../lib/mcp/tools/editor";
import {
	ADJUSTMENT_TYPES,
	PHOTO_BLEND_MODES,
	RETOUCH_TOOLS,
} from "../packages/actioneditor-core/src/photo/types";
import { readSource } from "./helpers/read-source";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const read = (rel: string) => readFileSync(resolve(repoRoot, rel), "utf8");

const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");

const tool = (name: string) => {
	const found = editorTools.find((t) => t.name === name);
	assert.ok(found, `${name} must be declared`);
	return found as (typeof editorTools)[number] & {
		description: string;
		longRunning?: boolean;
		inputSchema: {
			properties: Record<string, { enum?: unknown[]; description?: string }>;
			required?: string[];
		};
		outputSchema: unknown;
	};
};

const photo = tool("editor_photo");

/** The op enum a tool advertises. */
function opsOf(t: ReturnType<typeof tool>): string[] {
	const list = t.inputSchema.properties.op?.enum;
	assert.ok(Array.isArray(list), `${t.name} must advertise its ops`);
	return list as string[];
}

/** The ops the implementation actually handles, from its switch. */
function handledOps(fn: string): string[] {
	const body = ops.slice(ops.indexOf(`export async function ${fn}(`));
	const end = body.indexOf("\n// ─");
	return [...(end === -1 ? body : body.slice(0, end)).matchAll(/case "(\w+)":/g)].map(
		(m) => m[1],
	);
}

// ── The tool is reachable ───────────────────────────────────────────────────

test("the tool has a relay handler that passes the render context", () => {
	assert.match(handlers, /editor_photo: editorPhoto,/);
	// Exporting a composite uploads it, which needs the render context.
	assert.match(
		handlers,
		/const editorPhoto[\s\S]{0,400}buildImageRenderContext\(\)/,
	);
	assert.match(ops, /export async function editorPhoto\(/);
});

test("every advertised op is implemented, and every implemented op advertised", () => {
	// A declared-but-unhandled op returns undefined from the relay, which an
	// agent reads as a silent success.
	assert.deepEqual([...opsOf(photo)].sort(), [...handledOps("editorPhoto")].sort());
});

test("the op the caller must reach is named in the description", () => {
	assert.match(
		photo.description,
		/NOTHING BEFORE `export` CHANGES A RENDERED FRAME/,
	);
});

// ── The enums match what the engines accept ─────────────────────────────────

test("the photo enums are exactly the core unions", () => {
	const enumOf = (field: string) => {
		const list = photo.inputSchema.properties[field]?.enum;
		assert.ok(Array.isArray(list), `${field} must be an enum`);
		return [...(list as string[])].sort();
	};

	// Spelling drift here fails at requireOneOf and looks like a missing feature.
	assert.deepEqual(enumOf("blendMode"), [...PHOTO_BLEND_MODES].sort());
	assert.deepEqual(enumOf("type"), [...ADJUSTMENT_TYPES].sort());
	assert.deepEqual(enumOf("tool"), [...RETOUCH_TOOLS].sort());
});

test("the ops layer validates against those same lists", () => {
	// Two hand-written copies of a union is how the panel ended up offering
	// adjustments that no branch rendered.
	assert.match(ops, /PHOTO_BLEND_MODES,\n/);
	assert.match(ops, /ADJUSTMENT_TYPES,\n/);
	assert.match(ops, /RETOUCH_TOOLS,\s*"tool"/);
});

test("an adjustment's strength is held inside the range its filter reads", () => {
	const table = ops.slice(
		ops.indexOf("const ADJUSTMENT_RANGES"),
		ops.indexOf("const ADJUSTMENT_TYPES"),
	);
	// contrast and saturation are multipliers around 1, not offsets around 0, so
	// a shared -1..1 clamp would turn "more contrast" into "flat grey".
	assert.match(table, /contrast: \[0, 2\]/);
	assert.match(table, /saturation: \[0, 2\]/);
	assert.match(table, /exposure: \[-2, 2\]/);
	assert.match(ops, /function clampAdjustment\(/);
	assert.match(
		photo.inputSchema.properties.value?.description ?? "",
		/clamped/,
		"the caller should know the number they get back may differ",
	);
});

test("the parameter key is the one the filter reads", () => {
	// `Effect.params.value` is what applyAdjustments looks at; an `amount` key
	// would be stored, listed, saved, and ignored. The whitespace is loose because
	// the formatter is free to wrap these calls.
	assert.match(
		ops,
		/addPhotoAdjustment\(projectId,\s*layerId,\s*type,\s*\{\s*value,?\s*\}\)/,
	);
	assert.match(
		ops,
		/updatePhotoAdjustment\(projectId,\s*layerId,\s*adjustmentId,\s*\{\s*value,?\s*\}\)/,
	);
});

// ── Photo: the export is the output ─────────────────────────────────────────

test("export is the only op that yields a media item", () => {
	for (const [name, body] of photoOpBodies()) {
		if (name === "export") continue;
		assert.doesNotMatch(
			body,
			/exportPhotoToMediaLibrary|importMedia\(/,
			`${name} must not quietly produce media; export is the output path`,
		);
	}
	const exp = photoOpBodies().get("export") ?? "";
	assert.match(exp, /exportPhotoToMediaLibrary\(projectId\)/);
	assert.match(exp, /uploadMediaBlob\(/, "a template saved elsewhere has to refetch it");
	assert.match(exp, /setMediaOriginalUrl\(/);
});

test("export can swap the composite under the clips already placed", () => {
	const exp = photoOpBodies().get("export") ?? "";
	// Without this the caller has to re-place and re-position the edited photo,
	// losing whatever transform, timing and effects the clip already had.
	assert.match(exp, /clipsUsingMedia\(store, replaceMediaId\)/);
	assert.match(exp, /swapClipMedia\(clipId, item\.id\)/);
	assert.match(exp, /replacedClips/);
});

test("a new layer arrives with pixels", () => {
	const add = photoOpBodies().get("addLayer") ?? "";
	// Nothing in this tool paints, so an empty layer could never affect the
	// composite — it would be a stack entry that does nothing forever.
	assert.match(add, /resolveInitImage\(store, imageRef\)/);
	assert.match(add, /addPhotoLayerFromImage\(/);
	assert.match(
		readSource("packages/actioneditor-editor/stores/project-store.ts"),
		/addPhotoLayerFromImage: async \([\s\S]{0,900}commitPhotoLayerPixels\(/,
		"a layer added with content but no stored id comes back empty after a reload",
	);
});

test("retouch takes pixel coordinates and says so", () => {
	const body = photoOpBodies().get("retouch") ?? "";
	assert.match(body, /is outside the .*x.*image/);
	assert.match(
		photo.inputSchema.properties.x?.description ?? "",
		/pixels/,
		"a normalized point would land in the corner of a non-square photo",
	);
	// Clone stamp copies from elsewhere in the image; without a source there is
	// nothing to paint with, and the engine would refuse deep inside.
	assert.match(body, /cloneStamp needs sourceX and sourceY/);
	assert.match(body, /setCloneSource\(/);
});

test("a locked layer is reported, not silently skipped", () => {
	const body = photoOpBodies().get("retouch") ?? "";
	assert.match(body, /applied: layer\?\.locked !== true/);
	assert.match(body, /is locked, so nothing was painted/);
});

test("an unknown project or layer says what is open", () => {
	// The ids are engine-generated, so a caller working from a stale reply needs
	// the live list rather than a bare failure.
	assert.match(ops, /No open photo project "\$\{projectId\}"/);
	assert.match(ops, /Open: \$\{open\.join\(", "\)\}/);
	assert.match(ops, /No layer "\$\{layerId\}" in that photo project/);
});

/** Each photo op's `case` body, keyed by op name. */
function photoOpBodies(): Map<string, string> {
	const fn = ops.slice(ops.indexOf("export async function editorPhoto("));
	const bodies = new Map<string, string>();
	const marks = [...fn.matchAll(/\n\t\tcase "(\w+)": \{/g)];
	for (const [i, mark] of marks.entries()) {
		const start = mark.index ?? 0;
		const end = marks[i + 1]?.index ?? fn.length;
		bodies.set(mark[1], fn.slice(start, end));
	}
	return bodies;
}
