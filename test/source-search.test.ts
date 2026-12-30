/**
 * Searching sources across every account at once.
 *
 * The load-bearing constraint is not "does it find things" but *whose* things it
 * finds. `external_media_transcripts` is keyed on (provider, provider_file_id)
 * and has no owner column, so a text search over it that forgot to constrain the
 * candidate rows would return other users' transcript text — turning a
 * guess-the-file-id weakness into bulk content disclosure. The scope filter is
 * the first thing these tests pin down.
 *
 * The rest guards the two things that make a result usable rather than merely
 * present: it has to carry the accordion's provider + source id so it can be
 * checked like a browsed row, and a filename hit must outrank a transcript hit
 * for the same query.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	countMomentsByFile,
	MOMENT_SOURCES,
	momentFileKey,
	unlistedFiles,
	withMomentCounts,
} from "../app/api/media/search/moments";
import type { FileResult, MomentHit } from "../lib/media/search/types";
import { searchAnswer } from "../packages/actioneditor-editor/editor/SourceSearch";
import {
	buildSnippet,
	searchTranscripts,
} from "../lib/source/transcript-search";
import {
	findSimilarUrl,
	momentPreviewFile,
} from "../packages/actioneditor-editor/editor/FindSimilarPanel";
import {
	formatMomentClock,
	formatMomentSpan,
	snippetRuns,
	withoutNearby,
} from "../packages/actioneditor-editor/editor/MomentList";

const ROOT = process.cwd();
import { schemaIndex } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

type Rows = Record<string, unknown>[];

/**
 * Chainable stand-in for the Supabase client. Records every filter as
 * `table.method:firstArg` so a test can assert on what was *not* asked for, and
 * returns `[]` for any table it wasn't given — which makes the access helpers
 * behave as "not an admin, no projects" without stubbing each one.
 */
function fakeSupabase(tables: Record<string, Rows>) {
	const calls: string[] = [];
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
			"neq",
			"gte",
			"order",
			"textSearch",
		]) {
			q[method] = (...args: unknown[]) => {
				calls.push(`${table}.${method}:${JSON.stringify(args[0] ?? null)}`);
				return q;
			};
		}
		q.limit = () => Promise.resolve(rows());
		q.maybeSingle = () =>
			Promise.resolve({ data: (tables[table] ?? [])[0] ?? null, error: null });
		q.single = q.maybeSingle;
		// A Supabase query builder is itself awaitable, so the double has to be
		// thenable to stand in for one.
		// biome-ignore lint/suspicious/noThenProperty: mirrors the real builder
		q.then = (
			onOk: (v: unknown) => unknown,
			onErr?: (e: unknown) => unknown,
		) => Promise.resolve(rows()).then(onOk, onErr);
		return q;
	};
	return { client: { from } as never, calls };
}

test("external transcript search is constrained to files the caller can reach", async () => {
	const { client, calls } = fakeSupabase({
		// One pipeline of this user references exactly one HighLevel file.
		pipeline_configs: [
			{
				generation_settings: {
					selectedFiles: {
						"conn-1::file-mine": {
							fileId: "file-mine",
							provider: "HighLevel",
							sourceId: "conn-1",
							name: "my-clip.mp4",
							url: "https://example.test/mine.mp4",
						},
					},
				},
			},
		],
		// The transcript table answers with a row the user owns and one they do
		// not. Postgres would have applied the IN filter; the fake ignores it, so
		// the module's own guard is what has to drop the stranger's row.
		external_media_transcripts: [
			{
				provider: "HighLevel",
				provider_file_id: "file-mine",
				filename: "my-clip.mp4",
				content_type: "video/mp4",
				transcript_text: "we talk about retention hooks in this part",
			},
			{
				provider: "HighLevel",
				provider_file_id: "file-someone-else",
				filename: "secret.mp4",
				transcript_text: "confidential retention numbers",
			},
		],
	});

	const matches = await searchTranscripts({
		supabase: client,
		userId: "user-1",
		q: "retention",
	});

	assert.equal(matches.length, 1, "the unreachable file is not returned");
	assert.equal(matches[0].fileId, "file-mine");

	// And the query really did ask the database to narrow it, rather than relying
	// on the post-filter alone.
	assert.ok(
		calls.some((c) => c.startsWith("external_media_transcripts.in:")),
		"the transcript query filters by provider_file_id",
	);
	assert.ok(
		calls.includes('external_media_transcripts.eq:"transcript_status"'),
		"and only considers finished transcripts",
	);
});

