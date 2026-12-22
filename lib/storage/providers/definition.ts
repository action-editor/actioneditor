/**
 * One storage plugin, described once: `StorageProviderDefinition`. Each
 * storage integration exports one from its index.ts, and lib/storage/registry.ts
 * lists them. Everything core does with a storage provider (reading a pasted
 * link, connecting an account, writing an output, browsing My Files, what
 * Settings shows) is read from here, never from a branch on a provider's id.
 * integrations/STORAGE-PROVIDER.md has the steps to add one.
 *
 * The contract of the "storage providers" seam (lib/storage/registry.ts). When
 * core needs to know something new that differs between providers, it becomes
 * a field here (`capabilities`, `share`, `ui`) that each definition sets and
 * core reads through the registry. What Settings must see of it is also put on
 * `StorageConnectOption` below and filled in `connectOptions` (the registry).
 *
 * Types and pure helpers only, so a page may import the UI descriptor types;
 * the definitions themselves hold server code (the writer, the connect) and
 * are imported by server code only.
 */

import type { AccountMyFiles } from "@/lib/storage/account/types";
import type { StorageConnect, StorageConnectMethod } from "./connect";
import type { ProviderCredentials, ShareLinkError, ShareProvider, StorageProvider } from "./types";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "./writer";

/**
 * Words Settings shows: a key of `accountSettings.storage` in
 * lib/i18n/messages, or plain text for a provider with no translations yet.
 */
export type StorageUiText = { key: string } | { text: string };

/** One input of a provider's typed-keys form. Its value is sent under `name` to the connect's `fromInput`. */
export interface StorageKeyField {
	name: string;
	label: StorageUiText;
	placeholder?: StorageUiText;
	/** Typed as a password. */
	secret?: boolean;
	/** Left in the form after a connection is made (an account name); the others are cleared. */
	keep?: boolean;
}

/**
 * What the Settings "Storage connections" card shows for a provider. Plain
 * data: the server sends it with /api/storage/connections. Everything is
 * optional; what is left out is the card's default.
 */
export interface StorageProviderUi {
	/** The typed-keys form (connect method "keys"). Left out: an access key id and a secret access key. */
	fields?: readonly StorageKeyField[];
	/** What the typed-keys form says above its fields. */
	help?: StorageUiText;
	/** The typed-keys form's button. */
	connectLabel?: StorageUiText;
	/** A sign-in provider: where its sign-in starts and returns (its routes are integrations/<id>/routes/). */
	oauth?: { startPath: string; callbackPath: string };
	/** The destination form ("where your uploads / what you make are saved"). */
	destination?: {
		/** The bucket field's placeholder. */
		bucketPlaceholder?: StorageUiText;
		/** The bucket field may be left empty: the writer then chooses or makes one. */
		bucketOptional?: boolean;
		/** The line under the fields, the same for both roles or one each. Left out: the folder hint. */
		help?: StorageUiText | { input: StorageUiText; output: StorageUiText };
	};
}

/** Which credential reads a provider's pasted link on the server. */
export type ShareLinkAccess =
	/** This install's own credential (an API key), never the person's connection. */
	| "app"
	/** Always the person's own connection; with none the link is refused with what to do. */
	| "connection"
	/** None (public links); the person's connection only when it is asked for or the link turns out not to be public. */
	| "public";

export interface StorageProviderShare {
	access: ShareLinkAccess;
	/** `access: "app"`: this install's credential, read from its settings. */
	appCredentials?(): ProviderCredentials;
	/**
	 * `access: "connection"`: what to say when the person has no working
	 * connection; `canConnect` is whether this install offers one. Left out:
	 * core's own wording with the provider's label.
	 */
	needsConnection?(canConnect: boolean): ShareLinkError;
}

/** How a My Files folder inside the chosen destination is named in an upload's location. */
export type MyFilesFolders =
	/** A path under the location's `prefix` (S3, Hugging Face). */
	| "prefix"
	/** The folder's full path, which must be inside the location's `path` (Dropbox). */
	| "path"
	/** The provider's id for the folder, checked by listing it (Google Drive). */
	| "id";

export interface StorageProviderCapabilities {
	/**
	 * Whether a person's connection can read a private link someone pastes.
	 * False for Google Drive: its connection (scope drive.file) sees only the
	 * files this app made.
	 */
	connectionReadsLinks: boolean;
	/** With `myFiles`: how its folders are addressed. Left out: "id". */
	myFilesFolders?: MyFilesFolders;
}

/** What a My Files browser is built from: the destination the person chose, and core's addresses. */
export interface StorageMyFilesContext {
	location: StorageLocation;
	creds: WriterCredentials;
	/** A file's address from the writer's ref. */
	url: (ref: StorageObjectRef) => string;
	/** The ledger's store id for the person's own storage. */
	store: string;
}

export interface StorageProviderDefinition {
	/** The plugin's folder under integrations/, and its name in STORAGE_PROVIDERS. */
	id: string;
	/**
	 * The value stored in share_links.provider and storage_connections.provider.
	 * Lower case, digits and "_" (`^[a-z][a-z0-9_]{1,31}$`). A new plugin uses
	 * its folder name with "-" as "_"; it never changes once rows hold it.
	 */
	provider: ShareProvider;
	label: string;
	/** Reads pasted links (integrations/<id>/reader.ts, browser-safe). Also listed in lib/storage/providers/index.ts. */
	reader?: StorageProvider;
	/** Writes outputs and uploads to a person's own storage (integrations/<id>/writer.ts). */
	writer?: StorageWriter;
	/** Connects a person's account (integrations/<id>/connect.ts). */
	connect?: StorageConnect;
	/** How the server reads this provider's pasted links. Left out: `{ access: "public" }`. */
	share?: StorageProviderShare;
	/**
	 * The My Files browser on a person's own storage here, or undefined when
	 * these credentials or this location are not enough for one.
	 */
	myFiles?(at: StorageMyFilesContext): AccountMyFiles | undefined;
	ui?: StorageProviderUi;
	capabilities: StorageProviderCapabilities;
	/**
	 * Only the first four plugins have this: their places in the lists that
	 * existed before the registry (Settings' connect list, the writers), which
	 * were not in the registry's order. A new plugin leaves it out and is listed
	 * after them, in the registry's order.
	 */
	listOrder?: { connect?: number; writer?: number };
}

/** Types a definition where it is written; changes nothing. */
export function defineStorageProvider<T extends StorageProviderDefinition>(definition: T): T {
	return definition;
}

/** What /api/storage/connections says about a provider a person can connect: plain data for the page. */
export interface StorageConnectOption {
	/** The plugin's folder under integrations/. */
	id: string;
	provider: ShareProvider;
	label: string;
	methods: StorageConnectMethod[];
	ui: StorageProviderUi;
	capabilities: StorageProviderCapabilities & { reads: boolean; writes: boolean; myFiles: boolean };
}
