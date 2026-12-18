/**
 * Storage for own-account links (integrations/hosts/link.ts), kept apart from
 * integrations/hosts/store.ts. A link is the `user_id` of a host_users
 * row plus `linked_at` / `display_name` (migration
 * supabase/schema.sql). Times are epoch ms.
 *
 * The in-memory version shares its rows with {@link createMemoryHostStore},
 * so a test can link, then launch, and see the tier the launch gives.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { HostUser, createMemoryHostStore } from "./store";

export interface HostUserLink extends HostUser {
	/** When the current link was confirmed; null while unlinked. */
	linkedAt: number | null;
	/** The display name signed into the link token, for lists only. */
	displayName: string | null;
}

export interface HostLinkStore {
	getHostUser(connectionId: string, hostUserId: string): Promise<HostUserLink | null>;
	/**
	 * Point an existing (connection, host user) row at `userId`, only while its
	 * current account is still `expectedUserId` (null = unlinked). False when the
	 * row is missing or the link changed in between.
	 */
	setLink(args: {
		connectionId: string;
		hostUserId: string;
		userId: string;
		expectedUserId: string | null;
		linkedAt: number;
		displayName: string | null;
	}): Promise<boolean>;
	/** Remove the link; with `expectedUserId`, only when it is that account's. False when nothing changed. */
	clearLink(connectionId: string, hostUserId: string, expectedUserId?: string): Promise<boolean>;
	listLinksForUser(userId: string): Promise<HostUserLink[]>;
	listLinksForConnection(connectionId: string): Promise<HostUserLink[]>;
	/** Single use of a confirmed link token; false when `key` was used already. */
	consumeOnce(key: string, connectionId: string, expiresAt: number): Promise<boolean>;
}

type MemoryWordpressStore = ReturnType<typeof createMemoryHostStore>;

export function createMemoryHostLinkStore(
	base: Pick<MemoryWordpressStore, "users" | "nonces">,
): HostLinkStore & { meta: Map<string, { linkedAt: number | null; displayName: string | null }> } {
	const meta = new Map<string, { linkedAt: number | null; displayName: string | null }>();
	const key = (connectionId: string, hostUserId: string) => `${connectionId}:${hostUserId}`;
	const read = (k: string): HostUserLink | null => {
		const row = base.users.get(k);
		if (!row) return null;
		const m = meta.get(k) ?? { linkedAt: null, displayName: null };
		return structuredClone({ ...row, linkedAt: row.userId ? m.linkedAt : null, displayName: m.displayName });
	};
	return {
		meta,
		async getHostUser(connectionId, hostUserId) {
			return read(key(connectionId, hostUserId));
		},
		async setLink(a) {
			const k = key(a.connectionId, a.hostUserId);
			const row = base.users.get(k);
			if (!row || row.userId !== a.expectedUserId) return false;
			base.users.set(k, { ...row, userId: a.userId });
			meta.set(k, { linkedAt: a.linkedAt, displayName: a.displayName });
			return true;
		},
		async clearLink(connectionId, hostUserId, expectedUserId) {
			const k = key(connectionId, hostUserId);
			const row = base.users.get(k);
			if (!row || row.userId === null) return false;
			if (expectedUserId !== undefined && row.userId !== expectedUserId) return false;
			base.users.set(k, { ...row, userId: null });
			const m = meta.get(k);
			if (m) meta.set(k, { ...m, linkedAt: null });
			return true;
		},
		async listLinksForUser(userId) {
			const out: HostUserLink[] = [];
			for (const [k, row] of base.users) if (row.userId === userId) out.push(read(k) as HostUserLink);
			return out;
		},
		async listLinksForConnection(connectionId) {
			const out: HostUserLink[] = [];
			for (const [k, row] of base.users) if (row.connectionId === connectionId && row.userId) out.push(read(k) as HostUserLink);
			return out;
		},
		async consumeOnce(k, connectionId, expiresAt) {
			if (base.nonces.has(k)) return false;
			base.nonces.set(k, { connectionId, expiresAt });
			return true;
		},
	};
}