test("a reachable hit carries the provider and source id needed to select it", async () => {
	const { client } = fakeSupabase({
		pipeline_configs: [
			{
				generation_settings: {
					selectedFiles: {
						"loc-9::file-7": {
							fileId: "file-7",
							provider: "HighLevel",
							sourceId: "loc-9",
							name: "interview.mp4",
							url: "https://example.test/i.mp4",
						},
					},
				},
			},
		],
		external_media_transcripts: [
			{
				provider: "HighLevel",
				provider_file_id: "file-7",
				filename: "interview.mp4",
				transcript_text: "the onboarding flow is what we changed",
			},
		],
	});

	const [hit] = await searchTranscripts({
		supabase: client,
		userId: "user-1",
		q: "onboarding",
		accountNameFor: (provider, sourceId) => `${provider}/${sourceId}`,
	});

	// The transcript row knows only (provider, file id). Everything else has to
	// come from the selection that made the file reachable, or the Sources tab
	// cannot build the same key it uses for a browsed row.
	assert.equal(hit.provider, "HighLevel");
	assert.equal(hit.sourceId, "loc-9");
	assert.equal(hit.url, "https://example.test/i.mp4");
	assert.equal(hit.accountName, "HighLevel/loc-9");
	assert.match(hit.snippet, /onboarding/);
});

