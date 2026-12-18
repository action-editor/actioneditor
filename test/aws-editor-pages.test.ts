/**
 * The AWS editor server's own pages (workers/aws/editor/pages.ts): every text they and server.ts's messages use is
 * in page-text.json in every language with the same tags and {parts}; they follow light and dark, and their filled
 * buttons are the brand green.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { PAGE_LANGS, pageLang } from "../workers/aws/editor/page-text";
import { loginPage, settingsPage } from "../workers/aws/editor/pages";

const TEXT = JSON.parse(readFileSync("workers/aws/editor/page-text.json", "utf8")) as Record<string, Record<string, string>>;
const LANGS = Object.keys(PAGE_LANGS).filter((l) => l !== "en") as (keyof typeof PAGE_LANGS)[];
const pages = readFileSync("workers/aws/editor/pages.ts", "utf8");
const server = readFileSync("workers/aws/editor/server.ts", "utf8");

/** The English texts: pages.ts' t(lang, "…") and the messages server.ts shows on them. */
function keys(): string[] {
	const out = new Set<string>();
	for (const m of pages.matchAll(/t\(lang, (`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*")/g)) out.add(m[1].slice(1, -1));
	for (const m of server.matchAll(/loginPage\(\{[^}]*error: "([^"]+)"/g)) out.add(m[1]);
	for (const m of server.matchAll(/back\(res, "([^"]+)"\)/g)) out.add(m[1]);
	for (const m of server.matchAll(/Location: "\/__ae\/settings\?m=([^"]+)"/g)) out.add(decodeURIComponent(m[1].replace(/\+/g, " ")));
	return [...out];
}
const marks = (s: string) => [...s.matchAll(/<[^>]+>|\{[a-zA-Z]\w*\}/g)].map((m) => m[0]).sort();

test("every text is in every language, with the same tags and parts", () => {
	const all = keys();
	assert.ok(all.length > 50);
	for (const lang of LANGS) {
		for (const en of all) {
			const tr = TEXT[lang]?.[en];
			assert.ok(tr, `${lang}: no translation for ${en}`);
			assert.deepEqual(marks(tr), marks(en), `${lang}: ${en}`);
		}
	}
});

test("the language is the cookie's, else the browser's, else English", () => {
	assert.equal(pageLang("es-MX,es;q=0.9", undefined), "es");
	assert.equal(pageLang("de,ja;q=0.5", ""), "ja");
	assert.equal(pageLang("es", "x=1; ae_lang=hi"), "hi");
	assert.equal(pageLang(undefined, "ae_lang=xx"), "en");
});

test("both pages render in each language, light and dark, with green buttons", () => {
	const tls = { trusted: true, staging: true, ip: "1.2.3.4", daysLeft: 5, busy: false, error: "", terms: "https://le.example/terms" };
	for (const lang of ["en", ...LANGS] as (keyof typeof PAGE_LANGS)[]) {
		const login = loginPage({ lang, error: "That password is not right.", firstPasswordFile: true });
		const settings = settingsPage({ lang, connections: [{ provider: "s3", label: "Amazon S3", ready: true, detail: "Folder <x>" }], mustChange: false, address: "https://1.2.3.4", message: "S3 bucket connected.", tls });
		for (const html of [login, settings]) {
			assert.match(html, new RegExp(`<html lang="${lang}">`));
			assert.doesNotMatch(html, /\{[a-zA-Z]\w*\}/, `${lang}: a part was not filled`);
			assert.match(html, /@media \(prefers-color-scheme:dark\)/);
			assert.match(html, /button\{[^}]*background:var\(--brand\);color:var\(--on-brand\)/);
		}
		assert.ok(settings.includes("Folder &lt;x&gt;"), "connection details are escaped");
		assert.ok(settings.includes("1.2.3.4"));
		if (lang !== "en") assert.ok(!login.includes(">Sign in<"), `${lang}: the button is translated`);
	}
});
