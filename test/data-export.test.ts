/**
 * Export of a cloud file's saved data (lib/source/export) and of a whole
 * account (lib/account/export): what goes in, what never does, and that a
 * person only ever gets their own.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ACCOUNT_PAGE_ROWS, readAccountSection } from "../lib/account/export/read";
import { ACCOUNT_SECTIONS, accountSection, exportableRow, isSecretColumn } from "../lib/account/export/sections";
import { ACCOUNT_EXPORT_FORMAT, accountFileFolder, accountFiles, accountFilesCsv, accountReadme } from "../lib/account/export/zip-plan";
import { cardsStamp, localCardSet, type SavedCards } from "../lib/cards/tab-run";
import { BUNDLE_CARD_LIST, BUNDLE_PATHS, buildBundleEntries, readBundleEntries } from "../lib/source/bundle/format";
import { buildCloudBundle, CLOUD_PATHS, cloudSectionsHaveData } from "../lib/source/export/cloud-bundle";
import { CLOUD_EXPORT_PAGE, CLOUD_EXPORT_ROWS, cloudFileExportSection, isCloudExportSection } from "../lib/source/export/cloud-file";
import { memoryDb } from "./helpers/look-store";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const db = (tables: Record<string, Array<Record<string, unknown>>>) => memoryDb(tables).client as SupabaseClient;

test("columns that hold a credential are named as such, and ordinary ones are not", () => {
	for (const c of [
		"access_token",
		"refresh_token",
		"token_expires_at",
		"key_hash",
		"password_hash",
		"shotstack_api_key_encrypted",
		"lightning_api_key_ciphertext",
		"claim_token",
		"lease_token",
		"postback_token",
		"jwt_access_url",
		"raw",
		"payload",
		"ssh_password",
		"secret",
	]) {
		assert.ok(isSecretColumn(c), c);
	}
	for (const c of ["id", "name", "email", "key_prefix", "url", "edit", "messages", "generation_settings", "created_at", "key", "drawing"]) {
		assert.ok(!isSecretColumn(c), c);
	}
});

test("a row is exported without its credentials, including ones inside its JSON", () => {
	const row = exportableRow(
		{
			id: "1",
			access_token: "t",
			meta: { handle: "@a", accessToken: "t", nested: [{ api_key: "k", label: "x" }], tokens: ["{{NAME}}"] },
			note: "kept",
			extra: "gone",
		},
		{ drop: ["extra"] },
	);
	assert.deepEqual(row, { id: "1", meta: { handle: "@a", nested: [{ label: "x" }], tokens: ["{{NAME}}"] }, note: "kept" });
});

test("every section is owned by the account or by rows that are, and no table of only credentials is listed", () => {
	const names = new Set<string>();
	for (const s of ACCOUNT_SECTIONS) {
		assert.ok(!names.has(s.name), `${s.name} listed twice`);
		names.add(s.name);
		assert.ok(s.order.length, s.name);
		if (s.owner) continue;
		const parent = s.parent ? accountSection(s.parent.section) : null;
		assert.ok(parent?.owner, `${s.name} has no owner`);
	}
	for (const table of [
		"ghl_external_auth_codes",
		"ghl_external_auth_refresh_tokens",
		"ghl_connection_keys",
		"lifetime_licenses",
		"worker_instances",
		"mcp_jobs",
	]) {
		assert.ok(!ACCOUNT_SECTIONS.some((s) => s.table === table), table);
	}
});

test("short links are not in an export: they live in the person's fRedirect account", () => {
	for (const table of ["short_links", "short_link_items", "link_domains", "cloudflare_zones"]) {
		assert.ok(!ACCOUNT_SECTIONS.some((s) => s.table === table), table);
	}
	assert.ok(accountSection("affiliate_links"), "affiliate links stay");
	const readme = accountReadme({
		format: ACCOUNT_EXPORT_FORMAT,
		version: 1,
		exportedAt: "2026-12-03T00:00:00Z",
		sections: [],
		files: { listed: 0, exported: 0, empty: 0, gone: 0, failed: 0, included: false },
	});
	assert.match(readme, /Short links\. They live in your fRedirect account/);
});

test("connected AI accounts are in an export without the key or its last characters", () => {
	const section = accountSection("user_provider_credentials");
	assert.ok(section);
	assert.equal(section.owner, "user_id");
	assert.deepEqual(section.order, ["provider", "connection"], "the table has no id column, and a provider can have several keys");
	assert.deepEqual(
		exportableRow(
			{ user_id: "me", provider: "heygen", ciphertext: "v2.k.abc", hint: "…a91f", account: { label: "ana@example.com", api_key: "sk-1" }, status: "ok" },
			section,
		),
		{ user_id: "me", provider: "heygen", account: { label: "ana@example.com" }, status: "ok" },
	);
});

test("a section returns only the caller's rows, a page at a time", async () => {
	const mine = Array.from({ length: ACCOUNT_PAGE_ROWS + 5 }, (_, i) => ({ id: `m${String(i).padStart(4, "0")}`, user_id: "me", name: `a${i}` }));
	const theirs = [{ id: "t1", user_id: "them", name: "secret" }];
	const client = db({ user_avatars: [...theirs, ...mine] });
	const first = await readAccountSection(client, "me", "user_avatars");
	assert.equal(first.rows.length, ACCOUNT_PAGE_ROWS);
	assert.equal(first.next, String(ACCOUNT_PAGE_ROWS));
	const second = await readAccountSection(client, "me", "user_avatars", first.next ?? "");
	assert.equal(second.rows.length, 5);
	assert.equal(second.next, null);
	assert.ok([...first.rows, ...second.rows].every((r) => r.user_id === "me"));
	await assert.rejects(readAccountSection(client, "me", "mcp_jobs"), /Unknown section/);
	await assert.rejects(readAccountSection(client, "", "user_avatars"), /No account/);
});

test("a page stops at its size, and the next one carries on from there", async () => {
	const big = "x".repeat(1_200_000);
	const client = db({ shotstack_templates: Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, user_id: "me", edit: big })) });
	const got: string[] = [];
	let cursor: string | null = "";
	let pages = 0;
	while (cursor !== null) {
		const page = await readAccountSection(client, "me", "shotstack_templates", cursor);
		assert.ok(page.rows.length <= 2);
		got.push(...page.rows.map((r) => String(r.id)));
		cursor = page.next;
		pages += 1;
	}
	assert.deepEqual(got, ["t0", "t1", "t2", "t3", "t4"]);
	assert.equal(pages, 3);
});

test("a child section is read through the caller's parents only", async () => {
	const client = db({
		following: [
			{ id: "f1", user_id: "me" },
			{ id: "f2", user_id: "them" },
		],
		following_emails: [
			{ id: "e1", following_id: "f1", email: "a@example.com" },
			{ id: "e2", following_id: "f2", email: "b@example.com" },
		],
	});
	const page = await readAccountSection(client, "me", "following_emails");
	assert.deepEqual(page.rows.map((r) => r.id), ["e1"]);
	assert.equal(page.next, null);
	assert.deepEqual((await readAccountSection(client, "nobody", "following_emails")).rows, []);
});

test("a person's plan pages are in an export with what was written there, without a password or anybody's account", async () => {
	const client = db({
		pages: [
			{ id: "p1", kind: "promotion", slug: "mine", created_by: "me", updated_by: "them", guest_key_hash: "h", data: { title: "Mine", password: "salt:hash" } },
			{ id: "p2", kind: "promotion", slug: "theirs", created_by: "them", data: {} },
		],
		page_entries: [
			{ id: "e1", page_id: "p1", entry_type: "comment", author_name: "Jane", author_user_id: "them", block: { text: "Good" } },
			{ id: "e2", page_id: "p2", entry_type: "comment", author_name: "Sam", block: {} },
		],
		plan_research: [
			{ page_id: "p1", website: "https://homes.example" },
			{ page_id: "p2", website: "https://other.example" },
		],
	});
	assert.deepEqual((await readAccountSection(client, "me", "plans")).rows, [{ id: "p1", kind: "promotion", slug: "mine", created_by: "me", data: { title: "Mine" } }]);
	assert.deepEqual((await readAccountSection(client, "me", "page_entries")).rows, [{ id: "e1", page_id: "p1", entry_type: "comment", author_name: "Jane", block: { text: "Good" } }]);
	assert.deepEqual((await readAccountSection(client, "me", "plan_research")).rows, [{ page_id: "p1", website: "https://homes.example" }]);
});

test("the account route answers for the signed-in account only", () => {
	const route = read("app/api/account/export/route.ts");
	assert.match(route, /getInternalUser\(\)/);
	assert.match(route, /status: 401/);
	// The account is never taken from the request.
	assert.doesNotMatch(route, /searchParams\.get\("(user|userId|user_id|account)"\)/);
});

test("the file route checks reach before it reads anything", () => {
	const route = read("app/api/media/export/route.ts");
	const reach = route.indexOf("assertFileReachable(supabase, userId");
	const readAt = route.indexOf("cloudFileExportSection(supabase");
	assert.ok(reach > 0 && readAt > reach);
	assert.match(route, /File not found/);
	assert.ok(isCloudExportSection("faces") && isCloudExportSection("file") && !isCloudExportSection("users"));
});

test("no row section selects a vector, and rows come back in the browser's shapes", async () => {
	for (const spec of Object.values(CLOUD_EXPORT_ROWS)) assert.doesNotMatch(spec.columns, /embedding/);
	const client = db({
		source_face_embeddings: [
			{ id: "b", provider: "SharedStorage", provider_file_id: "f", t_sec: 2, box: { x: 1, y: 2, w: 3, h: 4 }, model: "m", speaker: 1, embedding: [1] },
			{ id: "a", provider: "SharedStorage", provider_file_id: "f", t_sec: 1, box: { x: 0, y: 0, w: 1, h: 1 }, model: "m", speaker: null },
			{ id: "c", provider: "SharedStorage", provider_file_id: "other", t_sec: 0, box: {}, model: "m" },
		],
	});
	const page = await cloudFileExportSection(client, "me", { provider: "SharedStorage", fileId: "f" }, "faces");
	assert.deepEqual(page.rows, [
		{ tSec: 1, box: { x: 0, y: 0, w: 1, h: 1 }, model: "m" },
		{ tSec: 2, box: { x: 1, y: 2, w: 3, h: 4 }, model: "m", speaker: 1 },
	]);
	assert.equal(page.next, null);
	assert.ok(CLOUD_EXPORT_PAGE >= 1000);
});

const SECTIONS = {
	file: {
		provider: "SharedStorage",
		fileId: "abc",
		name: "Talk.mp4",
		size: 1000,
		type: "video/mp4",
		url: "https://example.com/talk.mp4",
		durationSec: 12,
		vision: { status: "done", labels: ["person"], duration_sec: 12, indexed_at: "2026-11-15T00:00:00Z", moments_status: "done", moments_model: "vlm" },
	},
	transcript: {
		transcript: { words: [{ text: "Hello", start: 0, end: 0.4 }, { text: "there.", start: 0.5, end: 0.9 }] },
		edits: [{ text: "Hi", start: 0, end: 0.4 }, { text: "there.", start: 0.5, end: 0.9 }],
		clipIdeas: [{ title: "Opening" }],
		language: "en",
	},
	cards: {
		cards: [
			{
				id: "c1",
				kind: "speech",
				t0: 0,
				t1: 0.9,
				speaker: 0,
				text: "Hello there.",
				summary: "A greeting.",
				labelled: true,
				signposts: [
					{ kind: "topic", key: "greeting", label: "Greeting" },
					{ kind: "person", key: "voice:SharedStorage:f1:0", label: "Voice 1" },
				],
			},
			{ id: "c2", kind: "scene", t0: 0, t1: 4, text: "A desk", signposts: [] },
		],
		links: [
			{ a: { provider: "SharedStorage", fileId: "f1", t0: 0, t1: 0.9 }, b: { provider: "SharedStorage", fileId: "f1", t0: 0, t1: 0.9 }, kind: "supports", strength: 0.5, why: "Same point." },
			{ a: { provider: "SharedStorage", fileId: "f1", t0: 0, t1: 0.9 }, b: { provider: "SharedStorage", fileId: "f2", t0: 3, t1: 5 }, kind: "supports", strength: 0.4, why: "Elsewhere." },
		],
		refined: true,
	},
	speakers: [{ voice: 0, seconds: 1 }],
	rows: {
		faces: [{ tSec: 1, box: { x: 1, y: 1, w: 2, h: 2 } }],
		appearance: [],
		objects: [{ tSec: 1, label: "cup", score: 0.9, box: { x: 0, y: 0, w: 1, h: 1 } }],
		text: [{ tSec: 1, tEndSec: 2, text: "SALE", score: 0.8, box: { x: 0, y: 0, w: 1, h: 1 } }],
		tags: [{ tSec: 1, kind: "logo", label: "Acme", score: 0.7, box: { x: 0, y: 0, w: 1, h: 1 } }],
		moments: [{ tSec: 0, tEndSec: 4, kind: "scene", caption: "A desk" }],
		turns: [{ voice: 0, startSec: 0, endSec: 1 }],
		matches: [{ kind: "face", person: 0, otherFileId: "z", score: 0.8 }],
	},
};

test("a cloud file's zip is the shared bundle plus the cloud-only files, and an import reads it", () => {
	const built = buildCloudBundle(SECTIONS, {}, { now: new Date("2026-11-15T12:00:00Z") });
	const e = built.entries;
	for (const path of [
		BUNDLE_PATHS.manifest,
		BUNDLE_PATHS.transcript,
		"transcript/Talk.srt",
		"vision/Talk.scenes.csv",
		"vision/Talk.people-logos-products.csv",
		"vision/Talk.who-is-talking.csv",
		"cards/Talk.cards.csv",
		BUNDLE_PATHS.clipIdeas,
		CLOUD_PATHS.source,
		CLOUD_PATHS.tags,
		CLOUD_PATHS.speakers,
		CLOUD_PATHS.matches,
		BUNDLE_PATHS.cards,
		BUNDLE_CARD_LIST,
	]) {
		assert.ok(path in e, path);
	}
	// The person's own edits are the words in the captions.
	assert.match(String(e["transcript/Talk.srt"]), /Hi there\./);
	assert.match(String(e[BUNDLE_PATHS.readme]), /Face and appearance vectors are not in a cloud export/);
	assert.ok(!(BUNDLE_PATHS.faceVectors in e));
	const back = readBundleEntries(e);
	assert.equal(back.manifest.file.name, "Talk.mp4");
	assert.equal(back.data.vision?.status, "done");
	assert.equal(back.data.vision?.faces?.length, 1);
	assert.equal(back.data.vision?.momentsStatus, "done");
	assert.deepEqual(back.data.clipIdeas, [{ title: "Opening" }]);
	assert.equal(back.data.transcriptEdits?.length, 2);
	assert.equal(back.manifest.sections.cards, true);
});

test("a cloud file's cards are saved the way This computer saves them, so an import keeps them", () => {
	const built = buildCloudBundle(SECTIONS, {}, { now: new Date("2026-11-15T12:00:00Z") });
	const saved = readBundleEntries(built.entries).data.cards as SavedCards;
	// The stamp is the one This computer works out from the transcript as transcribed.
	const words = [{ text: "Hello", start: 0, end: 0.4 }, { text: "there.", start: 0.5, end: 0.9 }];
	assert.equal(saved.stamp, cardsStamp(words, null));
	assert.equal(saved.refined, true);
	assert.equal(saved.updatedAt, Date.parse("2026-11-15T12:00:00Z"));
	assert.equal(saved.speech.length, 1);
	assert.equal("id" in saved.speech[0], false);
	// A model's topics stay; a voice named by the cloud file's address does not.
	assert.deepEqual(saved.speech[0].signposts, [{ kind: "topic", key: "greeting", label: "Greeting" }]);
	// Only links inside the file, as two time ranges.
	assert.deepEqual(saved.links, [{ a: { t0: 0, t1: 0.9 }, b: { t0: 0, t1: 0.9 }, kind: "supports", why: "Same point." }]);

	// This computer shows the imported cards with what the model wrote.
	const set = localCardSet({ file: { provider: "Local", fileId: "x" }, words, overview: null, saved });
	const speech = set.cards.filter((c) => c.kind === "speech");
	assert.equal(speech.length, 1);
	assert.equal(speech[0].summary, "A greeting.");
	assert.equal(set.labelled, true);
	assert.equal(set.refined, true);

	// Every card as shown, and the link into another file names it.
	const all = JSON.parse(String(built.entries[BUNDLE_CARD_LIST])) as { cards: Array<Record<string, unknown>>; links: Array<{ b: Record<string, unknown> }> };
	assert.deepEqual(all.cards.map((c) => c.kind), ["speech", "scene"]);
	assert.equal(all.links[1].b.fileId, "f2");
	assert.equal("fileId" in all.links[0].b, false);
});

test("a file on This computer lists every card the same way", () => {
	const built = buildBundleEntries({
		file: { name: "Talk.mp4", size: 10, type: "video/mp4" },
		cards: { stamp: "2:900:0", speech: [], refined: false, links: [], updatedAt: 1 },
		cardList: { cards: [{ kind: "speech", t0: 0, t1: 0.9, text: "Hello there.", signposts: [] }], links: [] },
	});
	assert.deepEqual(JSON.parse(String(built.entries[BUNDLE_CARD_LIST])).cards[0].kind, "speech");
	assert.match(String(built.entries["cards/Talk.cards.csv"]), /Hello there\./);
	assert.match(String(built.entries[BUNDLE_PATHS.readme]), /cards\/Talk\.cards\.csv/);
});

test("cloud cards with no transcript to stamp them are listed but not saved for an import", () => {
	const built = buildCloudBundle({ ...SECTIONS, transcript: null });
	assert.ok(BUNDLE_CARD_LIST in built.entries);
	assert.ok(!(BUNDLE_PATHS.cards in built.entries));
	assert.equal(built.manifest.sections.cards, false);
});

test("an index still running in the cloud is saved as stopped, and an empty file says so", () => {
	const running = buildCloudBundle({ ...SECTIONS, file: { ...SECTIONS.file, vision: { status: "running" } } });
	assert.equal(readBundleEntries(running.entries).data.vision?.status, "failed");
	assert.ok(cloudSectionsHaveData(SECTIONS));
	assert.ok(!cloudSectionsHaveData({ file: { name: "x" }, transcript: { transcript: null }, rows: { faces: [] } }));
});

test("the account's files are the ones it indexed or transcribed, named from its file index", () => {
	const files = accountFiles({
		provider_file_index: [{ provider: "SharedStorage", file_id: "a1", name: "One.mp4", size_bytes: 10, url: "https://example.com/1", content_type: "video/mp4" }],
		source_vision_index: [
			{ provider: "SharedStorage", provider_file_id: "a1" },
			{ provider: "avatar", provider_file_id: "av::1" },
		],
		transcribed_files: [
			{ provider: "SharedStorage", provider_file_id: "a1", filename: "old name.mp4" },
			{ provider: "url", provider_file_id: "u9", filename: "Two.mp4" },
		],
	});
	assert.deepEqual(files.map((f) => [f.provider, f.fileId, f.name]), [
		["SharedStorage", "a1", "One.mp4"],
		["url", "u9", "Two.mp4"],
	]);
	assert.equal(accountFileFolder(files[0]), "files/SharedStorage/One [a1]");
	const csv = accountFilesCsv(files, new Map([["SharedStorage\u0000a1", "exported"]]));
	assert.match(csv, /SharedStorage,a1,One\.mp4,10,video\/mp4,https:\/\/example\.com\/1,files\/SharedStorage\/One \[a1\],exported/);
});

test("the export is offered on cloud rows and in the account panel", () => {
	assert.match(read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"), /setCloudExportTarget\(\{/);
	assert.match(read("packages/actioneditor-editor/editor/AccountHub.tsx"), /\{t\("exportMyData"\)\}/);
	assert.match(read("lib/i18n/messages/en/toolbar.json"), /"exportMyData": "Export my data"/);
});
