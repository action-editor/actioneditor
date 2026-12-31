/**
 * The pluggable seams and their documentation, held together.
 *
 * A seam's defining file starts with a `PLUGGABLE SEAM: <name>` header.
 * lib/developers/docs.ts lists every seam under the page of /developers that
 * documents it, docs/developers/<slug>.md is that page, and
 * docs/PLUGGABLE-SEAMS.md is the index the headers point to. This test fails
 * when one of them is changed and the others are not.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import {
	DEVELOPER_DOC_GROUPS,
	DEVELOPER_DOCS,
	DEVELOPER_DOCS_DIR,
	DEVELOPER_DOCS_INDEX,
	developerDocFile,
	developerDocPath,
	developerDocSeams,
} from "../lib/developers/docs";
import { highLevelSignupUrl, loadDeveloperDocPage } from "../lib/developers/page";
import { AFFILIATE_LINK_REL, HIGHLEVEL_SIGNUP_LINK_TOKEN, renderDeveloperDoc } from "../lib/developers/render";
import { HIGHLEVEL_REFERRAL_URL } from "../lib/ghl/referral";
import { TUTORIALS } from "../lib/setup/tutorials";
import { VOICE_PREVIEW_URLS } from "../lib/tts/voice-previews";

const ROOT = join(import.meta.dirname, "..");
const INDEX_FILE = "docs/PLUGGABLE-SEAMS.md";
const HEADER = /PLUGGABLE SEAM:\s*(.+?)\s*\(index: docs\/PLUGGABLE-SEAMS\.md\)/;

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** Folders that hold no source of ours (.claude holds worktrees: whole copies of the repository). */
const SKIP_DIRS = new Set(["node_modules", ".git", ".claude", ".output", ".output-desktop", ".nitro", ".tanstack", ".vercel", "dist", "build", "out", "coverage", "test-results", "playwright-report"]);

function sourceFiles(dir: string, found: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const path = join(dir, name);
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(path);
		} catch {
			continue; // a dangling link
		}
		if (stat.isDirectory()) sourceFiles(path, found);
		else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) found.push(path);
	}
	return found;
}

/** Every file whose header names a seam: its path from the root, and the name. */
function seamHeaders(): { file: string; name: string }[] {
	const out: { file: string; name: string }[] = [];
	for (const path of sourceFiles(ROOT)) {
		const file = relative(ROOT, path).split("\\").join("/");
		// This test and the list itself write the words without being a seam.
		if (file === "test/pluggable-seams.test.ts" || file === "lib/developers/docs.ts") continue;
		// A header is the comment a file starts with.
		const head = readFileSync(path, "utf8").slice(0, 600);
		const match = HEADER.exec(head);
		if (match) out.push({ file, name: match[1] });
		else assert.ok(!/^\s*\/?\*+\s*PLUGGABLE SEAM:/m.test(head), `${file}: a PLUGGABLE SEAM header must end with "(index: docs/PLUGGABLE-SEAMS.md)"`);
	}
	return out.sort((a, b) => a.file.localeCompare(b.file));
}

const listed = developerDocSeams();

test("every PLUGGABLE SEAM header is listed in lib/developers/docs.ts under its name, and the other way round", () => {
	const headers = seamHeaders();
	assert.ok(headers.length > 0, "no PLUGGABLE SEAM header was found");
	const want = headers.map((h) => `${h.file} :: ${h.name}`);
	const have = [...listed].sort((a, b) => a.file.localeCompare(b.file)).map((s) => `${s.file} :: ${s.name}`);
	assert.deepEqual(have, want, "lib/developers/docs.ts (`seams`) and the PLUGGABLE SEAM headers disagree. Left: the list. Right: the headers.");
	assert.equal(new Set(listed.map((s) => s.file)).size, listed.length, "a defining file is listed twice");
	assert.equal(new Set(listed.map((s) => s.name)).size, listed.length, "a seam name is listed twice");
});

test("every listed defining file exists", () => {
	for (const seam of listed) assert.ok(existsSync(join(ROOT, seam.file)), `${seam.file} (${seam.name}) is not in the repository`);
});

test("every page has a Markdown file and every Markdown file a page", () => {
	const slugs = DEVELOPER_DOCS.map((doc) => doc.slug);
	assert.equal(new Set(slugs).size, slugs.length, "a slug is listed twice");
	for (const doc of DEVELOPER_DOCS) {
		assert.match(doc.slug, /^[a-z][a-z0-9-]*$/, `${doc.slug}: a slug is lower-case letters, digits and dashes`);
		assert.ok(DEVELOPER_DOC_GROUPS.includes(doc.group), `${doc.slug}: unknown group`);
		assert.ok(doc.title.trim() && doc.description.trim(), `${doc.slug}: a title and a description`);
		assert.ok(existsSync(join(ROOT, developerDocFile(doc.slug))), `${developerDocFile(doc.slug)} is missing`);
		assert.match(read(developerDocFile(doc.slug)), /^# \S/, `${developerDocFile(doc.slug)} starts with its "# " heading`);
		if (doc.group === "reference") assert.ok(doc.seams?.length, `${doc.slug}: a reference page documents at least one seam`);
		else assert.equal(doc.seams, undefined, `${doc.slug}: only reference pages list seams`);
	}
	const files = readdirSync(join(ROOT, DEVELOPER_DOCS_DIR)).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3));
	assert.deepEqual(files.sort(), [...slugs].sort(), `${DEVELOPER_DOCS_DIR} and DEVELOPER_DOCS name different pages`);
	assert.equal(DEVELOPER_DOCS[0].slug, DEVELOPER_DOCS_INDEX, "the overview comes first");
});

