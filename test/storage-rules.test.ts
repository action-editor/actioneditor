/**
 * Step 3b storage rules, in shadow mode: what HighLevel takes, what usage
 * counts, and how the shared HighLevel ledger is filled from its listing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GHL_MAX_UPLOAD_BYTES, ghlUploadVerdict, isGhlSupportedUpload } from "../integrations/highlevel/media-types";
import { planLedgerSync, userFoldersFromRoot } from "../integrations/highlevel/shared-ledger-sync";
import { storageRuleViolations } from "../lib/storage/usage";

test("HighLevel takes media and documents, not meshes, bundles or subtitles", () => {
	for (const name of ["a.mp4", "b.MOV", "c.jpg", "d.webp", "e.mp3", "f.pdf", "g.docx", "h.png?x=1"]) {
		assert.equal(isGhlSupportedUpload(name), true, name);
	}
	for (const name of ["a.glb", "b.gltf", "c.blend", "d.zip", "e.srt", "f.vtt", "g.json", "h.ttf", "i.splat"]) {
		assert.equal(isGhlSupportedUpload(name), false, name);
	}
	assert.equal(isGhlSupportedUpload("blob", "video/mp4"), true);
	assert.equal(isGhlSupportedUpload("blob", "model/gltf-binary"), false);
});

test("only a file that cannot be split is too large for HighLevel", () => {
	const big = GHL_MAX_UPLOAD_BYTES + 1;
	assert.deepEqual(ghlUploadVerdict({ filename: "a.pdf", sizeBytes: big }), { ok: false, reason: "too_large" });
	assert.deepEqual(ghlUploadVerdict({ filename: "a.mp4", sizeBytes: big, splittable: true }), { ok: true });
	assert.deepEqual(ghlUploadVerdict({ filename: "a.glb", sizeBytes: 10 }), { ok: false, reason: "unsupported_type" });
});

const usage = (usedBytes: number, maxBytes: number) => async () => ({ usedBytes, maxBytes });

test("a rejected type and an over-cap upload are flagged, whatever the plan", async () => {
	assert.deepEqual(
		await storageRuleViolations(
			{ userId: "u", destination: "shared_ghl", where: "t", filename: "a.mp4", sizeBytes: 10 },
			{ usage: usage(0, 100) },
		),
		[],
	);
	assert.deepEqual(
		await storageRuleViolations(
			{ userId: "u", destination: "shared_ghl", where: "t", filename: "a.glb", sizeBytes: 10 },
			{ usage: usage(95, 100) },
		),
		["unsupported_type", "over_cap"],
	);
	// Supabase takes any type; only the cap applies.
	assert.deepEqual(
		await storageRuleViolations(
			{ userId: "u", destination: "supabase", where: "t", filename: "a.glb", sizeBytes: 10 },
			{ usage: usage(0, 100) },
		),
		[],
	);
});

test("shared-location root folders map to their owners, duplicates included", () => {
	const a = "11111111-2222-3333-4444-555555555555";
	const map = userFoldersFromRoot([
		{ id: "f1", name: a },
		{ id: "f2", name: `${a} (0)` },
		{ id: "f3", name: "campaigns" },
		{ id: "f4", name: "Course videos" },
	]);
	assert.deepEqual([...map.entries()], [[a, ["f1", "f2"]]]);
});

test("the ledger sync adds unrecorded files, fills missing sizes and deletes nothing", () => {
	const file = (id: string, url: string, size: number) => ({
		id,
		type: "file" as const,
		name: `${id}.mp4`,
		url,
		size,
		contentType: "video/mp4",
		parentId: null,
	});
	const plan = planLedgerSync(
		[file("m1", "https://x/1", 100), file("m2", "https://x/2", 200), file("m3", "https://x/3", 300)],
		[
			{ id: "r1", url: "https://x/1", ghl_media_id: "m1", size_bytes: 100 },
			{ id: "r2", url: "https://x/2", ghl_media_id: null, size_bytes: null },
			{ id: "r9", url: "https://x/gone", ghl_media_id: "m9", size_bytes: 5 },
		],
	);
	assert.deepEqual(
		plan.insert.map((f) => f.id),
		["m3"],
	);
	assert.deepEqual(plan.size, [{ id: "r2", sizeBytes: 200 }]);
	assert.equal(plan.unlisted, 1);
});

test("a full account gets a 413 the upgrade prompt can read, offering only plans on sale with more room", async () => {
	const { StorageFullError } = await import("../lib/storage/usage");
	const { upgradeFromBody, upgradeOffersForStorage } = await import("../lib/plan/upgrade-offers");
	const { upgradeProductsForStorage } = await import("../lib/plan/grants");
	const MB = 1024 * 1024;
	const res = new StorageFullError(510 * MB, 500 * MB).toResponse();
	assert.equal(res.status, 413);
	const body = await res.json();
	assert.match(body.error, /510 MB of 500 MB/);
	assert.deepEqual(upgradeFromBody(body)?.storage, { usedBytes: 510 * MB, maxBytes: 500 * MB });
	// Free (500 MB): Action Editor and Team have more. Action Editor (20 GB): only Team (100 GB).
	assert.deepEqual(upgradeProductsForStorage(500 * MB), ["prod_GQm6ACiglnNoq", "prod_lrJQLyejTjhLl"]);
	assert.deepEqual(upgradeProductsForStorage(20 * 1024 * MB), ["prod_lrJQLyejTjhLl"]);
	assert.deepEqual(upgradeProductsForStorage(100 * 1024 * MB), []);
	// Neither is sold since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS): the prompt offers none.
	assert.deepEqual(upgradeOffersForStorage(500 * MB), []);
	assert.deepEqual(upgradeOffersForStorage(20 * 1024 * MB), []);
});

test("HighLevel is passed over for a type it refuses only once storage rules are enforced", async () => {
	const { routeTypeToSupabase } = await import("../lib/storage/usage");
	delete process.env.STORAGE_USAGE_ENFORCE;
	assert.equal(routeTypeToSupabase("mesh.glb"), false);
	process.env.STORAGE_USAGE_ENFORCE = "1";
	try {
		assert.equal(routeTypeToSupabase("mesh.glb"), true);
		assert.equal(routeTypeToSupabase("clip.mp4", "video/mp4"), false);
		assert.equal(routeTypeToSupabase(null), false);
	} finally {
		delete process.env.STORAGE_USAGE_ENFORCE;
	}
});

test("shadow mode never refuses an upload, even over the cap", async () => {
	const { assertStorageRoom } = await import("../lib/storage/usage");
	delete process.env.STORAGE_USAGE_ENFORCE;
	await assertStorageRoom({ userId: "u", destination: "shared_ghl", where: "t", sizeBytes: 10 ** 15 });
});

test("a full owner's quota error opens the storage prompt", async () => {
	const { StorageQuotaError } = await import("../lib/storage/quota");
	const { upgradeFromBody } = await import("../lib/plan/upgrade-offers");
	const full = new StorageQuotaError("owner_full", "full", 413, { usedBytes: 9, maxBytes: 10 });
	assert.deepEqual(upgradeFromBody(full.toBody())?.storage, { usedBytes: 9, maxBytes: 10 });
	assert.equal(full.toResponse().status, 413);
});
