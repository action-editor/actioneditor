/**
 * Per-file permissions and user-to-user file sharing.
 *
 * Two properties carry this feature, and they pull in opposite directions.
 *
 * The first is that access only ever widens. Reachability was previously decided
 * independently by five read paths, each inferring it from where a file happened
 * to live; lib/media/access consolidates them, and a consolidation that quietly
 * subtracts a case takes working access away from people. So most of these tests
 * are one reachability branch each, asserting the branch still grants.
 *
 * The second is the escalation guard. Files are catalogued lazily, at the moment
 * of sharing, and whoever catalogs one is recorded as its owner. Without a check
 * that the sharer could already reach the file, anyone could name an arbitrary
 * provider file id, become its owner, and grant themselves access to a stranger's
 * video. That check is the security boundary of the whole feature.
 *
 * These are permissions over *discoverability*: whose library a file appears in
 * and who can select it. HighLevel's CDN URLs are public by design and stay that
 * way, so the tests deliberately do not assert that bytes are gated.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fakeTables } from "./helpers/fake-tables";
import { schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import {
	catalogFileForShare,
	MediaAccessError,
	resolveMediaAccess,
	resolvePendingMediaInvites,
} from "../lib/media/access";
import {
	collectPipelineTemplateIds,
	collectTemplateMediaRefs,
	resolveTemplateMediaLocations,
} from "../lib/pipeline/template-media";
import { highLevelFileIdFromUrl } from "../lib/storage/urls";
import { userCanSeeTemplate } from "../lib/template/visibility";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

type Rows = Record<string, unknown>[];

interface Write {
	table: string;
	op: string;
	payload: unknown;
}

/**
 * Chainable stand-in for the Supabase client, extended from the one in
 * source-search.test.ts with the write methods the share flow needs. Reads
 * answer per table, so a test names only the tables whose rows matter and every
 * other reachability branch behaves as "nothing there".
 */
