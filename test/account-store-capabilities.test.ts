/**
 * What used to be asked of an account store by its id is a field or a method
 * the store declares (lib/storage/account/types.ts): `myFiles.namedFolder`.
 * The built-in stores answer as the id branches did, and a made-up store gets
 * the same treatment by declaring the same. (`holdsUrl` and `takesMoveBack`
 * went with this install's Supabase store.)
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET ||= "test-secret";

import { highLevelAccountStore } from "../integrations/highlevel";
import { s3AccountStore } from "../integrations/s3";
import { ensureMyFilesNamedFolder } from "../lib/my-files/upload";
import { type AccountMyFiles, ALL_ACCOUNT_STORES, accountStoreById, OWN_STORE_ID } from "../lib/storage/account";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("what each built-in store declares is what its id used to stand for", () => {
	assert.deepEqual(
		ALL_ACCOUNT_STORES.map((s) => [s.id, typeof s.myFiles?.namedFolder === "function"]),
		[
			["highlevel", true],
			["s3", false],
		],
	);
});

test("accountStoreById finds a store by its id and nothing by another name", () => {
	assert.equal(accountStoreById("highlevel"), highLevelAccountStore);
	// This install's Supabase is no store any more.
	assert.equal(accountStoreById("supabase"), null);
	assert.equal(accountStoreById("s3"), s3AccountStore);
	// An alias is a preference's spelling, not an id; a person's own storage is no account store.
	for (const id of ["ghl", OWN_STORE_ID, "", null, undefined, "toString"]) assert.equal(accountStoreById(id), null);
});

function browser(folders: string[], extra: Partial<AccountMyFiles> = {}): { myFiles: AccountMyFiles; made: string[] } {
	const made: string[] = [];
	const myFiles = {
		async list() {
			return {
				items: folders.map((name) => ({ id: `id-${name}`, type: "folder" as const, name, url: "", size: 0, contentType: "", parentId: null })),
				total: folders.length,
				rootFolderId: "",
				allowed: true,
			};
		},
		async createFolder(_userId: string, opts: { name: string }) {
			made.push(opts.name);
			return { folderId: `new-${opts.name}` };
		},
		async move() {
			throw new Error("not used");
		},
		async remove() {},
		...extra,
	} as AccountMyFiles;
	return { myFiles, made };
}

test("a named folder: the store's own way when it has one, else found or made through its browser", async () => {
	// No `namedFolder` (Supabase, S3, a person's own): as before.
	const plain = browser(["Course"]);
	assert.equal(await ensureMyFilesNamedFolder("u1", "Course", plain), "id-Course");
	assert.equal(await ensureMyFilesNamedFolder("u1", " Kit ", plain), "new-Kit");
	assert.deepEqual(plain.made, ["Kit"]);
	assert.equal(await ensureMyFilesNamedFolder("u1", "  ", plain), "");
	// With it (HighLevel): the store is asked, the name as given, an empty one too.
	const asked: string[] = [];
	const own = browser(["Course"], {
		async namedFolder(_userId, name) {
			asked.push(name);
			return `own-${name.trim() || "root"}`;
		},
	});
	assert.equal(await ensureMyFilesNamedFolder("u1", "Course", own), "own-Course");
	assert.equal(await ensureMyFilesNamedFolder("u1", "", own), "own-root");
	assert.deepEqual(asked, ["Course", ""]);
	assert.deepEqual(own.made, []);
});

test("lib/my-files/upload.ts asks the store and names none", () => {
	const src = read("lib/my-files/upload.ts");
	assert.doesNotMatch(src, /Not on the seam yet/);
	assert.doesNotMatch(src, /\.id\s*===\s*"/);
	assert.doesNotMatch(src, /provider\s*===\s*"/);
	assert.doesNotMatch(src, /=== "(highlevel|supabase|ghl|s3)"/);
	assert.doesNotMatch(src, /from "@\/integrations\//);
	// The write result's storage type is the plugins' own stored values, not a list kept by hand.
	assert.match(read("lib/storage/upload.ts"), /storageType: "supabase" \| "ghl" \| ShareProvider;/);
});
