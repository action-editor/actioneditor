/**
 * PLUGGABLE SEAM: storage providers (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The storage registry: every storage plugin this code base has, each listed
 * once by its definition (lib/storage/providers/definition.ts, exported from
 * integrations/<id>/index.ts). Adding a provider is its folder and one line in
 * `definitions()` below (integrations/STORAGE-PROVIDER.md).
 *
 * What plugs in: a `StorageProviderDefinition` (Google Drive, Dropbox, S3,
 * Hugging Face): a reader of pasted links, a connect, a writer, a My Files
 * browser, and what Settings shows. Built-in code only: a folder under
 * integrations/ in this repository. A site's settings, a data pack or an
 * editor plugin cannot add one.
 *
 * To add one (the steps and the fields: integrations/STORAGE-PROVIDER.md):
 * 1. integrations/<id>/definition.ts, exported from its index.ts. `id` is the
 *    folder name; `provider` is the stored value, `^[a-z][a-z0-9_]{1,31}$`,
 *    the folder name with "-" as "_", and never changes once rows hold it.
 * 2. One line in `definitions()` below.
 *
 * Keep in step:
 * - `ALL_STORAGE_PROVIDERS` in lib/storage/providers/index.ts, when it has a
 *   reader: the browser's list, which cannot import this file.
 * - INTEGRATIONS in integrations/index.ts (its manifest), and .env.example.
 * - Its link and credential shapes, merged into `ShareLinkByProvider` /
 *   `ShareCredentials` from its own reader.ts, not edited into
 *   lib/storage/providers/types.ts.
 * - The check constraints on share_links.provider and
 *   storage_connections.provider: a list of names today, so one migration
 *   per new provider (integrations/STORAGE-PROVIDER.md, "The database").
 *
 * Do not: branch on a provider's id or stored value at a call site
 * (`provider === "google_drive"`). Add a field to the definition (a
 * capability, a `ui` entry, a `share` rule) and read it from here.
 *
 * Not pluggable yet: where an account's own files go by default (HighLevel,
 * this install's Supabase) is a different seam, the account stores
 * (lib/storage/account/index.ts), and several callers of it still branch on
 * "ghl" / "supabase"; each is marked "Not on the seam yet".
 *
 * Tests: test/storage-registry.test.ts (this list against the browser's, each
 * definition against its parts, STORAGE_PROVIDERS, a provider added to a copy
 * of the registry), test/storage-share-links.test.ts,
 * test/integrations-manifest.test.ts, test/import-boundaries.test.ts.
 *
 * What core used to keep as three hand-written lists is read from here: the
 * readers (checked against the browser's list, lib/storage/providers/index.ts),
 * the writers (lib/storage/output-destination.ts) and the account connections
 * (lib/storage/connections.ts), with how a pasted link is read
 * (lib/share/links.ts), the My Files browsers
 * (lib/storage/account/connection-store.ts) and what Settings shows
 * (components/storage-connections.tsx, sent by /api/storage/connections).
 *
 * Server only: a definition holds its plugin's writer and sign-in. Browser
 * code reads links through lib/storage/providers (the readers alone).
 */

import { dropboxDefinition } from "@/integrations/dropbox";
import { googleDriveDefinition } from "@/integrations/google-drive";
import { huggingFaceDefinition } from "@/integrations/huggingface";
import { s3Definition } from "@/integrations/s3";
import { storagePluginPresent } from "@/lib/storage/providers";
import type { StorageConnect, StorageConnectContext } from "@/lib/storage/providers/connect";
import type { ShareLinkAccess, StorageConnectOption, StorageProviderDefinition } from "@/lib/storage/providers/definition";
import type { StorageProvider } from "@/lib/storage/providers/types";
import type { StorageWriter } from "@/lib/storage/providers/writer";

/**
 * Every storage plugin, in the order a pasted link is offered to them. A
 * function, not a constant, so a plugin may import core's storage modules back.
 * The one list to add to; a plugin with a reader is also added, in the same
 * place in the order, to ALL_STORAGE_PROVIDERS (lib/storage/providers/index.ts).
 */
function definitions(): readonly StorageProviderDefinition[] {
	return [googleDriveDefinition, dropboxDefinition, s3Definition, huggingFaceDefinition];
}