test("every reference page names the defining file of each of its seams", () => {
	for (const doc of DEVELOPER_DOCS) {
		const markdown = read(developerDocFile(doc.slug));
		for (const seam of doc.seams ?? []) {
			assert.ok(markdown.includes(`\`${seam.file}\``), `${developerDocFile(doc.slug)} does not mention \`${seam.file}\` (${seam.name})`);
			assert.ok(markdown.includes(seam.name), `${developerDocFile(doc.slug)} does not name the seam "${seam.name}"`);
		}
	}
});

test("docs/PLUGGABLE-SEAMS.md and the overview list the same seams as lib/developers/docs.ts", () => {
	const rows = read(INDEX_FILE)
		.split("\n")
		.filter((line) => line.startsWith("| ") && !line.startsWith("| Seam "))
		.map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
	const have = rows.map(([name, file, page]) => `${name} :: ${file} :: ${page}`);
	const want = listed.map((s) => `${s.name} :: \`${s.file}\` :: \`${developerDocFile(s.slug)}\`, shown at ${developerDocPath(s.slug)}`);
	assert.deepEqual(have, want, `${INDEX_FILE}: its table and lib/developers/docs.ts disagree. Left: the table. Right: the list.`);

	const overview = read(developerDocFile(DEVELOPER_DOCS_INDEX));
	for (const seam of listed) {
		const row = overview.split("\n").find((line) => line.startsWith("|") && line.includes(`| ${seam.name} | \`${seam.file}\` |`));
		assert.ok(row, `the overview's table has no row for "${seam.name}" with \`${seam.file}\``);
		assert.ok(row.includes(`](${developerDocPath(seam.slug)})`), `the overview's row for "${seam.name}" does not link to ${developerDocPath(seam.slug)}`);
	}
});

/** First folders of the repository a path in the docs may start with. */
const TOP_FOLDERS = ["app", "bridge", "components", "desktop", "docs", "integrations", "lib", "packages", "public", "scripts", "sites", "src", "supabase", "test", "third-party", "workers"];
const PATH_LIKE = new RegExp(`^(${TOP_FOLDERS.join("|")})/\\S+$`);

/** What is written in backticks outside code blocks. */
function inlineCode(markdown: string): string[] {
	const out: string[] = [];
	let inCode = false;
	for (const line of markdown.split("\n")) {
		if (line.startsWith("```")) {
			inCode = !inCode;
			continue;
		}
		if (inCode) continue;
		for (const match of line.matchAll(/`([^`]+)`/g)) out.push(match[1]);
	}
	return out;
}

test("every repository path the pages write in backticks exists", () => {
	const files = [INDEX_FILE, ...DEVELOPER_DOCS.map((doc) => developerDocFile(doc.slug))];
	let checked = 0;
	for (const file of files) {
		for (const code of inlineCode(read(file))) {
			// A path with a placeholder (<id>, *, …) names a shape, not a file.
			if (!PATH_LIKE.test(code) || /[<>*…]/.test(code)) continue;
			checked++;
			assert.ok(existsSync(join(ROOT, code)), `${file} names \`${code}\`, which is not in the repository`);
		}
	}
	assert.ok(checked > 100, `only ${checked} paths were checked: the pattern no longer matches the pages`);
});

