/**
 * The account-connection half of the storage provider contract:
 * how a person's own provider
 * account becomes a credential the plugin's reader can use.
 *
 * Core owns the record (storage_connections, lib/storage/connections.ts): it
 * encrypts and stores what a plugin hands it, and passes the same thing back
 * when a credential is needed. A plugin never reads or writes the table. What
 * is inside `stored` (tokens, keys) is the plugin's own business.
 *
 * Types only, so the browser-safe contract in ./types.ts stays free of server
 * code; a plugin's `connect` lives in its index.ts.
 *
 * Core reaches a connect through the plugin's definition
 * (`storageRegistry.connect`, lib/storage/registry.ts): there is no list of
 * connects to add to.
 */

import type { FetchLike, ProviderCredentials, ShareProvider } from "./types";

export type StorageConnectMethodId = "oauth" | "keys" | "role";

/** One way to connect an account on this install. */
export interface StorageConnectMethod {
	id: StorageConnectMethodId;
	/** False when this install lacks the settings for it (a provider app, an AWS account). */
	available: boolean;
	/** oauth: the address that starts the provider's sign-in. */
	startPath?: string;
	/** role: what the person puts in their role's trust policy. */
	trust?: { awsAccountId: string; externalId: string };
}

/** What a plugin hands core to store for a new or refreshed connection. */
export interface NewStorageConnection {
	/** The provider's own id for the account; connecting it again replaces the row. */
	accountId: string;
	displayName: string;
	method: StorageConnectMethodId;
	/** Encrypted by core before it is stored. */
	stored: unknown;
	scopes: string[];
	/** The account's login (such as its email), kept beside its id; not a credential. */
	accountLogin?: string | null;
}

export type StorageConnectErrorCode =
	/** What the person typed is wrong, or the provider refused it. */
	| "invalid"
	/** The provider no longer honours the stored credential: the person must connect again. */
	| "needs_reconnect"
	/** This install has no settings for that way of connecting. */
	| "not_configured"
	/** The provider failed or answered in a way we do not understand. */
	| "provider";

export class StorageConnectError extends Error {
	code: StorageConnectErrorCode;
	status: number;
	constructor(code: StorageConnectErrorCode, message: string) {
		super(message);
		this.name = "StorageConnectError";
		this.code = code;
		this.status = ({ invalid: 400, needs_reconnect: 409, not_configured: 501, provider: 502 } as const)[code];
	}
}

export interface StorageConnectContext {
	userId: string;
	fetch?: FetchLike;
}

export interface StorageConnect {
	provider: ShareProvider;
	/** The ways to connect here, each marked available or not. */
	methods(ctx: StorageConnectContext): Promise<StorageConnectMethod[]>;
	/**
	 * A connection from what the person typed (S3 keys, a role's ARN), checked
	 * against the provider before it is kept. Sign-in providers have no input:
	 * their callback route builds the connection. Throws StorageConnectError.
	 */
	fromInput?(input: Record<string, unknown>, ctx: StorageConnectContext): Promise<NewStorageConnection>;
	/**
	 * A credential that works now, from what core stored. Returns `stored` when
	 * it changed (a refreshed token) so core keeps the new one. Throws
	 * StorageConnectError: `needs_reconnect` when the provider refuses for good.
	 */
	credentials(
		stored: unknown,
		ctx: StorageConnectContext,
	): Promise<{ creds: ProviderCredentials; stored?: unknown }>;
	/**
	 * Optional: tell the provider to forget the sign-in when the person removes
	 * the connection. Best effort; core removes the row whatever this does, and
	 * calls it only when no other connection (anyone's) uses the same account.
	 */
	revoke?(stored: unknown): Promise<void>;
}
