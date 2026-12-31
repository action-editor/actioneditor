/**
 * The MCP skill pages (docs/mcp/*.md, served as action-editor://skills/<slug>)
 * state facts about the code: tool counts, scene kinds, bundle names, caps,
 * which tools take which arguments. Each check here reads the fact from the
 * code and fails when the page says something else, so a page cannot drift.
 *
 *   pnpm exec tsx --test test/mcp-skill-docs.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { extractMarkdownSection, MCP_DOCS, readMcpDocMarkdown } from "../lib/mcp/markdown-loader";
import { ALL_TOOLS, getTool, listToolDescriptors } from "../lib/mcp/registry";
import { readResource } from "../lib/mcp/resources";
import { KIND_DEFS, KIND_BY_SLUG } from "../lib/template/components/catalog";
import { withAskedOrigin } from "../lib/site/app-origin";
import { SERVER_COPY_MAX_BYTES } from "../lib/util/url-bytes";
import { BUNDLE_FEATURE, FIRST_BOOT_BACKGROUND_ORDER } from "../workers/ai-image-video/src/stack-plan.mjs";
import { onSite } from "./helpers/site-setup";

const doc = (slug: string) => readFileSync(join(process.cwd(), "docs/mcp", `${slug}.md`), "utf8");
const read = (uri: string) => readResource(uri).contents[0].text ?? "";
const properties = (name: string) =>
	(getTool(name)?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};

/** A count the page states: exact, or `about N` (within 10%). */
function assertCount(stated: string, about: boolean, actual: number, what: string) {
	const n = Number(stated);
	if (about) {
		assert.ok(Math.abs(n - actual) <= Math.max(2, actual * 0.1), `${what}: page says about ${n}, code has ${actual}`);
	} else {
		assert.equal(n, actual, `${what}: page says ${n}, code has ${actual}`);
	}
}

