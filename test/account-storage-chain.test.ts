/**
 * Account stores (lib/storage/account):
 * ACCOUNT_STORES picks and orders an install's stores, the account's preferred
 * store is tried first and the last store is the fallback, a store with no
 * place or a refused type or a failed upload passes the file on and the
 * person is told why, a cap refusal stops the upload, and the stored meta
 * carries what the passed-over store recorded. Stores are fakes.
 *
 * Run: npx tsx test/account-storage-chain.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AccountStore,
	accountStoreChain,
	accountStores,
	confirmAccountUpload,
	MyFilesError,
	myFilesStore,
	accountFallbackMessage,
	offerAccountUpload,
	storeAccountFile,
} from "../lib/storage/account";
import { StorageQuotaError } from "../lib/storage/quota";

// A site with a shared HighLevel location, as Action Editor's own: HighLevel is then an account store.
process.env.GHL_SHARED_LOCATION_ID ||= "testSharedLocation01";

process.env.GHL_SHARED_SECRET ||= "test-secret";

type Behaviour = {
	skip?: "no_ghl_connection" | "no_location";
	refuseType?: boolean;
	fail?: string;
	full?: boolean;
};

function fakeStore(id: string, b: Behaviour = {}, aliases?: string[]): AccountStore & { uploads: number } {
	const store = {
		id,
		label: id.toUpperCase(),
		aliases,
		uploads: 0,
		async place() {
			return b.skip ? { skip: b.skip } : { place: { store: id, data: { where: `${id}-place` } } };
		},
		async checkRoom() {
			if (b.full) throw new Error(`${id} full`);
		},
		accepts() {
			return !b.refuseType;
		},
		async upload(place: { data: Record<string, unknown> }, _r: unknown, file: { name: string }) {
			store.uploads++;
			if (b.fail) throw new Error(b.fail);
			return {
				url: `https://${id}.test/${file.name}`,
				storageType: id,
				meta: { at: place.data.where },
				ledger: { provider: "supabase" as const },
			};
		},
		skippedMeta() {
			return { [`${id}_skipped`]: "unsupported_type" };
		},
		failedMeta(_p: unknown, detail: string) {
			return { [`${id}_error`]: detail };
		},
	};
	return store as AccountStore & { uploads: number };
}

const request = { userId: "u1", pathPrefix: "u1/x", where: "test" };
const file = { name: "a.mp4", contentType: "video/mp4", bytes: new ArrayBuffer(4) };

test("ACCOUNT_STORES picks and orders stores; unknown ids are ignored; empty means the default", () => {
	const a = fakeStore("highlevel");
	const b = fakeStore("supabase");
	const c = fakeStore("s3");
	const all = [a, b, c];
	assert.deepEqual(accountStores(undefined, all).map((s) => s.id), ["highlevel"]);
	assert.deepEqual(accountStores("s3, supabase", all).map((s) => s.id), ["s3", "supabase"]);
	assert.deepEqual(accountStores("nope,s3", all).map((s) => s.id), ["s3"]);
	assert.deepEqual(accountStores("nope", all).map((s) => s.id), ["highlevel"]);
});

test("the chain: preferred store (by id or alias), then the fallback; the fallback alone when preferred", () => {
	const stores = [fakeStore("highlevel", {}, ["ghl", "auto"]), fakeStore("s3"), fakeStore("supabase")];
	assert.deepEqual(accountStoreChain("ghl", stores).map((s) => s.id), ["highlevel", "supabase"]);
	assert.deepEqual(accountStoreChain("s3", stores).map((s) => s.id), ["s3", "supabase"]);
	assert.deepEqual(accountStoreChain("supabase", stores).map((s) => s.id), ["supabase"]);
	// No preference, or one this install lacks: the default (HighLevel) when present.
	assert.deepEqual(accountStoreChain(null, stores).map((s) => s.id), ["highlevel", "supabase"]);
	assert.deepEqual(accountStoreChain("dropbox", [fakeStore("s3"), fakeStore("supabase")]).map((s) => s.id), [
		"s3",
		"supabase",
	]);
});

test("the preferred store keeps the file when it can", async () => {
	const hl = fakeStore("highlevel", {}, ["ghl"]);
	const sb = fakeStore("supabase");
	const out = await storeAccountFile(request, file, { stores: [hl, sb], preference: "ghl" });
	assert.equal(out.store, "highlevel");
	assert.equal(out.url, "https://highlevel.test/a.mp4");
	assert.equal(out.fallbackReason, undefined);
	assert.equal(sb.uploads, 0);
});

test("no place in the preferred store: the fallback keeps it, with the reason", async () => {
	const hl = fakeStore("highlevel", { skip: "no_location" }, ["ghl"]);
	const sb = fakeStore("supabase");
	const out = await storeAccountFile(request, file, { stores: [hl, sb], preference: "ghl" });
	assert.equal(out.store, "supabase");
	assert.equal(out.fallbackReason, "no_location");
});

test("a refused type goes to the fallback with no reason shown, and the skip recorded", async () => {
	const hl = fakeStore("highlevel", { refuseType: true }, ["ghl"]);
	const sb = fakeStore("supabase");
	const out = await storeAccountFile(request, file, { stores: [hl, sb], preference: "ghl" });
	assert.equal(out.store, "supabase");
	assert.equal(out.fallbackReason, undefined);
	assert.deepEqual(out.meta, { at: "supabase-place", highlevel_skipped: "unsupported_type" });
	assert.equal(hl.uploads, 0);
});

test("a failed upload goes to the fallback, says upload_failed and keeps the error", async () => {
	const hl = fakeStore("highlevel", { fail: "HighLevel 401" }, ["ghl"]);
	const sb = fakeStore("supabase");
	const out = await storeAccountFile(request, file, { stores: [hl, sb], preference: "ghl" });
	assert.equal(out.store, "supabase");
	assert.equal(out.fallbackReason, "upload_failed");
	assert.equal(out.fallbackDetail, "HighLevel 401");
	assert.equal(out.meta.highlevel_error, "HighLevel 401");
});

test("a cap refusal stops the upload: no other store is tried", async () => {
	const hl = fakeStore("highlevel", { full: true }, ["ghl"]);
	const sb = fakeStore("supabase");
	await assert.rejects(storeAccountFile(request, file, { stores: [hl, sb], preference: "ghl" }), /highlevel full/);
	assert.equal(sb.uploads, 0);
});

test("the last store's failure is thrown; a last store with no place says so; a folder of their own keeps either", async () => {
	const sb = fakeStore("supabase", { fail: "bucket gone" });
	await assert.rejects(storeAccountFile(request, file, { stores: [sb], preference: "supabase" }), (err: unknown) => err instanceof MyFilesError && err.status === 502 && /bucket gone/.test(err.message) && /choose a folder/.test(err.message));
	const only = fakeStore("highlevel", { skip: "no_ghl_connection" });
	await assert.rejects(storeAccountFile(request, file, { stores: [only], preference: null }), (err: unknown) => err instanceof MyFilesError && err.status === 409 && /HIGHLEVEL has no place/.test(err.message) && /choose a folder/.test(err.message));
	// An install with no store at all.
	await assert.rejects(storeAccountFile(request, file, { stores: [], preference: null }), (err: unknown) => err instanceof MyFilesError && err.status === 409);
	const mine = Object.assign(fakeStore("own"), { label: "s3://mine/" });
	const kept = await storeAccountFile(request, file, { stores: [fakeStore("highlevel", { skip: "no_ghl_connection" })], preference: null, spares: [mine] });
	assert.deepEqual([kept.store, kept.label], ["own", "s3://mine/"]);
	assert.equal((await storeAccountFile(request, file, { stores: [], preference: null, spares: [mine] })).store, "own");
});

test("a type the last store refuses goes to a folder of their own, else is refused", async () => {
	const hl = fakeStore("highlevel", { refuseType: true });
	await assert.rejects(storeAccountFile(request, file, { stores: [hl], preference: null }), (err: unknown) => err instanceof MyFilesError && err.status === 415);
	assert.equal(hl.uploads, 0);
	const out = await storeAccountFile(request, file, { stores: [hl], preference: null, spares: [Object.assign(fakeStore("own"), { label: "s3://mine/" })] });
	assert.deepEqual([out.store, out.refusedType], ["own", true]);
});

// ── Browser handoffs (stage 2) ───────────────────────────────────────────────

const info = { name: "a.mp4", contentType: "video/mp4", sizeBytes: 4 };

function offeringStore(
	id: string,
	b: { skip?: "no_location"; fail?: string; full?: boolean; put?: boolean; noOffer?: boolean } = {},
	aliases?: string[],
): AccountStore {
	const base = fakeStore(id, { skip: b.skip }, aliases);
	if (b.noOffer) return base;
	return {
		...base,
		async offerUpload(place, request, file) {
			if (b.full) throw new StorageQuotaError("owner_full", "full");
			if (b.fail) throw new Error(b.fail);
			if (b.put) {
				return {
					target: "put",
					upload_url: `https://${id}.test/put`,
					upload_method: "PUT",
					upload_headers: { "Content-Type": file.contentType },
					file_url: `https://${id}.test/${file.name}`,
					ref: { key: `${request.pathPrefix}/${file.name}` },
				};
			}
			return { target: "ghl" as const, upload_url: `https://${id}.test/up`, at: place.data.where };
		},
		async confirmUpload(ref) {
			return ref.key === "u1/x/a.mp4"
				? { url: `https://${id}.test/a.mp4`, storageType: id, meta: { key: ref.key }, ledger: { provider: "supabase" } }
				: null;
		},
	};
}

test("offers: the preferred store's address, as today (HighLevel, then our bucket)", async () => {
	const out = await offerAccountUpload(request, info, {
		stores: [offeringStore("highlevel", {}, ["ghl"]), offeringStore("supabase")],
		preference: "ghl",
	});
	assert.equal(out.store, "highlevel");
	assert.equal(out.offer.target, "ghl");
	assert.equal(out.fallbackReason, undefined);
});

test("offers: a failed or placeless store passes to the next; a cap refusal does not", async () => {
	const failed = await offerAccountUpload(request, info, {
		stores: [offeringStore("highlevel", { fail: "token" }, ["ghl"]), offeringStore("supabase")],
		preference: "ghl",
	});
	assert.equal(failed.store, "supabase");
	assert.equal(failed.fallbackReason, "upload_failed");
	const placeless = await offerAccountUpload(request, info, {
		stores: [offeringStore("highlevel", { skip: "no_location" }, ["ghl"]), offeringStore("supabase")],
		preference: "ghl",
	});
	assert.equal(placeless.store, "supabase");
	assert.equal(placeless.fallbackReason, "no_location");
	await assert.rejects(
		offerAccountUpload(request, info, {
			stores: [offeringStore("highlevel", { full: true }, ["ghl"]), offeringStore("supabase")],
			preference: "ghl",
		}),
		StorageQuotaError,
	);
});

test("offers: a store with no browser upload is passed over", async () => {
	const out = await offerAccountUpload(request, info, {
		stores: [offeringStore("highlevel", { noOffer: true }, ["ghl"]), offeringStore("supabase")],
		preference: "ghl",
	});
	assert.equal(out.store, "supabase");
});

test("a put offer carries a signed reference that only its account can confirm", async () => {
	const stores = [offeringStore("s3", { put: true }), offeringStore("supabase")];
	const { offer } = await offerAccountUpload(request, info, { stores, preference: "s3" });
	assert.equal(offer.target, "put");
	assert.ok(!("ref" in offer), "the store's ref is signed, not sent bare");
	const ref = (offer as { upload_ref: string }).upload_ref;
	const confirmed = await confirmAccountUpload("u1", ref, stores);
	assert.equal(confirmed?.store, "s3");
	assert.equal(confirmed?.url, "https://s3.test/a.mp4");
	assert.equal(await confirmAccountUpload("someone-else", ref, stores), null);
	assert.equal(await confirmAccountUpload("u1", `${ref}x`, stores), null);
	assert.equal(await confirmAccountUpload("u1", ref, [offeringStore("supabase")]), null, "store not on this install");
});

// ── Ledger by store (stage 3) ────────────────────────────────────────────────

test("the ledger record names the store that kept the file", async () => {
	const out = await storeAccountFile(request, file, {
		stores: [fakeStore("highlevel", { fail: "down" }, ["ghl"]), fakeStore("supabase")],
		preference: "ghl",
	});
	assert.equal(out.ledger.store, "supabase");
	const stores = [offeringStore("s3", { put: true }), offeringStore("supabase")];
	const { offer } = await offerAccountUpload(request, info, { stores, preference: "s3" });
	const confirmed = await confirmAccountUpload("u1", (offer as { upload_ref: string }).upload_ref, stores);
	assert.equal(confirmed?.ledger.store, "s3");
});

// ── My Files on the chain (stage 4) ──────────────────────────────────────────

test("checkRoom: false skips the cap check (a finished generation, a free-trial result)", async () => {
	const hl = fakeStore("highlevel", { full: true }, ["ghl"]);
	const out = await storeAccountFile({ ...request, checkRoom: false }, file, {
		stores: [hl, fakeStore("supabase")],
		preference: "ghl",
	});
	assert.equal(out.store, "highlevel");
});

test("a cap refusal from inside an upload is not passed to the next store", async () => {
	const hl = fakeStore("highlevel", {}, ["ghl"]);
	hl.upload = async () => {
		throw new StorageQuotaError("owner_full", "full");
	};
	const sb = fakeStore("supabase");
	await assert.rejects(storeAccountFile(request, file, { stores: [hl, sb], preference: "ghl" }), StorageQuotaError);
	assert.equal(sb.uploads, 0);
});

test("a refused type is reported as refusedType, not as a fallback", async () => {
	const out = await storeAccountFile(request, file, {
		stores: [fakeStore("highlevel", { refuseType: true }, ["ghl"]), fakeStore("supabase")],
		preference: "ghl",
	});
	assert.equal(out.refusedType, true);
	assert.equal(out.fallbackReason, undefined);
});

test("when every store fails, the error names the first failure too", async () => {
	await assert.rejects(
		storeAccountFile(request, file, {
			stores: [fakeStore("highlevel", { fail: "token refused" }, ["ghl"]), fakeStore("supabase", { fail: "bucket gone" })],
			preference: "ghl",
		}),
		/HIGHLEVEL and SUPABASE upload failed \(token refused; bucket gone\)\. The file was not saved/,
	);
});

test("offers: checkType passes over a store that refuses the type, and says so", async () => {
	const refusing = { ...offeringStore("highlevel", {}, ["ghl"]), accepts: () => false };
	const stores = [refusing, offeringStore("supabase")];
	const checked = await offerAccountUpload(request, info, { stores, preference: "ghl", checkType: true });
	assert.equal(checked.store, "supabase");
	assert.equal(checked.refusedType, true);
	const unchecked = await offerAccountUpload(request, info, { stores, preference: "ghl" });
	assert.equal(unchecked.store, "highlevel", "exports keep today's no type check");
});

test("My Files follows the install's store order, never preferred_storage", async () => {
	// preferred_storage = "supabase" is where generated files go; My Files stayed on HighLevel.
	// No preference given and no database here: reading users.preferred_storage would throw.
	const out = await storeAccountFile({ ...request, area: "my-files" }, file, {
		stores: [fakeStore("highlevel", {}, ["ghl"]), fakeStore("supabase")],
	});
	assert.equal(out.store, "highlevel");
});

// ── The My Files browser (stage 4, second half) ──────────────────────────────

const browsing = { list: async () => ({ items: [], total: 0, rootFolderId: "", allowed: true }) } as never;

/** A store that remembers the request each upload and offer was given. */
function seeing(id: string, withBrowser: boolean, aliases?: string[]) {
	const seen: Array<Record<string, unknown>> = [];
	const base = fakeStore(id, {}, aliases);
	const store: AccountStore = {
		...base,
		...(withBrowser ? { myFiles: browsing } : {}),
		async upload(place, request, f) {
			seen.push({ ...request });
			return base.upload(place, request, f);
		},
		async offerUpload(_place, request) {
			seen.push({ ...request });
			return { target: "ghl" as const, upload_url: "u" };
		},
	};
	return { store, seen };
}

