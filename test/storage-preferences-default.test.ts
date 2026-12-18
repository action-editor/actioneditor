/**
 * Uploads and generated clips default to My Files (HighLevel), not Supabase.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_STORAGE_PREFERENCE } from "../lib/storage/destination";
import { schemaColumn } from "./helpers/schema-sql";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("preferred_storage defaults to ghl (My Files)", () => {
	assert.equal(DEFAULT_STORAGE_PREFERENCE, "ghl");
	const dest = read("lib/storage/destination.ts");
	assert.match(dest, /DEFAULT_STORAGE_PREFERENCE/);
	assert.doesNotMatch(
		dest,
		/\?\? ["']auto["']/,
		"missing user preference must not fall back to auto",
	);
	const prefs = read("lib/storage/preferences-service.ts");
	assert.match(prefs, /DEFAULT_STORAGE_PREFERENCE/);
});

test("settings UI lists My Files as the default destination", () => {
	const ui = read("app/(embeds)/ext/settings/storage-preferences-section.tsx");
	const copy = read("lib/i18n/messages/en/publicPages.json");
	assert.match(ui, /<option value="ghl">\{t\("optGhl"\)\}<\/option>/);
	assert.match(copy, /"optGhl": "My Files \(HighLevel\) — default"/);
	assert.doesNotMatch(ui, /otherwise CRAI \(recommended\)/);
	assert.doesNotMatch(copy, /otherwise CRAI \(recommended\)/);
});

test("the users.preferred_storage column defaults to ghl", () => {
	assert.equal(schemaColumn("users", "preferred_storage"), `"preferred_storage" "text" DEFAULT 'ghl'::"text" NOT NULL`);
});

test("this install's Supabase is no longer a storage choice", () => {
	const ui = read("app/(embeds)/ext/settings/storage-preferences-section.tsx");
	assert.doesNotMatch(ui, /value="supabase"/);
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		assert.doesNotMatch(read(`lib/i18n/messages/${lang}/publicPages.json`), /"supabaseStorage"/, lang);
	}
	const prefs = read("lib/storage/preferences-service.ts");
	assert.match(prefs, /if \(!\["auto", "ghl"\]\.includes\(patch\.preferred_storage\)\)/, "a new choice of it is refused");
	assert.match(prefs, /\["auto", "ghl"\]\.includes\(String\(userRes\.data\?\.preferred_storage\)\)[\s\S]{0,120}: DEFAULT_STORAGE_PREFERENCE/, "a saved one reads as the default");
	assert.doesNotMatch(read("lib/storage/destination.ts"), /resolveStorageTarget|"supabase" \|/);
});

test("with no account storage, Settings says nothing is saved until a folder is chosen", () => {
	const route = read("app/api/storage/output-destination/route.ts");
	assert.match(route, /return myFilesStore\(stores\)\.label;\s*\} catch \{\s*return null;/);
	assert.match(route, /\?\.label \?\? null,/);
	assert.match(route, /if \(accountStores\(\)\.length === 0\) body\.keepCopy = false;/, "no copy for a store that is not there");
	assert.doesNotMatch(route, /"None"/);
	const ui = read("components/storage-connections.tsx");
	assert.match(ui, /const noStore = account === null;/);
	assert.match(ui, /t\(role === "input" \? "inNoneNoStore" : "destNoneNoStore"\)/);
	assert.match(ui, /\{choice && !noStore \? \(/, "no keep-a-copy box");
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const copy = JSON.parse(read(`lib/i18n/messages/${lang}/accountSettings.json`)).storage;
		for (const key of ["inHintNoStore", "destHintNoStore", "inNoneNoStore", "destNoneNoStore", "inClearedNoStore", "destClearedNoStore", "noFolderChoice"]) {
			assert.ok(copy[key], `${lang} ${key}`);
		}
	}
});
