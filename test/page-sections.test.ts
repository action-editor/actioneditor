/**
 * page-sections.test.ts: promotion and UGC plans as kinds of page.
 * Their sections are ordered and
 * hidden by the owner, each once and in its own column; what visitors may
 * add to a promotion plan defaults to comments and posts or ads and is
 * checked on the server; visitor blocks are only allowed types, checked by
 * the block's own rules; the plan pages and routes read these settings; the
 * words are there in every language.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import { LOCALES } from "../lib/i18n/locales";
import { defaultKindSettings, kindIsEditable, sanitizeKindSettings, storedKindSettings } from "../lib/pages/kind-settings";
import { PROMOTION_KIND, UGC_KIND } from "../lib/pages/kinds";
import { defaultSectionLayout, PROMOTION_SECTIONS, sectionLayoutOf, UGC_SECTIONS, VISITOR_BLOCK_TYPES } from "../lib/pages/sections";
import { PageInputError } from "../lib/pages/types";
import { blockType } from "../lib/pages/blocks";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("both plans are kinds the owner can change, with today's layout and visitor rules by default", () => {
	assert.ok(kindIsEditable("promotion"));
	assert.ok(kindIsEditable("ugc"));
	assert.equal(PROMOTION_KIND.name, "Promotion plan", "D6");
	const p = defaultKindSettings(PROMOTION_KIND);
	assert.deepEqual(
		p.layout.map((b) => b.type),
		PROMOTION_SECTIONS.map((s) => s.type),
	);
	assert.deepEqual(p.permissions.visitors, { comments: true, contentRows: true, blocks: [] }, "D5");
	assert.deepEqual(defaultKindSettings(UGC_KIND).permissions.visitors, { comments: false, contentRows: false, blocks: [] });
	assert.deepEqual(defaultSectionLayout(PROMOTION_SECTIONS), {
		main: ["plan-summary", "plan-objective", "plan-comparison"],
		side: ["plan-insights"],
		full: ["plan-platforms"],
	});
	assert.deepEqual(defaultSectionLayout(UGC_SECTIONS), {
		main: ["ugc-costs", "ugc-creators", "ugc-distribution", "ugc-clipping"],
		side: ["ugc-allocation", "ugc-funnel"],
		full: [],
	});
});

test("a section order keeps each section once, fills in missing ones, and refuses unknown ones", () => {
	const s = sanitizeKindSettings(PROMOTION_KIND, {
		layout: [
			{ type: "plan-comparison" },
			{ type: "plan-summary", hidden: true, props: { junk: 1 } },
			{ type: "plan-comparison" },
		],
		permissions: {},
	});
	assert.deepEqual(
		s.layout.map((b) => [b.type, Boolean(b.hidden)]),
		[
			["plan-comparison", false],
			["plan-summary", true],
			["plan-objective", false],
			["plan-insights", false],
			["plan-platforms", false],
		],
	);
	assert.ok(s.layout.every((b) => Object.keys(b.props).length === 0 && !b.locked), "sections carry no props and are never locked");
	assert.deepEqual(sectionLayoutOf(PROMOTION_SECTIONS, s.layout), {
		main: ["plan-comparison", "plan-objective"],
		side: ["plan-insights"],
		full: ["plan-platforms"],
	});
	assert.throws(() => sanitizeKindSettings(PROMOTION_KIND, { layout: [{ type: "heading" }], permissions: {} }), PageInputError);
	assert.throws(() => sanitizeKindSettings(UGC_KIND, { layout: [{ type: "plan-summary" }], permissions: {} }), PageInputError);
});

test("visitor rules are checked: switches kept, blocks only from the allowed list, none for UGC plans", () => {
	const s = sanitizeKindSettings(PROMOTION_KIND, {
		layout: [],
		permissions: { visitors: { comments: false, contentRows: true, blocks: ["text", "clips", "faq", "nope", "text"] } },
	});
	assert.deepEqual(s.permissions.visitors, { comments: false, contentRows: true, blocks: ["text", "faq"] });
	const u = sanitizeKindSettings(UGC_KIND, { layout: [], permissions: { visitors: { comments: true, blocks: ["text"] } } });
	assert.deepEqual(u.permissions.visitors, { comments: false, contentRows: false, blocks: [] });
	for (const type of VISITOR_BLOCK_TYPES) assert.ok(blockType(type), `${type} is a block`);
	assert.ok(!VISITOR_BLOCK_TYPES.some((t) => ["clips", "renders", "template", "storyline"].includes(t)), "no app blocks from visitors");
});

test("stored settings that no longer pass fall back to the defaults", () => {
	const s = storedKindSettings(PROMOTION_KIND, { layout: [{ type: "gone-section" }], permissions: {} });
	assert.deepEqual(s, defaultKindSettings(PROMOTION_KIND));
});

test("the plan routes and pages read the owner's settings", () => {
	// The site's rules narrowed by the plan's own switches.
	assert.match(src("app/api/plan/[planId]/comments/route.ts"), /promotionVisitorRules\(plan\.visitors\)\)\.comments/);
	assert.match(src("app/api/plan/[planId]/content/route.ts"), /promotionVisitorRules\(plan\.visitors\)\)\.contentRows/);
	assert.match(src("src/routes/plan/$planId.tsx"), /planView\(/);
	assert.match(src("src/screens/shared-plan-server.ts"), /promotionPageView\(name\)/);
	assert.match(src("src/routes/ugc/$ugcId.tsx"), /ugcPageView\(/);
	const entries = src("lib/pages/entries.ts");
	assert.match(entries, /rules\.blocks\.includes\(type\)/, "only allowed types");
	assert.match(entries, /definition\.sanitize\(/, "props through the block's own checks");
	assert.match(entries, /MAX_ENTRIES_PER_PAGE/);
	const route = src("app/api/pages/entries/route.ts");
	assert.match(route, /RateLimited\(/);
	assert.ok(schemaHasRls("page_entries"));
	assert.doesNotMatch(schemaTableStatements("page_entries"), /CREATE POLICY/, "server only");
});

test("visitor block words are there in every language", () => {
	const keys = ["title", "intro", "blockName", "failed", "by", "guest", "remove", "name", "add", "adding", "choose"];
	for (const locale of LOCALES) {
		const m = JSON.parse(src(`lib/i18n/messages/${locale}/publicPages.json`));
		for (const k of keys) assert.ok(m.planClient?.visitors?.[k], `${locale} planClient.visitors.${k}`);
		assert.match(m.planClient.visitors.by, /\{name\}/, locale);
	}
});