test("My Files lives in the install's first store with a browser, whatever the preference", () => {
	const hl = seeing("highlevel", true, ["ghl"]).store;
	const sb = seeing("supabase", true).store;
	assert.equal(myFilesStore([hl, sb]).id, "highlevel");
	assert.equal(myFilesStore([sb]).id, "supabase", "an install without HighLevel keeps My Files in Supabase");
	assert.equal(myFilesStore([seeing("highlevel", false, ["ghl"]).store, sb]).id, "supabase", "a store with no browser is passed over");
	assert.throws(() => myFilesStore([seeing("s3", false).store]), MyFilesError);
});

test("only the store that holds My Files is told so: a fallback keeps its move-back layout", async () => {
	const hl = seeing("highlevel", true, ["ghl"]);
	const sb = seeing("supabase", true);
	hl.store.upload = async () => {
		throw new Error("HighLevel down");
	};
	await storeAccountFile({ ...request, area: "my-files" }, file, { stores: [hl.store, sb.store] });
	assert.equal(sb.seen[0].myFilesHome, undefined, "Supabase behind HighLevel is a fallback");

	const alone = seeing("supabase", true);
	const out = await storeAccountFile({ ...request, area: "my-files" }, file, { stores: [alone.store] });
	assert.equal(alone.seen[0].myFilesHome, true);
	assert.equal(out.myFilesHome, true);

	const output = seeing("supabase", true);
	await storeAccountFile(request, file, { stores: [output.store], preference: null });
	assert.equal(output.seen[0].myFilesHome, undefined, "never on an output");
});

