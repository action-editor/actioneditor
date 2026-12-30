/**
 * Template re-hosting makes one copy of a file, and a save leaves one
 * thumbnail (found 2026-12-14 on the live site: 1,484 copies of one test
 * picture and 1,363 thumbnails of one template).
 *
 *   - A template opened again before it was saved is answered with the copy
 *     made the first time; so is another template using the same file.
 *   - Two requests for the same file at once make one copy between them.
 *   - A copy its owner has since deleted is not handed out.
 *   - An upload Supabase took because the store failed is not copied from.
 *   - The thumbnail before the new one is removed, when it is this
 *     template's own upload and nothing else shows it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaColumn, schemaHasRls, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";
import { ensureGhlUrlForTemplate, type RehostDeps } from "../lib/my-files/upload";
import type { AccountStore } from "../lib/storage/account/types";
import type { AccountUploadResult } from "../lib/storage/account-upload-result";
import type { SupabaseClient } from "@supabase/supabase-js";
import { claimCopy, COPY_CLAIM_STALE_MS, type CopyClaim, releaseCopyClaim } from "../lib/storage/copy-claim";
import { copiedFromKey, TEMPLATE_THUMBNAIL_KIND } from "../lib/storage/object-ledger";
import { isThumbnailNameOf, removeReplacedThumbnail } from "../lib/template/thumbnail-cleanup";

const U = "11111111-2222-4333-8444-555555555555";
const BASE = "https://proj.supabase.co";
const POST_MEDIA = `${BASE}/storage/v1/object/public/post-media`;
const INCLUDED = `${POST_MEDIA}/${U}/included/logo.png`;

process.env.PUBLIC_SUPABASE_URL = BASE;
delete process.env.SOURCE_IDENTITY_WRITE;

/** The ledger's part in re-hosting, and an upload that answers a new HighLevel address each time. */
function world(opts: { uploadTo?: (n: number) => AccountUploadResult; uploadDelayMs?: number } = {}) {
	const copies = new Map<string, string[]>();
	const gone = new Set<string>();
	let uploads = 0;
	const deps: RehostDeps = {
		uploadForUser: async () => {
			const n = ++uploads;
			if (opts.uploadDelayMs) await new Promise((r) => setTimeout(r, opts.uploadDelayMs));
			return opts.uploadTo?.(n) ?? { url: `https://files.leadconnectorhq.com/file/${String(n).padStart(24, "0")}/logo.png`, storage: "ghl", ghl: { mediaId: `m-${n}`, locationId: "shared" } };
		},
		copiesOf: async (userId, url) => copies.get(`${userId} ${copiedFromKey(url)}`) ?? [],
		noteCopy: async (copy) => {
			const key = `${copy.userId} ${copiedFromKey(copy.originalUrl)}`;
			copies.set(key, [...(copies.get(key) ?? []), copy.url]);
		},
		stillThere: async (url) => !gone.has(url),
	};
	return { deps, gone, uploads: () => uploads };
}

async function withDownload<T>(fn: () => Promise<T>): Promise<T> {
	const real = globalThis.fetch;
	globalThis.fetch = (async () => new Response(new Uint8Array(5000), { headers: { "content-type": "image/png" } })) as typeof fetch;
	try {
		return await fn();
	} finally {
		globalThis.fetch = real;
	}
}

