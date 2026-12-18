/**
 * The guided tours' words in other languages: lib/i18n/messages/en/tours.json
 * is read from the tour step files (scripts/i18n-tours.mjs), and the popover
 * looks a step's words up by tour and step id. These checks keep the JSON in
 * step with the source and the popover on the lookup.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTranslator } from "use-intl";
import { EN_TOURS_PATH, extractTours } from "../scripts/i18n-tours.mjs";

type Tree = { [key: string]: string | Tree };
const leaves = (tree: Tree, prefix = ""): Array<[string, string]> =>
	Object.entries(tree).flatMap(([k, v]) => (typeof v === "string" ? [[`${prefix}${k}`, v] as [string, string]] : leaves(v, `${prefix}${k}.`)));

test("every tour step is plain strings the extractor can read", () => {
	const { problems } = extractTours();
	assert.deepEqual(problems, []);
});

test("en/tours.json says exactly what the tour step files say (run `node scripts/i18n-tours.mjs --write`)", () => {
	const { tours } = extractTours() as unknown as { tours: Tree };
	const messages = JSON.parse(readFileSync(EN_TOURS_PATH, "utf8")) as Tree;
	const t = createTranslator({ locale: "en", messages: { tours: messages } });
	const source = leaves(tours);
	assert.deepEqual(
		leaves(messages).map(([k]) => k).sort(),
		source.map(([k]) => k).sort(),
	);
	for (const [key, english] of source) assert.equal(t(`tours.${key}` as never), english, key);
});

test("the popover and the hub look tour words up by id", () => {
	const editor = path.join(import.meta.dirname, "..", "packages", "actioneditor-editor", "tour");
	const popover = readFileSync(path.join(editor, "TourPopover.tsx"), "utf8");
	assert.match(popover, /useTranslations\("tours"\)/);
	assert.match(popover, /\$\{tourId\}\.steps\.\$\{sourceStep\.id\}/);
	assert.match(readFileSync(path.join(editor, "GenericTour.tsx"), "utf8"), /tourId=\{tourId\}/);
	assert.match(readFileSync(path.join(editor, "createTour.ts"), "utf8"), /tourId: config\.id/);
});
