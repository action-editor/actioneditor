/**
 * Provenance and the forced training exclusion for third-party output
 * (lib/media/provenance.ts; the media_provenance table and its trigger in supabase/schema.sql).
 *
 * The library runs against an in-memory stand-in for the two tables it reads. The trigger runs
 * for real in PGlite, on the table built from the schema's own statements, when PGLITE_ENTRY is
 * the path of @electric-sql/pglite's dist/index.js (not a dependency of this repo); without it
 * the schema's text is still pinned.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getIntegration, INTEGRATIONS } from "../integrations/index";
import { ensureCloneVoiceFromSamples } from "../lib/avatar/voice";
import { isTrainingInputTool, refuseExcludedToolInputs, TRAINING_INPUT_ARGS, trainingInputRefs } from "../lib/mcp/training-inputs";
import { McpToolError } from "../lib/mcp/types";
import {
	assertTrainable,
	mediaRefsIn,
	NotTrainableError,
	provenanceFor,
	provenanceLabel,
	recordProvenance,
	stampDerived,
} from "../lib/media/provenance";
import {
	SCHEMA_ACCESS_RULES,
	schemaColumn,
	schemaColumns,
	schemaFor,
	schemaFunction,
	schemaHasRls,
	schemaPrivileges,
	schemaTableStatements,
	SUPABASE_STUBS,
} from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const USER = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const JOB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CLIP = "https://cdn.test/heygen-clip.mp4";
const UPLOAD = "https://cdn.test/my-upload.wav";
const HASH = "a".repeat(64);

type Row = Record<string, unknown>;
type Failure = { code?: string; message: string };

/**
 * The two tables as supabase-js reads them here: select + eq + in, insert + select + single,
 * update + eq. `fail` names a table whose every request answers with that error.
 */
function fakeDb(opts: { fail?: Record<string, Failure> } = {}) {
	const tables: Record<string, Row[]> = { media_provenance: [], library_items: [], tts_cloned_voices: [] };
	let ids = 0;
	const nextId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`;
	const requests: { table: string; op: string }[] = [];
	const client = {
		from(table: string) {
			const filters: ((r: Row) => boolean)[] = [];
			let op: "select" | "insert" | "update" = "select";
			let payload: Row | null = null;
			let single = false;
			const run = () => {
				requests.push({ table, op });
				const failure = opts.fail?.[table];
				if (failure) return { data: null, error: failure };
				tables[table] ??= [];
				const rows = tables[table];
				if (op === "insert") {
					const row = { id: nextId(), created_at: new Date().toISOString(), ...payload };
					rows.push(row);
					return { data: single ? row : [row], error: null };
				}
				const hit = rows.filter((r) => filters.every((f) => f(r)));
				if (op === "update") {
					for (const r of hit) Object.assign(r, payload);
					return { data: hit, error: null };
				}
				return { data: single ? (hit[0] ?? null) : hit, error: null };
			};
			const q = {
				select: () => q,
				insert: (row: Row) => {
					op = "insert";
					payload = row;
					return q;
				},
				update: (patch: Row) => {
					op = "update";
					payload = patch;
					return q;
				},
				eq: (col: string, v: unknown) => {
					filters.push((r) => r[col] === v);
					return q;
				},
				in: (col: string, vs: unknown[]) => {
					filters.push((r) => vs.includes(r[col]));
					return q;
				},
				single: () => {
					single = true;
					return Promise.resolve(run());
				},
				maybeSingle: () => {
					single = true;
					return Promise.resolve(run());
				},
				// biome-ignore lint/suspicious/noThenProperty: a query is awaited, as supabase-js's is.
				then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, no),
			};
			return q;
		},
	};
	return { client: client as unknown as SupabaseClient, tables, requests };
}

const MISSING_TABLE = { code: "PGRST205", message: "Could not find the table 'public.media_provenance' in the schema cache" };
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
	const { error } = console;
	console.error = () => {};
	try {
		return await fn();
	} finally {
		console.error = error;
	}
};

async function refused(fn: () => Promise<unknown>): Promise<NotTrainableError> {
	try {
		await fn();
	} catch (e) {
		assert.ok(e instanceof NotTrainableError, `NotTrainableError, not ${e instanceof Error ? e.message : e}`);
		return e;
	}
	assert.fail("the excluded file was let through");
}

// --- the stamp -----------------------------------------------------------------------------

test("every third-party provider's manifest excludes its output, and the stamp reads it from there", async () => {
	const providers = INTEGRATIONS.filter((m) => m.provider);
	assert.ok(providers.some((m) => m.id === "heygen") && providers.some((m) => m.id === "higgsfield"));
	for (const m of providers) {
		const db = fakeDb();
		const row = await recordProvenance(db.client, { userId: USER, storageRef: `https://cdn.test/${m.id}.mp4`, provider: m.id, contentSha256: HASH, jobId: JOB, model: "v1" });
		assert.equal(row?.trainingExcluded, m.provider?.outputPolicy.trainingExcluded, m.id);
		assert.equal(row?.trainingExcluded, true, `${m.id}: excluded by default`);
		const saved = db.tables.media_provenance[0];
		assert.equal(saved.excluded_reason, m.provider?.outputPolicy.reason);
		assert.equal(saved.provider, m.id);
		assert.equal(saved.content_sha256, HASH);
		assert.equal(saved.job_id, JOB);
		assert.equal(saved.user_id, USER);
		assert.equal(saved.derived_from, null);
	}
});