test("links between the pages lead to pages that exist", () => {
	const paths = new Set(DEVELOPER_DOCS.map((doc) => developerDocPath(doc.slug)));
	for (const doc of DEVELOPER_DOCS) {
		for (const match of read(developerDocFile(doc.slug)).matchAll(/\]\((\/developers[^)#\s]*)/g)) {
			assert.ok(paths.has(match[1]), `${developerDocFile(doc.slug)} links to ${match[1]}, which is no page`);
		}
	}
});

test("the HighLevel sign-up link comes from the constant and is shown as an affiliate link", () => {
	const file = developerDocFile("run-your-own-site");
	const markdown = read(file);
	// The address is never typed into a page: only the token is.
	for (const doc of DEVELOPER_DOCS) {
		assert.ok(!/gohighlevel\.com|fp_ref=/i.test(read(developerDocFile(doc.slug))), `${developerDocFile(doc.slug)} types a HighLevel address: link to ${HIGHLEVEL_SIGNUP_LINK_TOKEN} instead`);
	}
	const line = markdown.split("\n").find((l) => l.includes(`](${HIGHLEVEL_SIGNUP_LINK_TOKEN})`));
	assert.ok(line, `${file} has no link to ${HIGHLEVEL_SIGNUP_LINK_TOKEN}`);
	assert.match(line, /affiliate link/i, `${file}: the line with the HighLevel link must say it is an affiliate link`);

	// With no HIGHLEVEL_SIGNUP_URL the link is the constant in lib/ghl/referral.ts.
	assert.equal(highLevelSignupUrl({}), HIGHLEVEL_REFERRAL_URL);
	const page = loadDeveloperDocPage("run-your-own-site", {});
	assert.ok(page);
	const anchors = [...page.html.matchAll(/<a href="([^"]*)"([^>]*)>([^<]*)<\/a>/g)].filter((a) => a[2].includes("data-affiliate-link"));
	assert.equal(anchors.length, 1, "one affiliate link on the page");
	assert.equal(anchors[0][1].replace(/&amp;/g, "&"), HIGHLEVEL_REFERRAL_URL);
	assert.ok(anchors[0][2].includes(`rel="${AFFILIATE_LINK_REL}"`), "the affiliate link is marked rel=sponsored");
	assert.ok(AFFILIATE_LINK_REL.split(" ").includes("sponsored") && AFFILIATE_LINK_REL.split(" ").includes("noopener"));
	assert.ok(!page.html.includes(HIGHLEVEL_SIGNUP_LINK_TOKEN), "the token is replaced");
	assert.match(page.html.slice(page.html.indexOf("data-affiliate-link")).slice(0, 400), /affiliate link/i, "the words follow the link");

	// An install that sets its own link shows its own, marked the same; anything but https is not shown.
	assert.equal(highLevelSignupUrl({ HIGHLEVEL_SIGNUP_URL: "https://www.gohighlevel.com/?fp_ref=someone" }), "https://www.gohighlevel.com/?fp_ref=someone");
	assert.equal(highLevelSignupUrl({ HIGHLEVEL_SIGNUP_URL: "javascript:alert(1)" }), HIGHLEVEL_REFERRAL_URL);
	const own = loadDeveloperDocPage("run-your-own-site", { HIGHLEVEL_SIGNUP_URL: "https://www.gohighlevel.com/?fp_ref=someone" });
	assert.ok(own?.html.includes(`<a href="https://www.gohighlevel.com/?fp_ref=someone" rel="${AFFILIATE_LINK_REL}"`));
	assert.throws(() => renderDeveloperDoc(`[x](${HIGHLEVEL_SIGNUP_LINK_TOKEN})`, { highLevelSignupUrl: "http://example.com" }));
});

test("the pages render, with headings for the side list and steps that keep their numbers", () => {
	for (const doc of DEVELOPER_DOCS) {
		const page = loadDeveloperDocPage(doc.slug, {});
		assert.ok(page, doc.slug);
		assert.ok(page.html.includes("<h1"), `${doc.slug}: a title`);
		assert.ok(page.headings.length >= 2, `${doc.slug}: at least two sections`);
		assert.equal(page.nav.length, DEVELOPER_DOCS.length);
		// The renderer reads a line that starts with "|" as a table row, so a table's cells hold no "|".
		assert.ok(!/<t[dh]>\s*<\/t[dh]>/.test(page.html), `${doc.slug}: a table has an empty cell (a "|" inside a cell splits it)`);
	}
	assert.equal(loadDeveloperDocPage("no-such-page", {}), null);
	assert.ok(renderDeveloperDoc("1. First\n2. Second", { highLevelSignupUrl: HIGHLEVEL_REFERRAL_URL }).html.includes("<strong>2.</strong> Second"));
});

test("the setup guide says that a site plays the project's voice samples, for as long as it does", () => {
	const page = loadDeveloperDocPage("run-your-own-site", {});
	const fixed = Object.values(VOICE_PREVIEW_URLS).some((address) => /^https:/.test(address));
	assert.equal(/What runs where.*built-in voice are files of the Action Editor project.*lib\/tts\/voice-previews\.ts.*Your site keeps no copy/s.test(page?.html ?? ""), fixed);
});

test("the setup guide has the walkthrough's steps, in its order", () => {
	const setup = TUTORIALS.find((t) => t.id === "setup");
	assert.ok(setup);
	const steps = [...read(developerDocFile("run-your-own-site")).matchAll(/^### (\d+)\. /gm)].map((m) => Number(m[1]));
	assert.deepEqual(steps, setup.steps.map((_, i) => i + 1), "docs/developers/run-your-own-site.md: one numbered step per step of the setup tutorial (lib/setup/tutorials.ts)");
	assert.ok(read(developerDocFile("run-your-own-site")).includes("](/admin?tutorial=setup)"));
});