function fakeSupabase(tables: Record<string, Rows>) {
	const writes: Write[] = [];

	const from = (table: string) => {
		const rows = () => ({ data: tables[table] ?? [], error: null });
		// biome-ignore lint/suspicious/noExplicitAny: test double for a fluent client
		const q: any = {};
		for (const method of [
			"select",
			"eq",
			"in",
			"or",
			"is",
			"not",
			"neq",
			"ilike",
			"gte",
			"order",
			"textSearch",
			// Chainable, unlike in source-search.test.ts: the access helpers filter
			// with `.limit(1).maybeSingle()`, which the real builder allows.
			"limit",
		]) {
			q[method] = () => q;
		}
		for (const op of ["insert", "upsert", "update", "delete"]) {
			q[op] = (payload?: unknown) => {
				writes.push({ table, op, payload });
				return q;
			};
		}
		q.maybeSingle = () =>
			Promise.resolve({ data: (tables[table] ?? [])[0] ?? null, error: null });
		q.single = q.maybeSingle;
		// biome-ignore lint/suspicious/noThenProperty: mirrors the real builder
		q.then = (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
			Promise.resolve(rows()).then(onOk, onErr);
		return q;
	};

	return { client: { from } as never, writes };
}

const LOCATION_FILE = { provider: "HighLevel", sourceId: "c0000000-0000-4000-8000-000000000001", fileId: "file-1" };

/** A catalogued HighLevel file owned by `owner`. */
const catalogRow = (owner: string, extra: Record<string, unknown> = {}) => ({
	id: "cat-1",
	owner_id: owner,
	provider: "HighLevel",
	source_id: "c0000000-0000-4000-8000-000000000001",
	file_id: "file-1",
	name: "clip.mp4",
	content_type: "video/mp4",
	size_bytes: 10,
	visibility: "shared",
	origin_project_id: null,
	...extra,
});

test("the owner of a catalogued file reaches it as owner", async () => {
	const { client } = fakeSupabase({ media_files: [catalogRow("user-1")] });
	const access = await resolveMediaAccess(client, "user-1", LOCATION_FILE);
	assert.equal(access?.role, "owner");
	assert.equal(access?.via, "owner");
	assert.equal(access?.catalogId, "cat-1");
});

test("a grant reaches the file at the granted role, and no higher", async () => {
	const { client } = fakeSupabase({
		media_files: [catalogRow("user-1")],
		media_shares: [{ role: "viewer" }],
	});
	const access = await resolveMediaAccess(client, "user-2", LOCATION_FILE);
	assert.equal(access?.role, "viewer");
	assert.equal(access?.via, "share");
	// The owner is reported even to a grantee, because the proxy resolves the
	// provider URL with the owner's access rather than the caller's.
	assert.equal(access?.ownerId, "user-1");
});

test("being one of the HighLevel location's people reaches an uncatalogued file", async () => {
	// Nothing has ever been shared, so there is no media_files row at all. This is
	// the pre-existing rule and by far the common case; losing it would break
	// browsing for everyone.
	const { client } = fakeTables({
		ghl_connections: [{ id: "conn-1", company_id: "agency", user_id: null, user_type: "Company", access_token: "at" }],
		ghl_connection_users: ["user-1", "user-2"].map((user_id) => ({ connection_id: "conn-1", user_id })),
		ghl_locations: [{ id: "loc-row-1", connection_id: "conn-1", location_id: LOCATION_FILE.sourceId, user_id: "user-3" }],
		ghl_subaccount_users: [{ company_id: "", location_id: LOCATION_FILE.sourceId, user_id: "user-1" }],
	});
	const access = await resolveMediaAccess(client, "user-1", LOCATION_FILE);
	assert.equal(access?.via, "provider");
	assert.equal(access?.role, "editor");
	assert.equal(access?.catalogId, null, "and it is still not catalogued");
	assert.equal(await resolveMediaAccess(client, "user-2", LOCATION_FILE), null, "another client of the same agency is on its connection too");
	// The account in the location's own row is the one its workflows run as, which may have been taken off the connection.
	assert.equal(await resolveMediaAccess(client, "user-3", LOCATION_FILE), null);
});

const ON_TEMPLATE = "d48821a7-a419-439c-9147-59cc176584f0";
const NOT_ON_TEMPLATE = "11111111-2222-4333-8444-555555555555";
const TEMPLATE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

test("template media collection keeps only clips on the assigned templates", () => {
	const ids = collectPipelineTemplateIds({
		bulkGenerate: {
			groups: [
				{ kind: "folder", templatesByRatio: {} },
				{
					templatesByRatio: { "16:9": TEMPLATE_ID, "9:16": "" },
					mergeData: {
						rows: [
							{
								templatesByRatio: {
									"9:16": "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
								},
							},
						],
					},
				},
			],
		},
	});
	assert.deepEqual(ids.sort(), [
		TEMPLATE_ID,
		"bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
	]);

	const refs = collectTemplateMediaRefs({
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset: {
								type: "image",
								src: `https://assets.cdn.filesafe.space/loc-other/media/${ON_TEMPLATE}.png`,
							},
						},
						{ asset: { type: "image", src: "{{ S1_MEDIA }}" } },
						{
							asset: {
								type: "video",
								src: `https://assets.cdn.filesafe.space/testSharedLocation01/media/${NOT_ON_TEMPLATE}.mp4`,
							},
						},
					],
				},
			],
		},
	});
	assert.deepEqual(
		refs.map((ref) => [ref.fileId, ref.provider, ref.sourceId]).sort(),
		[
			[NOT_ON_TEMPLATE, "SharedStorage", "__shared_storage__"],
			[ON_TEMPLATE, "HighLevel", "loc-other"],
		],
	);
});