test("My Files search never trusts GHL to scope by folder", () => {
	const route = read("app/api/media/search/route.ts");

	// Every user's My Files lives in one shared GHL location, separated only by a
	// per-user root folder. GHL ignores parentId once query is set — measured
	// against the live location: a search scoped to one user's folder returned 18
	// of 20 files from outside it, 12 in other users' folders. So the location
	// search must not be used at all here.
	const shared = route.slice(route.indexOf("async function searchSharedStorage"));
	assert.ok(
		!/query: q/.test(shared) && !/searchParams\.set\("query"/.test(shared),
		"the shared-location search does not pass the query to GHL",
	);
	assert.ok(
		/ownSharedStorageListing\(supabase, userId, \{ fresh \}\)/.test(shared),
		"it walks the caller's own tree instead",
	);
	assert.ok(
		/name\.toLowerCase\(\)\.includes\(lowerQ\)/.test(shared),
		"and matches names locally, which also fixes recall",
	);

	// One walk (HighLevel's own, re-exported by lib/media/access) so that search
	// and the per-file permission check answer "is this file yours?" the same
	// way. Two implementations drifting apart is what produced the leak in the first place.
	const helper = read("integrations/highlevel/shared-walk.ts");
	const walk = helper.slice(helper.indexOf("export async function walkOwnSharedStorage"));
	assert.ok(
		/deps\.listChildren \?\? listGhlFolderChildren/.test(walk) && /listChildren\(\{/.test(walk),
		"the walk lists each folder through the shared child filter",
	);
	assert.ok(
		/isGhlListedChild\(/.test(read("integrations/highlevel/media-list.ts")),
		"and that filter drops entries whose parent is not the folder listed",
	);
	assert.ok(
		/depth < MAX_SHARED_FOLDER_DEPTH/.test(walk),
		"and is depth-bounded so a deep tree can't fan out without limit",
	);
	assert.ok(
		!/collectOwnSharedFiles/.test(route),
		"and the route keeps no second copy of it",
	);
});

test("transcript search covers pipelines shared with the caller", () => {
	// Reachability is defined once, in lib/media/access, and transcript search
	// consumes it rather than deriving its own.
	assert.ok(
		/listReachableFileRefs\(supabase, userId\)/.test(
			read("lib/source/transcript-search.ts"),
		),
		"search asks the shared helper what the caller can reach",
	);

	const module = read("lib/media/access.ts");
	// A collaborator can already see a shared pipeline's selected files by
	// browsing, so scoping to user_id alone made search worse than the accordion.
	assert.ok(
		/from\("pipeline_shares"\)[\s\S]{0,80}\.eq\("user_id", userId\)/.test(module),
		"shared pipeline ids are resolved for the caller",
	);
	assert.ok(
		/user_id\.eq\.\$\{userId\},id\.in\.\(\$\{sharedIds\.join\(","\)\}\)/.test(
			module,
		),
		"and are unioned with owned pipelines",
	);
	assert.ok(
		/ownLibraryIds\(\s*supabase,\s*userId,/.test(module) &&
			!/listAccessibleProjects/.test(module),
		"a library is reached by its owner only, not through project membership",
	);
	assert.ok(
		/from\("media_shares"\)/.test(module),
		"and files shared individually with the caller are reachable too",
	);
});

test("a snippet shows the matched words, not the top of the transcript", () => {
	const head = "unrelated preamble. ".repeat(20);
	const text = `${head}and then we discuss the pricing model at length${" trailing words".repeat(20)}`;

	const snippet = buildSnippet(text, "pricing model");
	assert.match(snippet, /pricing/, "the match is inside the window");
	assert.ok(
		snippet.startsWith("…") && snippet.endsWith("…"),
		"and the cut is marked at both ends",
	);
	assert.ok(snippet.length < 200, "it is a snippet, not the transcript");

	// A stem-only match (websearch_to_tsquery finds "discussing" for "discuss")
	// has no literal substring to centre on; the head is better than nothing.
	assert.ok(buildSnippet("short transcript", "nothingmatches").length > 0);
	assert.equal(buildSnippet("   ", "anything"), "");
});

test("a snippet shows where the words stand together, in any script", () => {
	// The small words of every sentence stand at the top too: "है" and "की" decided it.
	const hindi = `${"यहाँ सब कुछ बहुत सादा है और हर कोई खुश है। गली की भीड़ लगी रहती है। ".repeat(4)}राजू की चाय की दुकान सुबह पाँच बजे खुलती है। ${"फिर हम आगे बढ़ते हैं। ".repeat(8)}`;
	assert.match(buildSnippet(hindi, "चाय की दुकान"), /चाय की दुकान/);
	assert.match(buildSnippet(hindi, "दुकान कब खुलती है"), /दुकान सुबह पाँच बजे खुलती/);
	assert.match(buildSnippet(`${hindi}यह मेरा घर है`, "घर"), /मेरा घर/);
	const chinese = `${"大家好，今天天气很好，我们去市场看看有什么新鲜的蔬菜。".repeat(5)}这家店的面包六点出炉。${"然后我们继续往前走。".repeat(12)}`;
	assert.match(buildSnippet(chinese, "面包"), /面包六点出炉/);
	const english = `${"the show starts and the host says hello to the people. ".repeat(6)}Then we discuss the pricing model at length. ${"the end ".repeat(30)}`;
	assert.match(buildSnippet(english, "the pricing model"), /the pricing model/);

	// Cut anywhere, it opens with a whole letter: no vowel sign on its own.
	for (let i = 0; i < 12; i++) assert.doesNotMatch(buildSnippet(`${"क".repeat(i)} ${hindi}`, "दुकान"), /^…?\p{M}/u);
});

test("documents are searchable here without changing what other callers get", () => {
	const route = read("app/api/media/search/route.ts");
	// The editor's importer can't take a PDF, so widening the default would put
	// unimportable rows in its cloud-search list.
	assert.ok(
		/params\.get\("kinds"\) \|\| "media"/.test(route),
		"documents are opt-in, defaulting to media only",
	);
	assert.ok(
		/r\.mediaType !== "document" \|\| wantDocuments/.test(route),
		"and are filtered out unless asked for",
	);
	assert.ok(
		/DOCUMENT_EXT[\s\S]{0,200}"pdf"[\s\S]{0,120}"md"/.test(route),
		"pdf and markdown count as documents",
	);

	const search = read("packages/actioneditor-editor/editor/SourceSearch.tsx");
	assert.ok(
		/kinds: opts\?\.kinds \?\? "media,document"/.test(search),
		"the Sources tab opts in, since it can select a document",
	);
	assert.ok(
		/params\.set\("transcripts", "1"\)/.test(search),
		"and asks for transcript matches",
	);
});

test("a filename match outranks a transcript match, and never doubles up", () => {
	const route = read("app/api/media/search/route.ts");
	assert.ok(
		/const seen = new Set\(named\.map\([\s\S]{0,120}transcriptOnly = transcriptResults\.filter\(/.test(
			route,
		),
		"a file already listed by name is not listed again for its transcript",
	);
	assert.ok(
		/withMomentCounts\(\s*\[\.\.\.named, \.\.\.transcriptOnly, \.\.\.momentOnly\]/.test(
			route,
		),
		"and name matches come first in the response, files found only by a moment last",
	);

	const search = read("packages/actioneditor-editor/editor/SourceSearch.tsx");
	assert.ok(
		/\.\.\.rankByName\(named, lowerQ\),[\s\S]{0,160}transcribed\.filter\(/.test(
			search,
		),
		"the client applies the same order after merging campaign matches in",
	);
});

test("library pickers reuse the Sources search field", () => {
	const search = read("packages/actioneditor-editor/editor/SourceSearch.tsx");
	const picker = read("packages/actioneditor-editor/editor/LibraryFilePicker.tsx");
	const images = read("packages/actioneditor-editor/editor/LibraryImageTree.tsx");

	assert.match(search, /export const SourceSearchField/);
	assert.match(search, /opts\?\.kinds/);
	assert.match(picker, /<SourceSearchField/);
	assert.match(picker, /useSourceSearch/);
	assert.match(picker, /folderMode \? null/);
	assert.match(images, /<SourceSearchField/);
	assert.match(images, /useSourceSearch/);
	assert.match(images, /placeholder=\{t\("searchImages"\)\}/);
	assert.match(
		picker,
		/persistSource/,
		"a search hit has to persist from its own source, not the open folder",
	);
});

test("the search bar sits above the selected count", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	const bar = tab.indexOf("<SourceSearchBar");
	const count = tab.indexOf('t("filesSelected", { count: totalSelected })');
	const deselect = tab.indexOf('{t("deselectAll")}');
	assert.ok(bar > 0 && count > 0, "both are rendered");
	assert.ok(
		bar < count,
		"in that order, so the controls read as scoping the list below them",
	);
	assert.ok(
		deselect > count,
		"Deselect all lives on the selected-count banner, after a batch upload",
	);
});

test("a searched file is selected the same way a browsed one is", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	// Same key helper and same toggle, or a file could show as unselected in
	// search while being selected in its source.
	assert.ok(
		/selectedFileLookupKey\(\s*hit\.provider,\s*hit\.sourceId,\s*hit\.item\.id,\s*\)/.test(
			tab,
		),
		"search rows resolve selection through the shared key helper",
	);
	assert.ok(
		/toggleFile\(hit\.sourceId, hit\.provider, hit\.item\)/.test(tab),
		"and toggle through the same function as the accordion",
	);
	// One renderer for every list — the accordion, the search results, and the
	// "Shared with me" section — so a view mode change can't apply to only some of
	// them, and a file behaves the same however it was found.
	assert.equal(
		tab.match(/<SourceFileItem[\s>]/g)?.length,
		3,
		"every file list renders through the shared file item",
	);
});

test("the transcript index expression matches the query PostgREST emits", () => {
	const index = schemaIndex("idx_ext_media_transcripts_fts");

	// campaign_media was indexed the same way; that table is gone, the
	// external transcript corpus is the one the query still reaches.
	assert.ok(
		index.endsWith(
			`ON "public"."external_media_transcripts" USING "gin" ("to_tsvector"('"english"'::"regconfig", "transcript_text"));`,
		),
		"external_media_transcripts is indexed on the exact expression the query uses",
	);

	// Postgres reaches an expression index only on a syntactic match, so a
	// coalesce in the index or a missing config in the query silently turns every
	// search into a sequential scan over all transcript text. EXPLAIN showed
	// exactly that before this pairing was fixed.
	assert.ok(
		!/coalesce/i.test(index),
		"with no coalesce, which the query cannot reproduce",
	);
	const module = read("lib/source/transcript-search.ts");
	assert.match(
		module,
		/type: "websearch", config: "english"/,
		"and the query names the config, or it emits the one-arg to_tsvector",
	);
	assert.equal(
		module.match(/\.textSearch\("transcript_text", q, TEXT_SEARCH\)/g)?.length,
		1,
		"the transcript corpus searches through that one setting",
	);
});

test("pipeline_share mint returns an invite id agents can revoke", () => {
	const pipelines = read("lib/mcp/tools/pipelines.ts");
	assert.ok(
		/revokeInviteId/.test(pipelines) && /inviteId: data\.id/.test(pipelines),
		"mint returns inviteId; revokeInviteId stamps revoked_at",
	);
	assert.doesNotMatch(pipelines, /name: "project_/, "the project tools are gone");
});

// ── Moments: where inside a file a search matched ──────────────────────────

function moment(provider: string, fileId: string, t0: number): MomentHit {
	return {
		provider,
		fileId,
		sourceId: "",
		name: `${fileId}.mp4`,
		t0,
		t1: t0 + 3,
		score: 1,
		matchedOn: ["caption"],
		snippet: "",
	};
}

test("a search's moments are counted on the rows whose file they are in", () => {
	const counts = countMomentsByFile([
		moment("SharedStorage", "f1", 10),
		moment("SharedStorage", "f1", 40),
		moment("HighLevel", "f2", 5),
	]);
	assert.equal(counts.get("SharedStorage::f1"), 2);
	assert.equal(counts.get("HighLevel::f2"), 1);

	type Row = { provider: string; fileId: string; name: string; momentCount?: number };
	const named: Row = { provider: "SharedStorage", fileId: "f1", name: "a.mp4" };
	const plain: Row = { provider: "SharedStorage", fileId: "f9", name: "b.mp4" };
	const otherProvider: Row = { provider: "HighLevel", fileId: "f1", name: "c.mp4" };
	const rows = withMomentCounts([named, plain, otherProvider], counts);
	assert.equal(rows[0].momentCount, 2);
	assert.equal(rows[1], plain, "a row with no moments is passed through as it was");
	assert.equal(
		rows[2].momentCount,
		undefined,
		"a file is its provider and id together, not the id alone",
	);
	assert.equal(momentFileKey({ fileId: "f1" }), "::f1");
});

test("a file found only by a moment is listed once, after the rest, best first", () => {
	const file = (provider: string, fileId: string): FileResult => ({
		id: `${provider}::${fileId}`,
		source: "shared",
		fileId,
		name: `${fileId}.mp4`,
		url: null,
		matchedOn: "caption",
		provider,
	});
	const found = [
		file("SharedStorage", "f1"),
		file("SharedStorage", "f3"),
		file("HighLevel", "f1"),
		file("SharedStorage", "f3"),
	];
	assert.deepEqual(
		unlistedFiles(found, [{ provider: "SharedStorage", fileId: "f1" }]).map(momentFileKey),
		["SharedStorage::f3", "HighLevel::f1"],
	);

	const route = read("app/api/media/search/route.ts");
	assert.match(
		route,
		/matchedOn: file\.matchedOn === "name" \? "name" : "moment"/,
		"those rows say why they are there",
	);
});

test("the moments pass never takes the name search down, and a picker can skip it", () => {
	const route = read("app/api/media/search/route.ts");
	assert.match(route, /Promise\.allSettled\(\[momentsPass\]\)/);
	assert.match(route, /const moments = found\?\.moments \?\? \[\];/);
	assert.match(route, /params\.get\("moments"\) !== "0"/);
	assert.ok(
		!MOMENT_SOURCES.includes("visual"),
		"looks-like search starts a job; a typed search must not",
	);
	assert.ok(
		!MOMENT_SOURCES.includes("name"),
		"outside a scope, names come from the provider searches",
	);
	// A search inside named files or a pipeline cannot be put to HighLevel,
	// so it is the moments pass alone, matching names itself.
	assert.match(route, /const scoped = fileIds\.length > 0 \|\| pipelineId\.length > 0;/);
	assert.match(route, /sources: scoped \? \["name", \.\.\.MOMENT_SOURCES\] : MOMENT_SOURCES/);
	// The library pickers can only take HighLevel and My Files files.
	for (const picker of ["LibraryFilePicker.tsx", "LibraryImageTree.tsx"]) {
		assert.match(read(`packages/actioneditor-editor/editor/${picker}`), /moments: false,/, picker);
	}
	assert.match(
		read("packages/actioneditor-editor/editor/SourceSearch.tsx"),
		/opts\?\.moments === false \? \{ moments: "0" \}/,
	);
});

test("a moment reads as a clock span with its matched words in bold", () => {
	assert.equal(formatMomentClock(0), "0:00");
	assert.equal(formatMomentClock(65.9), "1:05");
	assert.equal(formatMomentClock(3605), "60:05");
	assert.equal(formatMomentClock(Number.NaN), "0:00");
	assert.equal(formatMomentSpan(42, 48.2), "0:42–0:48");
	assert.equal(formatMomentSpan(42, 42.4), "0:42", "one instant is one time");
	assert.equal(formatMomentSpan(42, 30), "0:42", "an end before the start is ignored");

	assert.deepEqual(snippetRuns("a **dog** ran"), [
		{ text: "a ", bold: false },
		{ text: "dog", bold: true },
		{ text: " ran", bold: false },
	]);
	assert.deepEqual(
		snippetRuns("a **dog ran"),
		[{ text: "a **dog ran", bold: false }],
		"an unpaired marker stays as text",
	);
	assert.deepEqual(snippetRuns("<b>x</b> y"), [{ text: "x y", bold: false }]);

	// A file's own search lists a media-search moment only when no spoken hit
	// already starts within a second of it.
	const spoken = [{ t0: 10 }, { t0: 30 }];
	assert.deepEqual(
		withoutNearby([{ t0: 10.8 }, { t0: 12 }, { t0: 29 }, { t0: 50 }], spoken).map(
			(m) => m.t0,
		),
		[12, 50],
	);
});

test("Find similar asks about one file, or one moment of it, and opens what it finds", () => {
	assert.equal(
		findSimilarUrl({ provider: "SharedStorage", fileId: "f 1", sourceId: "conn" }),
		"/api/media/similar?provider=SharedStorage&fileId=f+1&visual=1&sourceId=conn",
	);
	const at = new URL(
		findSimilarUrl({ provider: "Campaign", fileId: "m1", tSec: 12.34 }),
		"http://localhost",
	).searchParams;
	assert.equal(at.get("tSec"), "12.3");
	assert.equal(at.has("experienceId"), false, "no install narrows a search");
	assert.equal(
		new URL(
			findSimilarUrl({ provider: "SharedStorage", fileId: "f1", tSec: 0 }),
			"http://localhost",
		).searchParams.has("tSec"),
		false,
		"no playhead yet means the whole file",
	);
	assert.deepEqual(momentPreviewFile(moment("SharedStorage", "f1", 3)), {
		name: "f1.mp4",
		url: undefined,
		fileId: "f1",
		provider: "SharedStorage",
		sourceId: undefined,
	});

	const similar = read("app/api/media/similar/route.ts");
	assert.match(similar, /readSessionCookie\(/, "the same cookie auth as search");
	assert.match(similar, /findSimilar\(getServiceSupabase\(\), userId,/);
	assert.match(
		similar,
		/err instanceof McpToolError && err\.status < 500/,
		"a file out of reach stays the lookup's 404",
	);

	// Files on this computer have no server index to compare: no button.
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(
		tab,
		/function canFindSimilar\(file: SourcePreviewFile\): boolean \{\s*if \(!file\.provider \|\| file\.provider === "Local"/,
	);
	assert.match(tab, /onFindSimilar && provider !== "Local" \? \(/);
	assert.match(
		read("packages/actioneditor-editor/editor/AppearsInSourcesList.tsx"),
		/f\.provider !== "Local" \? \(\s*<FindSimilarButton/,
	);
});

test("a cloud file's own search adds the moments media search has on it", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	const search = read("packages/actioneditor-editor/services/file-moment-search.ts");
	assert.match(search, /new URLSearchParams\(\{ q, fileIds: fileId \}\)/);
	assert.match(
		search,
		/const listed = \[\.\.\.spoken, \.\.\.momentFileHits\(moments, spoken\)\];/,
		"after the spoken hits, minus the ones they already cover",
	);
	assert.match(
		tab,
		/onJump=\{onSeek \? \(hit\) => onSeek\(hit\.t0\) : undefined\}/,
		"and every hit plays the preview from its start",
	);
	assert.match(read("packages/actioneditor-editor/editor/source-file-preview.ts"), /startSec\?: number;/);
});

test("names show first and the look inside files joins them by file", () => {
	const row = (fileId: string, matchedOn: string, extra: Record<string, unknown> = {}) => ({
		id: `${matchedOn}:${fileId}`,
		accountId: "loc-1",
		accountName: "My Files",
		fileId,
		name: `${fileId}.mp4`,
		provider: "SharedStorage",
		matchedOn,
		...extra,
	});
	const moment = (fileId: string) => ({ provider: "SharedStorage", fileId, t0: 1, t1: 2, score: 1, snippet: "", matchedOn: ["caption"] });
	const names = { results: [row("a", "name"), row("b", "transcript")] };

	const first = searchAnswer(names as never, null);
	assert.deepEqual(first.remote.map((h) => h.item.id), ["a", "b"]);
	assert.equal(first.moments.size, 0);

	const inside = {
		results: [row("b", "moment", { momentCount: 1 }), row("c", "moment", { momentCount: 2, coverage: 0.9 })],
		moments: [moment("b"), moment("c"), moment("c")],
		coverageByFile: { "SharedStorage::a": { share: 0.8, durationSec: 60 }, "SharedStorage::c": { share: 0.9, durationSec: 30 } },
		coverageCounts: { mostly: 2, contains: 1 },
	};
	const both = searchAnswer(names as never, inside as never);
	assert.deepEqual(both.remote.map((h) => `${h.item.id}:${h.matchedOn}`), ["a:name", "b:transcript", "c:moment"]);
	assert.equal(both.remote[0].coverage, 0.8, "a named file gains its coverage");
	assert.equal(both.remote[1].momentCount, 1, "a file both found keeps one row and gains its moments");
	assert.equal(both.remote[2].momentCount, 2);
	assert.deepEqual(both.coverageCounts, { mostly: 2, contains: 1 });

	const hook = read("packages/actioneditor-editor/editor/SourceSearch.tsx");
	assert.match(hook, /pass: "moments"/, "the look inside files is its own request");
	assert.match(hook, /abort\.abort\(\)/, "a newer search aborts the one before");
	const route = read("app/api/media/search/route.ts");
	assert.match(route, /params\.get\("pass"\) === "moments"/);
	assert.match(route, /skipNames\s*\?\s*\(\[\] as MediaSearchResult\[\]\)\s*:\s*searchGhlLocations/, "the second step does not search names again");
});

test("the previewer reads one transcript, not the folder's, and offers to transcribe", () => {
	const route = read("app/api/external-transcripts/route.ts");
	assert.match(route, /searchParams\.get\("full"\)/);
	assert.doesNotMatch(route.match(/const LIGHT_COLUMNS =\s*"([^"]+)"/)?.[1] ?? "transcript_json", /transcript_json|clip_analysis_json|vision_frames/);
	const dialog = read("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.match(dialog, /qs\.set\("full"/);
	assert.match(dialog, /AbortSignal\.timeout\(TRANSCRIPT_LOOKUP_TIMEOUT_MS\)/, "a lookup that hangs ends as an error, not a spinner");
	assert.match(dialog, /api\/source-transcribe\/offload/);
	const pane = read("packages/actioneditor-editor/editor/SyncedTranscriptPane.tsx");
	assert.match(pane, /t\("noTranscriptForFile"\)/);
	assert.match(pane, /t\("retry"\)/);
	const copy = read("lib/i18n/messages/en/editorPanelsB.json");
	assert.match(copy, /"noTranscriptForFile": "No transcript for this file yet\."/);
});