test("offers say so too, and a retry sent to the fallback is still a fallback", async () => {
	const hl = seeing("highlevel", true, ["ghl"]);
	const sb = seeing("supabase", true);
	const retry = await offerAccountUpload({ ...request, area: "my-files" }, info, { stores: [hl.store, sb.store], preference: "supabase" });
	assert.equal(retry.myFilesHome, undefined);
	const alone = seeing("supabase", true);
	const home = await offerAccountUpload({ ...request, area: "my-files" }, info, { stores: [alone.store] });
	assert.equal(home.myFilesHome, true);
	assert.equal(alone.seen[0].myFilesHome, true);
});

test("a My Files upload starts at the store that holds My Files, not the install's first store", async () => {
	// ACCOUNT_STORES=s3,supabase: S3 has no My Files browser, so My Files is Supabase's.
	const s3 = seeing("s3", false);
	const sb = seeing("supabase", true);
	const out = await storeAccountFile({ ...request, area: "my-files" }, file, { stores: [s3.store, sb.store] });
	assert.equal(out.store, "supabase");
	assert.equal(s3.seen.length, 0);
	const output = await storeAccountFile(request, file, { stores: [s3.store, sb.store], preference: null });
	assert.equal(output.store, "s3", "outputs still start at the install's first store");
});

