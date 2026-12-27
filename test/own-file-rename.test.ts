/**
 * A file of a person's own storage is named by its path, and two people can
 * each have the same one: a move there renames it for the mover alone
 * (lib/storage/own-file-rename.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeTables } from "./helpers/fake-tables";
import { schemaFunction } from "./helpers/schema-sql";
import {
	assertPathUnused,
	COMPOSED,
	FILE_RECORDS,
	OWN_ROWS,
	RECORD_PARTS,
	renameOwnFile,
	ROWS_OF_THEIRS,
	settingsRenamed,
} from "../lib/storage/own-file-rename";

const ANN = "a0000000-0000-4000-8000-00000000000a";
const BEN = "b0000000-0000-4000-8000-00000000000b";
const MY = "SharedStorage";
const FROM = "intro.mp4";
const TO = "clips/intro.mp4";
const OLD_ADDRESS = "https://site.example/api/storage/output/old-token";
const NEW_ADDRESS = "https://site.example/api/storage/output/new-token";

type Row = Record<string, unknown>;

const rename = (db: ReturnType<typeof fakeTables>, from: string[] = [FROM]) =>
	renameOwnFile(db.client, { userId: ANN, from, to: TO, addresses: [OLD_ADDRESS, NEW_ADDRESS] });
const chosen = (extra: Row = {}) => ({ [`__shared_storage__::${FROM}`]: { fileId: FROM, provider: MY, sourceId: "__shared_storage__", name: FROM, url: NEW_ADDRESS, ...extra } });
const pipeline = (id: string, user_id: string, selectedFiles: Row, more: Row = {}) => ({ id, user_id, updated_at: "2026-12-26T00:00:00Z", generation_settings: { selectedFiles, ...more } });
const fileOf = (row: Row) => Object.entries((row.generation_settings as { selectedFiles: Record<string, Row> }).selectedFiles).map(([key, file]) => [key, file.fileId]);

test("every column that keeps a file's id is renamed by one of the lists", () => {
	const listed = [...schemaFunction("storage_ref_columns").matchAll(/\('([a-z0-9_]+)',\s*'([a-z0-9_]+)'\)/g)].map((m) => `${m[1]}.${m[2]}`);
	assert.ok(listed.length > 30);
	// These hold addresses, which one file alone has: lib/storage/ref-rewrite.ts changes them for everybody.
	const addresses = [
		"avatar_clips.url",
		"avatar_generation_segments.output_url",
		"page_entries.block",
		"pipeline_avatar_calendars.source_url",
		"source_moments.still_url",
		"storyline_outputs.clip_urls",
		"storyline_outputs.url",
		"template_components.edit",
		"template_components.thumbnail_url",
		"user_avatars.voice_sample_urls",
		"user_objects.videos",
		"user_places.videos",
	];
	const renamed = new Set([
		...FILE_RECORDS.map((c) => `${c.table}.provider_file_id`),
		...[...RECORD_PARTS, ...OWN_ROWS, ...ROWS_OF_THEIRS, ...COMPOSED].map((c) => `${c.table}.${c.column}`),
	]);
	assert.deepEqual(listed.filter((name) => !renamed.has(name)).sort(), addresses);
	for (const name of renamed) assert.ok(listed.includes(name), `${name} is a column a move renames`);
});

test("a move of a file renames it for its owner, and nothing of another person's file of that path", async () => {
	const rowsOf = (user: string) => ({
		clip_links: [{ id: `link-${user}`, owner_id: user, a_provider: MY, a_file_id: FROM, b_provider: "HighLevel", b_file_id: FROM }],
		media_files: [{ id: `shared-${user}`, owner_id: user, provider: MY, source_id: MY, file_id: FROM }],
		transcript_user_edits: [{ id: `edit-${user}`, user_id: user, source_type: "external", source_id: FROM }],
		library_items: [
			{ id: `item-${user}`, user_id: user, source_id: FROM, title: FROM, source_meta: {} },
			{ id: `picked-${user}`, user_id: user, source_id: null, source_meta: { provider: MY, providerFileId: FROM, name: FROM } },
		],
		source_person_links: [
			{ user_id: user, avatar_id: "avatar", key: `voice:${MY}:${FROM}:0` },
			{ user_id: user, avatar_id: "avatar", key: `card:${MY}:${FROM}:0-1500` },
			{ user_id: user, avatar_id: "avatar", key: `voice:${MY}:other/${FROM}:0` },
			{ user_id: user, avatar_id: "avatar", key: `person:${FROM}` },
		],
		source_user_groups: [{ id: `group-${user}`, user_id: user, provider: MY, file_ids: ["b.mp4", FROM] }],
		user_avatars: [{ id: `avatar-${user}`, user_id: user }],
		avatar_clips: [{ id: `clip-${user}`, avatar_id: `avatar-${user}`, provider: MY, file_id: FROM }],
		product_lab_offers: [{ id: `offer-${user}`, user_id: user }],
		product_lab_stack_items: [{ id: `stack-${user}`, offer_id: `offer-${user}`, library_file_id: FROM }],
		pipeline_configs: [pipeline(`pipeline-${user}`, user, chosen({ url: user === ANN ? NEW_ADDRESS : "https://ben.example/intro.mp4" }))],
	});
	const [ann, ben] = [rowsOf(ANN), rowsOf(BEN)] as Array<Record<string, Row[]>>;
	const db = fakeTables(Object.fromEntries(Object.keys(ann).map((table) => [table, [...ann[table], ...ben[table]]])));
	const changed = await rename(db);
	const t = db.tables;
	const of = (table: string, id: string) => t[table].find((row) => row.id === id) as Row;

	assert.deepEqual([of("clip_links", `link-${ANN}`).a_file_id, of("clip_links", `link-${ANN}`).b_file_id], [TO, FROM], "the end in My Files, not a HighLevel file of that name");
	assert.equal(of("media_files", `shared-${ANN}`).file_id, TO);
	assert.equal(of("transcript_user_edits", `edit-${ANN}`).source_id, TO);
	assert.deepEqual([of("library_items", `item-${ANN}`).source_id, of("library_items", `item-${ANN}`).title], [TO, FROM]);
	assert.deepEqual(of("library_items", `picked-${ANN}`).source_meta, { provider: MY, providerFileId: TO, name: FROM }, "its name stays");
	assert.deepEqual(
		t.source_person_links.filter((row) => row.user_id === ANN).map((row) => row.key),
		[`voice:${MY}:${TO}:0`, `card:${MY}:${TO}:0-1500`, `voice:${MY}:other/${FROM}:0`, `person:${FROM}`],
	);
	assert.deepEqual(of("source_user_groups", `group-${ANN}`).file_ids, ["b.mp4", TO]);
	assert.equal(of("avatar_clips", `clip-${ANN}`).file_id, TO);
	assert.equal(of("product_lab_stack_items", `stack-${ANN}`).library_file_id, TO);
	assert.deepEqual(fileOf(of("pipeline_configs", `pipeline-${ANN}`)), [[`__shared_storage__::${TO}`, TO]]);
	assert.equal(changed, 11);

	for (const [table, rows] of Object.entries(ben)) assert.deepEqual(t[table].slice(-rows.length), rows, `${table}: Ben's as they were`);
});

test("a file's transcript, index and cards follow it when nobody else made any of them", async () => {
	const records = (by: string | null, extra: Row = {}): Record<string, Row[]> => ({
		external_media_transcripts: [{ provider: MY, provider_file_id: FROM, created_by: by, transcript_text: "hello", ...extra }],
		source_vision_index: [{ provider: MY, provider_file_id: FROM, user_id: ANN }],
		source_speakers: [{ provider: MY, provider_file_id: FROM, voice: 0 }, { provider: MY, provider_file_id: FROM, voice: 1 }],
		source_cards: [{ id: "card", provider: MY, provider_file_id: FROM }],
		source_card_signposts: [
			{ card_id: "card", kind: "person", key: `voice:${MY}:${FROM}:1`, provider: MY, provider_file_id: FROM },
			{ card_id: "card", kind: "topic", key: FROM, provider: MY, provider_file_id: FROM },
		],
		source_character_matches: [{ id: "match", from_provider: MY, from_file_id: FROM, to_provider: "HighLevel", to_file_id: FROM }],
		clip_links: [{ id: "link", owner_id: "", a_provider: "HighLevel", a_file_id: "x", b_provider: MY, b_file_id: FROM }],
	});
	for (const by of [ANN, null]) {
		const db = fakeTables(records(by));
		await rename(db);
		const t = db.tables;
		for (const table of ["external_media_transcripts", "source_vision_index", "source_speakers", "source_cards", "source_card_signposts"]) {
			assert.ok(t[table].every((row) => row.provider_file_id === TO), table);
		}
		assert.deepEqual(t.source_card_signposts.map((row) => row.key), [`voice:${MY}:${TO}:1`, FROM]);
		assert.deepEqual([t.source_character_matches[0].from_file_id, t.source_character_matches[0].to_file_id], [TO, FROM]);
		assert.equal(t.clip_links[0].b_file_id, TO);
	}
	// Somebody else transcribed a file of that path: all of it stays with them.
	const db = fakeTables(records(BEN));
	await rename(db);
	for (const [table, rows] of Object.entries(records(BEN))) assert.deepEqual(db.tables[table], rows, table);
});

test("on a shared pipeline the file is renamed where it is the mover's", async () => {
	const shares = ["with-ann", "bens-own", "by-address"].map((pipeline_id) => ({ pipeline_id, user_id: ANN }));
	const db = fakeTables({
		pipeline_shares: shares,
		pipeline_configs: [
			pipeline("with-ann", BEN, chosen({ addedBy: ANN, url: "" })),
			pipeline("bens-own", BEN, chosen({ url: "https://ben.example/intro.mp4" })),
			pipeline("by-address", BEN, chosen()),
			// Ben put his own file of that path on Ann's pipeline.
			pipeline("anns", ANN, chosen({ addedBy: BEN, url: "https://ben.example/intro.mp4" })),
			pipeline("not-shared", BEN, chosen()),
		],
	});
	await rename(db);
	assert.deepEqual(
		db.tables.pipeline_configs.map((row) => [row.id, fileOf(row)[0][1]]),
		[["with-ann", TO], ["bens-own", FROM], ["by-address", TO], ["anns", FROM], ["not-shared", FROM]],
	);
});

test("only a file's id changes in a pipeline's settings, not a name or another provider's file", () => {
	const settings = {
		name: FROM,
		selectedFiles: { ...chosen(), other: { fileId: FROM, provider: "HighLevel", name: "b" } },
		bulkGenerate: {
			rows: [{ title: FROM, clips: [{ providerFileId: FROM, provider: MY, url: `https://cdn.example/${FROM}` }, { providerFileId: FROM, provider: "HighLevel" }] }],
			order: [`__shared_storage__::${FROM}`, FROM],
			fileIds: [FROM, "b.mp4"],
		},
	};
	assert.deepEqual(settingsRenamed(settings, FROM, TO), {
		name: FROM,
		selectedFiles: {
			[`__shared_storage__::${TO}`]: { fileId: TO, provider: MY, sourceId: "__shared_storage__", name: FROM, url: NEW_ADDRESS },
			other: { fileId: FROM, provider: "HighLevel", name: "b" },
		},
		bulkGenerate: {
			rows: [{ title: FROM, clips: [{ providerFileId: TO, provider: MY, url: `https://cdn.example/${FROM}` }, { providerFileId: FROM, provider: "HighLevel" }] }],
			order: [`__shared_storage__::${TO}`, FROM],
			fileIds: [TO, "b.mp4"],
		},
	});
	const untouched = { selectedFiles: { a: { fileId: "a.mp4", provider: MY } } };
	assert.equal(settingsRenamed(untouched, FROM, TO), untouched);
});

test("settings somebody saves meanwhile are read again, not overwritten", async () => {
	const db = fakeTables({ pipeline_configs: [pipeline("p", ANN, chosen())] });
	const from = db.client.from;
	let raced = false;
	db.client.from = (table: string) => {
		const query = from(table);
		const update = query.update.bind(query);
		query.update = (values: Row) => {
			if (table === "pipeline_configs" && !raced) {
				raced = true;
				const row = db.tables.pipeline_configs[0];
				row.updated_at = "2026-12-26T00:00:09Z";
				(row.generation_settings as Row).language = "fr";
			}
			return update(values);
		};
		return query;
	};
	await rename(db);
	const [row] = db.tables.pipeline_configs;
	assert.equal((row.generation_settings as Row).language, "fr");
	assert.deepEqual(fileOf(row), [[`__shared_storage__::${TO}`, TO]]);
	assert.equal(row.updated_at, "2026-12-26T00:00:09Z", "a tab that has it open is not told to reload it");
});

test("a path something is already kept under is refused before anything moves", async () => {
	for (const seed of [
		{ external_media_transcripts: [{ provider: MY, provider_file_id: TO, created_by: BEN }] },
		{ source_vision_index: [{ provider: MY, provider_file_id: TO, user_id: ANN }] },
		{ media_files: [{ id: "shared", provider: MY, file_id: TO, owner_id: BEN }] },
	] as Array<Record<string, Row[]>>) {
		await assert.rejects(assertPathUnused(fakeTables(seed).client, TO), (err: { status?: number }) => err.status === 409);
	}
	await assertPathUnused(fakeTables({ external_media_transcripts: [{ provider: "HighLevel", provider_file_id: TO }, { provider: MY, provider_file_id: FROM }] }).client, TO);
	const broken = { from: () => ({ select: () => ({ eq: () => ({ eq: () => Object.assign(Promise.resolve({ data: null, error: { message: "timeout" } }), { limit: async () => ({ data: [], error: null }) }) }) }) }) };
	await assert.rejects(assertPathUnused(broken as never, TO), /timeout/, "not told to be free when it could not be read");
});

test("a move in a person's own bucket gives everybody's rows the address alone; in the install's, the key names the person", async () => {
	process.env.PUBLIC_SUPABASE_URL = "http://db.invalid";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "not-a-key";
	const real = globalThis.fetch;
	const pairs: string[][] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
		assert.equal(url.hostname, "db.invalid");
		const answer = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
		if (url.pathname.endsWith("/rpc/storage_ref_columns")) return answer([{ table_name: "external_media_transcripts", column_name: "provider_file_id" }]);
		if (url.pathname.endsWith("/rpc/replace_storage_ref_column")) {
			const body = JSON.parse(String(init?.body)) as { p_old: string[]; p_new: string[] };
			body.p_old.forEach((old, i) => pairs.push([old, body.p_new[i]]));
			return answer(0);
		}
		return answer(url.pathname.includes("/rpc/") ? 0 : []);
	}) as typeof fetch;
	try {
		const { s3MyFiles } = await import("../integrations/s3/account-my-files");
		const browser = (root: string) => {
			const bucket = new Set([`${root}${FROM}`]);
			const writer = {
				provider: "s3",
				stat: async (_c: unknown, ref: { key: string }) => (bucket.has(ref.key) ? { size: 1 } : null),
				copy: async (_c: unknown, _from: unknown, to: { key: string }) => (bucket.add(to.key), {}),
				remove: async (_c: unknown, ref: { key: string }) => void bucket.delete(ref.key),
			};
			return s3MyFiles({
				config: () => ({ bucket: "bucket", region: null }),
				rootOf: () => root,
				store: "own",
				url: (ref) => `https://site.example/file?key=${encodeURIComponent(String(ref.key))}`,
				service: { ref: {}, creds: () => ({}), list: async () => [], writer: writer as never },
			});
		};
		const address = (key: string) => `https://site.example/file?key=${encodeURIComponent(key)}`;
		const own = await browser("").move(ANN, { id: FROM, name: FROM, toFolderId: "clips" });
		assert.deepEqual(own.renamed, { [FROM]: TO, [address(FROM)]: address(TO) }, "the browser is told both");
		assert.deepEqual(pairs.splice(0), [[address(FROM), address(TO)]]);

		const root = `accounts/${ANN}/my-files/`;
		await browser(root).move(ANN, { id: `${root}${FROM}`, name: FROM, toFolderId: "clips" });
		assert.deepEqual(pairs.splice(0), [
			[`${root}${FROM}`, `${root}${TO}`],
			[address(`${root}${FROM}`), address(`${root}${TO}`)],
		]);
	} finally {
		globalThis.fetch = real;
	}
});
