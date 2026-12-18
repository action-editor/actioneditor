/**
 * Adding a folder is where a tool can do the most damage per call: 40 files, each
 * a hosted copy, against a project the agent guessed at. So `source_add_folder`
 * shows its work first — a manifest with real counts — and only ingests when told
 * to, one file at a time, reporting failures as failures.
 *
 * These tests hold that shape, plus the two traversal hazards behind it: a
 * provider that lists a folder as its own child (GHL does), and a folder big
 * enough that "add everything" has to stop somewhere.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mediaKindForFile } from "../lib/mcp/classify-media-link";
import {
	isLiveProvider,
	LIVE_PROVIDERS,
	type ListFolderOptions,
	NOT_YOUR_FOLDER,
	type ProviderItem,
	sharedFolderIsCallers,
	type WalkLimits,
	walkTree,
} from "../lib/mcp/provider-list";
import { generationTools } from "../lib/mcp/tools/generation";
import {
	FOLDER_ADD_BUDGET_MS,
	FOLDER_ADD_MAX_WALKED,
	FOLDER_ADD_NOT_STARTED,
	type FolderAddDeps,
	sourceTools,
} from "../lib/mcp/tools/sources";
import type { McpToolContext } from "../lib/mcp/types";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const addFolder = sourceTools.find((t) => t.name === "source_add_folder");
const browse = generationTools.find((t) => t.name === "provider_browse");

const file = (id: string, name = `${id}.mp4`): ProviderItem => ({
	id,
	type: "file",
	name,
	size: 1_000,
});
const folder = (id: string): ProviderItem => ({ id, type: "folder", name: id });

/** Lister over a fixed tree that records which folders were asked for. */
function tree(map: Record<string, ProviderItem[]>) {
	const asked: string[] = [];
	return {
		asked,
		list: (folderId: string) => {
			asked.push(folderId);
			return Promise.resolve(map[folderId] ?? []);
		},
	};
}

test("the bulk add runs on the server, so no tab has to be open", () => {
	assert.ok(addFolder, "source_add_folder exists");
	assert.equal(
		addFolder?.runtime,
		"server",
		"listing uses the account's stored OAuth tokens, not a browser session",
	);
	const props = addFolder?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.deepEqual(
		props.provider.enum,
		[...LIVE_PROVIDERS],
		"and it offers exactly the providers we can enumerate",
	);
	// Drive, Dropbox and S3 shared links go in as url (lib/share/links.ts),
	// so provider is no longer required.
	assert.match(String(props.url?.description), /Google Drive, Dropbox/);
	assert.doesNotMatch(String(props.url?.description), /\bBox\b/, "Box was removed");
	assert.ok(!((addFolder?.inputSchema.required as string[] | undefined) ?? []).includes("provider"));
	for (const p of LIVE_PROVIDERS) assert.ok(isLiveProvider(p));
	assert.equal(isLiveProvider("GoogleDrive"), false);
});