test("offers: a fallback is worded in the offer, and a put offer's confirm repeats it", async () => {
	const failed = await offerAccountUpload(request, info, {
		stores: [offeringStore("highlevel", { fail: "token" }, ["ghl"]), offeringStore("supabase")],
		preference: "ghl",
	});
	assert.equal(failed.offer.fallback_reason, "upload_failed");
	assert.match(failed.offer.fallback_message ?? "", /upload failed.*\(token\)/);

	// Another store failed and a put store took it: the confirm says so, naming the store.
	const s3 = { ...offeringStore("s3", { fail: "denied" }), label: "S3" };
	const stores = [s3, offeringStore("supabase", { put: true })];
	const out = await offerAccountUpload(request, info, { stores, preference: "s3" });
	assert.equal(out.fallbackFrom, "S3");
	assert.match(out.offer.fallback_message ?? "", /^S3 upload failed — saved to .+ instead\. \(denied\)$/);
	const confirmed = await confirmAccountUpload("u1", (out.offer as { upload_ref: string }).upload_ref, stores);
	assert.equal(confirmed?.fallbackMessage, out.offer.fallback_message);

	// No fallback: nothing said.
	const plain = await offerAccountUpload(request, info, { stores: [offeringStore("supabase", { put: true })], preference: "supabase" });
	assert.equal(plain.offer.fallback_message, undefined);
	const again = await confirmAccountUpload("u1", (plain.offer as { upload_ref: string }).upload_ref, [offeringStore("supabase", { put: true })]);
	assert.equal(again?.fallbackMessage, undefined);
});

test("the site's own storage never stands in: a folder of the person's own keeps the file, else the upload fails", async () => {
	const builtIn = (b: Behaviour = {}) => Object.assign(fakeStore("supabase", b), { takesFailedUploads: false, myFiles: {} as AccountStore["myFiles"] });
	const home = (b: Behaviour) => Object.assign(fakeStore("highlevel", b, ["ghl"]), { myFiles: {} as AccountStore["myFiles"] });
	const folder = (label: string, b: Behaviour = {}) => Object.assign(fakeStore("own", b), { label });
	const myFile = { ...request, area: "my-files" as const };
	const notSaved = (re: RegExp, status: number) => (err: unknown) => err instanceof MyFilesError && err.status === status && re.test(err.message);

	// The store fails and they chose no folder: the upload fails, naming the store, why, and what to do.
	const hl = home({ fail: "HighLevel down" });
	const sb = builtIn();
	await assert.rejects(
		storeAccountFile(myFile, file, { stores: [hl, sb] }),
		notSaved(/HIGHLEVEL upload failed \(HighLevel down\)\. The file was not saved.*choose a folder in your own storage/, 502),
	);
	assert.deepEqual([hl.uploads, sb.uploads], [1, 0]);

	// With a folder of their own, it keeps the file, and the person is told which store failed.
	const s3 = folder("s3://mine/uploads/");
	const sb2 = builtIn();
	const out = await storeAccountFile(myFile, file, { stores: [home({ fail: "HighLevel down" }), sb2], spares: [s3] });
	assert.deepEqual([out.store, out.label, out.fallbackReason, out.fallbackFrom, out.fallbackDetail], ["own", "s3://mine/uploads/", "upload_failed", "HIGHLEVEL", "HighLevel down"]);
	assert.deepEqual([s3.uploads, sb2.uploads], [1, 0]);

	// A type the store refuses: the same, and a 415 with no folder.
	const typed = builtIn();
	await assert.rejects(storeAccountFile(myFile, file, { stores: [home({ refuseType: true }), typed] }), notSaved(/HIGHLEVEL does not keep this type of file \(a\.mp4\)/, 415));
	assert.equal(typed.uploads, 0);
	const kept = await storeAccountFile(myFile, file, { stores: [home({ refuseType: true }), builtIn()], spares: [folder("hf://me/bucket/")] });
	assert.deepEqual([kept.store, kept.refusedType, kept.fallbackReason], ["own", true, undefined]);

	// Renders and every other area follow the same rule.
	const render = builtIn();
	await assert.rejects(storeAccountFile(request, file, { stores: [home({ fail: "HighLevel down" }), render], preference: null }), notSaved(/not saved/, 502));
	assert.equal(render.uploads, 0);
	const drive = folder("Google Drive / Renders");
	assert.equal((await storeAccountFile(request, file, { stores: [home({ fail: "x" }), builtIn()], preference: null, spares: [drive] })).label, "Google Drive / Renders");

	// A first folder that fails passes to the next; when all fail, the error names the last.
	const second = folder("dropbox:/b");
	const two = await storeAccountFile(myFile, file, { stores: [home({ fail: "x" }), builtIn()], spares: [folder("s3://a/", { fail: "denied" }), second] });
	assert.deepEqual([two.label, second.uploads], ["dropbox:/b", 1]);
	await assert.rejects(
		storeAccountFile(myFile, file, { stores: [home({ fail: "x" }), builtIn()], spares: [folder("s3://a/", { fail: "denied" })] }),
		notSaved(/s3:\/\/a\/ upload failed \(denied\)/, 502),
	);

	// What is the site's own stays there: alone on the install, or with no place in the other store.
	const alone = builtIn();
	assert.equal((await storeAccountFile(myFile, file, { stores: [alone] })).store, "supabase");
	const noPlace = builtIn();
	assert.equal((await storeAccountFile(request, file, { stores: [home({ skip: "no_location" }), noPlace], preference: null })).store, "supabase");

	// A store that does not say so (an install's S3 as its fallback) still takes over.
	assert.equal((await storeAccountFile(myFile, file, { stores: [home({ fail: "HighLevel down" }), fakeStore("s3")] })).store, "s3");
});

