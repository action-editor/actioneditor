/**
 * Pasted shared links added to a library linked in place (lib/share/links.ts):
 * the dry run adds nothing, confirm writes one share_links row and library
 * rows whose url is our signed address, a second run skips what is there, and
 * a link password is kept encrypted. Supabase and S3 are faked.
 *
 * Run: npx tsx test/share-links-library.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET = "test-secret";
process.env.PUBLIC_APP_URL = "https://app.test";

type Row = Record<string, unknown>;

/** Just the query shapes lib/share/links.ts uses. */
function fakeSupabase() {
	const tables: Record<string, Row[]> = { share_links: [], library_items: [], pipeline_configs: [], library_folders: [] };
	function query(table: string) {
		const filters: Array<(r: Row) => boolean> = [];
		let pending: { kind: "insert" | "upsert"; rows: Row[] } | null = null;
		let deleting = false;
		let patch: Row | null = null;
		let countOnly = false;
		const run = (): Row[] => {
			if (pending) {
				const out: Row[] = [];
				for (const r of pending.rows) {
					const row: Row = { id: r.id ?? `id-${tables[table].length + 1}`, ...r };
					if (pending.kind === "upsert") {
						const at = tables[table].findIndex((x) => x.user_id === row.user_id && x.url === row.url);
						if (at >= 0) {
							tables[table][at] = { ...tables[table][at], ...r };
							out.push(tables[table][at]);
							continue;
						}
					}
					tables[table].push(row);
					out.push(row);
				}
				return out;
			}
			const hit = tables[table].filter((r) => filters.every((f) => f(r)));
			if (deleting) tables[table] = tables[table].filter((r) => !hit.includes(r));
			if (patch) for (const r of hit) Object.assign(r, patch);
			return hit;
		};
		const q = {
			select: (_c?: string, o?: { head?: boolean }) => ((countOnly = !!o?.head), q),
			like: (c: string, pat: string) => (filters.push((r) => String(r[c]).startsWith(pat.replace(/%$/, ""))), q),
			delete: () => ((deleting = true), q),
			order: () => q,
			limit: () => q,
			range: () => q,
			is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
			eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
			in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
			insert: (rows: Row | Row[]) => ((pending = { kind: "insert", rows: Array.isArray(rows) ? rows : [rows] }), q),
			upsert: (row: Row) => ((pending = { kind: "upsert", rows: [row] }), q),
			update: (p: Row) => ((patch = p), q),
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
			single: async () => ({ data: run()[0] ?? null, error: null }),
			then: (ok: (v: { data: Row[] | null; error: null; count: number }) => unknown) => {
				const rows = run();
				return Promise.resolve({ data: countOnly ? null : rows, error: null, count: rows.length }).then(ok);
			},
		};
		return q;
	}
	return { tables, client: { from: query } as never };
}

const listing = `<ListBucketResult><IsTruncated>false</IsTruncated>
<Contents><Key>clips/a.mp4</Key><Size>10</Size></Contents>
<Contents><Key>clips/notes.zip</Key><Size>3</Size></Contents>
<Contents><Key>clips/b.jpg</Key><Size>5</Size></Contents></ListBucketResult>`;