type SiteUserLinkRow = {
	connection_id: string;
	host_user_id: string;
	user_id: string | null;
	role: string;
	last_seen: string;
	linked_at: string | null;
	display_name: string | null;
};

const iso = (ms: number) => new Date(ms).toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_LIMIT = 500;

const toLink = (r: SiteUserLinkRow): HostUserLink => ({
	connectionId: r.connection_id,
	hostUserId: r.host_user_id,
	userId: r.user_id,
	role: r.role,
	lastSeen: Date.parse(r.last_seen),
	linkedAt: r.user_id && r.linked_at ? Date.parse(r.linked_at) : null,
	displayName: r.display_name,
});

function fail(what: string, error: { message: string } | null): never {
	throw new Error(`host link store: ${what} failed${error ? `: ${error.message}` : ""}`);
}

/** On Supabase, service role only (RLS on, no policies). */
export function createSupabaseHostLinkStore(db: SupabaseClient = getServiceSupabase()): HostLinkStore {
	return {
		async getHostUser(connectionId, hostUserId) {
			if (!UUID.test(connectionId)) return null;
			const { data, error } = await db
				.from("host_users")
				.select("*")
				.eq("connection_id", connectionId)
				.eq("host_user_id", hostUserId)
				.maybeSingle();
			if (error) fail("read site user", error);
			return data ? toLink(data as SiteUserLinkRow) : null;
		},
		async setLink(a) {
			if (!UUID.test(a.connectionId)) return false;
			let q = db
				.from("host_users")
				.update({ user_id: a.userId, linked_at: iso(a.linkedAt), display_name: a.displayName })
				.eq("connection_id", a.connectionId)
				.eq("host_user_id", a.hostUserId);
			// Compare-and-set: a link made or removed since the confirm page loaded wins.
			q = a.expectedUserId === null ? q.is("user_id", null) : q.eq("user_id", a.expectedUserId);
			const { data, error } = await q.select("connection_id");
			if (error) fail("set link", error);
			return Array.isArray(data) && data.length > 0;
		},
		async clearLink(connectionId, hostUserId, expectedUserId) {
			if (!UUID.test(connectionId)) return false;
			let q = db
				.from("host_users")
				.update({ user_id: null, linked_at: null })
				.eq("connection_id", connectionId)
				.eq("host_user_id", hostUserId)
				.not("user_id", "is", null);
			if (expectedUserId !== undefined) q = q.eq("user_id", expectedUserId);
			const { data, error } = await q.select("connection_id");
			if (error) fail("clear link", error);
			return Array.isArray(data) && data.length > 0;
		},
		async listLinksForUser(userId) {
			if (!UUID.test(userId)) return [];
			const { data, error } = await db
				.from("host_users")
				.select("*")
				.eq("user_id", userId)
				.order("linked_at", { ascending: false })
				.limit(LIST_LIMIT);
			if (error) fail("list links for user", error);
			return ((data ?? []) as SiteUserLinkRow[]).map(toLink);
		},
		async listLinksForConnection(connectionId) {
			if (!UUID.test(connectionId)) return [];
			const { data, error } = await db
				.from("host_users")
				.select("*")
				.eq("connection_id", connectionId)
				.not("user_id", "is", null)
				.order("linked_at", { ascending: false })
				.limit(LIST_LIMIT);
			if (error) fail("list links for site", error);
			return ((data ?? []) as SiteUserLinkRow[]).map(toLink);
		},
		async consumeOnce(key, connectionId, expiresAt) {
			// Same table as launch token ids; the key carries its own prefix.
			const { error } = await db
				.from("host_launch_nonces")
				.insert({ jti: key, connection_id: connectionId, expires_at: iso(expiresAt) });
			if (!error) return true;
			if ((error as { code?: string }).code === "23505") return false;
			fail("consume link token", error);
		},
	};
}