test("the browser's upload address follows the same rule, and a retry after a failed upload asks only a folder of their own", async () => {
	const put = { target: "put" as const, upload_url: "https://own.test/put", upload_method: "PUT" as const, upload_headers: {}, file_url: "https://own.test/f", ref: { key: "k" } };
	const offering = <S extends AccountStore>(store: S, answer: unknown | Error) =>
		Object.assign(store, {
			offerUpload: async () => {
				if (answer instanceof Error) throw answer;
				return answer;
			},
		}) as S;
	const builtIn = () => offering(Object.assign(fakeStore("supabase"), { takesFailedUploads: false, myFiles: {} as AccountStore["myFiles"] }), { target: "supabase", upload_url: "u", file_url_raw: "f", bucket: "b", file_path: "p" });
	const home = (answer: unknown | Error, b: Behaviour = {}) => offering(Object.assign(fakeStore("highlevel", b, ["ghl"]), { myFiles: {} as AccountStore["myFiles"] }), answer);
	const folder = () => offering(Object.assign(fakeStore("own"), { label: "s3://mine/uploads/" }), put);
	const myFile = { ...request, area: "my-files" as const };
	const ghl = { target: "ghl", upload_url: "u", token: "t", api_version: "v", folder_id: "f", location_id: "l" };

	await assert.rejects(offerAccountUpload(myFile, info, { stores: [home(new Error("no token")), builtIn()] }), (err: unknown) => err instanceof MyFilesError && err.status === 502);
	const own = await offerAccountUpload(myFile, info, { stores: [home(new Error("no token")), builtIn()], spares: [folder()] });
	assert.deepEqual([own.store, own.offer.target, own.fallbackReason], ["own", "put", "upload_failed"]);
	assert.match(String(own.offer.fallback_message), /HIGHLEVEL upload failed — saved to s3:\/\/mine\/uploads\/ instead/);

	// A type the store refuses.
	await assert.rejects(offerAccountUpload(myFile, info, { stores: [home(ghl, { refuseType: true }), builtIn()], checkType: true }), (err: unknown) => err instanceof MyFilesError && err.status === 415);
	assert.equal((await offerAccountUpload(myFile, info, { stores: [home(ghl, { refuseType: true }), builtIn()], checkType: true, spares: [folder()] })).store, "own");

	// The tab's upload to HighLevel's address failed.
	await assert.rejects(offerAccountUpload(myFile, info, { stores: [home(ghl), builtIn()], failedAlready: true }), (err: unknown) => err instanceof MyFilesError && err.status === 502);
	assert.equal((await offerAccountUpload(myFile, info, { stores: [home(ghl), builtIn()], failedAlready: true, spares: [folder()] })).store, "own");
	// The only store failed already: never offered again, a folder of their own or the refusal.
	await assert.rejects(offerAccountUpload(myFile, info, { stores: [home(ghl)], failedAlready: true }), (err: unknown) => err instanceof MyFilesError && err.status === 502);
	assert.equal((await offerAccountUpload(myFile, info, { stores: [home(ghl)], failedAlready: true, spares: [folder()] })).store, "own");
	// HighLevel with no place for the account: a folder of their own, else "choose a folder".
	await assert.rejects(offerAccountUpload(myFile, info, { stores: [home(ghl, { skip: "no_location" })] }), (err: unknown) => err instanceof MyFilesError && err.status === 409);
	assert.equal((await offerAccountUpload(myFile, info, { stores: [home(ghl, { skip: "no_location" })], spares: [folder()] })).store, "own");

	// An export (a render, no My Files area) whose relay upload failed: the
	// person's own folder, never HighLevel again, never the site's own storage.
	const exported = { ...request, where: "presigned-upload" };
	const toFolder = await offerAccountUpload(exported, info, { stores: [home(ghl), builtIn()], preference: null, failedAlready: true, spares: [folder()] });
	assert.deepEqual([toFolder.store, toFolder.fallbackReason], ["own", "upload_failed"]);
	assert.match(String(toFolder.offer.fallback_message), /HIGHLEVEL upload failed — saved to s3:\/\/mine\/uploads\/ instead/);
	await assert.rejects(
		offerAccountUpload(exported, info, { stores: [home(ghl), builtIn()], preference: null, failedAlready: true }),
		(err: unknown) => err instanceof MyFilesError && err.status === 502 && /choose a folder/.test(err.message),
	);
});