globalThis.fetch = (async (url: string) => {
	if (String(url).startsWith("https://open-media.s3.amazonaws.com/?list-type=2")) return new Response(listing);
	throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;

const lib = () => import("../lib/share/links");

test("dry run, confirm, then a re-run that adds nothing", async () => {
	const { addShareLinkToLibrary, libraryItemIdFromToken } = await lib();
	const db = fakeSupabase();
	const base = { supabase: db.client, userId: "u1", libraryId: "lib1", url: "s3://open-media/clips/" };

	const dry = await addShareLinkToLibrary(base);
	assert.equal(dry.dryRun, true);
	assert.equal(dry.fileCount, 2);
	assert.deepEqual(dry.skipped, [{ name: "notes.zip", reason: "not a video, audio, image or document file" }]);
	assert.equal(db.tables.share_links.length, 0);
	assert.equal(db.tables.library_items.length, 0);

	const done = await addShareLinkToLibrary({ ...base, confirm: true });
	assert.equal(done.added.length, 2);
	assert.equal(db.tables.share_links.length, 1);
	const row = db.tables.library_items[0];
	assert.equal(row.source, "share");
	assert.equal(row.source_id, `${done.shareLinkId}:clips/a.mp4`);
	const url = String(row.url);
	assert.ok(url.startsWith("https://app.test/api/share-links/file/"));
	assert.equal(libraryItemIdFromToken(url.split("/").pop() as string), row.id);
	assert.equal((row.source_meta as Row).linkedInPlace, true);
	// The files go in "Shared links/<title>", and the link remembers it was not recursive.
	const [top, child] = db.tables.library_folders;
	assert.equal(top.name, "Shared links");
	assert.equal(top.parent_id, null);
	assert.equal(child.parent_id, top.id);
	assert.equal(row.folder_id, child.id);
	assert.equal((db.tables.share_links[0].parsed as Row).recursive, false);

	const again = await addShareLinkToLibrary({ ...base, confirm: true });
	assert.equal(again.fileCount, 0);
	assert.equal(again.alreadyInLibrary, 2);
	assert.equal(db.tables.library_items.length, 2);
	assert.equal(db.tables.share_links.length, 1);
});

test("a forged or foreign token reads as no file", async () => {
	const { libraryItemIdFromToken, shareFileUrl } = await lib();
	const good = shareFileUrl("item-1").split("/").pop() as string;
	assert.equal(libraryItemIdFromToken(good), "item-1");
	const [payload] = good.split(".");
	assert.equal(libraryItemIdFromToken(`${payload}.AAAA`), null);
	assert.equal(libraryItemIdFromToken("not-a-token"), null);
});

test("link passwords are stored encrypted and read back", async () => {
	const { encryptLinkPassword, decryptLinkPassword } = await lib();
	const stored = encryptLinkPassword("hunter2");
	assert.ok(!stored.includes("hunter2"));
	assert.equal(decryptLinkPassword(stored), "hunter2");
});

test("readLinkedItem refuses rows that are not linked shares", async () => {
	const { readLinkedItem } = await lib();
	const db = fakeSupabase();
	db.tables.library_items.push({ id: "x", user_id: "u1", name: "a.mp4", source: "ghl", source_meta: {} });
	await assert.rejects(readLinkedItem(db.client, "x"), /no longer in the library/);
	await assert.rejects(readLinkedItem(db.client, "missing"), /no longer in the library/);
});

test("saved links list with their file counts; remove takes the files and pipeline selections with it", async () => {
	const { addShareLinkToLibrary, listShareLinks, removeShareLink, shareSelectedSourceId } = await lib();
	const db = fakeSupabase();
	const done = await addShareLinkToLibrary({ supabase: db.client, userId: "u1", libraryId: "lib1", url: "s3://open-media/clips/", confirm: true });
	const linkId = done.shareLinkId as string;
	db.tables.pipeline_configs = [
		{
			id: "p1",
			user_id: "u1",
			generation_settings: {
				other: 1,
				selectedFiles: {
					a: { provider: "Share", sourceId: shareSelectedSourceId(linkId), fileId: done.added[0].id },
					b: { provider: "HighLevel", sourceId: "loc", fileId: "m1" },
				},
			},
		},
	];
	db.tables.library_items.push({ id: "keep", user_id: "u1", source: "ghl", source_id: "m1" });

	const links = await listShareLinks(db.client, "u1");
	assert.equal(links.length, 1);
	assert.equal(links[0].fileCount, 2);
	assert.equal(await removeShareLink(db.client, "someone-else", linkId), null);

	const removed = await removeShareLink(db.client, "u1", linkId);
	assert.deepEqual(removed, { removedFiles: 2, pipelinesUpdated: 1 });
	assert.deepEqual(db.tables.library_items.map((r) => r.id), ["keep"]);
	assert.equal(db.tables.share_links.length, 0);
	const gen = db.tables.pipeline_configs[0].generation_settings as Row;
	assert.deepEqual(Object.keys(gen.selectedFiles as Row), ["b"]);
	assert.equal(gen.other, 1);
});

test("a page's own fetch is streamed; a video tag and servers get the redirect", async () => {
	const { shouldStreamShareRead } = await lib();
	const req = (mode?: string, q = "") => ({ url: `https://app.test/api/share-links/file/t${q}`, headers: new Headers(mode ? { "sec-fetch-mode": mode } : {}) });
	assert.equal(shouldStreamShareRead({ portable: true }, req()), false);
	assert.equal(shouldStreamShareRead({ portable: true }, req("no-cors")), false);
	assert.equal(shouldStreamShareRead({ portable: true }, req("cors")), true);
	assert.equal(shouldStreamShareRead({ portable: true }, req(undefined, "?stream=1")), true);
	assert.equal(shouldStreamShareRead({ portable: false }, req("no-cors")), true);
	// Drive's downloads refuse other sites' pages (CORP same-site): a video tag
	// is streamed too; a server and a link opened in a tab still redirect.
	const drive = { portable: true, crossSiteBlocked: true };
	assert.equal(shouldStreamShareRead(drive, req("no-cors")), true);
	assert.equal(shouldStreamShareRead(drive, req()), false);
	assert.equal(shouldStreamShareRead(drive, req("navigate")), false);
});

test("a link's files list by the folder they came from, for ticking in the Sources tab", async () => {
	const { listShareLinkFolder } = await lib();
	const db = fakeSupabase();
	db.tables.share_links.push({ id: "L1", user_id: "u1" });
	const item = (id: string, name: string, folderPath: string) =>
		db.tables.library_items.push({
			id,
			user_id: "u1",
			source: "share",
			source_id: `L1:${id}`,
			name,
			url: `https://app.test/f/${id}`,
			file_size: 10,
			mime_type: "video/mp4",
			source_meta: { folderPath },
		});
	item("a", "top.mp4", "");
	item("b", "one.mp4", "Interviews");
	item("c", "two.mp4", "Interviews/Raw");
	item("d", "three.mp4", "B-roll");

	const root = await listShareLinkFolder(db.client, "u1", "L1", "");
	assert.deepEqual(
		root?.folders.map((f) => [f.id, f.fileCount]),
		[
			["B-roll", 1],
			["Interviews", 2],
		],
	);
	assert.deepEqual(
		root?.files.map((f) => f.name),
		["top.mp4"],
	);
	const sub = await listShareLinkFolder(db.client, "u1", "L1", "Interviews");
	assert.deepEqual(
		sub?.folders.map((f) => f.id),
		["Interviews/Raw"],
	);
	assert.deepEqual(
		sub?.files.map((f) => f.id),
		["b"],
	);
	assert.equal(await listShareLinkFolder(db.client, "u2", "L1", ""), null, "someone else's link");
});

test("documents in a shared folder are linked in place as document sources", async () => {
	const { shareItemKind } = await import("../lib/storage/providers");
	assert.deepEqual(shareItemKind({ name: "Sample proposal template.pdf" }), { mediaType: "document" });
	assert.deepEqual(shareItemKind({ name: "Chat (5.15.2026).docx" }), { mediaType: "document" });
	assert.deepEqual(shareItemKind({ name: "deck", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }), {
		mediaType: "document",
	});
	assert.deepEqual(shareItemKind({ name: "notes.md" }), { mediaType: "document" });
	assert.deepEqual(shareItemKind({ name: "clip.mp4" }), { mediaType: "video" });
	assert.deepEqual(shareItemKind({ name: "big.pdf", size: 30 * 1024 * 1024 }), { skip: "a document over 25 MB" });
	assert.deepEqual(shareItemKind({ name: "archive.zip" }), { skip: "not a video, audio, image or document file" });
});

test("a linked document's address is readable by the document tools; a forged one is not", async () => {
	const { shareFileUrl } = await lib();
	const { isAllowedDocumentUrl } = await import("../lib/mcp/create-document");
	const url = shareFileUrl("item-1");
	assert.equal(isAllowedDocumentUrl(url), true);
	assert.equal(isAllowedDocumentUrl(`${url.slice(0, -4)}AAAA`), false, "a token we did not sign");
	assert.equal(isAllowedDocumentUrl(url.replace(new URL(url).origin, "https://evil.example")), false, "another host");
});
