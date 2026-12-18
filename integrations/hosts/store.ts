/**
 * Storage for host connections, as an
 * interface so the rules in ./{connections,launch}.ts are tested in memory.
 * The Supabase version is integrations/hosts/supabase-store.ts. Times are epoch ms.
 */

import { randomUUID } from "node:crypto";

/**
 * How the connection's owner set accounts up:
 * - "site": everyone the owner allows works on the owner's account (needs site billing on);
 * - "site_plus_own": as "site", and a user may link their own account instead;
 * - "own": each user needs their own account for cloud work.
 */
export type HostAccountMode = "site" | "site_plus_own" | "own";

export const ACCOUNT_MODES: readonly HostAccountMode[] = ["site", "site_plus_own", "own"];

/** Per host role: monthly cloud credits a user in that role may spend on the owner's account. */
export interface HostRolePolicyEntry {
	monthlyCredits?: number;
}

/** Keyed by the host's role slug; "default" applies to roles not listed. Replaced by plans (stage 3). */
export type HostRolePolicy = Record<string, HostRolePolicyEntry>;

export interface HostConnection {
	id: string;
	/** The host app (integrations/hosts/apps.ts): "wordpress", … */
	hostAppId: string;
	/** The site URL, shop domain or project id, normalised by the app. */
	externalId: string;
	name: string | null;
	/** "site_key" apps: the connection's Ed25519 public key, base64. */
	publicKey: string;
	ownerUserId: string;
	accountMode: HostAccountMode;
	/**
	 * Whether the owner pays for members' cloud work (tier "site"). Off by
	 * default (plan D4): members use their own account's plan or their own
	 * compute until the owner turns it on.
	 */
	siteBilling: boolean;
	rolePolicy: HostRolePolicy;
	createdAt: number;
	updatedAt: number;
	revokedAt: number | null;
	/**
	 * When the host last proved it holds `publicKey` at `externalId` (the pull
	 * proof, integrations/hosts/proof.ts); null for an unverified connection,
	 * which cannot link own accounts and never blocks a verified claim.
	 */
	verifiedAt: number | null;
	/** Per-app facts, e.g. WordPress `blogId` (multisite); informational. */
	meta: Record<string, unknown>;
}

/** Thrown by a store when a write would break a uniqueness rule (a concurrent connect). */
export class HostConnectionConflictError extends Error {
	constructor(message = "host connection conflict") {
		super(message);
		this.name = "HostConnectionConflictError";
	}
}

export interface HostUser {
	connectionId: string;
	/** The host's own id for the user (any string of 1–128 characters). */
	hostUserId: string;
	/** The Action Editor account this host user linked, if any. */
	userId: string | null;
	role: string;
	lastSeen: number;
}

export interface HostStore {
	getConnection(id: string): Promise<HostConnection | null>;
	/**
	 * Every row of this app claiming this (normalised) external id: at most one
	 * live verified row (verified, not revoked) and at most one row per owner account.
	 */
	listConnectionsByExternalId(hostAppId: string, externalId: string): Promise<HostConnection[]>;
	/** Throws {@link HostConnectionConflictError} when a uniqueness rule would break. */
	insertConnection(connection: Omit<HostConnection, "id">): Promise<HostConnection>;
	/**
	 * integrations/hosts/connections.ts never changes a row's owner, app or external id (a new owner
	 * gets a row of its own). Throws {@link HostConnectionConflictError} like insertConnection.
	 */
	updateConnection(id: string, patch: Partial<Omit<HostConnection, "id" | "createdAt">>): Promise<HostConnection | null>;
	/** Drop every own-account link on the connection (user_id, linked_at); returns how many there were. */
	clearConnectionLinks(connectionId: string): Promise<number>;
	/** Record a launch token id; false when it was already recorded (a replay). */
	recordLaunchNonce(jti: string, connectionId: string, expiresAt: number): Promise<boolean>;
	/** Insert or update (connection, host user): role and last_seen; keeps any linked account. */
	touchHostUser(connectionId: string, hostUserId: string, role: string, now: number): Promise<HostUser>;
	/** Read (connection, host user) without writing; null when the host has never launched them. */
	getHostUser(connectionId: string, hostUserId: string): Promise<HostUser | null>;
}

/** The two unique indexes of supabase/schema.sql, in memory. */
function assertUnique(connections: Map<string, HostConnection>, row: HostConnection): void {
	const live = (c: HostConnection) => c.verifiedAt !== null && c.revokedAt === null;
	for (const c of connections.values()) {
		if (c.id === row.id || c.hostAppId !== row.hostAppId || c.externalId !== row.externalId) continue;
		if (c.ownerUserId === row.ownerUserId) throw new HostConnectionConflictError("duplicate (owner_user_id, host_app_id, external_id)");
		if (live(c) && live(row)) throw new HostConnectionConflictError("duplicate verified (host_app_id, external_id)");
	}
}

export function createMemoryHostStore(): HostStore & {
	connections: Map<string, HostConnection>;
	users: Map<string, HostUser>;
	nonces: Map<string, { connectionId: string; expiresAt: number }>;
} {
	const connections = new Map<string, HostConnection>();
	const users = new Map<string, HostUser>();
	const nonces = new Map<string, { connectionId: string; expiresAt: number }>();
	const clone = <T>(v: T): T => structuredClone(v);
	return {
		connections,
		users,
		nonces,
		async getConnection(id) {
			const c = connections.get(id);
			return c ? clone(c) : null;
		},
		async listConnectionsByExternalId(hostAppId, externalId) {
			return [...connections.values()].filter((c) => c.hostAppId === hostAppId && c.externalId === externalId).map(clone);
		},
		async insertConnection(connection) {
			const row = { ...clone(connection), id: randomUUID() };
			assertUnique(connections, row);
			connections.set(row.id, row);
			return clone(row);
		},
		async updateConnection(id, patch) {
			const c = connections.get(id);
			if (!c) return null;
			const next = { ...c, ...clone(patch) };
			assertUnique(connections, next);
			connections.set(id, next);
			return clone(next);
		},
		async clearConnectionLinks(connectionId) {
			let n = 0;
			for (const [k, u] of users) {
				if (u.connectionId === connectionId && u.userId !== null) {
					users.set(k, { ...u, userId: null });
					n++;
				}
			}
			return n;
		},
		async recordLaunchNonce(jti, connectionId, expiresAt) {
			if (nonces.has(jti)) return false;
			nonces.set(jti, { connectionId, expiresAt });
			return true;
		},
		async touchHostUser(connectionId, hostUserId, role, now) {
			const key = `${connectionId}:${hostUserId}`;
			const existing = users.get(key);
			const row: HostUser = existing
				? { ...existing, role, lastSeen: now }
				: { connectionId, hostUserId, userId: null, role, lastSeen: now };
			users.set(key, row);
			return clone(row);
		},
		async getHostUser(connectionId, hostUserId) {
			const row = users.get(`${connectionId}:${hostUserId}`);
			return row ? clone(row) : null;
		},
	};
}