test("a provider that is not in the registry is excluded", async () => {
	const db = fakeDb();
	assert.equal(getIntegration("some-new-vendor"), undefined);
	const row = await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "some-new-vendor" });
	assert.equal(row?.trainingExcluded, true);
	assert.equal(db.tables.media_provenance[0].training_excluded, true);
});

test("nothing a caller passes can lift the exclusion", async () => {
	const db = fakeDb();
	// A stamp has no field for it; one smuggled in is not read.
	const smuggled = { userId: USER, storageRef: CLIP, provider: "heygen", trainingExcluded: false, training_excluded: false, excluded: false };
	const row = await recordProvenance(db.client, smuggled);
	assert.equal(row?.trainingExcluded, true);
	assert.equal(db.tables.media_provenance[0].training_excluded, true);
	// The same file stamped again keeps its one row.
	const again = await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	assert.equal(again?.id, row?.id);
	assert.equal(db.tables.media_provenance.length, 1);
	assert.ok(!db.requests.some((r) => r.table === "media_provenance" && r.op === "update"), "an excluded row is never rewritten");
});

test("a job id or a hash that is not one is left out, not sent to the database", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen", jobId: "not-a-uuid", contentSha256: "xyz" });
	assert.equal(db.tables.media_provenance[0].job_id, null);
	assert.equal(db.tables.media_provenance[0].content_sha256, null);
});

test("a database without the table: no row is written, and nothing of ours is refused", async () => {
	const db = fakeDb({ fail: { media_provenance: MISSING_TABLE } });
	assert.equal(await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" }), null);
	await assertTrainable(db.client, USER, [UPLOAD, CLIP]);
	assert.deepEqual(await provenanceFor(db.client, USER, [UPLOAD]), {});
	assert.equal(await stampDerived(db.client, { userId: USER, tool: "editor_upscale_video", args: { url: CLIP }, outputRefs: ["https://cdn.test/up.mp4"] }), 0);
});

test("a write that fails gives null, so the importer does not file the file", async () => {
	const db = fakeDb({ fail: { media_provenance: { code: "57014", message: "canceling statement due to statement timeout" } } });
	assert.equal(await quiet(() => recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" })), null);
});

// --- the guard -----------------------------------------------------------------------------

test("a provider's file is refused; a person's own upload passes", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	db.tables.library_items.push({ user_id: USER, url: UPLOAD, source_meta: { storage: "ghl" } });
	await assertTrainable(db.client, USER, [UPLOAD]);
	await assertTrainable(db.client, USER, []);
	const err = await refused(() => assertTrainable(db.client, USER, [UPLOAD, CLIP]));
	assert.equal(err.message, "This file was made with HeyGen and cannot be used to train or clone a model.");
	assert.equal(err.status, 422);
	assert.deepEqual(
		err.files.map((f) => [f.storageRef, f.provider]),
		[[CLIP, "heygen"]],
	);
	assert.equal(err.files[0].reason, getIntegration("heygen")?.provider?.outputPolicy.reason);
});

test("the file is the same file under a signed or cache-busted link, and for another account", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "higgsfield" });
	await refused(() => assertTrainable(db.client, USER, [`${CLIP}?token=abc#t=3`]));
	// A file shared with someone else is still that provider's output.
	await refused(() => assertTrainable(db.client, OTHER, [CLIP]));
});

