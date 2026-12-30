# Storage

Storage has two seams. **Storage providers** are the services a person connects to read their files from and write their exports to. **Account stores** are where an install keeps an account's own uploads, renders and generated files. Both are added in a site's code: a folder under `integrations/`. **Neither is added at run time**, by a setting, a pack or an editor plugin.

To add one you need your own copy of the code and your own site: see [Run your own site](/developers/run-your-own-site).

## Storage providers

- **Seam:** storage providers
- **Defining file:** `lib/storage/registry.ts`
- **What plugs in:** A `StorageProviderDefinition` (`lib/storage/providers/definition.ts`): a reader of pasted links, a connect, a writer, a My Files browser, and what Settings shows
- **Who can add one today:** A site's code only. There are four: Google Drive, Dropbox, S3 and Hugging Face

Every storage plugin is listed once, by its definition. What core used to keep as three hand-written lists is read from the registry: the readers, the writers and the account connections, with how a pasted link is read, the My Files browsers and what Settings shows.

### Functions and types

```ts
export interface StorageProviderDefinition {
	id: string;
	provider: ShareProvider;
	label: string;
	reader?: StorageProvider;
	writer?: StorageWriter;
	connect?: StorageConnect;
	share?: StorageProviderShare;
	myFiles?(at: StorageMyFilesContext): AccountMyFiles | undefined;
	ui?: StorageProviderUi;
	capabilities: StorageProviderCapabilities;
	listOrder?: { connect?: number; writer?: number };
}

export function defineStorageProvider<T extends StorageProviderDefinition>(definition: T): T

export interface StorageRegistry {
	all(): readonly StorageProviderDefinition[];
	present(): readonly StorageProviderDefinition[];
	definition(provider: string): StorageProviderDefinition | null;
	anyDefinition(provider: string): StorageProviderDefinition | null;
	readers(): readonly StorageProvider[];
	writers(): readonly StorageWriter[];
	connects(): readonly StorageConnect[];
	writer(provider: string): StorageWriter | null;
	connect(provider: string): StorageConnect | null;
	label(provider: string): string;
	linkAccess(provider: string): ShareLinkAccess;
	connectOptions(ctx: StorageConnectContext): Promise<StorageConnectOption[]>;
}

export const storageRegistry: StorageRegistry = createStorageRegistry(definitions);
export function storageDefinition(provider: string): StorageProviderDefinition | null
```

The registry is server only: a definition holds its plugin's writer and sign-in. Browser code reads links through `lib/storage/providers/index.ts` (the readers alone).

### Id rules

- `id` is the folder name under `integrations/`, and the provider's name in `STORAGE_PROVIDERS`, which narrows the providers on an install.
- `provider` is the stored value: it matches `^[a-z][a-z0-9_]{1,31}$`, is the folder name with `-` written as `_`, and never changes once rows hold it.

### Add one

1. `integrations/<id>/definition.ts`, exported from the folder's `index.ts`.
2. One line in `definitions()` in the registry file.

`integrations/STORAGE-PROVIDER.md` has the steps and every field.

### Keep in step

- `ALL_STORAGE_PROVIDERS` in `lib/storage/providers/index.ts`, when the provider has a reader: it is the browser's list, which cannot import the registry.
- `INTEGRATIONS` in `integrations/index.ts` (its manifest), and `.env.example`.
- Its link and credential shapes, merged into `ShareLinkByProvider` and `ShareCredentials` from its own `reader.ts`, not edited into `lib/storage/providers/types.ts`.
- The check constraints on `share_links.provider` and `storage_connections.provider`: a list of names today, so one database migration per new provider.

Do not branch on a provider's id or stored value at a call site (`provider === "google_drive"`). Add a field to the definition (a capability, a `ui` entry, a `share` rule) and read it from the registry.

### Not pluggable yet

- A provider cannot be added at run time, and a new one needs a database migration for the two check constraints.
- Where an account's own files go by default is a different seam, the account stores below.

### Tests