test("a clip at HighLevel's newer file address is found, and its location comes from the ledger", async () => {
	const mine = "https://files.leadconnectorhq.com/file/6afbfeeda30b968e3fe37978/1794899693125-clip.mp4";
	const shared = "https://files.leadconnectorhq.com/file/6AFBFEC8893246071FDE4896/photo%20one.jpg";
	const unlisted = "https://files.leadconnectorhq.com/file/6afbfec77c3b573a629c7364/elsewhere.png";
	const refs = collectTemplateMediaRefs({
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "video", src: mine } },
						{ asset: { type: "image", src: shared } },
						{ asset: { type: "image", src: unlisted } },
						{ asset: { type: "html", html: `<img src="${mine}">` } },
						{ asset: { type: "image", src: "https://services.leadconnectorhq.com/file/6afbfeeda30b968e3fe37978/x.png" } },
					],
				},
			],
		},
	});
	assert.deepEqual(
		refs.map((ref) => [ref.fileId, ref.provider, ref.sourceId, ref.locationUnknown]),
		[
			["6afbfeeda30b968e3fe37978", "HighLevel", "", true],
			["6afbfec8893246071fde4896", "HighLevel", "", true],
			["6afbfec77c3b573a629c7364", "HighLevel", "", true],
		],
	);
	assert.equal(refs[0].url, mine);

	const asked: string[][] = [];
	const ledger = {
		from(table: string) {
			assert.equal(table, "storage_objects");
			return {
				select() {
					return {
						in(column: string, urls: string[]) {
							assert.equal(column, "url");
							asked.push(urls);
							return Promise.resolve({
								data: [
									{ url: mine, ghl_location_id: "loc-own" },
									{ url: shared, ghl_location_id: "testSharedLocation01" },
								],
								error: null,
							});
						},
					};
				},
			};
		},
	};
	await resolveTemplateMediaLocations(ledger as never, refs);
	assert.deepEqual(asked, [[mine, shared, unlisted]]);
	assert.deepEqual(
		refs.map((ref) => [ref.provider, ref.sourceId, ref.locationUnknown]),
		[
			["HighLevel", "loc-own", undefined],
			["SharedStorage", "__shared_storage__", undefined],
			["HighLevel", "", true],
		],
	);

	// Filesafe clips say their location themselves: no read.
	asked.length = 0;
	await resolveTemplateMediaLocations(
		ledger as never,
		collectTemplateMediaRefs(`https://assets.cdn.filesafe.space/loc-other/media/${ON_TEMPLATE}.png`),
	);
	assert.deepEqual(asked, []);

	assert.equal(highLevelFileIdFromUrl(shared), "6afbfec8893246071fde4896");
	assert.equal(highLevelFileIdFromUrl(`https://assets.cdn.filesafe.space/loc/media/${ON_TEMPLATE}.png`), null);
	assert.equal(highLevelFileIdFromUrl("https://files.leadconnectorhq.com/other/6afbfeeda30b968e3fe37978/x"), null);
	assert.equal(highLevelFileIdFromUrl("not a url"), null);

	// The reach listing reads the locations back, and refiling does too.
	assert.match(
		read("lib/media/access.ts"),
		/await resolveTemplateMediaLocations\(supabase, placed\.map\(\(\{ ref \}\) => ref\)\);/,
	);
	assert.match(
		read("lib/storage/generated-save-to.ts"),
		/k\.ghlLocationId : await locationOfKeptUrl\(url\)/,
	);
});

test("a file placed on a shared pipeline's template is visible, and the rest of that library is not", async () => {
	const { client } = fakeSupabase({
		pipeline_shares: [{ pipeline_id: "pipe-1" }],
		pipeline_configs: [
			{
				generation_settings: {
					bulkGenerate: {
						groups: [{ templatesByRatio: { "16:9": TEMPLATE_ID } }],
					},
				},
			},
		],
		shotstack_templates: [
			{
				id: TEMPLATE_ID,
				edit: {
					timeline: {
						tracks: [
							{
								clips: [
									{
										asset: {
											type: "image",
											src: `https://assets.cdn.filesafe.space/loc-other/media/${ON_TEMPLATE}.png`,
										},
									},
								],
							},
						],
					},
				},
			},
		],
	});
	const onTemplate = await resolveMediaAccess(client, "collaborator", {
		provider: "HighLevel",
		sourceId: "loc-other",
		fileId: ON_TEMPLATE,
	});
	assert.equal(onTemplate?.via, "selection");
	assert.equal(onTemplate?.role, "viewer");
	assert.equal(
		await resolveMediaAccess(client, "collaborator", {
			provider: "HighLevel",
			sourceId: "loc-other",
			fileId: NOT_ON_TEMPLATE,
		}),
		null,
		"a file in the same account that the template does not use stays hidden",
	);

	assert.equal(
		await userCanSeeTemplate(
			client,
			"collaborator",
			{ user_id: "owner", is_builtin: false },
			TEMPLATE_ID,
		),
		true,
	);
	assert.equal(
		await userCanSeeTemplate(
			client,
			"collaborator",
			{ user_id: "owner", is_builtin: false },
			NOT_ON_TEMPLATE,
		),
		false,
	);
});