test("a #fragment matches an exact anchor first, then a whole-word prefix, never a substring", () => {
	const md = "# Doc\n\n## Publish workflow (template → schedule)\na\n\n## Schedule\nb\n\n### Schedule rules\nc\n\n## Other\nd";
	assert.equal(extractMarkdownSection(md, "schedule"), "## Schedule\nb\n\n### Schedule rules\nc");
	assert.equal(extractMarkdownSection(md, "publish"), "## Publish workflow (template → schedule)\na");
	assert.equal(extractMarkdownSection(md, "schedule-rules"), "### Schedule rules\nc");
	assert.equal(extractMarkdownSection(md, "sched"), null, "a partial word is no match");
	assert.equal(extractMarkdownSection(md, "workflow"), null, "a word inside an anchor is no match");
	assert.equal(extractMarkdownSection(md, "x"), null);

	const schedule = read("action-editor://skills/tool-reference#schedule");
	assert.match(schedule, /^## Schedule\n/, "tool-reference#schedule is the Schedule section");
	const miss = read("action-editor://skills/overview#x");
	assert.ok(miss.startsWith("<!-- no section"), "an unknown fragment lists the sections, not a random match");
});

test("the guide gives the address of the site it is read on, on its pages and to an AI app", async () => {
	const own = (site: string) => {
		for (const { slug, resourceUri: uri } of MCP_DOCS) {
			assert.doesNotMatch(readMcpDocMarkdown(slug), /https:\/\/www\.actioneditor\.com/, `${slug} page`);
			assert.doesNotMatch(read(uri), /https:\/\/www\.actioneditor\.com/, uri);
		}
		for (const text of [readMcpDocMarkdown("overview"), read("action-editor://skills/overview")]) {
			assert.ok(text.includes(`Endpoint: \`${site}/api/mcp\``), "the address to connect to");
			assert.ok(text.includes(`"--origin", "${site}"`), "the bridge opens this site");
		}
		assert.ok(read("action-editor://skills/chatgpt-setup").includes(`\`${site}/api/mcp?key=`));
	};
	await onSite({ env: { PUBLIC_APP_URL: "https://video.example.com" } }, () => own("https://video.example.com"));
	await onSite({ settings: { address: "https://video.example.com" } }, () => withAskedOrigin("https://evil.example", () => own("https://video.example.com")));
	await onSite({}, () => withAskedOrigin("https://asked.example", () => own("https://asked.example")));
});

test("overview: the guided and full catalog sizes match the registry", () => {
	const m = /to see (about )?(\d+) tools instead of (about )?(\d+)/.exec(doc("overview"));
	assert.ok(m, "overview states the guided catalog size");
	assertCount(m[2], !!m[1], listToolDescriptors({ catalog: "guided" }).length, "guided catalog");
	assertCount(m[4], !!m[3], listToolDescriptors().length, "full catalog");
});

test("template-components: the scene kind count and named slugs match the catalog", () => {
	const text = doc("template-components");
	const m = /there are (\d+), including ([^.]+)\./.exec(text);
	assert.ok(m, "template-components states how many scene kinds there are");
	assert.equal(Number(m[1]), KIND_DEFS.length, `page says ${m[1]} kinds, catalog has ${KIND_DEFS.length}`);
	for (const [, slug] of m[2].matchAll(/`([a-z_]+)`/g)) assert.ok(KIND_BY_SLUG.has(slug), `scene kind ${slug} exists`);
});

test("where-jobs-run: the boot order and every bundle named exist in the worker", () => {
	const text = doc("where-jobs-run");
	const chain = /`FIRST_BOOT_BACKGROUND_ORDER`: ([^.]*?)(?: \(last and optional\))?\./.exec(text);
	assert.ok(chain, "where-jobs-run lists the boot order");
	const named = [...chain[1].matchAll(/`([a-z0-9.-]+)`/g)].map((x) => x[1]);
	assert.deepEqual(named, FIRST_BOOT_BACKGROUND_ORDER, "the boot order on the page is FIRST_BOOT_BACKGROUND_ORDER");

	const bundles = new Set([...Object.keys(BUNDLE_FEATURE), ...FIRST_BOOT_BACKGROUND_ORDER]);
	const bundleShaped = /^(qwen[a-z0-9.]*-|flux|wan-|trellis$|musetalk$|realesrgan$|nudenet-|nsfw-|vision-index$|ambient-)/;
	for (const [, name] of text.matchAll(/`([a-z0-9][a-z0-9.-]*)`/g)) {
		if (bundleShaped.test(name)) assert.ok(bundles.has(name), `bundle ${name} on the page exists in stack-plan.mjs`);
	}
	const enumValues = (properties("worker_prefetch").bundle as { enum?: string[] }).enum ?? [];
	for (const [, name] of text.matchAll(/pull `([a-z0-9.-]+)` with `worker_prefetch`/g))
		assert.ok(enumValues.includes(name), `worker_prefetch takes bundle ${name}`);
});

test("no page or description calls every editor_set_* sync while one is long-running", () => {
	const longRunning = ALL_TOOLS.filter((t) => t.name.startsWith("editor_set_") && t.longRunning).map((t) => t.name);
	if (longRunning.length === 0) return;
	const claim = /editor_set_\*`? (?:are|is) sync/;
	for (const slug of ["overview", "where-jobs-run", "template-authoring", "tool-reference"])
		assert.doesNotMatch(doc(slug), claim, `${slug}.md calls editor_set_* sync, but ${longRunning.join(", ")} can return a job`);
	for (const t of ALL_TOOLS) assert.doesNotMatch(t.description, claim, `${t.name} description calls editor_set_* sync`);
});

test("link-ingestion: the server copy limit is SERVER_COPY_MAX_BYTES", () => {
	const mb = SERVER_COPY_MAX_BYTES / (1024 * 1024);
	const stated = [...doc("link-ingestion").matchAll(/(?:up to|over) (\d+) MB a file|file over (\d+) MB is not copied/g)];
	assert.ok(stated.length >= 2, "link-ingestion states the copy limit");
	for (const m of stated) assert.equal(Number(m[1] ?? m[2]), mb, `page says ${m[0]}, code copies up to ${mb} MB`);
});

test("local-ai-inventory: preferContainer is declared on exactly the tools it names", () => {
	const m = /It is\s+declared on ([\s\S]*?)\)\./.exec(doc("local-ai-inventory"));
	assert.ok(m, "local-ai-inventory names where preferContainer is declared");
	const named = [...m[1].matchAll(/`([a-z0-9_]+)`/g)].map((x) => x[1]).sort();
	const declared = ALL_TOOLS.filter((t) => "preferContainer" in properties(t.name))
		.map((t) => t.name)
		.sort();
	assert.deepEqual(named, declared);
});

test("startFrameUrl / endFrameUrl are named only on tools that take them", () => {
	const sentence = /`?startFrameUrl`? \/\s*`?endFrameUrl`? on ([^.]*?)(?:, or walk|\.)/g;
	const sources = [
		["template-authoring.md", doc("template-authoring")],
		["editor_generate_image", getTool("editor_generate_image")?.description ?? ""],
	] as const;
	for (const [where, text] of sources) {
		const hits = [...text.matchAll(sentence)];
		assert.ok(hits.length > 0, `${where} names where a kept url goes`);
		for (const hit of hits) {
			for (const [, tool] of hit[1].matchAll(/`?([a-z0-9]+_[a-z0-9_]+)`?/g)) {
				assert.ok("startFrameUrl" in properties(tool), `${where}: ${tool} does not take startFrameUrl`);
			}
		}
	}
});
