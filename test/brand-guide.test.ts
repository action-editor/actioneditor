/**
 * Brand guide parse / merge / prompt formatting.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	applyBrandGuideToPrompt,
	BRAND_GUIDE_PROMPT_MARK,
	formatBrandGuideForCopy,
	formatBrandGuideForPrompt,
	isBrandGuideEmpty,
	mergeBrandGuide,
	mergeBrandGuidePatch,
	parseBrandGuide,
	parseBrandGuidePatch,
} from "../lib/pipeline/brand-guide";

const ROOT = join(import.meta.dirname, "..");

{
	assert.deepEqual(parseBrandGuide(null), {});
	assert.deepEqual(parseBrandGuide("nope"), {});
	assert.ok(isBrandGuideEmpty(parseBrandGuide({ colors: { primary: "red" } })));
	const g = parseBrandGuide({
		colors: { primary: "#AABBCC", extra: 1 },
		fonts: { heading: { family: "Inter", size: 72, weight: 700, color: "#111111" } },
		brandName: "  Acme  ",
		logo: { url: " https://ex.test/l.png ", name: "logo" },
		watermark: {
			url: "https://ex.test/w.png",
			position: "top-left",
			opacity: 0.5,
			scale: 0.2,
		},
		voiceNotes: "never say cheap",
	});
	assert.equal(g.colors?.primary, "#aabbcc");
	assert.equal(g.fonts?.heading?.family, "Inter");
	assert.equal(g.fonts?.heading?.size, 72);
	assert.equal(g.brandName, "Acme");
	assert.equal(g.logo?.url, "https://ex.test/l.png");
	assert.equal(g.watermark?.position, "top-left");
	assert.equal(g.voiceNotes, "never say cheap");
	assert.equal(isBrandGuideEmpty(g), false);
}

{
	const patch = parseBrandGuidePatch({
		colors: { primary: "#ff0000" },
		logo: null,
		brandName: "Override",
	});
	assert.equal(patch.colors?.primary, "#ff0000");
	assert.equal(patch.logo, null);
	assert.equal(patch.brandName, "Override");
}

{
	const base = parseBrandGuide({
		colors: { primary: "#111111", secondary: "#222222" },
		brandName: "Acme",
		logo: { url: "https://ex.test/l.png" },
	});
	const merged = mergeBrandGuide(base, {
		colors: { primary: "#ff0000" },
		logo: null,
		tagline: "Just works",
	});
	assert.equal(merged.colors?.primary, "#ff0000");
	assert.equal(merged.colors?.secondary, "#222222");
	assert.equal(merged.logo, undefined);
	assert.equal(merged.tagline, "Just works");
	assert.equal(merged.brandName, "Acme");
}

{
	const stored = mergeBrandGuidePatch(
		{ colors: { primary: "#111111" } },
		{ colors: { secondary: "#222222" }, logo: null },
	);
	assert.equal(stored.colors?.primary, "#111111");
	assert.equal(stored.colors?.secondary, "#222222");
	assert.equal(stored.logo, null);
}

{
	const g = parseBrandGuide({
		brandName: "Acme",
		tagline: "Just works",
		colors: { primary: "#112233" },
		logo: { url: "https://ex.test/l.png" },
		watermark: { url: "https://ex.test/w.png", position: "bottom-right" },
		visualNotes: "flat lighting",
		voiceNotes: "never say cheap",
	});
	const block = formatBrandGuideForPrompt(g);
	assert.match(block, new RegExp(BRAND_GUIDE_PROMPT_MARK));
	assert.match(block, /Acme/);
	assert.match(block, /#112233/);
	assert.match(block, /https:\/\/ex\.test\/l\.png/);
	assert.match(block, /https:\/\/ex\.test\/w\.png/);
	assert.match(block, /flat lighting/);
	assert.equal(formatBrandGuideForCopy(g), 'Brand: Acme — "Just works"\nVoice: never say cheap');
	assert.doesNotMatch(formatBrandGuideForCopy(g), /#112233/);

	const once = applyBrandGuideToPrompt("a cat", g);
	assert.match(once, /a cat/);
	assert.match(once, new RegExp(BRAND_GUIDE_PROMPT_MARK));
	assert.equal(applyBrandGuideToPrompt(once, g), once, "do not append twice");
	assert.equal(applyBrandGuideToPrompt("hello", {}), "hello");
}

{
	const drawer = readFileSync(
		join(ROOT, "packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx"),
		"utf8",
	);
	const sources = drawer.indexOf("<PipelineSourcesTab");
	const brand = drawer.indexOf("<PipelineBrandGuideSection");
	const avatars = drawer.indexOf("<PipelineAvatarsSection");
	assert.ok(sources >= 0 && brand > sources, "Brand Guide sits under Sources");
	assert.ok(avatars > brand, "Brand Guide sits above Avatars");
	assert.match(drawer, /brandGuide: pipelineBrandGuide/);
	const section = readFileSync(
		join(ROOT, "packages/actioneditor-editor/editor/PipelineBrandGuideSection.tsx"),
		"utf8",
	);
	assert.match(section, /aria-expanded=\{expanded\}/);
	assert.match(section, /\{expanded && \(/);
	assert.match(section, /rounded-lg border/);
	assert.match(section, /<Palette /);
}