test("a template opened twice without a save gets the copy made the first time", async () => {
	const w = world();
	await withDownload(async () => {
		const first = await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", w.deps);
		assert.match(first, /^https:\/\/files\.leadconnectorhq\.com\//);
		// However the address is written: a download name is the same file.
		assert.equal(await ensureGhlUrlForTemplate(U, `${INCLUDED}?download=logo.png`, "logo.png", w.deps), first);
		assert.equal(await ensureGhlUrlForTemplate(U, INCLUDED, "other-name.png", w.deps), first);
		assert.equal(w.uploads(), 1);
		// Another account's request is its own copy.
		const other = "99999999-8888-4777-8666-555555555555";
		assert.notEqual(await ensureGhlUrlForTemplate(other, INCLUDED, "logo.png", w.deps), first);
		assert.equal(w.uploads(), 2);
	});
});

test("two requests for the same file at once make one copy", async () => {
	const w = world({ uploadDelayMs: 20 });
	await withDownload(async () => {
		const [a, b] = await Promise.all([
			ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", w.deps),
			ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", w.deps),
		]);
		assert.equal(a, b);
		assert.equal(w.uploads(), 1);
	});
});

test("a copy that is gone is not handed out: the file is copied again", async () => {
	const w = world();
	await withDownload(async () => {
		const first = await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", w.deps);
		w.gone.add(first);
		const second = await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", w.deps);
		assert.notEqual(second, first);
		assert.equal(w.uploads(), 2);
		assert.equal(await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", w.deps), second);
		assert.equal(w.uploads(), 2);
	});
});

test("a ledger that cannot answer (no copied_from_url yet) copies as before", async () => {
	const w = world();
	const failing = { from: () => { throw new Error("column storage_objects.copied_from_url does not exist"); }, rpc: async () => ({ data: null, error: null }) };
	const deps: RehostDeps = { uploadForUser: w.deps.uploadForUser, supabase: failing as never };
	await withDownload(async () => {
		assert.match(await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", deps), /leadconnectorhq/);
		assert.match(await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", deps), /leadconnectorhq/);
		assert.equal(w.uploads(), 2);
	});
});

// ── Thumbnails ──────────────────────────────────────────────────────────────

const T = "328757d4-0e42-447d-8b0c-1c1d7608e0a5";

/** A database holding one ledger row and the templates that show a thumbnail. */
function thumbDb(row: Record<string, unknown> | null, shownBy: string[] = []) {
	const marked: string[] = [];
	const query = (table: string) => {
		const q: Record<string, unknown> = {};
		const self = () => q;
		for (const m of ["select", "eq", "neq", "is", "limit"]) q[m] = self;
		q.maybeSingle = async () => ({ data: table === "storage_objects" ? row : null, error: null });
		// biome-ignore lint/suspicious/noThenProperty: a query that is awaited, as the client's is
		q.then = (ok: (v: unknown) => unknown) => ok({ data: table === "shotstack_templates" ? shownBy.map((id) => ({ id })) : [], error: null });
		q.upsert = async () => ({ error: null });
		return q;
	};
	return { db: { from: query } as never, marked };
}

function store(deleted: Array<Record<string, unknown>>, canDelete = true): AccountStore {
	return {
		id: "highlevel",
		label: "HighLevel",
		place: async () => ({ skip: "no_target" as never }),
		upload: async () => {
			throw new Error("not used");
		},
		...(canDelete ? { deleteObject: async (ref: Record<string, unknown>) => void deleted.push(ref) } : {}),
	} as AccountStore;
}

const OLD = "https://files.leadconnectorhq.com/file/aaaaaaaaaaaaaaaaaaaaaaaa/1_thumb.png";
const NEW = "https://files.leadconnectorhq.com/file/bbbbbbbbbbbbbbbbbbbbbbbb/2_thumb.png";
const ledgerRow = (filename: string) => ({ id: "row-1", provider: "supabase", store: "highlevel", ref: { media_id: "m-1", location_id: "shared" }, filename, ghl_location_id: "shared", kind: TEMPLATE_THUMBNAIL_KIND });

test("thumbnail names: this template's, from either route", () => {
	assert.equal(isThumbnailNameOf(T, `thumb_${T}.png`), true);
	assert.equal(isThumbnailNameOf(T, `${T}.webp`), true);
	assert.equal(isThumbnailNameOf(T, "thumb_00000000-0e42-447d-8b0c-1c1d7608e0a5.png"), false);
	assert.equal(isThumbnailNameOf(T, "holiday.png"), false);
	assert.equal(isThumbnailNameOf(T, null), false);
});

test("a save removes the thumbnail it replaced", async () => {
	const deleted: Array<Record<string, unknown>> = [];
	const marks: string[] = [];
	const w = thumbDb(ledgerRow(`thumb_${T}.png`));
	const out = await removeReplacedThumbnail(
		{ userId: U, templateId: T, previousUrl: OLD, newUrl: NEW },
		{ supabase: w.db, stores: [store(deleted)], markDeleted: async (id, reason) => void marks.push(`${id} ${reason}`) },
	);
	assert.equal(out, "removed");
	assert.deepEqual(deleted, [{ media_id: "m-1", location_id: "shared" }]);
	assert.deepEqual(marks, ["row-1 thumbnail replaced"]);
});

test("a thumbnail is left alone when it is not surely this template's to remove", async () => {
	const run = async (row: Record<string, unknown> | null, opts: { shownBy?: string[]; previousUrl?: string | null; canDelete?: boolean } = {}) => {
		const deleted: Array<Record<string, unknown>> = [];
		const w = thumbDb(row, opts.shownBy);
		const out = await removeReplacedThumbnail(
			{ userId: U, templateId: T, previousUrl: opts.previousUrl === undefined ? OLD : opts.previousUrl, newUrl: NEW },
			{ supabase: w.db, stores: [store(deleted, opts.canDelete !== false)], markDeleted: async () => {} },
		);
		assert.equal(deleted.length, 0, out);
		return out;
	};
	assert.equal(await run(ledgerRow(`thumb_${T}.png`), { previousUrl: null }), "none", "first thumbnail");
	assert.equal(await run(ledgerRow(`thumb_${T}.png`), { previousUrl: NEW }), "none", "overwritten in place");
	assert.equal(await run(null), "not-ours", "no ledger row");
	assert.equal(await run(ledgerRow("holiday.png")), "not-ours", "a file the person put there");
	for (const kind of ["thumbnail", "asset", null]) assert.equal(await run({ ...ledgerRow(`thumb_${T}.png`), kind }), "not-ours", "a file that a browser reported under this name");
	assert.equal(await run(ledgerRow(`thumb_${T}.png`), { shownBy: ["another-template"] }), "in-use");
	assert.equal(await run(ledgerRow(`thumb_${T}.png`), { canDelete: false }), "cannot-delete");
	assert.equal(await run({ ...ledgerRow(`thumb_${T}.png`), ref: null }), "cannot-delete");
});

// ── Wiring ──────────────────────────────────────────────────────────────────

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the routes and the editor use them", () => {
	for (const file of ["app/api/editor/shotstack-templates/[id]/thumbnail/route.ts", "lib/template/thumbnail-upload.ts"]) {
		assert.match(read(file), /removeReplacedThumbnail\(/, file);
		assert.match(read(file), /is_builtin, thumbnail_url/, file);
		assert.match(read(file), /\n\t+ledgerKind: TEMPLATE_THUMBNAIL_KIND,/, file);
	}
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	// One request per load, and the new addresses saved at once.
	assert.match(host, /requestAssetMigration\(migrateUrl/);
	assert.match(host, /Background URL migration complete"\);[\s\S]{0,400}autoSaveManager\.runTick\(\)/);
	assert.equal(schemaColumn("storage_objects", "copied_from_url"), '"copied_from_url" "text"');
});

/** The claims table as claimCopy uses it: a primary key on (user_id, copied_from_url). */
function claimsDb(o: { missing?: boolean } = {}) {
	const rows: Array<{ user_id: string; copied_from_url: string; claimed_at: string }> = [];
	const from = (table: string) => {
		assert.equal(table, "storage_copy_claims");
		const filters: Array<(r: (typeof rows)[number]) => boolean> = [];
		let op: "update" | "delete" = "delete";
		let values: Partial<(typeof rows)[number]> = {};
		const run = () => {
			const matched = rows.filter((r) => filters.every((f) => f(r)));
			if (op === "delete") for (const r of matched) rows.splice(rows.indexOf(r), 1);
			else for (const r of matched) Object.assign(r, values);
			return { data: matched.map((r) => ({ user_id: r.user_id })), error: null };
		};
		const builder = {
			insert: async (row: (typeof rows)[number]) => {
				if (o.missing) return { error: { code: "42P01", message: 'relation "storage_copy_claims" does not exist' } };
				if (rows.some((r) => r.user_id === row.user_id && r.copied_from_url === row.copied_from_url)) return { error: { code: "23505", message: "duplicate key" } };
				rows.push({ ...row });
				return { error: null };
			},
			update: (v: Partial<(typeof rows)[number]>) => ((op = "update"), (values = v), builder),
			delete: () => ((op = "delete"), builder),
			eq: (c: "user_id" | "copied_from_url", v: string) => (filters.push((r) => r[c] === v), builder),
			lt: (c: "claimed_at", v: string) => (filters.push((r) => r[c] < v), builder),
			select: () => builder,
			then: (resolve: (v: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(resolve),
		};
		return builder;
	};
	return { db: { from } as unknown as Pick<SupabaseClient, "from">, rows };
}

test("the claim to copy a file: one request gets it, a stale one is taken over, and it is given back", async () => {
	const { db, rows } = claimsDb();
	const t = Date.parse("2026-12-15T12:00:00.000Z");
	assert.equal(await claimCopy(U, `${INCLUDED}?download=logo.png`, db, t), "mine");
	// However the address is written, and whichever server asks.
	assert.equal(await claimCopy(U, INCLUDED, db, t + 1), "theirs");
	assert.equal(await claimCopy("another-account", INCLUDED, db, t + 1), "mine");
	// Left by a server that stopped: taken over once it is stale, by one request only.
	assert.equal(await claimCopy(U, INCLUDED, db, t + COPY_CLAIM_STALE_MS - 1), "theirs");
	assert.equal(await claimCopy(U, INCLUDED, db, t + COPY_CLAIM_STALE_MS + 1), "mine");
	assert.equal(await claimCopy(U, INCLUDED, db, t + COPY_CLAIM_STALE_MS + 2), "theirs");
	await releaseCopyClaim(U, INCLUDED, db);
	assert.deepEqual(rows.map((r) => r.user_id), ["another-account"]);
	assert.equal(await claimCopy(U, INCLUDED, db, t + COPY_CLAIM_STALE_MS + 3), "mine");
	// An install whose database has no claims table yet copies as before.
	assert.equal(await claimCopy(U, INCLUDED, claimsDb({ missing: true }).db, t), "unknown");
});

test("another server is making the copy: this request waits for it and uploads nothing", async () => {
	const held = new Set<string>();
	const claims = (w: ReturnType<typeof world>, wait = { everyMs: 5, forMs: 200 }): RehostDeps => ({
		...w.deps,
		claim: async (id, url): Promise<CopyClaim> => {
			const key = `${id} ${copiedFromKey(url)}`;
			if (held.has(key)) return "theirs";
			held.add(key);
			return "mine";
		},
		release: async (id, url) => void held.delete(`${id} ${copiedFromKey(url)}`),
		waitForCopy: wait,
	});
	await withDownload(async () => {
		// The other server's copy arrives while this one waits.
		const w = world();
		const theirs = "https://files.leadconnectorhq.com/file/aaaaaaaaaaaaaaaaaaaaaaaa/logo.png";
		held.add(`${U} ${INCLUDED}`);
		setTimeout(() => void w.deps.noteCopy?.({ userId: U, provider: "ghl", url: theirs, originalUrl: INCLUDED }), 20);
		assert.equal(await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", claims(w)), theirs);
		assert.equal(w.uploads(), 0);
		assert.ok(held.has(`${U} ${INCLUDED}`), "the other server's claim is left alone");

		// It never arrives: the address stays as it is, and still nothing is uploaded.
		const never = world();
		assert.equal(await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", claims(never, { everyMs: 5, forMs: 30 })), INCLUDED);
		assert.equal(never.uploads(), 0);
		held.clear();

		// The claim is this request's: it copies, and gives the claim back.
		const mine = world();
		assert.match(await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", claims(mine)), /^https:\/\/files\.leadconnectorhq\.com\//);
		assert.equal(mine.uploads(), 1);
		assert.equal(held.size, 0);

		// The other server finished between this request's look and its claim: its copy, not one more.
		const late = world();
		let looks = 0;
		const deps = claims(late);
		const out = await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", { ...deps, copiesOf: async () => (++looks === 1 ? [] : [theirs]) });
		assert.equal(out, theirs);
		assert.equal(late.uploads(), 0);
		assert.equal(held.size, 0);

		// A claim that cannot be told (no table yet) copies, as before.
		const old = world();
		assert.match(await ensureGhlUrlForTemplate(U, INCLUDED, "logo.png", { ...old.deps, claim: async () => "unknown" }), /^https:\/\/files\.leadconnectorhq\.com\//);
		assert.equal(old.uploads(), 1);
	});
});

test("wiring: re-hosting claims the copy, upkeep deletes no moved copies, the claims table is server only", () => {
	const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
	assert.match(read("lib/my-files/upload.ts"), /claimCopy\(id, u, deps\.supabase\)/);
	assert.doesNotMatch(read("lib/fleet/upkeep.ts"), /cleanMovedCopies|move-back/);
	assert.match(schemaTableStatements("storage_copy_claims"), /PRIMARY KEY \("user_id", "copied_from_url"\);/);
	assert.ok(schemaHasRls("storage_copy_claims"));
	assert.doesNotMatch(schemaPrivileges("storage_copy_claims"), /TO "(anon|authenticated)"/);
});