test("a re-upload of the same bytes is excluded where the caller knows the hash", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen", contentSha256: HASH });
	const reupload = "https://cdn.test/renamed-copy.mp4";
	const err = await refused(() => assertTrainable(db.client, USER, [reupload], { contentSha256: [HASH.toUpperCase()] }));
	assert.equal(err.files[0].provider, "heygen");
	// Other bytes pass.
	await assertTrainable(db.client, USER, [reupload], { contentSha256: ["b".repeat(64)] });
});

test("a missing row fails closed for a file the library says a provider made", async () => {
	const db = fakeDb();
	const orphan = "https://cdn.test/imported-with-no-row.mp4";
	db.tables.library_items.push({ user_id: USER, url: orphan, source_meta: { generated: true, provider: "higgsfield", providerJobId: JOB } });
	const err = await refused(() => assertTrainable(db.client, USER, [orphan]));
	assert.match(err.message, /made with Higgsfield/);
	assert.match(err.files[0].reason, /No record/);
	// Our own engines' rows carry no provider of ours: they pass.
	const own = "https://cdn.test/comfy-out.mp4";
	db.tables.library_items.push({ user_id: USER, url: own, source_meta: { generated: true, storage: "ghl", provider: "comfy" } });
	await assertTrainable(db.client, USER, [own]);
});

test("a lookup error is excluded for a provider's file and leaves an upload alone", async () => {
	const db = fakeDb({ fail: { media_provenance: { code: "57014", message: "statement timeout" } } });
	const orphan = "https://cdn.test/imported.mp4";
	db.tables.library_items.push({ user_id: USER, url: orphan, source_meta: { provider: "heygen", providerItem: "heygen:videos:v1" } });
	db.tables.library_items.push({ user_id: USER, url: UPLOAD, source_meta: {} });
	await quiet(async () => {
		await refused(() => assertTrainable(db.client, USER, [orphan]));
		await assertTrainable(db.client, USER, [UPLOAD]);
	});
});

test("when neither the record nor the library can be read, the check refuses", async () => {
	const down = { code: "08006", message: "connection failure" };
	const db = fakeDb({ fail: { media_provenance: down, library_items: down } });
	await quiet(() => assert.rejects(assertTrainable(db.client, USER, [UPLOAD]), /Could not check where these files came from/));
});

// --- derivation ----------------------------------------------------------------------------

test("a derivative of an excluded file is excluded and names what it was made from", async () => {
	const db = fakeDb();
	const parent = await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	assert.ok(parent);
	const child = await recordProvenance(db.client, { userId: USER, storageRef: "https://cdn.test/frame.jpg", provider: "heygen", model: "frame", derivedFrom: [parent.id] });
	assert.equal(child?.trainingExcluded, true);
	const saved = db.tables.media_provenance[1];
	assert.equal(saved.derived_from, parent.id);
	assert.match(String(saved.excluded_reason), /^Made from a file made with HeyGen\./);
	await refused(() => assertTrainable(db.client, USER, ["https://cdn.test/frame.jpg"]));
});

test("a parent that cannot be read keeps the stricter answer", async () => {
	const db = fakeDb();
	// A row that is not excluded can only come from a provider whose manifest allows training; none does today.
	db.tables.media_provenance.push({ id: "00000000-0000-4000-8000-0000000000aa", user_id: USER, storage_ref: CLIP, provider: "heygen", training_excluded: false, content_sha256: null, excluded_reason: null });
	const row = await recordProvenance(db.client, { userId: USER, storageRef: "https://cdn.test/x.mp4", provider: "heygen", derivedFrom: ["00000000-0000-4000-8000-0000000000aa"] });
	assert.equal(row?.trainingExcluded, true, "the provider's own policy still excludes it");
	assert.equal(db.tables.media_provenance[1].derived_from, "00000000-0000-4000-8000-0000000000aa");
});

