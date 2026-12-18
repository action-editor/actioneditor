/**
 * The `learnRemotes` site setting (lib/site/settings.ts): the owner's list of
 * more sites whose training and community this site shows.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_EXTRA_LEARN_REMOTES } from "../lib/learn/sources";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";

test("none by default", () => {
	assert.deepEqual(SITE_SETTING_DEFAULTS.learnRemotes, []);
});

test("origins are tidied and each kept once", () => {
	assert.deepEqual(parseSiteSetting("learnRemotes", ["https://Courses.Example.org/", " https://courses.example.org ", "https://b.example.com"]), [
		"https://courses.example.org",
		"https://b.example.com",
	]);
	assert.deepEqual(parseSiteSetting("learnRemotes", []), []);
});

test("one address that is not a plain public https site refuses the whole save", () => {
	for (const bad of ["http://courses.example.org", "https://courses.example.org/path", "https://127.0.0.1", "https://localhost", "https://user:pw@example.org", "https://example.org:8443", "", 7, null]) {
		assert.equal(parseSiteSetting("learnRemotes", ["https://ok.example.org", bad]), undefined, String(bad));
	}
	assert.equal(parseSiteSetting("learnRemotes", "https://ok.example.org"), undefined);
});

test("no more than the limit", () => {
	const many = Array.from({ length: MAX_EXTRA_LEARN_REMOTES + 1 }, (_, i) => `https://s${i}.example.org`);
	assert.equal(parseSiteSetting("learnRemotes", many), undefined);
	assert.equal(parseSiteSetting("learnRemotes", many.slice(0, MAX_EXTRA_LEARN_REMOTES))?.length, MAX_EXTRA_LEARN_REMOTES);
});
