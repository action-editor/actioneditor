# Adding a storage provider

A storage provider (Google Drive, Dropbox, S3, Hugging Face) is one folder under `integrations/`
and one line in the storage registry. Core never names a provider: everything it does with one is
read from the provider's definition.

- The contract: `lib/storage/providers/definition.ts` (`StorageProviderDefinition`).
- The registry: `lib/storage/registry.ts`. Its header lists everything to keep in step.
- The index of every pluggable seam: `docs/PLUGGABLE-SEAMS.md`.
- A worked example: `integrations/huggingface/` (keys, no sign-in) or `integrations/dropbox/` (sign-in).

## The steps

1. **Make the folder** `integrations/<id>/` with the files below, and export the definition from
   its `index.ts`.
2. **Add one line to the registry**: the definition in `definitions()` in `lib/storage/registry.ts`.
3. **Add its env vars** to the manifest and to `.env.example`.

Two more lines that belong to other lists, each checked by a test that names what is missing:

- The manifest in `INTEGRATIONS` (`integrations/index.ts`), as for every integration
  (`test/integrations-manifest.test.ts`).
- When the provider has a reader: the reader in `ALL_STORAGE_PROVIDERS`
  (`lib/storage/providers/index.ts`). A guest's tab and the desktop app read links in the browser
  and cannot import the registry, which holds server code, so the readers have their own list
  (`test/storage-registry.test.ts` fails when the two differ).

Then run:

```
pnpm exec tsx --test test/storage-registry.test.ts test/integrations-manifest.test.ts test/import-boundaries.test.ts
pnpm check:client
```

## The folder

| File | What it is | Needed |
|---|---|---|
| `manifest.ts` | `kind: "storage"`, env vars, routes. `enabledWhen` names the env vars of the API level. | always |
| `definition.ts` | The `StorageProviderDefinition`: the parts below, and what core should know about them. Server only. | always |
| `index.ts` | Exports the definition and what other server code needs. | always |
| `reader.ts` | A `StorageProvider` (`lib/storage/providers/types.ts`): `parseLink`, `levels`, `reader`, optionally `scrapeFolder` and `directFileUrl`. Browser-safe: plain `fetch`, no env reads, imports only the contract's types, `sigv4.ts` and its own `scrape.ts`. | to read pasted links |
| `connect.ts` | A `StorageConnect` (`lib/storage/providers/connect.ts`): the ways to connect, a connection from typed keys, a working credential from what core stored. | to connect an account |
| `writer.ts` | A `StorageWriter` (`lib/storage/providers/writer.ts`). | to save uploads and outputs there |
| `account-my-files.ts` | An `AccountMyFiles` (`lib/storage/account/types.ts`) for the definition's `myFiles`. | to browse it in My Files |
| `routes/auth/start.ts`, `routes/callback.ts` | A sign-in's routes; `app/api/<id>/...` re-exports them. The callback hands the connection to `saveStorageConnection`. | sign-in providers |
| `README.md` | Setup, and what works at each level (no app, API key, account connection). | always |

## The definition

```ts
// integrations/<id>/definition.ts
export const exampleDefinition = defineStorageProvider({
	id: "example",          // the folder, and the name in STORAGE_PROVIDERS
	provider: "example",    // the value stored in share_links.provider and storage_connections.provider
	label: "Example",
	reader: exampleStorage,
	writer: exampleWriter,
	connect: exampleConnect,
	share: { access: "public" },
	myFiles: ({ location, creds, url, store }) => (creds.example ? exampleMyFiles({ root: location, url, store, creds: creds.example }) : undefined),
	ui: { fields: [{ name: "token", label: { text: "Access token" }, secret: true }], help: { text: "…" }, connectLabel: { text: "Connect Example" } },
	capabilities: { connectionReadsLinks: true, myFilesFolders: "path" },
});
```

- **`id` and `provider`.** Two names for history's sake (`google-drive` the folder, `google_drive`
  in the database). A new provider uses one word for both where it can; otherwise the folder name
  with `-` as `_`. `provider` is lower case, digits and `_`, at most 32 characters, and never
  changes once rows hold it.
- **`share.access`**: which credential reads a pasted link on the server. `"public"`: none, and
  the person's connection when the link turns out not to be public (S3, Hugging Face). `"connection"`:
  always the person's connection (Dropbox). `"app"`: this install's own key from `appCredentials()`
  (Google Drive).
- **`ui`**: what Settings → Storage connections shows, as plain data sent with
  `/api/storage/connections`: the typed-keys form (`fields`, `help`, `connectLabel`), a sign-in's
  paths (`oauth`), and the destination form (`destination.bucketPlaceholder`, `destination.help`).
  Words are `{ key }` (a message of `accountSettings.storage` in `lib/i18n/messages/`) or
  `{ text }` until the provider has translations. Left out: an access key id and a secret key, and
  the folder hint. Which fields the destination form has is the writer's `locationFields`.
- **`capabilities`**: `connectionReadsLinks` (false when the connection cannot read a private
  link someone pastes, as Drive's `drive.file` scope cannot) and `myFilesFolders` (how a My Files
  folder is named in an upload's location: `"prefix"`, `"path"` or `"id"`).
- **`listOrder`**: leave it out. The first four providers carry it to keep the order their lists
  had before the registry.

## Types

The link shape and the credential shape are the provider's own, added from its folder by
declaration merging, so no union in core is edited:

```ts
// integrations/<id>/reader.ts
declare module "@/lib/storage/providers/types" {
	interface ShareLinkByProvider {
		example: { provider: "example"; url: string; path: string };
	}
	interface ShareCredentials {
		example?: { token: string } | null;
	}
}
```

`ShareProvider` is the keys of `ShareLinkByProvider`; `ShareLink` is its values.

## The database

`share_links.provider` and `storage_connections.provider` each have a check constraint.

The check is on the value's shape (`^[a-z][a-z0-9_]{1,31}$`), not a list of names, so a new
provider needs no migration. The names themselves are checked in code, by the registry.

## What core does with it

| Core | Reads |
|---|---|
| `lib/storage/providers/index.ts` (`parseShareLink`, `shareReader`, `scrapeShareFolder`) | `reader` |
| `lib/share/links.ts` (`shareAccessFor`) | `share` |
| `lib/storage/connections.ts` (`storageConnect`, `storageConnectOptions`) | `connect`, `ui`, `capabilities` |
| `lib/storage/output-destination.ts` (`storageWriter`, `writableProviders`) | `writer` |
| `lib/storage/account/connection-store.ts` | `myFiles`, `capabilities.myFilesFolders` |
| `components/storage-connections.tsx` | `ui`, as sent by `/api/storage/connections` |