test("wiring: an export whose upload failed asks the upload route again with failed_already, and the route passes it on", async () => {
	const { readFileSync } = await import("node:fs");
	const route = readFileSync("lib/upload/presigned.ts", "utf8");
	assert.match(route, /body\.failed_already === true \? \{ failedAlready: true \} : \{\}/);
	assert.match(route, /err instanceof MyFilesError \? err\.status : 500/);
	const bridge = readFileSync("lib/editor/export-bridge.ts", "utf8");
	assert.match(bridge, /\.\.\.\(failedAlready \? \{ failed_already: true \} : \{\}\)/);
	// Both a failed HighLevel relay upload and a failed store upload say which store failed.
	assert.match(bridge, /store: "highlevel",\s*error: ghlErr/);
	assert.match(bridge, /store: resolved\.store,\s*error: putErr/);
	// The same bytes never go to the store that just failed.
	assert.match(bridge, /again === failedAlready\.store/);
});

test("wiring: the site's own storage says it never stands in; the upload route, My Files and by-URL copies follow", async () => {
	const { ALL_ACCOUNT_STORES } = await import("../lib/storage/account");
	assert.ok(!ALL_ACCOUNT_STORES.some((s) => s.id === "supabase"), "this install's Supabase is no store");
	const { readFileSync } = await import("node:fs");
	assert.match(readFileSync("app/api/editor/shared-ghl-upload-target/route.ts", "utf8"), /retry \? \{ failedAlready: true \}/);
	// Nothing waits to move back any more: the ledger keeps the kind the caller gave.
	assert.match(readFileSync("lib/my-files/upload.ts", "utf8"), /kind: params\.ledgerKind/);
	const copy = readFileSync("integrations/highlevel/url-copy.ts", "utf8");
	assert.doesNotMatch(copy, /uploadMyFilesToSupabase/);
	assert.match(copy, /storeInOwnFolder\(/);
});

test("full storage: a folder of the person's own keeps the file; with none, the cap's refusal stands and says what to do", async () => {
	const { storeInOwnFolder } = await import("../lib/storage/account");
	const full = () => new StorageQuotaError("owner_full", "Storage is full.");
	const hlFull = () => {
		const hl = fakeStore("highlevel", {}, ["ghl"]);
		hl.checkRoom = async () => {
			throw full();
		};
		return hl;
	};
	const folder = (label: string, b: Behaviour = {}) => Object.assign(fakeStore("own", b), { label });

	// A file the server writes: the cap stops HighLevel, the folder keeps it, the site's own storage is not tried.
	const sb = fakeStore("supabase");
	const s3 = folder("s3://mine/renders/");
	const kept = await storeAccountFile(request, file, { stores: [hlFull(), sb], preference: "ghl", spares: [s3] });
	assert.deepEqual([kept.store, kept.label, kept.fallbackReason, kept.fallbackFrom], ["own", "s3://mine/renders/", "storage_full", "HIGHLEVEL"]);
	assert.deepEqual([s3.uploads, sb.uploads], [1, 0]);
	assert.equal(accountFallbackMessage("storage_full", "HIGHLEVEL", "s3://mine/renders/", undefined, true), "Your storage is full — saved to s3://mine/renders/ instead.");

	// A cap refusal from inside the upload goes the same way.
	const inside = fakeStore("highlevel", {}, ["ghl"]);
	inside.upload = async () => {
		throw full();
	};
	assert.equal((await storeAccountFile(request, file, { stores: [inside, fakeStore("supabase")], preference: "ghl", spares: [folder("dropbox:/r")] })).fallbackReason, "storage_full");

	// No folder: the same refusal (413, the upgrade offer), saying a folder of their own would take it.
	await assert.rejects(
		storeAccountFile(request, file, { stores: [hlFull(), fakeStore("supabase")], preference: "ghl" }),
		(err: unknown) => err instanceof StorageQuotaError && /Storage is full\. Or choose a folder in your own storage .* in Settings, and files are saved there when your storage is full\./.test(err.message),
	);
	// Their folder fails too: the refusal says so.
	await assert.rejects(
		storeAccountFile(request, file, { stores: [hlFull(), fakeStore("supabase")], preference: "ghl", spares: [folder("s3://x/", { fail: "denied" })] }),
		(err: unknown) => err instanceof StorageQuotaError && /Saving it to s3:\/\/x\/ instead failed too \(denied\)/.test(err.message),
	);

	// A browser's upload address: the folder's, with the line to show.
	const put = { target: "put" as const, upload_url: "https://own.test/put", upload_method: "PUT" as const, upload_headers: {}, file_url: "https://own.test/f", ref: { key: "k" } };
	const offeringFolder = () => Object.assign(folder("s3://mine/uploads/"), { offerUpload: async () => put });
	const supabaseFull = Object.assign(fakeStore("supabase"), {
		offerUpload: async () => {
			throw full();
		},
	});
	const offered = await offerAccountUpload(request, info, { stores: [supabaseFull], preference: null, spares: [offeringFolder()] });
	assert.deepEqual([offered.store, offered.fallbackReason], ["own", "storage_full"]);
	assert.equal(offered.offer.fallback_message, "Your storage is full — saved to s3://mine/uploads/ instead.");
	await assert.rejects(offerAccountUpload(request, info, { stores: [supabaseFull], preference: null }), StorageQuotaError);

	// A route's own cap check refused it (My Files): only the person's own storage is asked.
	const hl = Object.assign(fakeStore("highlevel", {}, ["ghl"]), { offerUpload: async () => ({ target: "ghl" }) });
	const myFile = { ...request, area: "my-files" as const };
	const routed = await offerAccountUpload(myFile, info, { stores: [hl, fakeStore("supabase")], storageFull: full(), spares: [offeringFolder()] });
	assert.deepEqual([routed.store, routed.fallbackReason], ["own", "storage_full"]);
	await assert.rejects(offerAccountUpload(myFile, info, { stores: [hl, fakeStore("supabase")], storageFull: full() }), StorageQuotaError);

	// A copy of a file at a URL whose shared location is full.
	const copied = await storeInOwnFolder(myFile, file, { from: "HighLevel", full: full() }, { spares: [folder("gdrive:/in")] });
	assert.deepEqual([copied.label, copied.fallbackReason], ["gdrive:/in", "storage_full"]);
	await assert.rejects(storeInOwnFolder(myFile, file, { from: "HighLevel", full: full() }, { spares: [] }), StorageQuotaError);
});

test("wiring: the My Files route and the URL copy hand a full account to the person's own folder", async () => {
	const { readFileSync } = await import("node:fs");
	const route = readFileSync("app/api/editor/shared-ghl-upload-target/route.ts", "utf8");
	assert.match(route, /storageFull = err;/);
	assert.match(route, /\.\.\.\(storageFull \? \{ storageFull \} : \{\}\)/);
	assert.match(route, /if \(err instanceof StorageFullError\) return err\.toResponse\(\);/);
	const copy = readFileSync("integrations/highlevel/url-copy.ts", "utf8");
	assert.match(copy, /cause: null, full: err \}/);
});

