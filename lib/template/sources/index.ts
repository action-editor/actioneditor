/**
 * PLUGGABLE SEAM: template sources (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Every template source the app has. Adding one is a file here with a
 * `TemplateSource` (./types.ts) and a line in the list.
 *
 * What plugs in: a `TemplateSource`, a place new templates come from: the
 * site's built-in starters (./builtin.ts, id `builtin`) and installed
 * template packs (./pack.ts, id `pack`). A source is built-in code only.
 * Templates themselves are added as data, with no code: a template pack
 * (lib/template/packs.ts) that the site's owner approves.
 *
 * To add a source:
 * 1. A file in this folder exporting a `TemplateSource` with a lower-case
 *    `id`, `list` and `get`. It describes its items with ./describe.ts and
 *    never writes a template row.
 * 2. One line in `ALL_TEMPLATE_SOURCES` below.
 * 3. Set `ownEdits` only for rows this site seeded itself: everything else
 *    is checked as an outside edit (./edit.ts) in `instantiateFromSource`.
 *
 * Who reads the sources: ./catalog.ts, and nothing else outside this folder
 * calls a source. Its two functions (`listTemplateSourceItems`,
 * `templateFromSource`) are the way in for
 * - GET /api/template-sources, GET /api/template-sources/items and
 *   POST /api/template-sources/instantiate (app/api/template-sources/**),
 *   signed in as the template routes are;
 * - the MCP tools `template_sources_list` and `template_from_source`
 *   (lib/mcp/tools/templates.ts);
 * - the editor's template menu, which lists what the sources other than the
 *   starters offer under "From template packs"
 *   (packages/actioneditor-editor/editor/TemplateSourcesSection.tsx).
 * A new source shows up in all three with no change to them.
 *
 * Keep in step: test/template-sources.test.ts, which pins the two ids and
 * reads every file in this folder; test/template-source-catalog.test.ts, for
 * what the routes and tools answer; `TEMPLATE_SOURCES` in .env.example; and
 * the two tool descriptions, which name the source ids as examples.
 *
 * Do not: make a template row in a source, or test a source's id in
 * ./instantiate.ts, ./catalog.ts or a gallery. What differs between sources
 * is a field of `TemplateSource` (as `ownEdits` is), which ./catalog.ts hands
 * on as a capability (`starters`).
 *
 * Not pluggable yet: a source cannot be added at run time, by a setting, a
 * pack or an editor plugin. The routes are for accounts only: a guest's
 * templates live in the browser, and no source hands an edit to one. The
 * editor's template menu still lists the starters through the template list
 * (GET /api/editor/shotstack-templates), where choosing one opens the starter
 * itself, so it shows the `starters` source nowhere else; an agent reads that
 * source through the tools. GET /api/site/template-packs lists the packs
 * through ./pack-store.ts directly. An item whose edit has a plugin's clip
 * kind (`requires`, lib/template/requires.ts) renders only where that plugin
 * runs.
 *
 * Tests: test/template-sources.test.ts, test/template-packs.test.ts,
 * test/template-source-catalog.test.ts.
 *
 * TEMPLATE_SOURCES (a comma list of ids, or `none`) narrows them, as
 * SOCIAL_PUBLISHERS does for publishers (lib/posting/publishers.ts).
 *
 * A source only lists and hands over. A template row is made in one place:
 * `instantiateFromSource` (./instantiate.ts).
 *
 * Server only: the sources read the database. Client code reads ./types.ts.
 */

import { builtinTemplateSource } from "./builtin";
import { packTemplateSource } from "./pack";
import type { TemplateSource } from "./types";

export const ALL_TEMPLATE_SOURCES: readonly TemplateSource[] = [builtinTemplateSource, packTemplateSource];

/** Pure: the sources present on this install. */
export function activeTemplateSources(
	env: Record<string, string | undefined> = process.env,
	all: readonly TemplateSource[] = ALL_TEMPLATE_SOURCES,
): TemplateSource[] {
	const listed = env.TEMPLATE_SOURCES?.trim().toLowerCase();
	if (!listed) return [...all];
	if (listed === "none") return [];
	const allowed = new Set(
		listed
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
	return all.filter((source) => allowed.has(source.id));
}

/** The source with this id, when it is present here. */
export function templateSourceFor(
	sourceId: string | null | undefined,
	env: Record<string, string | undefined> = process.env,
	all: readonly TemplateSource[] = ALL_TEMPLATE_SOURCES,
): TemplateSource | null {
	const id = (sourceId ?? "").trim().toLowerCase();
	if (!id) return null;
	return activeTemplateSources(env, all).find((source) => source.id === id) ?? null;
}

export { instantiateFromSource } from "./instantiate";
export type { TemplateSource, TemplateSourceItem, TemplateSourceListInput, TemplateSourcePage, TemplateVariable } from "./types";
