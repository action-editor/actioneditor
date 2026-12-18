import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultCaptionFontSize } from "../lib/mcp/quality-defaults";

/**
 * The one caption default the MCP caption tools and the Inspector's caption
 * generation share: ~48px at 1080 short side, ~96px at 4K short side.
 */
describe("defaultCaptionFontSize", () => {
	it("is ~48 at 1080p portrait", () => {
		assert.equal(defaultCaptionFontSize(1080, 1920), 48);
	});

	it("is ~96 at 4K portrait", () => {
		assert.equal(defaultCaptionFontSize(2160, 3840), 96);
	});

	it("is ~64 at 1440p portrait", () => {
		assert.equal(defaultCaptionFontSize(1440, 2560), 64);
	});

	it("floors tiny canvases at 28", () => {
		assert.equal(defaultCaptionFontSize(100, 100), 28);
	});
});
