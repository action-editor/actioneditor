import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	BUILT_RAIL_SECTIONS,
	DEFAULT_RAIL_SECTIONS,
	openRailSection,
	parseRailSections,
	RAIL_SECTION_ANCHORS,
	type RailSectionId,
	railSectionForTarget,
	shownRailSections,
} from "../lib/rail/sections";
import { buildSiteManifest } from "../lib/site/manifest";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";

// The rail's four sections, in their default order.
assert.deepEqual([...DEFAULT_RAIL_SECTIONS], ["training", "community", "pipelines", "livestream"]);

// The setting: null is the default, a list keeps known ids once, anything else is refused.
{
	assert.equal(parseRailSections(null), null);
	assert.deepEqual(parseRailSections(["livestream", "pipelines", "livestream", "nope", 3]), ["livestream", "pipelines"]);
	assert.deepEqual(parseRailSections([]), []);
	assert.equal(parseRailSections("pipelines"), undefined);
	assert.equal(parseSiteSetting("railSections", { a: 1 }), undefined);
	assert.deepEqual(parseSiteSetting("railSections", ["pipelines"]), ["pipelines"]);
	assert.equal(SITE_SETTING_DEFAULTS.railSections, null);
}

// Only built sections show, in the owner's order.
{
	assert.deepEqual(shownRailSections(null), ["training", "community", "pipelines", "livestream"]);
	assert.deepEqual(shownRailSections(["livestream", "community", "pipelines"]), ["livestream", "community", "pipelines"]);
	// A section not built yet stays out whatever the setting says.
	const someBuilt = new Set<RailSectionId>(["training", "pipelines", "livestream"]);
	assert.deepEqual(shownRailSections(["livestream", "community", "pipelines"], someBuilt), ["livestream", "pipelines"]);
	assert.deepEqual(shownRailSections(["community"], someBuilt), []);
	assert.ok(BUILT_RAIL_SECTIONS.has("training") && BUILT_RAIL_SECTIONS.has("community"));
}

// The open section: remembered when shown, else Pipelines, else the first; "" handling is the rail's.
{
	assert.equal(openRailSection("livestream", ["pipelines", "livestream"]), "livestream");
	assert.equal(openRailSection("training", ["pipelines", "livestream"]), "pipelines");
	assert.equal(openRailSection(null, ["livestream"]), "livestream");
	assert.equal(openRailSection(undefined, []), null);
}

// A tour target inside a section names it; others name none.
{
	assert.equal(railSectionForTarget("[data-tour='new-pipeline-btn']"), "pipelines");
	assert.equal(railSectionForTarget('[data-tour="livestream-badge"]'), "livestream");
	assert.equal(railSectionForTarget("[data-tour='pipeline-sidebar']"), null);
	assert.equal(railSectionForTarget("[data-tour='pipeline-drawer']"), null);
	assert.equal(railSectionForTarget("[data-tour='training-tours']"), "training");
	assert.equal(railSectionForTarget("[data-tour='community-board']"), "community");
	assert.equal(railSectionForTarget(undefined), null);
}

// Every anchor listed for a section is one the rail really draws.
{
	const rail = readFileSync(new URL("../packages/actioneditor-editor/editor/PipelineSidebar.tsx", import.meta.url), "utf8");
	const training = readFileSync(new URL("../packages/actioneditor-editor/training/TrainingRailItems.tsx", import.meta.url), "utf8");
	for (const a of [...RAIL_SECTION_ANCHORS.pipelines, ...RAIL_SECTION_ANCHORS.livestream]) {
		assert.ok(rail.includes(`data-tour="${a}"`), `PipelineSidebar has no data-tour="${a}"`);
	}
	for (const a of RAIL_SECTION_ANCHORS.training) assert.ok(training.includes(`anchor="${a}"`), `TrainingRailItems has no anchor="${a}"`);
	const community = readFileSync(new URL("../packages/actioneditor-editor/community/CommunityRailItems.tsx", import.meta.url), "utf8");
	for (const a of RAIL_SECTION_ANCHORS.community) {
		assert.ok(community.includes(`anchor="${a}"`) || community.includes(`data-tour="${a}"`), `CommunityRailItems has no "${a}" anchor`);
	}
	// The Editor button is gone: the editor is always the main area, a pipeline only adds its drawer.
	assert.ok(!rail.includes('t("videoEditor")'));
}

// The manifest publishes the owner's sections (default: all four).
{
	const m = buildSiteManifest({ origin: "https://example.com", env: {}, settings: SITE_SETTING_DEFAULTS, payments: [] });
	assert.deepEqual(m.rail.sections, ["training", "community", "pipelines", "livestream"]);
	const m2 = buildSiteManifest({
		origin: "https://example.com",
		env: {},
		settings: { ...SITE_SETTING_DEFAULTS, railSections: ["livestream"] },
		payments: [],
	});
	assert.deepEqual(m2.rail.sections, ["livestream"]);
}

console.log("rail-sections: ok");