test("a Comfy upscale of an excluded clip is excluded", async () => {
	const db = fakeDb();
	const parent = await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "higgsfield" });
	const out = "https://cdn.test/upscaled.mp4";
	const stamped = await stampDerived(db.client, {
		userId: USER,
		tool: "editor_upscale_video",
		// The input rides nested and signed, as a job's arguments do.
		args: { clips: [{ src: `${CLIP}?sig=1` }], scale: 2, __instanceId: "clore-1" },
		outputRefs: [out, undefined, out],
		jobId: JOB,
	});
	assert.equal(stamped, 1);
	const saved = db.tables.media_provenance.find((r) => r.storage_ref === out);
	assert.ok(saved);
	assert.equal(saved.training_excluded, true);
	assert.equal(saved.derived_from, parent?.id);
	assert.equal(saved.provider, "higgsfield", "the provider of the file it was made from");
	assert.equal(saved.model, "editor_upscale_video");
	assert.equal(saved.job_id, JOB);
	const err = await refused(() => assertTrainable(db.client, USER, [out]));
	assert.match(err.message, /made with Higgsfield/);
	// And what is made from the upscale in turn.
	const second = "https://cdn.test/edit-of-upscale.mp4";
	assert.equal(await stampDerived(db.client, { userId: USER, tool: "editor_animate_image", args: { image: out }, outputRefs: [second] }), 1);
	await refused(() => assertTrainable(db.client, USER, [second]));
});

test("a Comfy or tab output from a person's own inputs passes and has no provenance row", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	const out = "https://cdn.test/generated.jpg";
	assert.equal(await stampDerived(db.client, { userId: USER, tool: "editor_generate_image", args: { prompt: "a red door" }, outputRefs: [out] }), 0);
	assert.equal(await stampDerived(db.client, { userId: USER, tool: "editor_upscale_video", args: { url: UPLOAD }, outputRefs: [out] }), 0);
	assert.equal(db.tables.media_provenance.length, 1, "only the provider's own file has a row");
	await assertTrainable(db.client, USER, [out]);
	// A job with no address in its arguments asks the database nothing.
	const before = db.requests.length;
	await stampDerived(db.client, { userId: USER, tool: "editor_generate_image", args: { prompt: "x" }, outputRefs: [out] });
	assert.equal(db.requests.length, before);
});

test("the addresses in a job's arguments", () => {
	assert.deepEqual(mediaRefsIn({ a: "https://x.test/1.mp4", b: [{ c: " http://x.test/2.png " }], d: "not a url", e: 3, f: null, g: "ftp://x.test/3" }), [
		"https://x.test/1.mp4",
		"http://x.test/2.png",
	]);
	assert.deepEqual(mediaRefsIn("plain"), []);
});

// --- the entry points ----------------------------------------------------------------------

test("each guarded tool refuses an excluded input with the sentence, before any job exists", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	const calls: [string, Record<string, unknown>][] = [
		["ai_create_cloned_voice", { name: "Me", sampleUrls: [UPLOAD, CLIP] }],
		["editor_generate_mesh", { image: CLIP, avatarId: "a1" }],
		["editor_generate_product_mesh", { image: CLIP, objectId: "o1" }],
		// The same job held for the person's tab and their Hugging Face (lib/object/mesh-route.ts).
		["studio_product_mesh", { image: CLIP, objectId: "o1" }],
	];
	assert.deepEqual(Object.keys(TRAINING_INPUT_ARGS).sort(), calls.map(([tool]) => tool).sort(), "every listed tool is tried here");
	for (const [tool, args] of calls) {
		await assert.rejects(
			refuseExcludedToolInputs(db.client, USER, tool, args),
			(e: unknown) => e instanceof McpToolError && e.status === 422 && e.message === "This file was made with HeyGen and cannot be used to train or clone a model.",
			tool,
		);
		// The same call with the person's own file goes through.
		const own = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === CLIP ? UPLOAD : Array.isArray(v) ? [UPLOAD] : v]));
		await refuseExcludedToolInputs(db.client, USER, tool, own);
	}
});

