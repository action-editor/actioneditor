import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * The shared `TabsContent` renders its panel through a `motion.div` behind
 * Radix's `asChild`. That arrangement has one trap: the children have to be
 * placed inside the motion element by hand.
 *
 * Writing it as `<Content {...props}><motion.div /></Content>` looks right and
 * type-checks, but `props` carries `children`, and this element's own JSX
 * children win over a spread `children` prop. The panel then renders as an
 * empty animated box — still sized by its className, so the dialog keeps a
 * full-height gap where the body should be and nothing looks crashed.
 *
 * That is exactly how it shipped, and it went unnoticed because ExportDialog
 * is the only consumer: all three of its tabs (Video, Audio, Image) came up
 * blank, so there were no format, resolution or quality controls at all.
 */

const SOURCE = readFileSync(
	join(
		process.cwd(),
		"packages/actioneditor-ui/src/components/tabs.tsx",
	),
	"utf8",
);

/** The `TabsContent` definition, from its declaration to the export. */
function tabsContentBlock(): string {
	const start = SOURCE.indexOf("const TabsContent");
	assert.ok(start > -1, "TabsContent is still defined in this file");
	const end = SOURCE.indexOf("TabsContent.displayName", start);
	assert.ok(end > start, "TabsContent has a displayName after it");
	return SOURCE.slice(start, end);
}

test("TabsContent takes children out of the spread", () => {
	const block = tabsContentBlock();
	assert.match(
		block,
		/\(\{[^}]*\bchildren\b[^}]*\}\s*,\s*ref\s*\)/,
		"children must be destructured, or it rides the spread onto Content and is dropped",
	);
});

test("TabsContent renders those children inside the motion element", () => {
	const block = tabsContentBlock();
	assert.match(
		block,
		/\{children\}/,
		"the destructured children have to actually be placed in the tree",
	);
	// A self-closing motion element cannot be holding anything.
	assert.doesNotMatch(
		block,
		/<motion\.div[^>]*\/>/s,
		"a self-closing motion.div is the empty-panel bug: it renders no children",
	);
});

test("the panel is still the animated element Radix slots into", () => {
	const block = tabsContentBlock();
	assert.match(block, /asChild/, "Content still delegates rendering to its child");
	assert.match(
		block,
		/<motion\.div/,
		"and that child is still the motion element, so the fade-in is intact",
	);
});

console.log("tabs-content: all assertions passed");