test("nothing is added until the user has seen the numbers", () => {
	const props = addFolder?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.ok(props.confirm, "confirm is declared");
	assert.match(
		String(props.confirm.description),
		/dry run/i,
		"and omitting it is the safe direction",
	);
	assert.ok(
		!((addFolder?.inputSchema.required as string[] | undefined) ?? []).includes("confirm"),
		"so the default path cannot ingest by accident",
	);

	const src = read("lib/mcp/tools/sources.ts");
	assert.ok(
		/if \(!confirm\) \{[\s\S]{0,400}dryRun: true/.test(src),
		"the dry run returns before any insert",
	);
	// A count and a size are what makes the question answerable.
	assert.ok(
		/askUser:[\s\S]{0,200}Add \$\{manifest\.length\} file\(s\) \(\$\{\(totalBytes/.test(
			src,
		),
		"the manifest is phrased as a question with the count and total size in it",
	);
	assert.ok(
		/manifest\.length === 0[\s\S]{0,200}no media files to add/.test(src),
		"an empty folder says so instead of reporting a successful add of nothing",
	);
	const out = addFolder?.outputSchema?.properties as Record<string, unknown>;
	for (const key of ["added", "skipped", "failed", "truncated"]) {
		assert.ok(out?.[key], `${key} is part of the advertised result`);
	}
});

test("a partial failure reads as a partial failure", () => {
	const src = read("lib/mcp/tools/sources.ts");
	assert.ok(
		/for \(const \{ item, mediaType \} of pending\) \{[\s\S]{0,2000}catch \(e\) \{[\s\S]{0,200}failed\.push/.test(
			src,
		),
		"one file failing does not abandon the rest, and is recorded",
	);
	assert.ok(
		/failed\.length > 0[\s\S]{0,400}askUser: `\$\{added\.length\} file\(s\) were added and \$\{failed\.length\} failed/.test(
			src,
		),
		"and the caller is told the split rather than a bare ok",
	);
	// Serial, not Promise.all: each import is a whole video through our storage.
	assert.ok(
		!/Promise\.all\([\s\S]{0,120}importMediaLinkServerSide/.test(src),
		"files are imported one at a time",
	);
});

test("re-running finishes the job instead of doubling it", () => {
	const src = read("lib/mcp/tools/sources.ts");
	assert.ok(
		/from\("library_items"\)[\s\S]{0,200}\.in\(\s*"source_id",/.test(src),
		"existing rows are looked up by the PROVIDER's file id",
	);
	assert.ok(
		/Already in your library/.test(src),
		"and a file already there is skipped, not re-imported",
	);
	assert.ok(
		/source_id: item\.id,/.test(src),
		"which only works because the row stores that id",
	);
});

test("a folder listed as its own child does not become an endless walk", async () => {
	// GHL has answered with the parent folder among its children. Without the
	// visited set that is not a wrong count, it's a walk that never returns.
	const t = tree({
		root: [folder("root"), folder("a"), file("f1")],
		a: [folder("root"), file("f2")],
	});
	const res = await walkTree("root", t.list, { recursive: true });
	assert.deepEqual(
		res.files.map((f) => f.id),
		["f1", "f2"],
	);
	assert.deepEqual(
		t.asked,
		["root", "a"],
		"each folder is listed exactly once",
	);
	assert.equal(res.truncated, false);
});

test("subfolders are only walked when asked for", async () => {
	const t = tree({ root: [folder("a"), file("f1")], a: [file("f2")] });
	const shallow = await walkTree("root", t.list, {});
	assert.deepEqual(
		shallow.files.map((f) => f.id),
		["f1"],
	);
	assert.deepEqual(t.asked, ["root"], "the subfolder is never fetched");
});

test("a folder bigger than the cap stops and says so", async () => {
	const many = Array.from({ length: 10 }, (_, i) => file(`f${i}`));
	const capped = await walkTree("root", tree({ root: many }).list, {
		maxFiles: 4,
	});
	assert.equal(capped.files.length, 4);
	assert.equal(capped.truncated, true, "so the caller knows to run it again");

	// Deep trees are bounded too, or one bad share walks someone's whole drive.
	const deep: Record<string, ProviderItem[]> = {};
	for (let i = 0; i < 10; i++)
		deep[`d${i}`] = [folder(`d${i + 1}`), file(`f${i}`)];
	const t = tree(deep);
	const bounded = await walkTree("d0", t.list, {
		recursive: true,
		maxFolders: 3,
	});
	assert.equal(bounded.foldersVisited, 3);
	assert.equal(bounded.truncated, true);
	assert.equal(t.asked.length, 3);

	const props = addFolder?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.equal(props.maxFiles.default, 100, "the schema states the default cap");
	assert.match(
		read("lib/mcp/tools/sources.ts"),
		/Math\.min\(\s*Math\.max\(optNumber\(args, "maxFiles"\) \?\? 100, 1\),\s*500,\s*\)/,
		"and a caller cannot ask for an unbounded run",
	);
});

test("only real media is offered, and the rest is skipped rather than failed", () => {
	assert.equal(mediaKindForFile("a.mp4"), "video");
	assert.equal(mediaKindForFile("a.MOV"), "video");
	assert.equal(mediaKindForFile("a.mp3"), "audio");
	assert.equal(mediaKindForFile("a.png"), "image");
	assert.equal(mediaKindForFile("notes.pdf"), undefined);
	// With no content type the name is all there is; HighLevel reports one,
	// and it wins over a misleading extension.
	assert.equal(mediaKindForFile("clip", "video/mp4"), "video");
	assert.equal(mediaKindForFile("clip.mp4", "video/quicktime"), "video");
	assert.equal(mediaKindForFile("song.mp4", "audio/mp4"), "audio");

	assert.ok(
		/Not a video, audio, or image file/.test(read("lib/mcp/tools/sources.ts")),
		"a PDF in the folder is a skip, not an error",
	);
});

test("provider_browse stays on the user's desktop browser", () => {
	assert.match(browse?.description ?? "", /desktop browser/);
	assert.match(read("lib/mcp/desktop-only.ts"), /provider_browse/);
	assert.match(read("lib/mcp/relay.ts"), /isDesktopOnlyTool/);
});

test("provider_browse advertises what the routes actually return", () => {
	// It claimed { folders, files }; all three browse routes answer { items } with a
	// type per entry, so a client coded to the schema found neither key.
	// The schema is anyOf[ result, running-job-handle ]; the result branch is first.
	const branches = (
		browse?.outputSchema as {
			anyOf?: Array<{ properties?: Record<string, unknown> }>;
		}
	)?.anyOf;
	const shape = branches?.[0]?.properties as Record<string, unknown>;
	assert.ok(shape?.items, "items is the documented key");
	assert.ok(
		!shape.folders && !shape.files,
		"the split that never existed is gone",
	);
	const entry = (
		shape.items as { items?: { properties?: Record<string, unknown> } }
	).items?.properties;
	assert.deepEqual((entry?.type as { enum?: string[] })?.enum, [
		"folder",
		"file",
	]);
	assert.match(
		String(browse?.description),
		/type: 'folder' \| 'file'/,
		"and the description says how to tell them apart",
	);
	assert.match(
		String(browse?.description),
		/source_add_folder/,
		"with a pointer to the bulk path, which needs no tab",
	);

	for (const route of ["integrations/highlevel/routes/media/browse-shared.ts"]) {
		assert.ok(/items,/.test(read(route)), `${route} returns items`);
	}
});

test("bulk selection is one write, not one per file", () => {
	const src = read("lib/mcp/tools/sources.ts");
	// selectedFiles is a single JSON column: N read-modify-writes race and the
	// last one wins, silently dropping the other files from the pipeline.
	assert.ok(
		/async function selectFilesForPipeline[\s\S]{0,900}for \(const f of opts\.files\)[\s\S]{0,400}\.update\(\{/.test(
			src,
		),
		"every file is merged into one update",
	);
	assert.ok(
		/selectedFileCompositeKey\(n\.sourceId, f\.fileId\)/.test(src),
		"using the same canonical key format source_select_for_pipeline writes",
	);
	assert.ok(
		/provider === "SharedStorage" \? "__shared_storage__"/.test(src),
		"and the sentinel the picker expects for shared storage",
	);
});

// ── The confirm's time budget ───────────────────────────────────────────────

const PROJECT = "project-1";
const ME = "user-1";

/** source_add_folder's handler, given the stand-ins its third argument takes. */
const runAddFolder = addFolder?.handler as unknown as (
	args: Record<string, unknown>,
	ctx: McpToolContext,
	deps: FolderAddDeps,
) => Promise<Record<string, unknown>>;

/**
 * A project the caller owns and its media library, in memory: the reads and
 * writes source_add_folder makes. `rows` is the library.
 */
function projectLibrary() {
	const rows: Array<Record<string, unknown>> = [];
	const from = (table: string) => {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		let values: Record<string, unknown> = {};
		const builder = {
			select: () => builder,
			eq: (c: string, v: unknown) => {
				filters.push((r) => r[c] === v);
				return builder;
			},
			in: (c: string, vs: unknown[]) => {
				filters.push((r) => vs.includes(r[c]));
				return builder;
			},
			insert: (v: Record<string, unknown>) => {
				values = v;
				return builder;
			},
			maybeSingle: async () => ({
				data: table === "projects" ? { id: PROJECT, owner_id: ME } : table === "project_members" ? { role: "owner" } : null,
				error: null,
			}),
			single: async () => {
				// The library lookup: this account's library is PROJECT.
				if (table === "users") return { data: { library_id: PROJECT }, error: null };
				const row: Record<string, unknown> = { id: `item-${rows.length + 1}`, ...values };
				rows.push(row);
				return { data: { id: row.id, name: row.name, media_type: row.media_type, url: row.url }, error: null };
			},
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
				Promise.resolve({ data: rows.filter((r) => filters.every((f) => f(r))), error: null }).then(ok, bad),
		};
		return builder;
	};
	return { rows, ctx: { userId: ME, supabase: { from } as never } as McpToolContext };
}

/**
 * A HighLevel folder of `names` (.mp4 each), on a clock that the walk moves on
 * `walkMs` and each copy `copyMs`. `copied` holds the files copied, in order;
 * the copies of the files named in `failing` fail once their time has passed.
 */
function slowFolder(names: string[], o: { walkMs?: number; copyMs: number; failing?: string[] }) {
	const clock = { now: Date.parse("2026-11-18T12:00:00.000Z") };
	const copied: string[] = [];
	const files = names.map((id) => ({ ...file(id), url: `https://cdn.example.com/${id}.mp4` }));
	const deps: FolderAddDeps = {
		walkProviderFolder: async () => {
			clock.now += o.walkMs ?? 0;
			return { files, foldersVisited: 1, truncated: false };
		},
		verifyMediaLink: (async (url: string) => ({ url, contentType: "video/mp4", sizeBytes: 1_000 })) as never,
		importMediaLinkServerSide: async ({ filename }) => {
			copied.push(String(filename));
			clock.now += o.copyMs;
			if (o.failing?.includes(String(filename))) throw new Error("the read timed out");
			return { url: `https://assets.cdn.filesafe.space/loc/media/${filename}`, hosted: true, mediaId: `m-${filename}` };
		},
		now: () => clock.now,
	};
	return { deps, copied };
}

test(`a confirm starts no file after ${FOLDER_ADD_BUDGET_MS / 1000} s; the rest come back as not started, with the call that adds them`, async () => {
	assert.equal(FOLDER_ADD_BUDGET_MS, 200_000);
	// Each copy takes 70 s: f1 starts at 0 s, f2 at 70 s, f3 at 140 s and runs to 210 s; f4 does not start.
	const lib = projectLibrary();
	const folder = slowFolder(["f1", "f2", "f3", "f4", "f5"], { copyMs: 70_000 });
	const args = { provider: "HighLevel", sourceId: "loc-1", folderId: "folder-1", projectId: PROJECT, targetFolderId: "lib-folder", confirm: true };
	const first = await runAddFolder(args, lib.ctx, folder.deps);
	assert.deepEqual(folder.copied, ["f1.mp4", "f2.mp4", "f3.mp4"]);
	assert.deepEqual([first.fileCount, first.notStarted, first.failed], [3, 2, []]);
	assert.deepEqual(first.skipped, [
		{ name: "f4.mp4", reason: FOLDER_ADD_NOT_STARTED },
		{ name: "f5.mp4", reason: FOLDER_ADD_NOT_STARTED },
	]);
	const next = first.nextStep as { tool: string; label: string; args: Record<string, unknown>; askUser?: string };
	assert.equal(next.tool, "source_add_folder");
	assert.deepEqual(next.args, { ...args, recursive: false }, "the same arguments");
	assert.equal(next.askUser, undefined, "the user said yes to these files already: no question, just the call");
	assert.match(next.label, /adds the 2 file\(s\) this call ran out of time for, and skips the files already added/);
	assert.deepEqual(lib.rows.map((r) => [r.source_id, r.folder_id]), [["f1", "lib-folder"], ["f2", "lib-folder"], ["f3", "lib-folder"]]);

	// That call: what was added is skipped, and the rest is added.
	const second = await runAddFolder(next.args, lib.ctx, folder.deps);
	assert.deepEqual(folder.copied, ["f1.mp4", "f2.mp4", "f3.mp4", "f4.mp4", "f5.mp4"]);
	assert.deepEqual([second.fileCount, second.notStarted, second.failed, second.nextStep], [2, 0, [], undefined]);
	assert.deepEqual(second.skipped, ["f1.mp4", "f2.mp4", "f3.mp4"].map((name) => ({ name, reason: "Already in your library" })));
	assert.deepEqual(lib.rows.map((r) => r.source_id), ["f1", "f2", "f3", "f4", "f5"]);

	// The budget counts from the call's start, the folder's walk too; a file at exactly 200 s still starts.
	const late = slowFolder(["g1", "g2", "g3", "g4"], { walkMs: 140_000, copyMs: 30_000 });
	const out = await runAddFolder({ ...args, maxFiles: 50 }, projectLibrary().ctx, late.deps);
	assert.deepEqual(late.copied, ["g1.mp4", "g2.mp4", "g3.mp4"]);
	assert.equal(out.notStarted, 1);
	assert.equal((out.nextStep as { args: Record<string, unknown> }).args.maxFiles, 50, "a cap the caller gave is passed on");
});

test("a call that ran out of time asks the user first when a file failed or none was added, so calling again cannot repeat itself unasked", async () => {
	const args = { provider: "HighLevel", sourceId: "loc-1", projectId: PROJECT, confirm: true };
	// h1 fails at 70 s, h2 and h3 are added by 210 s, h4 is not started; a call again would start with h1.
	const failing = slowFolder(["h1", "h2", "h3", "h4"], { copyMs: 70_000, failing: ["h1.mp4"] });
	const out = await runAddFolder(args, projectLibrary().ctx, failing.deps);
	assert.deepEqual([out.fileCount, out.notStarted, out.failed], [2, 1, [{ name: "h1.mp4", reason: "the read timed out" }]]);
	const next = out.nextStep as { tool: string; label: string; args: Record<string, unknown>; askUser?: string };
	assert.equal(next.tool, "source_add_folder");
	assert.deepEqual(next.args, { ...args, recursive: false });
	assert.match(next.label, /adds the 1 file\(s\) this call ran out of time for and tries the 1 that failed again/);
	assert.equal(
		next.askUser,
		"2 file(s) were added, 1 failed and 1 not started before this call ran out of time. Calling again skips what already landed and tries the rest — say the word and I'll go on.",
	);

	// Reading the folder took the whole budget: nothing was started.
	const slowWalk = slowFolder(["k1", "k2"], { walkMs: FOLDER_ADD_BUDGET_MS + 1, copyMs: 1_000 });
	const none = await runAddFolder(args, projectLibrary().ctx, slowWalk.deps);
	assert.deepEqual([slowWalk.copied, none.fileCount, none.notStarted], [[], 0, 2]);
	assert.match((none.nextStep as { askUser?: string }).askUser ?? "", /^0 file\(s\) were added and 2 not started before this call ran out of time\./);
});

// ── The cap counts files still to add ───────────────────────────────────────

const videos = (...ids: string[]) => ids.map((id) => file(id));

/**
 * A HighLevel folder of `items` that the real walk reads, with the limits
 * source_add_folder gives it; `maxWalked` stands in for the call's own bound
 * on files read, so a few files can reach it. `walks` holds the limits each
 * call gave, `copied` the files copied, in order; the copies of the files
 * named in `failing` fail.
 */
function walkedFolder(items: ProviderItem[], o: { maxWalked?: number; failing?: string[] } = {}) {
	const files = items.map((f) => ({ ...f, url: `https://cdn.example.com/${f.name}` }));
	const walks: Array<ListFolderOptions & WalkLimits> = [];
	const copied: string[] = [];
	const deps: FolderAddDeps = {
		walkProviderFolder: (opts) => {
			walks.push(opts);
			return walkTree(opts.folderId ?? "", async () => files, { ...opts, ...(o.maxWalked ? { maxWalked: o.maxWalked } : {}) });
		},
		verifyMediaLink: (async (url: string) => ({ url, contentType: "video/mp4", sizeBytes: 1_000 })) as never,
		importMediaLinkServerSide: async ({ filename }) => {
			copied.push(String(filename));
			if (o.failing?.includes(String(filename))) throw new Error("the read timed out");
			return { url: `https://assets.cdn.filesafe.space/loc/media/${filename}`, hosted: true, mediaId: `m-${filename}` };
		},
		now: () => 0,
	};
	return { deps, copied, walks };
}

test("a folder past maxFiles is added over several calls: the cap counts files still to add, not files read", async () => {
	// Every call used to read the same first maxFiles files, find them added and stop, so the rest were never reached.
	const lib = projectLibrary();
	const folder = walkedFolder(videos("f1", "f2", "f3", "f4", "f5"));
	const args = { provider: "HighLevel", sourceId: "loc-1", folderId: "folder-1", projectId: PROJECT, maxFiles: 3, confirm: true };
	const first = await runAddFolder(args, lib.ctx, folder.deps);
	assert.deepEqual(folder.copied, ["f1.mp4", "f2.mp4", "f3.mp4"]);
	assert.deepEqual([first.fileCount, first.alreadyInLibrary, first.truncated, first.notStarted], [3, 0, true, 0]);
	const next = first.nextStep as { tool: string; label: string; args: Record<string, unknown>; askUser?: string } | undefined;
	assert.equal(next?.tool, "source_add_folder", "files are left past the cap, so the call that adds them comes back");
	assert.deepEqual(next?.args, { ...args, recursive: false });
	assert.equal(next?.askUser, undefined, "the user said yes to the folder, and each such call leaves fewer files");
	assert.match(next?.label ?? "", /adds the files past this call's maxFiles, and skips the files already added/);

	const second = await runAddFolder(next?.args ?? args, lib.ctx, folder.deps);
	assert.deepEqual(folder.copied, ["f1.mp4", "f2.mp4", "f3.mp4", "f4.mp4", "f5.mp4"]);
	assert.deepEqual([second.fileCount, second.alreadyInLibrary, second.truncated, second.nextStep], [2, 3, false, undefined]);
	assert.deepEqual(second.skipped, ["f1.mp4", "f2.mp4", "f3.mp4"].map((name) => ({ name, reason: "Already in your library" })));

	const third = await runAddFolder(args, lib.ctx, folder.deps);
	assert.equal(folder.copied.length, 5, "nothing is copied twice");
	assert.deepEqual([third.fileCount, third.alreadyInLibrary, third.truncated, third.nextStep], [0, 5, false, undefined]);
	assert.deepEqual(lib.rows.map((r) => r.source_id), ["f1", "f2", "f3", "f4", "f5"]);
});

test("past the cap, a call that failed a file asks the user before going on, so a file that always fails cannot repeat unasked", async () => {
	const folder = walkedFolder(videos("f1", "f2", "f3"), { failing: ["f1.mp4"] });
	const out = await runAddFolder({ provider: "HighLevel", sourceId: "loc-1", projectId: PROJECT, maxFiles: 2, confirm: true }, projectLibrary().ctx, folder.deps);
	assert.deepEqual([out.fileCount, out.truncated, out.failed], [1, true, [{ name: "f1.mp4", reason: "the read timed out" }]]);
	const next = out.nextStep as { label: string; askUser?: string };
	assert.match(next.label, /adds the files past this call's maxFiles and tries the 1 that failed again, and skips the files already added/);
	assert.equal(
		next.askUser,
		"1 file(s) were added, 1 failed and more are left past this call's maxFiles. Calling again skips what already landed and tries the rest — say the word and I'll go on.",
	);
});

test("the dry run's numbers are the confirm's: files to add now, files already there, and whether more remain", async () => {
	const lib = projectLibrary();
	// A PDF among the videos is read and skipped, and takes no place under the cap.
	const folder = walkedFolder([file("f1"), file("f2"), file("doc", "notes.pdf"), file("f3"), file("f4"), file("f5")]);
	const args = { provider: "HighLevel", sourceId: "loc-1", folderId: "folder-1", projectId: PROJECT, maxFiles: 3 };
	const ids = (out: Record<string, unknown>) => (out.files as Array<{ fileId: string }>).map((f) => f.fileId);

	const before = await runAddFolder(args, lib.ctx, folder.deps);
	assert.equal(before.dryRun, true);
	assert.deepEqual([before.fileCount, before.alreadyInLibrary, before.truncated], [3, 0, true]);
	assert.deepEqual(ids(before), ["f1", "f2", "f3"]);
	assert.deepEqual(before.skipped, [{ name: "notes.pdf", reason: "Not a video, audio, or image file" }]);
	assert.deepEqual(folder.copied, [], "a dry run copies nothing");
	const ask = before.nextStep as { tool: string; args: Record<string, unknown>; askUser: string };
	assert.deepEqual(ask.args, { ...args, recursive: false, confirm: true }, "the confirm it offers keeps the caller's maxFiles");
	assert.equal(ask.askUser, "Add 3 file(s) (0.00 GB) from this folder to the project? The folder may hold more than this call will take — run it again afterwards for the rest.");

	const confirmed = await runAddFolder(ask.args, lib.ctx, folder.deps);
	assert.deepEqual([confirmed.fileCount, confirmed.alreadyInLibrary, confirmed.truncated], [3, 0, true]);
	assert.deepEqual(folder.copied, ["f1.mp4", "f2.mp4", "f3.mp4"]);

	const after = await runAddFolder(args, lib.ctx, folder.deps);
	assert.deepEqual([after.fileCount, after.alreadyInLibrary, after.truncated], [2, 3, false]);
	assert.deepEqual(ids(after), ["f4", "f5"]);
	assert.equal((after.nextStep as { askUser: string }).askUser, "Add 2 file(s) (0.00 GB) from this folder to the project?");

	const done = await runAddFolder({ ...args, confirm: true }, lib.ctx, folder.deps);
	assert.deepEqual([done.fileCount, done.alreadyInLibrary, done.truncated], [2, 3, false]);
	assert.deepEqual(folder.copied, ["f1.mp4", "f2.mp4", "f3.mp4", "f4.mp4", "f5.mp4"]);

	const out = addFolder?.outputSchema?.properties as Record<string, unknown>;
	for (const key of ["alreadyInLibrary", "walkLimitReached", "skippedNotListed"]) {
		assert.ok(out?.[key], `${key} is part of the advertised result`);
	}
});

test("a folder past what one call reads says more may remain, and offers no call that cannot reach it", async () => {
	assert.equal(FOLDER_ADD_MAX_WALKED, 10_000);
	// One call reads 4 files here, with a cap of 2.
	const lib = projectLibrary();
	const folder = walkedFolder(videos("f1", "f2", "f3", "f4", "f5", "f6"), { maxWalked: 4 });
	const args = { provider: "HighLevel", sourceId: "loc-1", folderId: "folder-1", projectId: PROJECT, maxFiles: 2, confirm: true };
	const first = await runAddFolder(args, lib.ctx, folder.deps);
	assert.equal(folder.walks[0]?.maxWalked, FOLDER_ADD_MAX_WALKED, "the call bounds what its walk reads");
	assert.deepEqual([first.fileCount, first.truncated, first.walkLimitReached], [2, true, undefined]);
	assert.equal((first.nextStep as { tool?: string } | undefined)?.tool, "source_add_folder", "f3 is past the cap, and in reach");

	// The next call reads f1 and f2 (added), adds f3 and f4, and stops reading there; its dry run says so.
	const plan = await runAddFolder({ ...args, confirm: false }, lib.ctx, folder.deps);
	assert.deepEqual([plan.fileCount, plan.alreadyInLibrary, plan.truncated, plan.walkLimitReached], [2, 2, true, true]);
	assert.equal(
		(plan.nextStep as { askUser: string }).askUser,
		"Add 2 file(s) (0.00 GB) from this folder to the project? One call reads 4 files and no further: add a subfolder on its own for the files past them.",
	);
	const second = await runAddFolder(args, lib.ctx, folder.deps);
	assert.deepEqual(folder.copied, ["f1.mp4", "f2.mp4", "f3.mp4", "f4.mp4"]);
	assert.deepEqual([second.fileCount, second.truncated, second.walkLimitReached, second.nextStep], [2, true, true, undefined]);

	const dry = await runAddFolder({ ...args, confirm: false }, lib.ctx, folder.deps);
	assert.deepEqual([dry.fileCount, dry.alreadyInLibrary, dry.truncated, dry.walkLimitReached], [0, 4, true, true]);
	assert.equal(
		(dry.nextStep as { askUser: string }).askUser,
		"That folder has no media files to add in the 4 files one call reads; files past them are reached only by adding a subfolder on its own. Point me at a different folder, or use account_upload_link so the user can upload.",
	);
});

test("a walk counts only the files asked for, reads past the rest, and lists no folder more once it has maxFiles", async () => {
	const t = tree({ root: [file("a1"), file("a2"), file("n1"), file("n2"), file("n3")] });
	const asked: string[][] = [];
	// The a files are added already: the walk reads past them to the n files.
	const counts = async (files: ProviderItem[]) => {
		asked.push(files.map((f) => f.id));
		return new Set(files.filter((f) => f.id.startsWith("n")).map((f) => f.id));
	};
	const capped = await walkTree("root", t.list, { maxFiles: 2, counts });
	assert.deepEqual(capped.files.map((f) => f.id), ["a1", "a2", "n1", "n2"]);
	assert.deepEqual([capped.truncated, capped.stoppedBy], [true, "maxFiles"], "n3 is past the cap");
	const bounded = await walkTree("root", t.list, { maxFiles: 2, counts, maxWalked: 3 });
	assert.deepEqual(bounded.files.map((f) => f.id), ["a1", "a2", "n1"]);
	assert.deepEqual([bounded.truncated, bounded.stoppedBy], [true, "maxWalked"]);
	assert.deepEqual(asked[asked.length - 1], ["a1", "a2", "n1"], "it asks only about files it can still return");

	// A subfolder of added files is read through to the next. Once the walk has
	// maxFiles it lists no further folder: that would only say whether there is more.
	const deep = tree({ root: [folder("a"), folder("b"), folder("c")], a: [file("a1")], b: [file("n1"), file("n2")], c: [file("n3")] });
	const walked = await walkTree("root", deep.list, { recursive: true, maxFiles: 2, counts });
	assert.deepEqual(walked.files.map((f) => f.id), ["a1", "n1", "n2"]);
	assert.deepEqual(deep.asked, ["root", "a", "b"], "c is not listed");
	assert.deepEqual([walked.truncated, walked.stoppedBy], [true, "maxFiles"]);
	const whole = await walkTree("root", deep.list, { recursive: true, maxFiles: 3, counts });
	assert.deepEqual([whole.files.length, whole.truncated, whole.stoppedBy], [4, false, undefined]);
	const shallow = await walkTree("root", deep.list, { recursive: true, maxFiles: 3, counts, maxFolders: 2 });
	assert.deepEqual([shallow.files.map((f) => f.id), shallow.stoppedBy], [["a1"], "maxFolders"], "the folder bound is told apart from the cap");
});

test("skipped lists at most maxFiles of the files passed over, and counts the rest", async () => {
	const folder = walkedFolder([file("d1", "a.pdf"), file("d2", "b.pdf"), file("d3", "c.pdf"), file("v1")]);
	const out = await runAddFolder({ provider: "HighLevel", sourceId: "loc-1", projectId: PROJECT, maxFiles: 2 }, projectLibrary().ctx, folder.deps);
	assert.deepEqual([out.fileCount, out.skippedNotListed], [1, 1]);
	assert.deepEqual((out.skipped as Array<{ name: string }>).map((s) => s.name), ["a.pdf", "b.pdf"]);
});

test("a library that cannot be read stops the call, where reading it as empty would add every file again", async () => {
	const lib = projectLibrary();
	const from = (lib.ctx.supabase as unknown as { from: (table: string) => unknown }).from;
	const failed = { data: null, error: { message: "canceling statement due to statement timeout" } };
	const broken = {
		select: () => broken,
		eq: () => broken,
		in: () => broken,
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
		then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(failed).then(ok, bad),
	};
	const ctx = { ...lib.ctx, supabase: { from: (table: string) => (table === "library_items" ? broken : from(table)) } as never };
	const folder = walkedFolder(videos("f1"));
	await assert.rejects(
		runAddFolder({ provider: "HighLevel", sourceId: "loc-1", projectId: PROJECT, confirm: true }, ctx, folder.deps),
		/Could not read your library: canceling statement due to statement timeout/,
	);
	assert.deepEqual(folder.copied, []);
});

test("source_add_folder nextStep includes the required step field", () => {
	// Live audit: dry-run failed outputSchema validation because nextStep
	// omitted `step`, which NEXT_STEP_SCHEMA requires.
	const src = read("lib/mcp/tools/sources.ts");
	const dry = src.indexOf('label: "Ask the user, then add these files"');
	assert.ok(dry > 0, "dry-run nextStep is still there");
	assert.ok(
		/step:\s*1/.test(src.slice(dry - 120, dry)),
		"dry-run nextStep carries step",
	);
	const retry = src.indexOf('label: "Tell the user which files did not make it"');
	assert.ok(retry > 0, "retry nextStep is still there");
	assert.ok(
		/step:\s*2/.test(src.slice(retry - 120, retry)),
		"retry nextStep carries step",
	);
});

test("a My Files folder id is listed only when it is in the caller's own tree", async () => {
	// Every account's folder sits in one HighLevel location, and HighLevel lists
	// whichever id it is given. This check is all that stands between a guessed
	// id and another account's files.
	const tree: Record<string, string[]> = { "my-root": ["mine-sub"], "my-copy": ["copy-sub"], "their-root": ["their-sub"] };
	const asked: string[] = [];
	const deps = {
		copies: (async () => ["my-copy"]) as never,
		inTree: (async (o: { rootFolderId: string; folderId: string }) => {
			asked.push(`${o.rootFolderId}>${o.folderId}`);
			return (tree[o.rootFolderId] ?? []).includes(o.folderId);
		}) as never,
	};
	const check = (folderId: string) =>
		sharedFolderIsCallers({ supabase: {} as never, userId: "me", token: "tok", rootFolderId: "my-root", folderId }, deps);

	assert.equal(await check(""), true, "no folder id means the caller's root");
	assert.equal(await check("my-root"), true);
	assert.equal(asked.length, 0, "the root itself needs no lookup");
	assert.equal(await check("mine-sub"), true);
	assert.equal(await check("my-copy"), true, "HighLevel's duplicate of their folder is theirs");
	assert.equal(await check("copy-sub"), true, "and so is a folder inside it");
	assert.equal(await check("their-root"), false, "another account's folder is refused");
	assert.equal(await check("their-sub"), false);
	assert.equal(await check("campaigns"), false, "the folder that holds every campaign's media is not listable");
});

test("the listing refuses before it reads, and a walk checks only the folder it was given", () => {
	const src = read("lib/mcp/provider-list.ts");
	const refuse = src.indexOf("throw new ProviderListError(NOT_YOUR_FOLDER, 403)");
	const list = src.indexOf("return listGhlFolder(token, requireSharedGhlLocationId(), folderId || root");
	assert.ok(refuse > 0 && list > refuse, "the check comes before the HighLevel listing");
	assert.match(src, /reachedFromChecked: folderId !== start/, "folders found inside a checked folder are not checked again");
	assert.match(src, /!opts\.reachedFromChecked &&/);
	assert.match(NOT_YOUR_FOLDER, /added one at a time/, "the refusal says how shared files are added");
	// The dry run reads the provider now; the confirm may read what it saved.
	assert.match(read("lib/mcp/tools/sources.ts"), /fresh: !confirm,/);
});

test("the Sources tab has a Refresh that reads HighLevel now", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /browseSource\(provider, srcId, currentFolderId, true\)/);
	assert.match(tab, /onClick=\{\(\) => void refreshCurrentFolder\(src\.provider, src\.id\)\}/);
	assert.ok(tab.includes('if (fresh && offset === 0) params.set("refresh", "1");'));
});

test("the file picker has a Refresh too", () => {
	const picker = read("packages/actioneditor-editor/editor/LibraryFilePicker.tsx");
	assert.ok(picker.includes('if (fresh && offset === 0 && (src.kind === "shared" || src.kind === "ghl")) qs.set("refresh", "1");'));
	assert.match(picker, /onClick=\{\(\) => void browseTo\(active, currentFolderId, true\)\}/);
});