test("a tool that builds nothing is not looked up, whatever it carries", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	const before = db.requests.length;
	// Using a provider's clip in an edit, a search or a transcript is not training.
	for (const tool of ["editor_add_media", "source_transcribe", "source_index_vision", "media_search", "editor_upscale_video"]) {
		assert.equal(isTrainingInputTool(tool), false);
		assert.deepEqual(trainingInputRefs(tool, { url: CLIP, sampleUrls: [CLIP] }), []);
		await refuseExcludedToolInputs(db.client, USER, tool, { url: CLIP, sampleUrls: [CLIP] });
	}
	assert.equal(db.requests.length, before);
	assert.equal(isTrainingInputTool("toString"), false);
});

test("a check that cannot be made refuses the tool as unavailable, not as a server fault", async () => {
	const down = { code: "08006", message: "connection failure" };
	const db = fakeDb({ fail: { media_provenance: down, library_items: down } });
	await quiet(() =>
		assert.rejects(
			refuseExcludedToolInputs(db.client, USER, "ai_create_cloned_voice", { sampleUrls: [UPLOAD] }),
			(e: unknown) => e instanceof McpToolError && e.status === 503,
		),
	);
});

test("an avatar's voice is not cloned from an excluded sample", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	await refused(() => ensureCloneVoiceFromSamples(db.client, USER, { name: "Ava", sampleUrls: [CLIP] }));
	assert.equal(db.tables.tts_cloned_voices.length, 0, "no clone row was written");
	const voiceId = await ensureCloneVoiceFromSamples(db.client, USER, { name: "Ava", sampleUrls: [UPLOAD] });
	assert.match(String(voiceId), /^clone:/);
	assert.equal(db.tables.tts_cloned_voices.length, 1);
	// A voice that was picked is not a build.
	assert.equal(await ensureCloneVoiceFromSamples(db.client, USER, { name: "Ava", sampleUrls: [CLIP], voiceId: "af_heart" }), "af_heart");
});