/** `list` ordered by a place some of its definitions were given; the rest follow in the list's own order. */
function inOrder(
	list: readonly StorageProviderDefinition[],
	place: (d: StorageProviderDefinition) => number | undefined,
): StorageProviderDefinition[] {
	return list
		.map((d, i) => ({ d, i, at: place(d) ?? Number.POSITIVE_INFINITY }))
		.sort((a, b) => (a.at === b.at ? a.i - b.i : a.at - b.at))
		.map((x) => x.d);
}

export interface StorageRegistry {
	/** Every definition, present here or not. */
	all(): readonly StorageProviderDefinition[];
	/** The definitions of the plugins present here (STORAGE_PROVIDERS). */
	present(): readonly StorageProviderDefinition[];
	/** The definition behind a stored provider value ("google_drive"), when its plugin is present here. */
	definition(provider: string): StorageProviderDefinition | null;
	/** As `definition`, whether or not the plugin is present here: for what a saved row says of itself. */
	anyDefinition(provider: string): StorageProviderDefinition | null;
	/** Every reader, in the order a pasted link is offered to them. */
	readers(): readonly StorageProvider[];
	/** Every plugin that can be written to. */
	writers(): readonly StorageWriter[];
	/** Every plugin that can connect an account, in the order Settings lists them. */
	connects(): readonly StorageConnect[];
	/** The plugin's writer, when the plugin is present here. */
	writer(provider: string): StorageWriter | null;
	/** The plugin's connect, when the plugin is present here. */
	connect(provider: string): StorageConnect | null;
	/** The provider's name for a person, or the stored value when its plugin is not present. */
	label(provider: string): string;
	/** Which credential reads the provider's pasted links. */
	linkAccess(provider: string): ShareLinkAccess;
	/** What Settings offers: each present plugin that connects accounts, the ways it can here, and what its forms show. */
	connectOptions(ctx: StorageConnectContext): Promise<StorageConnectOption[]>;
}

/**
 * A registry over a list of definitions. `isPresent` says whether a plugin
 * (by folder id) is switched on; left out, STORAGE_PROVIDERS decides.
 */
export function createStorageRegistry(
	source: () => readonly StorageProviderDefinition[],
	isPresent: (id: string) => boolean = (id) => storagePluginPresent(id),
): StorageRegistry {
	const all = () => source();
	const present = () => all().filter((d) => isPresent(d.id));
	const anyDefinition = (provider: string) => all().find((d) => d.provider === provider) ?? null;
	const definition = (provider: string) => {
		const d = anyDefinition(provider);
		return d && isPresent(d.id) ? d : null;
	};
	const connecting = (list: readonly StorageProviderDefinition[]) => inOrder(list.filter((d) => d.connect), (d) => d.listOrder?.connect);
	return {
		all,
		present,
		definition,
		anyDefinition,
		readers: () => all().flatMap((d) => (d.reader ? [d.reader] : [])),
		writers: () => inOrder(all(), (d) => d.listOrder?.writer).flatMap((d) => (d.writer ? [d.writer] : [])),
		connects: () => connecting(all()).map((d) => d.connect as StorageConnect),
		writer: (provider) => definition(provider)?.writer ?? null,
		connect: (provider) => definition(provider)?.connect ?? null,
		label: (provider) => definition(provider)?.label ?? provider,
		linkAccess: (provider) => anyDefinition(provider)?.share?.access ?? "public",
		async connectOptions(ctx) {
			const out: StorageConnectOption[] = [];
			for (const d of connecting(present())) {
				out.push({
					id: d.id,
					provider: d.provider,
					label: d.label,
					methods: await (d.connect as StorageConnect).methods(ctx),
					ui: d.ui ?? {},
					capabilities: { ...d.capabilities, reads: Boolean(d.reader), writes: Boolean(d.writer), myFiles: Boolean(d.myFiles) },
				});
			}
			return out;
		},
	};
}

/** This install's storage plugins. */
export const storageRegistry: StorageRegistry = createStorageRegistry(definitions);

/** The definition behind a stored provider value, when its plugin is present here (STORAGE_PROVIDERS). */
export function storageDefinition(provider: string): StorageProviderDefinition | null {
	return storageRegistry.definition(provider);
}