`test/storage-registry.test.ts` (the list against the browser's, each definition against its parts, `STORAGE_PROVIDERS`, a provider added to a copy of the registry), `test/storage-share-links.test.ts`, `test/integrations-manifest.test.ts`, `test/import-boundaries.test.ts`.

## Account stores

- **Seam:** account stores
- **Defining file:** `lib/storage/account/index.ts`
- **What plugs in:** An `AccountStore` (`lib/storage/account/types.ts`): where an account's own uploads, renders and generated files are kept
- **Who can add one today:** A site's code only. There are two: HighLevel and S3 from `integrations/`. The install's own Supabase is never one. An install picks and orders them with `ACCOUNT_STORES`

Callers never name a store. They describe the upload, and the account's preferred store is tried first, then the install's fallback store.

### Functions and types

```ts
export interface AccountStore {
	id: string;
	label: string;
	available?(): boolean;
	aliases?: readonly string[];
	place(request: AccountStoreRequest): Promise<AccountPlaceAnswer>;
	checkRoom?(place: AccountPlace, request: AccountStoreRequest, file: AccountFile): Promise<void>;
	accepts?(name: string, contentType: string): boolean;
	upload(place: AccountPlace, request: AccountStoreRequest, file: AccountFile): Promise<AccountStored>;
	offerUpload?(place: AccountPlace, request: AccountStoreRequest, file: AccountFileInfo): Promise<AccountUploadOffer>;
	confirmUpload?(ref: Record<string, unknown>, request: { userId: string }): Promise<AccountStored | null>;
	deleteObject?(ref: Record<string, unknown>, row: { userId: string; url: string; kind: string | null; createdAt: string }): Promise<void>;
	myFiles?: AccountMyFiles;
	holdsUrl?(url: string): boolean;
	takesMoveBack?: true;
	skippedMeta?(place: AccountPlace): Record<string, unknown>;
	failedMeta?(place: AccountPlace, detail: string): Record<string, unknown>;
}

export const ALL_ACCOUNT_STORES: readonly AccountStore[] = [highLevelAccountStore, s3AccountStore, supabaseAccountStore];

export function accountStores(
	list: string | undefined = process.env.ACCOUNT_STORES,
	all: readonly AccountStore[] = ALL_ACCOUNT_STORES,
): readonly AccountStore[]
export function accountStoreFor(preference: string | null | undefined, stores: readonly AccountStore[]): AccountStore | null
export function accountStoreById(id: string | null | undefined, all: readonly AccountStore[] = ALL_ACCOUNT_STORES): AccountStore | null
export function accountStoreChain(preference: string | null | undefined, stores: readonly AccountStore[]): AccountStore[]
export async function storeAccountFile(
	given: AccountStoreRequest,
	file: AccountFile,
	opts: ChainOptions = {},
): Promise<AccountStoreResult>
```

What a store declares, so that no caller asks for it by id:

- `myFiles.namedFolder(userId, name)`: its own way to find or make a named folder at the top of a person's files (HighLevel). Left out, `ensureMyFilesNamedFolder` (`lib/my-files/upload.ts`) uses `list` and `createFolder`.
- `deleteObject(ref, row)`: `row` is the upload's record in the ledger. A browser reports its own uploads there, so a record can name anybody's file: a store whose `ref` can come from a browser checks the row before it deletes, as HighLevel's does.

### Id rules

A store's `id` is lower case. It is what `ACCOUNT_STORES` and `users.preferred_storage` name.

`ACCOUNT_STORES` lists the install's stores in order, as a comma list of ids. The default is `highlevel`; `s3` is also available (`integrations/s3/account-store.ts`). The last one is the fallback. An unknown id or a store that is not set up is left out (`supabase` is no store: people's files are never kept in this install's Supabase); a list naming none falls back to the default. When no store of the install keeps a file (none has a place for the account, the upload failed, or the type is refused), a folder the person chose in their own storage does; with none, the upload stops and says to choose one in Settings.

### Add one

1. `integrations/<id>/storage.ts` (or `account-store.ts`) exports an `AccountStore` with a lower-case `id`, exported from the folder's `index.ts`.
2. One line in `ALL_ACCOUNT_STORES`.

Keep in step: `.env.example` (`ACCOUNT_STORES`). A new store's ledger rows carry `store`, `ref` and `counted` themselves (`lib/storage/object-ledger.ts`).

Do not test a store's id or a ledger row's provider at a call site (`store.id === "highlevel"`, `provider === "ghl"`). Add a method or a field to `AccountStore` and ask the store.

### Not pluggable yet

- A store cannot be added at run time.
- The first stores are still named where the rows and the routes predate the seam. Each spot carries a "Not on the seam yet" line:
  - `lib/storage/object-ledger.ts`: a HighLevel or Supabase row is read by its own columns (`ghl_media_id`, `supabase_path`), which a database trigger also reads. Moving these onto the store needs a change to the `storage_objects` table.
  - `lib/upload/presigned.ts` and `lib/editor/export-bridge.ts`: the upload routes answer `target: "ghl" | "supabase" | "put"`, and the tab picks its upload by that word.
  - `lib/mcp/persist-generated.ts`: a generated file's copy is checked against HighLevel's own addresses.

### Tests

`test/account-storage-chain.test.ts`, `test/account-storage-s3.test.ts`, `test/account-storage-own.test.ts`, `test/account-store-capabilities.test.ts` (what each store declares, and the callers that ask it).
