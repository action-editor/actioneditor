/**
 * Which URLs count as this install's own storage, and what a Set may keep.
 * The server reads, signs and re-hosts own-storage URLs that browsers hand it
 * (template migration, product-lab packs, the avatar proxy), so a
 * Supabase-shaped path on any other host, or another Supabase project, is not ours.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setMediaUrl } from "../lib/sets/parse";
import {
	isOwnSupabaseStorageUrl,
	isSupabaseUrl,
	ownSupabaseOrigins,
} from "../lib/storage/urls";

/** A legacy anon key: header.payload.signature, the payload naming the project. */
function keyFor(ref: string): string {
	const payload = Buffer.from(JSON.stringify({ iss: "supabase", ref, role: "anon" })).toString("base64url");
	return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}

const config = { urls: ["https://api.install.test", undefined], anonKey: keyFor("abcdefghijklmnop") };

test("own origins: the configured URLs and the project host the anon key names", () => {
	const origins = ownSupabaseOrigins(config);
	assert.ok(origins.has("https://api.install.test"));
	assert.ok(origins.has("https://abcdefghijklmnop.supabase.co"), "the custom domain is an alias for the project");
	assert.equal(origins.size, 2);
	assert.equal(ownSupabaseOrigins({ urls: ["not a url"], anonKey: "sb_publishable_x" }).size, 0);
});

test("own storage URLs: our hosts and the storage path only", () => {
	const own = (u: string) => isOwnSupabaseStorageUrl(u, config);
	assert.equal(own("https://api.install.test/storage/v1/object/public/post-media/u/a.png"), true);
	assert.equal(own("https://abcdefghijklmnop.supabase.co/storage/v1/object/sign/post-media-private/u/a.png?token=t"), true);
	// Shapes isSupabaseUrl still classifies as Supabase, which the server must not read as ours.
	for (const url of [
		"https://evil.test/storage/v1/object/public/post-media/u/a.png",
		"https://someoneelse.supabase.co/storage/v1/object/public/post-media/u/a.png",
		"http://169.254.169.254/storage/v1/object/public/x",
	]) {
		assert.equal(isSupabaseUrl(url), true, url);
		assert.equal(own(url), false, url);
	}
	assert.equal(own("https://api.install.test/rest/v1/users"), false, "not storage");
	assert.equal(own("https://user:pw@api.install.test/storage/v1/object/public/x"), false, "no credentials");
	assert.equal(own("http://api.install.test/storage/v1/object/public/x"), false, "the configured scheme");
	assert.equal(own("not a url"), false);
});

test("a local Supabase on http is still the install's own", () => {
	const local = { urls: ["http://127.0.0.1:54321"] };
	assert.equal(isOwnSupabaseStorageUrl("http://127.0.0.1:54321/storage/v1/object/public/post-media/a.png", local), true);
});

test("a Set keeps https media URLs (and its own storage) only", () => {
	assert.equal(setMediaUrl(" https://cdn.test/room.glb "), "https://cdn.test/room.glb");
	for (const bad of [
		"http://cdn.test/room.glb",
		"http://169.254.169.254/latest/meta-data/",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,<script>1</script>",
		"https://user:pw@cdn.test/a.png",
		"/relative/a.png",
		"",
		42,
		null,
	]) {
		assert.equal(setMediaUrl(bad), null, String(bad));
	}
});