test("wiring: My Files uploads tell the person where the file went (the offer's line, shown once)", async () => {
	const { readFileSync } = await import("node:fs");
	const read = (p: string) => readFileSync(p, "utf8");
	// The route passes the offer's line on every kind of target; the server upload returns it too.
	assert.match(read("app/api/editor/shared-ghl-upload-target/route.ts"), /const said = offer\.fallback_message \? \{ fallback_message: offer\.fallback_message \} : \{\};/);
	assert.match(read("lib/my-files/upload.ts"), /fallbackMessage: accountFallbackMessage\(/);
	assert.match(read("app/api/editor/upload-to-shared-ghl/route.ts"), /fallback_message: result\.fallbackMessage/);
	// Both browser uploaders carry it as `notice` and show it once per upload.
	const app = read("lib/storage/app-upload.ts");
	assert.match(app, /showUploadNotice\(stored\.notice\)/);
	// The relay and a store's own address (this site's Supabase is gone).
	assert.equal(app.match(/notice: target\.fallback_message/g)?.length, 2);
	assert.match(app, /notice: json\.fallback_message/);
	const pipeline = read("packages/actioneditor-editor/services/pipeline-source-upload.ts");
	assert.match(pipeline, /showUploadNotice\(notice\)/);
	assert.equal(pipeline.match(/notice: target\.fallback_message/g)?.length, 3);
	// Pages without the editor's notices show it in their own status line.
	assert.match(read("app/(embeds)/recorder/page.tsx"), /savedToLibrary && libraryNotice/);
	assert.match(read("app/(workspace)/document/[documentId]/document-editor-client.tsx"), /setStatus\(notice \?\? t\("savedMyFiles"/);
	assert.match(read("app/(workspace)/document/[documentId]/sheet-editor-client.tsx"), /setStatus\(notice \?\? t\("savedMyFiles"/);
	// Off the browser it does nothing.
	const { showUploadNotice } = await import("../lib/storage/upload-notice");
	assert.doesNotThrow(() => showUploadNotice("Your storage is full — saved to s3://x/ instead."));
});

test("a My Files upload that fails shows the server's sentence, not its raw JSON", async () => {
	const { responseError } = await import("../packages/actioneditor-editor/services/pipeline-source-upload");
	const full = {
		error: "Storage is full: 25 MB of 98 KB used. Free up space or upgrade for more. Or choose a folder in your own storage (S3, Hugging Face, Dropbox or Google Drive) in Settings, and files are saved there when your storage is full.",
		upgrade: { feature: "cloud_compute", storage: { usedBytes: 26071391, maxBytes: 100000 } },
	};
	const err = await responseError(new Response(JSON.stringify(full), { status: 413 }), "Failed to get upload target");
	assert.equal(err.message, full.error);
	assert.doesNotMatch(err.message, /[{}"]|cloud_compute|\(413\)/);
	// A store's own reply that is not JSON: what failed, the status, the start of the body.
	const xml = await responseError(new Response("<Error><Code>AccessDenied</Code></Error>\n", { status: 403 }), "Upload failed");
	assert.equal(xml.message, "Upload failed (403): <Error><Code>AccessDenied</Code></Error>");
	const empty = await responseError(new Response("", { status: 502, statusText: "Bad Gateway" }), "Upload failed");
	assert.equal(empty.message, "Upload failed (502): Bad Gateway");
});

test("full storage: the Uploads page, an agent's upload address and upload links hand the file to the person's own folder", async () => {
	const { offerOwnFolderWhenFull } = await import("../lib/storage/account");
	const { readFileSync } = await import("node:fs");
	const read = (p: string) => readFileSync(p, "utf8");
	const full = () => new StorageQuotaError("owner_full", "Storage is full.");
	const put = { target: "put" as const, upload_url: "https://own.test/put", upload_method: "PUT" as const, upload_headers: {}, file_url: "https://own.test/f", ref: { key: "k" } };
	const folder = Object.assign(fakeStore("own"), { label: "s3://mine/uploads/", offerUpload: async () => put });
	const hl = Object.assign(fakeStore("highlevel", {}, ["ghl"]), { offerUpload: async () => ({ target: "ghl" }) });

	const offer = await offerOwnFolderWhenFull("u1", info, full(), "test", { stores: [hl, fakeStore("supabase")], spares: [folder] });
	assert.equal(offer.upload_url, "https://own.test/put");
	assert.ok(offer.upload_ref);
	assert.equal(offer.fallback_message, "Your storage is full — saved to s3://mine/uploads/ instead.");
	// No folder: the refusal, saying a folder of their own would take it.
	await assert.rejects(
		offerOwnFolderWhenFull("u1", info, full(), "test", { stores: [hl, fakeStore("supabase")], spares: [] }),
		(err: unknown) => err instanceof StorageQuotaError && /Or choose a folder in your own storage .* in Settings/.test(err.message),
	);

	// Their folder already holds My Files: still named, since these files usually go to our storage.
	const home = Object.assign(fakeStore("own"), { label: "Google Drive: Action Editor/Uploads", offerUpload: async () => put });
	const named = await offerOwnFolderWhenFull("u1", info, full(), "test", { stores: [home, fakeStore("supabase")], preference: null });
	assert.equal(named.fallback_message, "Your storage is full — saved to Google Drive: Action Editor/Uploads instead.");

	// A file in a folder of the person's own is recorded under the store's id, which the ledger's check allows.
	const conn = read("lib/storage/account/connection-store.ts");
	assert.match(conn, /ledger: \{ provider: OWN_STORE_ID, store: OWN_STORE_ID,/);

	// The Uploads page and an agent's upload address ask My Files in the account's
	// order (offerAccountUpload), which hands a full account to the person's own
	// folder; neither stages in this install's Supabase any more.
	const page = read("app/(workspace)/workspace/uploads/uploads-client.tsx");
	assert.match(page, /uploadToAppStorage\(\{/);
	assert.match(page, /notice/);
	assert.doesNotMatch(read("app/(workspace)/workspace/experience-actions.ts"), /getStorageUploadUrlAction|confirmOwnFolderUploadAction/);
	const tools = read("lib/mcp/tools/sources.ts");
	assert.match(tools, /offerAccountUpload\(\s*\{ userId: ownerId,/);
	assert.match(tools, /uploadRef: offer\.upload_ref/);
	assert.match(tools, /return addUploadedToMyFiles\(ctx,/);
	const reserve = read("app/api/upload-link/reserve/route.ts");
	assert.match(reserve, /ownStoreFor\(claims\.userId, "output"\)/);
	assert.match(reserve, /\$\{FULL_STORAGE_HINT\}/);
	const part = read("app/api/upload-link/part-target/route.ts");
	assert.match(part, /input\.store \? input : await ownStoreFor\(userId, "output"\)/);
});

test("My Files names the folder of the person's own it shows, in every source list", async () => {
	const realFetch = globalThis.fetch;
	const answer = (input: unknown) =>
		(async () => new Response(JSON.stringify({ input }), { status: 200 })) as unknown as typeof fetch;
	try {
		globalThis.fetch = answer({ label: "Google Drive: Action Editor/Uploads", keepCopy: false });
		const fresh = async () => (await import(`../lib/storage/my-files-home-label.ts?${Math.random()}`)).myFilesHomeLabel() as Promise<string | null>;
		assert.equal(await fresh(), "Google Drive: Action Editor/Uploads");
		// "Keep a copy": My Files stays in account storage, so no folder is named.
		globalThis.fetch = answer({ label: "Google Drive: X", keepCopy: true });
		assert.equal(await fresh(), null);
		globalThis.fetch = answer(null);
		assert.equal(await fresh(), null);
	} finally {
		globalThis.fetch = realFetch;
	}
	const { readFileSync } = await import("node:fs");
	for (const p of [
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
		"packages/actioneditor-editor/editor/CloudSourcesSection.tsx",
	]) {
		assert.match(readFileSync(p, "utf8"), /useMyFilesHomeLabel\(/, p);
		assert.match(readFileSync(p, "utf8"), /myFilesHome\s*\?/, p);
	}
});

test("wiring: an offer into the shared HighLevel location checks the cap; an agent's upload goes to My Files; an export's ledger row is awaited", async () => {
	const { readFileSync } = await import("node:fs");
	const read = (p: string) => readFileSync(p, "utf8");

	// Exports and an agent's upload address reach HighLevel through offerUpload:
	// without a cap check there a full account kept filling (found live 2026-12-22).
	const hl = read("integrations/highlevel/storage.ts");
	const offer = hl.slice(hl.indexOf("async offerUpload("), hl.indexOf("async deleteObject("));
	assert.match(offer, /assertStorageRoom\(\{[\s\S]*destination: "shared_ghl"/);
	assert.match(offer, /if \(shared\) await roomInShared\(\);/);
	// The shared location as the fallback of a linked one is checked too.
	assert.match(offer, /await roomInShared\(\);\s*return \{ \.\.\.\(await resolveGhlUploadHandoff\(\{ internalUserId: request\.userId, locationId: requireSharedGhlLocationId\(\)/);

	// The agent's upload address is My Files' (the shared folder), never a location the account linked.
	const tool = read("lib/mcp/tools/sources.ts");
	assert.match(tool, /area: "my-files", role: "input", useOwn: false, where: "mcp\/source_upload_url"/);

	// A file deleted in My Files stops counting: its ledger row is marked deleted.
	const myFiles = read("integrations/highlevel/my-files.ts");
	assert.match(myFiles, /await deleteHighLevelMedia\(target\.token, target\.location_id, opts\.id\);[\s\S]*?await markGhlFileDeleted\(\{ userId, locationId: target\.location_id, mediaId: id, urls: \[\] \}, "deleted in My Files"\);/);

	// The confirm route's ledger write is its last work: un-awaited, the host drops it.
	const confirm = read("lib/upload/presigned.ts");
	assert.doesNotMatch(confirm, /void recordStorageObject/);
	// Two for an account's export, one for a HighLevel workflow's file (confirmWorkflowSave).
	assert.equal(confirm.match(/await recordStorageObject\(/g)?.length, 3);
});