test("a file selected in a reachable pipeline is reachable", async () => {
	const { client } = fakeSupabase({
		pipeline_configs: [
			{
				generation_settings: {
					selectedFiles: {
						"c0000000-0000-4000-8000-000000000001::file-1": {
							fileId: "file-1",
							provider: "HighLevel",
							sourceId: "c0000000-0000-4000-8000-000000000001",
						},
					},
				},
			},
		],
	});
	const access = await resolveMediaAccess(client, "user-1", LOCATION_FILE);
	assert.equal(access?.via, "selection");
	assert.equal(access?.role, "viewer", "a selection is read-level reach");
});

test("an unrelated user reaches nothing", async () => {
	// A catalogued file with no grant, no connection, no project, no selection.
	const { client } = fakeSupabase({ media_files: [catalogRow("user-1")] });
	assert.equal(await resolveMediaAccess(client, "stranger", LOCATION_FILE), null);
});

test("cataloguing a file requires already being able to reach it", async () => {
	// The escalation guard. Nothing here grants the caller anything, so claiming
	// ownership of file-1 must fail rather than create the row.
	const { client, writes } = fakeSupabase({});
	await assert.rejects(
		() =>
			catalogFileForShare(client, "attacker", {
				...LOCATION_FILE,
				name: "clip.mp4",
			}),
		(e: unknown) => e instanceof MediaAccessError && e.status === 404,
	);
	assert.equal(writes.length, 0, "and nothing is written");
});

test("a grantee cannot re-share, or claim, someone else's file", async () => {
	// Reachable, but only because somebody shared it. Re-sharing would let a
	// viewer widen access past what the owner allowed.
	const shared = fakeSupabase({
		media_files: [catalogRow("user-1")],
		media_shares: [{ role: "editor" }],
	});
	await assert.rejects(
		() =>
			catalogFileForShare(shared.client, "user-2", {
				...LOCATION_FILE,
				name: "clip.mp4",
			}),
		(e: unknown) => e instanceof MediaAccessError && e.status === 403,
	);
	assert.equal(shared.writes.length, 0);
});

test("cataloguing is idempotent for the owner", async () => {
	const { client, writes } = fakeSupabase({
		media_files: [catalogRow("user-1")],
	});
	const row = await catalogFileForShare(client, "user-1", {
		...LOCATION_FILE,
		name: "clip.mp4",
	});
	assert.equal(row.id, "cat-1");
	assert.equal(writes.length, 0, "sharing twice does not insert twice");
});

test("a pending invite becomes a real grant on sign-in", async () => {
	const { client, writes } = fakeSupabase({
		users: [{ email: "Invited@Example.com" }],
		media_invites: [
			{
				id: "inv-1",
				file_id: "cat-1",
				role: "editor",
				created_by: "user-1",
				expires_at: null,
			},
		],
	});

	await resolvePendingMediaInvites(client, "user-2");

	const share = writes.find((w) => w.table === "media_shares");
	assert.ok(share, "a share row is written");
	assert.equal(share?.op, "upsert");
	assert.deepEqual(share?.payload, {
		file_id: "cat-1",
		user_id: "user-2",
		role: "editor",
		added_by: "user-1",
	});
	// Consumed, so a second sign-in doesn't reprocess it.
	const consumed = writes.find((w) => w.table === "media_invites");
	assert.equal(consumed?.op, "update");
	assert.equal((consumed?.payload as { used_by?: string })?.used_by, "user-2");
});

test("a placeholder email never matches an invite", async () => {
	// Accounts without a real email carry an @no-email.invalid address; matching
	// on it would hand one person's invite to an unrelated account.
	const { client, writes } = fakeSupabase({
		users: [{ email: "user_abc@no-email.invalid" }],
		media_invites: [{ id: "inv-1", file_id: "cat-1", role: "editor" }],
	});
	await resolvePendingMediaInvites(client, "user-9");
	assert.equal(writes.length, 0);
});

