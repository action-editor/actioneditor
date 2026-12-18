/**
 * Capability-aware export routing.
 *
 * Two ceilings are deliberately separate and this guards the boundary:
 *
 *   - `videoExportCaps` is a *browser memory* guard (VP9/AV1/H265, or anything
 *     over two minutes, is held to 1080p). The backend headless browser shares
 *     that limit, so routing a job elsewhere does not lift it.
 *   - the *device encode ceiling* is per-machine — the short side this GPU's
 *     H.264 encoder actually wrote when asked. It is the only one of the two
 *     that differs between a laptop and a render box, so it is the only one
 *     that can justify sending work off the machine.
 *
 * The fail-open bias matters as much as the routing: an unprobed or
 * unmeasurable device has to keep rendering locally. Getting that backwards
 * moves every user's export onto our GPUs and bills us for it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	browserEditorReplicaInsert,
	providerForInstanceId,
} from "../lib/fleet/browser-editor-replica";
import {
	capabilityRouteReason,
	deviceCanHandle,
	parseCapabilities,
	requestedShortSide,
	shouldRouteForCapability,
} from "../lib/mcp/device-capability-routing";
import {
	clampToEncodeCeiling,
	type EncodeCeiling,
	getEncodeCeiling,
} from "../packages/actioneditor-core/src/device/encode-ceiling";

function ceiling(maxShortSide: number, measured = true): EncodeCeiling {
	return { tiers: [], maxShortSide, maxQuality: null, measured };
}

// --- clampToEncodeCeiling -------------------------------------------------

test("a canvas within the ceiling is left exactly as the user set it", () => {
	const r = clampToEncodeCeiling(1080, 1920, ceiling(1440));
	assert.deepEqual([r.width, r.height, r.clamped], [1080, 1920, false]);
});

test("an unmeasured ceiling never overrides the canvas", () => {
	// No measurement means no authority to shrink anything, even though the
	// assumed maxShortSide would nominally be exceeded.
	const r = clampToEncodeCeiling(2160, 3840, ceiling(1080, false));
	assert.deepEqual([r.width, r.height, r.clamped], [2160, 3840, false]);
	const none = clampToEncodeCeiling(2160, 3840, null);
	assert.deepEqual(
		[none.width, none.height, none.clamped],
		[2160, 3840, false],
	);
});

test("a ceiling of zero is treated as unknown, not as 'encodes nothing'", () => {
	const r = clampToEncodeCeiling(1080, 1920, ceiling(0));
	assert.equal(r.clamped, false);
	assert.equal(r.height, 1920);
});

test("portrait clamps the short edge and keeps the aspect", () => {
	const r = clampToEncodeCeiling(2160, 3840, ceiling(1080));
	assert.deepEqual([r.width, r.height, r.clamped], [1080, 1920, true]);
});

test("landscape clamps the short edge too — not whichever axis is larger", () => {
	const r = clampToEncodeCeiling(3840, 2160, ceiling(1440));
	assert.deepEqual([r.width, r.height, r.clamped], [2560, 1440, true]);
});

test("clamped dimensions stay even, as every encoder requires", () => {
	const r = clampToEncodeCeiling(1000, 3000, ceiling(720));
	assert.equal(r.clamped, true);
	assert.equal(r.width % 2, 0);
	assert.equal(r.height % 2, 0);
});

// --- getEncodeCeiling with no WebCodecs -----------------------------------

test("no VideoEncoder reports every tier local, flagged unmeasured", async () => {
	// This is the Node path, and also any browser without WebCodecs. Reporting
	// "capable" keeps today's behavior: render locally and let the existing
	// runtime fallback ladder step down if it has to.
	assert.equal(
		typeof (globalThis as { VideoEncoder?: unknown }).VideoEncoder,
		"undefined",
	);
	const c = await getEncodeCeiling(1080, 1920);
	assert.equal(c.measured, false);
	assert.ok(c.tiers.length > 0);
	assert.ok(c.tiers.every((t) => t.local));
	// The reported ceiling covers the largest tier the picker offers.
	assert.equal(c.maxShortSide, 2160);
	assert.equal(c.maxQuality, "4k");
});

// --- requestedShortSide ---------------------------------------------------

test("both axes give the short side regardless of orientation", () => {
	assert.equal(requestedShortSide({ width: 3840, height: 2160 }), 2160);
	assert.equal(requestedShortSide({ width: 2160, height: 3840 }), 2160);
});

test("one axis alone is not enough to act on", () => {
	// 3840 wide is a 2160 short side on 16:9 and a 3840 one on 9:16. Guessing
	// the larger would route work off a device that could have handled it.
	assert.equal(requestedShortSide({ width: 3840 }), null);
	assert.equal(requestedShortSide({ height: 2160 }), null);
	assert.equal(requestedShortSide(null), null);
	assert.equal(requestedShortSide({}), null);
});

test("quality tiers resolve to their short side", () => {
	assert.equal(requestedShortSide({ outputQuality: "4k" }), 2160);
	assert.equal(requestedShortSide({ outputQuality: "1440p" }), 1440);
	assert.equal(requestedShortSide({ outputQuality: "720p" }), 720);
});

test("auto/project/480p answer null — nothing there worth routing on", () => {
	assert.equal(requestedShortSide({ outputQuality: "auto" }), null);
	assert.equal(requestedShortSide({ outputQuality: "project" }), null);
	assert.equal(requestedShortSide({ outputQuality: "480p" }), null);
});

test("garbage dimensions fall through rather than throwing", () => {
	assert.equal(requestedShortSide({ width: "wide", height: "tall" }), null);
	assert.equal(requestedShortSide({ width: 0, height: 1080 }), null);
	assert.equal(requestedShortSide({ width: Number.NaN, height: 1080 }), null);
});

// --- deviceCanHandle ------------------------------------------------------

const CAPABLE = { tier: "high" as const, cpuCores: 8, memoryGb: 32 };

test("a capable device that was never probed still takes 4K", () => {
	assert.equal(
		deviceCanHandle("render", CAPABLE, "template_render_video", 2160),
		true,
	);
});

test("a measured ceiling below the request is a hard no", () => {
	// The point of the whole feature: this device clears every cores/RAM
	// threshold and still cannot write the frame it is being asked for.
	const caps = { ...CAPABLE, maxEncodeShortSide: 1080 };
	assert.equal(
		deviceCanHandle("render", caps, "template_render_video", 2160),
		false,
	);
	assert.equal(
		deviceCanHandle("render", caps, "template_render_video", 1080),
		true,
	);
	assert.equal(
		deviceCanHandle("render", caps, "template_render_video", 720),
		true,
	);
});

test("an unknown request size ignores the ceiling entirely", () => {
	const caps = { ...CAPABLE, maxEncodeShortSide: 1080 };
	assert.equal(
		deviceCanHandle("render", caps, "template_render_video", null),
		true,
	);
	assert.equal(deviceCanHandle("render", caps, "template_render_video"), true);
});

test("the ceiling does not leak into light or gpu work", () => {
	const caps = { ...CAPABLE, maxEncodeShortSide: 720 };
	assert.equal(
		deviceCanHandle("light", caps, "clip_generate_ideas", 2160),
		true,
	);
	assert.equal(
		deviceCanHandle("gpu", { ...caps, webgpu: true }, "editor_ai_image", 2160),
		true,
	);
});

// --- shouldRouteForCapability --------------------------------------------

test("one device over its ceiling routes; the same job at 1080p does not", () => {
	const devices = [{ ...CAPABLE, maxEncodeShortSide: 1080 }];
	assert.equal(
		shouldRouteForCapability("template_render_video", devices, {
			outputQuality: "4k",
		}),
		true,
	);
	assert.equal(
		shouldRouteForCapability("template_render_video", devices, {
			outputQuality: "1080p",
		}),
		false,
	);
	// No args at all is the old call shape and must behave as it always did.
	assert.equal(
		shouldRouteForCapability("template_render_video", devices),
		false,
	);
});

test("a second device that can encode it keeps the job local", () => {
	const devices = [
		{ ...CAPABLE, maxEncodeShortSide: 1080 },
		{ ...CAPABLE, maxEncodeShortSide: 2160 },
	];
	assert.equal(
		shouldRouteForCapability("template_render_video", devices, {
			width: 3840,
			height: 2160,
		}),
		false,
	);
});

test("the headless worker is the destination, never a reason to stay local", () => {
	const devices = [
		{ ...CAPABLE, maxEncodeShortSide: 1080 },
		{ ...CAPABLE, headless: true, maxEncodeShortSide: 2160 },
	];
	assert.equal(
		shouldRouteForCapability("template_render_video", devices, {
			outputQuality: "4k",
		}),
		true,
	);
});

test("the reason names the size, not a core-count threshold the device clears", () => {
	const devices = [{ ...CAPABLE, maxEncodeShortSide: 1080 }];
	const why = capabilityRouteReason("template_render_video", devices, {
		outputQuality: "4k",
	});
	assert.match(why, /2160px short side/);
	assert.match(why, /encodes to 1080p/);
	assert.doesNotMatch(why, /4-core/);
});

test("without a ceiling the reason stays the old threshold message", () => {
	const why = capabilityRouteReason("template_render_video", [
		{ tier: "low" as const, cpuCores: 2, memoryGb: 2 },
	]);
	assert.match(why, /render-heavy/);
});

// --- parseCapabilities ----------------------------------------------------

test("a reported ceiling survives the round trip; junk does not", () => {
	assert.equal(
		parseCapabilities({ maxEncodeShortSide: 2160 })?.maxEncodeShortSide,
		2160,
	);
	assert.equal(parseCapabilities({ maxEncodeShortSide: 0 }), null);
	assert.equal(parseCapabilities({ maxEncodeShortSide: -1 }), null);
	assert.equal(parseCapabilities({ maxEncodeShortSide: "2160" }), null);
	assert.equal(parseCapabilities({ maxEncodeShortSide: Number.NaN }), null);
});

// --- provider is read, not assumed ---------------------------------------

test("a browser-editor box's provider comes from its instance id", () => {
	// A Clore box running this image was being recorded as Salad on its first
	// heartbeat, which then mislabelled it everywhere downstream.
	assert.equal(providerForInstanceId("clore-111284"), "clore");
	assert.equal(providerForInstanceId("CLORE-ABC123"), "clore");
	assert.equal(providerForInstanceId("  clore-abc  "), "clore");
	assert.equal(providerForInstanceId("salad-deadbeef"), "salad");
	assert.equal(providerForInstanceId("restorecloud-1"), "salad");
	assert.equal(providerForInstanceId(""), "salad");
});

test("the first-heartbeat insert records that provider", () => {
	const clore = browserEditorReplicaInsert(
		"clore-111284",
		"browser-editor",
		"2026-01-01T00:00:00Z",
	);
	assert.equal(clore?.provider, "clore");
	const salad = browserEditorReplicaInsert(
		"salad-1",
		"browser-editor",
		"2026-01-01T00:00:00Z",
	);
	assert.equal(salad?.provider, "salad");
	// Not a browser-editor image: still no row.
	assert.equal(
		browserEditorReplicaInsert(
			"clore-111284",
			"clore-sha",
			"2026-01-01T00:00:00Z",
		),
		null,
	);
});

// --- image tag decides eligibility, not provider -------------------------
