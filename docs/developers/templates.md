# Templates

Two seams bring new templates to a site. A **template source** is code: a place templates come from. A **template pack** is data: a set of templates as one JSON file, sent to a site and approved by its owner.

Read "Not pluggable yet" under each before you plan around them.

## Template sources

- **Seam:** template sources
- **Defining file:** `lib/template/sources/index.ts`
- **What plugs in:** A `TemplateSource` (`lib/template/sources/types.ts`): a place new templates come from
- **Who can add one today:** A site's code only. There are two: the site's built-in starters (`lib/template/sources/builtin.ts`, id `builtin`) and installed template packs (`lib/template/sources/pack.ts`, id `pack`). **Sources are added in the codebase, not at run time**

A source only lists and hands over. A template row is made in one place, `instantiateFromSource` in `lib/template/sources/instantiate.ts`.

### Who reads the sources

One file reads them for everything outside the folder: `lib/template/sources/catalog.ts`. Its functions (`listTemplateSources`, `listTemplateSourceItems`, `templateFromSource`) are the way in for the routes, the MCP tools and the editor, so all three validate, refuse and make the template the same way. A new source shows up in all three with no change to them.

**Routes**, for a signed-in account (401 without one, as the template routes answer):

- `GET /api/template-sources` answers `{ sources }`, each `{ id, label, capabilities: { search, ratio, starters } }`.
- `GET /api/template-sources/items?source=&q=&ratio=&cursor=` answers `{ sourceId, items, nextCursor }`. An item is `{ id, title, description, thumbnail, ratio, ratios, duration, outputType, variables, requires }`, never the edit. `source` left out is the first source; `q` is words in the title; `ratio` is `W:H`; `cursor` is the `nextCursor` of the page before. A page holds 24 items.
- `POST /api/template-sources/instantiate` with `{ sourceId, itemId, variables? }` makes the account its own template and answers `{ id, name, requires, editorPath }`. `variables` is keyed by a variable's id; a key the item does not declare is a 400 with `problems`.

**MCP tools** (`lib/mcp/tools/templates.ts`): `template_sources_list` `{ sourceId?, query?, ratio?, cursor? }` and `template_from_source` `{ sourceId, itemId, variables? }`. Both run on the server and need no browser tab.

**The editor**: the template menu lists what the sources other than the starters offer under "From template packs" (`packages/actioneditor-editor/editor/TemplateSourcesSection.tsx`), with a mark on an item whose plugin clip kinds are not loaded.

A template taken from a source is made by `instantiateFromSource`, which goes through `createTemplateForUser`: the same function, with the same rules, as a template made any other way.

### Functions and types

```ts
export interface TemplateSource {
	id: string;
	label: string;
	ownEdits?: boolean;
	list(input?: TemplateSourceListInput): Promise<TemplateSourcePage>;
	get(itemId: string): Promise<TemplateSourceItem | null>;
}

export interface TemplateSourceItem {
	id: string;
	name: string;
	thumbnailUrl: string | null;
	ratios: string[];
	outputType: TemplateOutputType;
	variables: TemplateVariable[];
	requires: TemplateRequirements;
	edit: Record<string, unknown>;
}

export const ALL_TEMPLATE_SOURCES: readonly TemplateSource[] = [builtinTemplateSource, packTemplateSource];

export function activeTemplateSources(
	env: Record<string, string | undefined> = process.env,
	all: readonly TemplateSource[] = ALL_TEMPLATE_SOURCES,
): TemplateSource[]
export function templateSourceFor(
	sourceId: string | null | undefined,
	env: Record<string, string | undefined> = process.env,
	all: readonly TemplateSource[] = ALL_TEMPLATE_SOURCES,
): TemplateSource | null
export async function instantiateFromSource(
	userId: string,
	sourceId: string,
	itemId: string,
	variables?: Record<string, unknown> | null,
	deps: InstantiateDeps = {},
): Promise<InstantiateResult>
```

### Id rules

A source's `id` is lower case. `TEMPLATE_SOURCES` (a comma list of ids, or `none`) narrows the sources on an install. It is in `.env.example`.

### Add one

1. A file in `lib/template/sources/` exporting a `TemplateSource` with a lower-case `id`, `list` and `get`. It describes its items with `lib/template/sources/describe.ts` and never writes a template row.
2. One line in `ALL_TEMPLATE_SOURCES`.
3. Set `ownEdits` only for rows the site seeded itself: everything else is checked as an outside edit (`lib/template/sources/edit.ts`) in `instantiateFromSource`.

Keep in step: `test/template-sources.test.ts`, which pins the two ids and reads every file in the folder; `test/template-source-catalog.test.ts`, for what the routes and tools answer; `TEMPLATE_SOURCES` in `.env.example`; and the two tool descriptions, which name the source ids as examples.