test("the file endpoint redirects rather than proxying bytes", () => {
	const route = read("app/api/media/file/[fileId]/route.ts");

	// These permissions govern discoverability. HighLevel's URLs are public by
	// design and handed out across the app, so putting a Next route in the data
	// path of every shared video would buy nothing HighLevel's CDN doesn't
	// already give away — while costing range requests and seeking.
	assert.ok(/status: 302/.test(route), "it answers with a redirect");
	assert.ok(
		!/upstream\.body/.test(route) && !/new Response\(upstream/.test(route),
		"and never streams the upstream response",
	);
	// The permission check still has to run before the URL is resolved.
	const checkAt = route.indexOf("assertMediaAccess");
	const resolveAt = route.indexOf("resolveOwnerUrl(supabase");
	assert.ok(checkAt > 0 && resolveAt > checkAt, "access is asserted first");
	// Resolution uses the owner's credentials — the point of the indirection is
	// that a grantee needs no connection of their own.
	assert.ok(
		/listOwnSharedStorageFiles\(supabase, file\.owner_id\)/.test(route),
		"the provider URL is minted against the owner",
	);
});

test("an unclaimed transcript row is claimed, not treated as a stranger's", () => {
	const route = read("app/api/external-transcripts/route.ts");
	const rule = read("lib/transcript/write-reach.ts");

	// created_by was added with this feature, so it is null on every transcript
	// that already existed. Comparing it to the caller without a null check would
	// classify the entire existing corpus as somebody else's and break updates.
	assert.ok(
		/claimedBy: \(existingRow\?\.created_by as string \| null \| undefined\) \|\| null,/.test(route) &&
			/const othersRow = write\.claimedBy !== null;/.test(rule),
		"the guard only fires for a row somebody else has claimed",
	);
	assert.ok(
		/if \(!existingRow\?\.created_by\)[\s\S]{0,120}created_by = userId/.test(
			route,
		),
		"and an unclaimed row is claimed on write",
	);
	// Claiming one takes the reach that reads it (test/source-split-parts-reach.test.ts).
	assert.match(rule, /if \(!othersRow && !CLAIMED_WITH_REACH\.has\(provider\)\) return \(await somebodyElses\(\)\) \? NOT_FOUND : \{ ok: true, reach: "first writer" \};/);
});

test("transcript reads stay open to anyone who can browse the location", () => {
	const helper = read("lib/media/access.ts");

	// A "Transcribed" badge exists so nobody redoes work a colleague already did.
	// Anyone who can browse a HighLevel location can already see every file in
	// it, so scoping transcripts tighter than that only causes duplicate
	// transcription.
	assert.ok(
		/ghl_location_id/.test(helper),
		"location membership is one of the ways in",
	);
	assert.ok(
		/if \(sourceId && provider === "HighLevel" && \(await reachesGhlLocation\(supabase, userId, sourceId\)\)\)/.test(helper),
		"and a whole HighLevel source can be admitted at once",
	);
	// But not for My Files, where one location holds every user's folder.
	const blanket = helper.slice(
		helper.indexOf("if (sourceId &&"),
		helper.indexOf("for (const row of mine"),
	);
	assert.ok(
		!/SharedStorage/.test(blanket),
		"My Files is excluded from the blanket allow",
	);
});

test("every transcript read path goes through the one helper", () => {
	// The rule lives in exactly one place, so a caller that forgets to ask is the
	// only way to get an unguarded read. Both consumers must ask.
	assert.ok(
		/listReadableTranscriptFileIds\(/.test(
			read("app/api/external-transcripts/route.ts"),
		),
		"the HTTP route asks the helper",
	);
	assert.match(
		read("app/api/external-transcripts/route.ts"),
		/adoptReusableTranscript/,
		"a GHL re-upload can inherit a destemmed sibling transcript",
	);

	// external_media_transcripts is keyed only by (provider, provider_file_id),
	// so the server-runtime MCP clip tools — which read it straight over the
	// service role — would otherwise hand an API key the transcript and clip
	// ideas of any file in the system given nothing but a file id.
	const clips = read("lib/mcp/tools/clips.ts");
	assert.ok(
		/listReadableTranscriptFileIds\(\s*ctx\.supabase,\s*ctx\.userId,/.test(
			clips,
		),
		"and so do the MCP clip tools, for the API key's user",
	);
	const guard = clips.slice(
		clips.indexOf("async function loadFileClipData"),
		clips.indexOf('.from("external_media_transcripts")'),
	);
	assert.ok(
		/if \(!allowed\.has\(fileId\)\)/.test(guard),
		"checking before the read, not after",
	);

	const transcripts = read("lib/mcp/tools/transcripts.ts");
	assert.ok(
		/listReadableTranscriptFileIds/.test(transcripts),
		"source_get_transcript / source_edit_transcript ask the same helper",
	);
	assert.ok(
		/listReadable\(\s*ctx\.supabase,\s*ctx\.userId,\s*provider,\s*candidateIds,\s*sourceId/.test(
			transcripts,
		),
		"and pass sourceId so a colleague's HighLevel file is reachable",
	);
	assert.ok(
		/McpToolError\(NOT_FOUND, 404\)/.test(transcripts),
		"unreachable files 404, not 403",
	);
});

test("the sharing tables deny direct client access", () => {
	// Authorization is in TypeScript over the service role, as it is for projects
	// and pipelines; RLS is the backstop that makes a forgotten check fail closed
	// rather than expose a table of who-can-see-what.
	for (const table of [
		"media_files",
		"media_shares",
		"media_invites",
		"media_audit_log",
	]) {
		assert.ok(schemaHasRls(table), `${table} has RLS enabled`);
		assert.ok(
			schemaTableStatements(table).includes(
				`CREATE POLICY "${table}_deny_all" ON "public"."${table}" TO "anon", "authenticated" USING (false) WITH CHECK (false);`,
			),
			`${table} denies all direct access`,
		);
	}

	// Identity has to distinguish two accounts of the same provider, which
	// external_media_transcripts (provider, provider_file_id) cannot.
	assert.ok(
		/UNIQUE \("provider", "source_id", "file_id"\)/.test(schemaTableStatements("media_files")),
		"a file is identified by provider + source + file id",
	);
});

test("a received share is discoverable, and selects like any other file", () => {
	const hook = read("packages/actioneditor-editor/editor/shared-with-me.ts");
	// Without somewhere for a received share to appear, sharing accomplishes
	// nothing from the recipient's side.
	assert.ok(
		/sharedWithMe=1/.test(hook),
		"shared files are fetched for the recipient",
	);
	// Rows carry the provider's own URL. A selected file's URL is persisted and
	// later fetched by Salad's Node side and copyToFilesafe, neither of which has
	// a browser session, so a cookie-gated app URL here would break generation for
	// precisely the files someone shared.
	assert.ok(
		/url: f\.url/.test(hook),
		"rows use the URL the server resolved, not a hardcoded app path",
	);
	const helper = read("lib/media/access.ts");
	assert.ok(
		/urls\.get\(f\.file_id\) \?\? `\/api\/media\/file\/\$\{f\.id\}`/.test(
			helper,
		),
		"the resolver endpoint is only a fallback, for files neither lookup resolved",
	);
	// Resolution is batched: two indexed reads for the whole list, not one round
	// trip per shared file.
	assert.ok(
		/\.in\("ghl_media_id", providerFileIds\)/.test(helper) &&
			/\.in\("source_id", providerFileIds\)/.test(helper),
		"URLs are resolved in bulk",
	);

	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	// Rendered through the same row component and the same toggle as search
	// results, which already handle a flat list spanning providers.
	const section = tab.slice(
		tab.indexOf("sharedWithMe.hits.length > 0"),
		tab.indexOf("{/* Source accordion */}"),
	);
	assert.ok(
		/<SourceFileItem/.test(section) &&
			/toggleFile\(hit\.sourceId, hit\.provider, hit\.item\)/.test(section),
		"a shared file is selected exactly like a browsed one",
	);
});