test("the routes and the dispatch call the guard before they write", () => {
	const before = (file: string, guard: string, write: string) => {
		const src = read(file);
		const g = src.indexOf(guard);
		const w = src.indexOf(write, g);
		assert.ok(g !== -1, `${file}: calls ${guard}`);
		assert.ok(w !== -1, `${file}: ${guard} comes before ${write}`);
	};
	const post = read("app/api/cloned-voices/route.ts");
	before("app/api/cloned-voices/route.ts", "await assertTrainable(supabase, userId, [referenceAudioUrl, ...sampleUrls])", ".insert({");
	assert.equal(post.split(".insert(").length, 2, "one insert, after the guard");
	before("app/api/cloned-voices/[voiceId]/route.ts", "await assertTrainable(supabase, userId, replaced)", ".update(patch)");
	assert.equal(read("app/api/cloned-voices/[voiceId]/route.ts").split(".update(").length, 2, "one update, after the guard");
	before("lib/avatar/voice.ts", "await assertTrainable(supabase, userId, samples)", ".insert({");
	before("lib/mcp/relay.ts", "await refuseExcludedToolInputs(supabase, opts.userId, opts.tool, opts.args)", "enqueueForWorker(");
	before("lib/object/generate-mesh.ts", 'refuseExcludedToolInputs(getServiceSupabase(), opts.userId, "editor_generate_product_mesh", { image })', "ensureMeshDestinationObject({");
	before("lib/object/generate-mesh.ts", 'refuseExcludedToolInputs(getServiceSupabase(), opts.userId, "editor_generate_mesh", { image })', "ensureMeshDestinationAvatar({");
	// Every clone row is written by a file that calls the guard.
	for (const file of ["app/api/cloned-voices/route.ts", "lib/avatar/voice.ts"]) assert.match(read(file), /assertTrainable\(/);
	// The one place generated media is filed stamps what was made from a provider's file.
	before("lib/mcp/persist-generated.ts", "await stampDerived(opts.supabase, {", "const enriched = enrichToolResult(opts.tool, raw, opts.args);");
});

// --- the label -----------------------------------------------------------------------------

test("the label: which files are excluded, by whom, and the sentence shown", async () => {
	const db = fakeDb();
	await recordProvenance(db.client, { userId: USER, storageRef: CLIP, provider: "heygen" });
	const found = await provenanceFor(db.client, USER, [CLIP, UPLOAD]);
	assert.deepEqual(Object.keys(found), [CLIP], "an upload has nothing to say");
	assert.deepEqual(found[CLIP], { provider: "heygen", trainingExcluded: true, reason: getIntegration("heygen")?.provider?.outputPolicy.reason });
	assert.equal(provenanceLabel("heygen"), "Made with HeyGen: cannot be used to train models");
	assert.equal(provenanceLabel("higgsfield"), "Made with Higgsfield: cannot be used to train models");
	const route = read("app/api/media/provenance/route.ts");
	assert.match(route, /readSessionCookie/);
	assert.match(route, /no-store/);
	assert.ok(!/\.(insert|update|delete|upsert)\(/.test(route), "the label route only reads");
});

test("a label that cannot be read is no label, not an error", async () => {
	const down = { code: "08006", message: "connection failure" };
	const db = fakeDb({ fail: { media_provenance: down, library_items: down } });
	assert.deepEqual(await quiet(() => provenanceFor(db.client, USER, [CLIP])), {});
});

// --- the schema ----------------------------------------------------------------------------

test("the schema: one table, closed to clients, with a trigger that keeps the exclusion", () => {
	assert.deepEqual(schemaColumns("media_provenance"), [
		"id",
		"user_id",
		"storage_ref",
		"content_sha256",
		"provider",
		"model",
		"job_id",
		"training_excluded",
		"excluded_reason",
		"derived_from",
		"created_at",
	]);
	for (const [column, definition] of [
		["id", '"uuid" DEFAULT "gen_random_uuid"() NOT NULL'],
		["user_id", '"uuid" NOT NULL'],
		["storage_ref", '"text" NOT NULL'],
		["content_sha256", '"text"'],
		["provider", '"text" NOT NULL'],
		["model", '"text"'],
		["job_id", '"uuid"'],
		["training_excluded", "boolean DEFAULT true NOT NULL"],
		["excluded_reason", '"text"'],
		["derived_from", '"uuid"'],
		["created_at", 'timestamp with time zone DEFAULT "now"() NOT NULL'],
	]) {
		assert.equal(schemaColumn("media_provenance", column), `"${column}" ${definition}`, column);
	}
	const statements = schemaTableStatements("media_provenance");
	assert.ok(statements.includes('ADD CONSTRAINT "media_provenance_pkey" PRIMARY KEY ("id");'));
	assert.ok(
		statements.includes('ADD CONSTRAINT "media_provenance_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE;'),
	);
	assert.ok(
		statements.includes(
			'ADD CONSTRAINT "media_provenance_derived_from_fkey" FOREIGN KEY ("derived_from") REFERENCES "public"."media_provenance"("id") ON DELETE SET NULL;',
		),
	);
	assert.match(statements, /CREATE INDEX "\w+" ON "public"\."media_provenance" USING "btree" \("storage_ref"\);/);
	assert.match(statements, /CREATE INDEX "\w+" ON "public"\."media_provenance" USING "btree" \("content_sha256"\)/);
	assert.equal(schemaHasRls("media_provenance"), true);
	assert.ok(!/CREATE POLICY/.test(statements), "no policy: the server alone reads and writes");
	assert.equal(schemaPrivileges("media_provenance"), 'GRANT ALL ON TABLE "public"."media_provenance" TO "service_role";', "the service role alone is granted the table");
	assert.ok(
		statements.includes(
			'CREATE OR REPLACE TRIGGER "media_provenance_keep_exclusion" BEFORE UPDATE ON "public"."media_provenance" FOR EACH ROW EXECUTE FUNCTION "public"."media_provenance_keep_exclusion"();',
		),
	);
	assert.match(
		schemaFunction("media_provenance_keep_exclusion").replace(/\s+/g, " "),
		/if old\.training_excluded and new\.training_excluded is distinct from true then raise exception/,
	);
});

type Pg = { exec(sql: string): Promise<unknown>; query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
const PGLITE = process.env.PGLITE_ENTRY ?? "";

test(
	"in Postgres: the trigger refuses lifting the flag, for the service role too",
	{ skip: existsSync(PGLITE) ? false : "PGLITE_ENTRY is not the path of @electric-sql/pglite's dist/index.js" },
	async () => {
		const { PGlite } = (await import(pathToFileURL(PGLITE).href)) as { PGlite: new () => Pg };
		const pg = new PGlite();
		const q = async (sql: string, params?: unknown[]) => (await pg.query(sql, params)).rows;
		const codeOf = async (sql: string, params?: unknown[]) => {
			try {
				await pg.query(sql, params);
				return null;
			} catch (e) {
				return (e as { code?: string }).code ?? "?";
			}
		};
		// Supabase's roles and its default grants to them, then the table as the schema makes it
		// (without its key to public.users, a table this test does not build) and the schema's closing access rules.
		await pg.exec(SUPABASE_STUBS);
		await pg.exec(`
		  grant usage on schema public to anon, authenticated, service_role;
		  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
		  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
		`);
		await pg.exec(schemaFor({ tables: ["media_provenance"] }));
		await pg.exec(SCHEMA_ACCESS_RULES);

		const [made] = await q("insert into public.media_provenance (user_id, storage_ref, provider) values ($1, $2, 'heygen') returning id, training_excluded", [USER, CLIP]);
		assert.equal(made.training_excluded, true, "a row written without a value is excluded");

		// Lifting it is refused, whoever asks.
		assert.equal(await codeOf("update public.media_provenance set training_excluded = false where id = $1", [made.id]), "23514");
		await pg.exec("set role service_role");
		assert.equal(await codeOf("update public.media_provenance set training_excluded = false where id = $1", [made.id]), "23514");
		assert.equal(await codeOf("update public.media_provenance set training_excluded = not training_excluded"), "23514");
		// Other columns can change, and the flag stays.
		assert.equal(await codeOf("update public.media_provenance set storage_ref = $2, excluded_reason = 'moved' where id = $1", [made.id, `${CLIP}?moved`]), null);
		await pg.exec("reset role");
		assert.equal((await q("select training_excluded from public.media_provenance where id = $1", [made.id]))[0].training_excluded, true);

		// A row that may be trained on can become excluded, and then not go back.
		const [open] = await q("insert into public.media_provenance (user_id, storage_ref, provider, training_excluded, derived_from) values ($1, 'https://cdn.test/open.mp4', 'x', false, $2) returning id", [USER, made.id]);
		assert.equal(await codeOf("update public.media_provenance set training_excluded = true where id = $1", [open.id]), null);
		assert.equal(await codeOf("update public.media_provenance set training_excluded = false where id = $1", [open.id]), "23514");

		// Closed to clients: row level security with no policy, and no grant.
		const [rel] = await q("select relrowsecurity from pg_class where oid = 'public.media_provenance'::regclass");
		assert.equal(rel.relrowsecurity, true);
		assert.equal((await q("select count(*)::int as n from pg_policies where tablename = 'media_provenance'"))[0].n, 0);
		for (const role of ["anon", "authenticated"]) {
			await pg.exec(`set role ${role}`);
			assert.equal(await codeOf("select 1 from public.media_provenance"), "42501", role);
			assert.equal(await codeOf("update public.media_provenance set training_excluded = false"), "42501", role);
			await pg.exec("reset role");
		}
		// Both lookups have their index.
		const indexes = (await q("select indexdef from pg_indexes where tablename = 'media_provenance'")).map((r) => String(r.indexdef));
		assert.ok(indexes.some((d) => /\(storage_ref\)/.test(d)));
		assert.ok(indexes.some((d) => /\(content_sha256\)/.test(d)));
	},
);