Do not make a template row in a source, or test a source's id in the instantiate file, the catalog file or a gallery. What differs between sources is a field of `TemplateSource`, as `ownEdits` is, which the catalog hands on as a capability (`starters`).

### Not pluggable yet

- A source cannot be added at run time, by a setting, a pack or an editor plugin.
- The routes are for accounts only. A guest's templates live in the browser, and no source hands an edit to one.
- The editor's template menu still lists the starters through the template list (`GET /api/editor/shotstack-templates`), where choosing one opens the starter itself. It shows the `starters` source nowhere else; an agent reads that source through the tools.
- `GET /api/site/template-packs` lists the packs through the pack store directly.
- An item whose edit has a plugin's clip kind (`requires`) renders only where that plugin runs: see [Players and rendering](/developers/players-and-rendering).

### Tests

`test/template-sources.test.ts`, `test/template-packs.test.ts`, `test/template-source-catalog.test.ts`.

## Template packs

- **Seam:** template packs
- **Defining file:** `lib/template/packs.ts`
- **What plugs in:** A pack: a set of templates as one JSON file. Data only, no code and no files beside it
- **Who can add one today:** Anyone the site allows, with an account on it; the site's owner approves or rejects what others send. Who may send one is the site's `pluginSubmissions` setting. No code change

```
{
  "packVersion": 1,
  "id": "owner.name",
  "name": "…", "author": "…", "version": "1.0.0",
  "templates": [
    { "id": "…", "name": "…", "thumbnail": "https://… or data:image/…",
      "ratios": ["9:16"], "outputType": "video",
      "variables": [{ "id", "label", "type", "mergeField", "default"? }],
      "edit": { …ShotStack-format edit… } }
  ]
}
```

### Functions and types

```ts
export const TEMPLATE_PACK_VERSION = 1;

export interface TemplatePackTemplate {
	id: string;
	name: string;
	thumbnail: string | null;
	ratios: string[];
	outputType: TemplateOutputType;
	variables: TemplateVariable[];
	edit: Record<string, unknown>;
	requires: TemplateRequirements;
}

export interface TemplatePack {
	packVersion: 1;
	id: string;
	name: string;
	author: string;
	version: string;
	templates: TemplatePackTemplate[];
}

export type ParseTemplatePackResult = { ok: true; pack: TemplatePack; bytes: number } | { ok: false; errors: string[] };
export function parseTemplatePack(json: unknown): ParseTemplatePackResult
export function serializeTemplatePack(pack: TemplatePack): string
export function isTemplatePackId(value: unknown): value is string
export function isTemplatePackVersion(value: unknown): value is string
export function compareTemplatePackVersions(a: string, b: string): number
```

`parseTemplatePack` is the only way in. It is strict: a field it does not know is refused, every edit goes through the source-edit check (https addresses only, no callbacks, no scripts in markup), and the sizes are capped. What it returns is a fresh copy holding only what was checked.

### Id rules and limits

- A pack's id is `owner.name` (`isTemplatePackId`), and its version is written like `1.2.3`.
- `TEMPLATE_PACK_LIMITS`: the whole file 5 MB, 100 templates, a `data:` thumbnail 200 KB, a name 80 characters, 8 ratios and 50 variables a template.

### Add one

1. Write the JSON above so that it passes `parseTemplatePack`.
2. `POST` it to `/api/site/template-packs` on the site, signed in: `{ pack, note? }`. A pack that does not pass is a 400 with `problems`, one line each.
3. What the owner sends is approved at once. Everyone else's is `submitted` and waits for the owner, who approves or rejects it (`lib/template/sources/pack-store.ts`).

Approved packs are offered by the `pack` template source, and through it by everything that reads the sources: the `/api/template-sources` routes, the MCP tools `template_sources_list` and `template_from_source`, and "From template packs" in the editor's template menu.

### Keep in step

When the format changes: `TEMPLATE_PACK_VERSION` and the field lists in `parseTemplatePack`; the checks in supabase/schema.sql (id, version, 5 MB); `TemplateVariable` and the type lists in `lib/template/sources/types.ts`; and `test/template-packs.test.ts`.

Do not read a pack's JSON anywhere but through `parseTemplatePack`, or let a field through that it does not check.

### Not pluggable yet

- **The `template_packs` database migration is in the repository but is not applied to a database until the site's owner says so.** Until then a site offers no packs, without an error.
- A pack holds templates only: no fonts, files or code.
- A template in it with a plugin's clip kind is accepted and marked (`requires`), and renders only where that plugin runs.
- No MCP tool sends or reviews a pack. Listing and taking a pack's templates is through the template sources above.

### Tests

`test/template-packs.test.ts`, `test/template-sources.test.ts`, `test/template-source-catalog.test.ts`.
