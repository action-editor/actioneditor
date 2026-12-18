# Training and community

The Training and Community sections of the editor's rail read courses and boards from sources. Two seams are involved: the sources themselves, which a site's owner can extend with a setting, and course content packs, which carry courses from one site to another as data.

## Training and community sources

- **Seam:** training and community sources
- **Defining file:** `lib/learn/sources.ts`
- **What plugs in:** A source of courses and boards
- **Who can add one today:** A site's owner, as data: a remote site's `https://host` origin in the `learnRemotes` site setting, with no code change. And built-in code, by adding a `LearnSourceDef`. No plugin and no pack adds a source

Two sources are built in: `site` (this site's own courses and boards, at `/api/training` and `/api/community`) and `action-editor` (actioneditor.com's, reached through this site's server at `/api/ae/<same path>`). Each remote the owner allows becomes `remote:<host>`, reached through `/api/ae/@<host>/<same path>` with the same fixed list of routes and its own account link.

A source's items carry its id in `source`; this site's own carry none.

### Functions and types

```ts
export const SITE_SOURCE = "site" as const;
export const ACTION_EDITOR_SOURCE = "action-editor" as const;
export type RemoteLearnSourceId = `remote:${string}`;
export type LearnSourceId = typeof SITE_SOURCE | typeof ACTION_EDITOR_SOURCE | RemoteLearnSourceId;

export interface LearnCapabilities {
	training: boolean;
	community: boolean;
	post: boolean;
	moderate: boolean;
	progress: boolean;
}

export interface LearnSourceDef {
	id: LearnSourceId;
	label: string;
	kind: "local" | "remote";
	apiBase: string;
	origin?: string;
	required: boolean;
	enabled: (settings: LearnSourceSettings, env: LearnSourceEnv) => boolean;
	capabilities: LearnCapabilities;
}

export const BUILT_IN_LEARN_SOURCES: readonly LearnSourceDef[] = [SITE_LEARN_SOURCE, ACTION_EDITOR_LEARN_SOURCE];
export const MAX_EXTRA_LEARN_REMOTES = 8;

export function normalizeLearnRemote(raw: unknown): string | null
export function remoteLearnSourceId(origin: string): RemoteLearnSourceId
export function remoteLearnSource(rawOrigin: unknown): LearnSourceDef | null
export function learnSources(extraRemotes: readonly unknown[] = []): LearnSourceDef[]
export function enabledLearnSources(settings: LearnSourceSettings, env: LearnSourceEnv, extraRemotes: readonly unknown[] = []): LearnSourceDef[]
export function findLearnSource(id: string | null | undefined, extraRemotes: readonly unknown[] = []): LearnSourceDef | undefined
export function learnSourceApiBase(source: string | null | undefined): string
export function learnLinkBase(source: string | null | undefined): string | null
export function learnSourceName(source: string | null | undefined): string | null
export function learnPathOffered(capabilities: LearnCapabilities, method: string, path: string): boolean
```

### Add a remote site

No code changes.

1. The site's owner opens `/admin` → Community and saves the remote's origin. It is kept in the `learnRemotes` setting (`lib/site/settings.ts`), written through `app/api/community/admin/route.ts`.
2. `normalizeLearnRemote` must accept it: https, a public DNS name, no port, path or query.
3. At most `MAX_EXTRA_LEARN_REMOTES` (8) remotes are kept.

The remote must be another Action Editor site, or anything that answers the same routes (next section). Those routes are the only paths passed on to any remote.

### What a remote site must answer

This is what actioneditor.com answers, and the whole contract. All of it is under the remote's own `https://host`.

| What | Route on the remote | Notes |
|---|---|---|
| Courses, lessons, boards, threads | The routes in `ROUTES` in `lib/learn/types.ts`, under `/api` (`GET /api/training`, `GET /api/community`, …) | Called signed out, or with `Authorization: Bearer <token>` for a linked member. JSON lists of at most 2 MB |
| What sells a locked course or board | `GET /api/access/offers?for=course:<id>` or `board:<id>` | `{ offers: [{ productId: "access_<uuid>", name, summary, amount, currency, billing }], page, signedIn }` |
| The account link | `POST /api/oauth/register` (RFC 7591, public client), `GET /api/oauth/authorize` (PKCE S256, scope `learn`), `POST /api/oauth/token`, `POST /api/oauth/revoke` | One registration per remote and callback address; one sealed link per member and remote |
| Paying | `GET /unlock?product=access_<uuid>` | A page for a browser popup. The member signs in there if needed, pays, and the page closes the window. No other parameter is sent |

How a product of a remote is unlocked, the same for Action Editor and for `remote:<host>`:

1. The page reads the offers through `<apiBase>/access/offers` and shows an Unlock button per offer.
2. The button opens a popup at `<link base>/start?product=access_<id>` on this site (`openLearnPopup`, `packages/actioneditor-editor/access/learn-popup.ts`).
3. This site's server picks the remote from the path: Action Editor for `/api/ae/link`, or the host in `/api/ae/@<host>/link` when that origin is in the owner's `learnRemotes` list. Any other host is answered 404 and nothing is sent anywhere. A `product` that is not `access_<uuid>` is dropped.
4. A member who is not linked is sent to the remote's `/api/oauth/authorize`; the product waits in a signed cookie that also names the remote. The callback keeps the tokens.
5. The popup is sent on to `<remote origin>/unlock?product=access_<id>` (`remoteUnlockUrl`, `lib/learn/link.ts`). The address is built from the allowed origin, https only.
6. When the popup closes, the page reads the lock again through the proxy, as the linked member.

What was bought is recorded by the remote, on the member's account there. This site keeps only the link (`learn_links`, one row per member and remote) and reads access through it: a purchase on one remote opens nothing on another.

The owner's referral code (`actionEditorReferralCode`) is added to Action Editor's `/unlock` address only. No other remote is sent one.

No remote other than actioneditor.com exists to test against: the `remote:<host>` flow is covered by `test/learn-remote-unlock.test.ts` with the remote's answers stood in.

### Add a built-in source

Its `LearnSourceDef` in the defining file, with `capabilities` saying what it offers, and a server route behind its `apiBase`.

### Keep in step

- `ROUTES` in `lib/learn/types.ts`, with `learnPathOffered` when a capability should gate a new one;
- the proxy `app/api/ae/[...path]/route.ts` (`targetFor` picks the source from the path);
- `lib/learn/remote-link.ts`, the link and pay steps of a `remote:<host>` source, and Action Editor's own in `app/api/ae/link/`;
- `lib/learn/link.ts`, which keeps one client registration per remote and one sealed link per member and remote;
- the two stores that read the registry: `packages/actioneditor-editor/training/training-store.ts` and `packages/actioneditor-editor/community/community-store.ts`.

Do not fetch `/api/training`, `/api/ae/…` or a remote's address from a component: ask `learnApiBase(source)` or `learnLinkBase(source)`. Do not take a base, an origin or `moderate` from an answer. Do not write a host name into code to allow it.

### Not pluggable yet

- No plugin and no pack adds a source.
- `learnSourceApiBase`, `isRemoteLearnSource`, `learnSourceName` and `parseLearnSourceInfos` know `action-editor` and the `remote:` prefix and nothing else, so a third built-in source would read as this site's until they learn it.
- The other remotes are learned from Action Editor's list answer, not asked for on their own.
- A remote is never moderated from here, and it is named by its host name, not by a name it reports.
- The owner's referral code goes to Action Editor's checkout only: no other remote is sent one.

### Tests

`test/learn-sources.test.ts`, `test/learn-remotes-setting.test.ts`, `test/learn-link.test.ts`, `test/learn-remote-unlock.test.ts`.

## Course content packs

- **Seam:** course content packs
- **Defining file:** `lib/training/pack.ts`
- **What plugs in:** A data pack: one JSON file of courses and lessons
- **Who can add one today:** A site's owner, who imports it at `/admin` → Training. Nobody else can, and no plugin does

A pack is data only: titles, Markdown, tour steps and video links. No ids, no storage references, no access products, no settings. What it adds are ordinary courses of the site's own training source, written as drafts.

```
{ packVersion: 1, id, name, author, version,
  courses: [{ title, description, lessons: [{ title, summary?, body, tourSteps?, videoUrl? }] }] }
```

### Functions and types

```ts
export const PACK_VERSION = 1;
export const PACK_MAX_BYTES = 2 * 1024 * 1024;
export const PACK_MAX_COURSES = 50;
export const PACK_MAX_LESSONS = 500;

export interface PackLesson {
	title: string;
	summary?: string;
	body: string;
	tourSteps?: LessonTourStep[];
	videoUrl?: string;
}

export interface PackCourse {
	title: string;
	description: string;
	lessons: PackLesson[];
}

export interface CoursePack {
	packVersion: 1;
	id: string;
	name: string;
	author: string;
	version: string;
	courses: PackCourse[];
}

export function parseCoursePack(input: unknown): CoursePack
export async function importCoursePack(pack: unknown, opts: ImportPackOptions): Promise<ImportPackResult>
export async function exportCoursePack(courseId: string | readonly string[], opts: ExportPackOptions = {}): Promise<CoursePack>
```

Parsing is pure and browser-safe. Exporting and importing are server only.

### Id rules and limits

- `packVersion` is `1`.
- `id` is lower-case letters, digits, dots, `-` and `_`, 64 at most. `version` is written like `1.0.0`.
- 2 MB, 50 courses and 500 lessons at most.

### Add one

Write the JSON above, or export one from `/admin` → Training on a site that has the courses. Then import it at `/admin` → Training on the other site (`src/screens/admin-training.tsx`, through `importPack` in `app/api/training/admin/route.ts`).

A pack is somebody else's text, so nothing in it is trusted. `parseCoursePack` checks every value and keeps only the known fields; lesson bodies must read as the lesson Markdown (`lib/training/markdown.ts`, which draws data, never HTML), and a video link must be a safe https address. `importCoursePack` parses again and writes through the same functions the admin page writes with (`lib/training/admin.ts`), which check every value a second time. Imported courses and lessons arrive unpublished.

### Add a field

Read and check it in `parseLesson` or `parseCoursePack`, write it in `importCoursePack` and read it back in `exportCoursePack`. Keep in step: the limits copied at the top of the defining file with `lib/training/admin.ts`, and `packLessonKind` with `LessonKind` in `lib/training/types.ts`. A change old packs cannot be read by is a new `PACK_VERSION`, and a reader for both.

### Not pluggable yet

- A pack is imported once and then is the site's own courses. It is not kept installed, updated or removed as a pack, and its `id` and `version` are returned to the owner's page but not stored.
- A lesson's video travels only as an https link.

### Tests

`test/training-pack.test.ts`.
