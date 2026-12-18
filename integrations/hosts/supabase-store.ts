/**
 * {@link HostStore} on Supabase: host_connections, host_users and
 * host_launch_nonces. Service role only;
 * RLS is on with no policies. A unique violation on host_connections (two
 * connects racing for one external id) is thrown as {@link HostConnectionConflictError}.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	type HostAccountMode,
	type HostRolePolicy,
	type HostConnection,
	HostConnectionConflictError,
	type HostUser,
	type HostStore,
} from "./store";

const iso = (ms: number) => new Date(ms).toISOString();

type ConnectionRow = {
	id: string;
	host_app_id: string;
	external_id: string;
	name: string | null;
	public_key: string | null;
	owner_user_id: string;
	account_mode: string;
	site_billing: boolean | null;
	role_policy: HostRolePolicy | null;
	created_at: string;
	updated_at: string;
	revoked_at: string | null;
	verified_at: string | null;
	meta: Record<string, unknown> | null;
};

type HostUserRow = {
	connection_id: string;
	host_user_id: string;
	user_id: string | null;
	role: string;
	last_seen: string;
};

const toConnection = (r: ConnectionRow): HostConnection => ({
	id: r.id,
	hostAppId: r.host_app_id,
	externalId: r.external_id,
	name: r.name,
	publicKey: r.public_key ?? "",
	ownerUserId: r.owner_user_id,
	accountMode: r.account_mode as HostAccountMode,
	siteBilling: r.site_billing === true,
	rolePolicy: r.role_policy ?? {},
	createdAt: Date.parse(r.created_at),
	updatedAt: Date.parse(r.updated_at),
	revokedAt: r.revoked_at ? Date.parse(r.revoked_at) : null,
	verifiedAt: r.verified_at ? Date.parse(r.verified_at) : null,
	meta: r.meta && typeof r.meta === "object" && !Array.isArray(r.meta) ? r.meta : {},
});

const toHostUser = (r: HostUserRow): HostUser => ({
	connectionId: r.connection_id,
	hostUserId: r.host_user_id,
	userId: r.user_id,
	role: r.role,
	lastSeen: Date.parse(r.last_seen),
});

function fail(what: string, error: { message: string; code?: string } | null): never {
	if (error?.code === "23505") throw new HostConnectionConflictError(`host store: ${what}: ${error.message}`);
	throw new Error(`host store: ${what} failed${error ? `: ${error.message}` : ""}`);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createSupabaseHostStore(db: SupabaseClient = getServiceSupabase()): HostStore {
	return {
		async getConnection(id) {
			// A non-uuid id would be a Postgres cast error; it is simply not a connection.
			if (!UUID.test(id)) return null;
			const { data, error } = await db.from("host_connections").select("*").eq("id", id).maybeSingle();
			if (error) fail("read connection", error);
			return data ? toConnection(data as ConnectionRow) : null;
		},
		async listConnectionsByExternalId(hostAppId, externalId) {
			const { data, error } = await db
				.from("host_connections")
				.select("*")
				.eq("host_app_id", hostAppId)
				.eq("external_id", externalId)
				.limit(1000);
			if (error) fail("read connections", error);
			return ((data ?? []) as ConnectionRow[]).map(toConnection);
		},
		async insertConnection(c) {
			const { data, error } = await db
				.from("host_connections")
				.insert({
					host_app_id: c.hostAppId,
					external_id: c.externalId,
					name: c.name,
					public_key: c.publicKey || null,
					owner_user_id: c.ownerUserId,
					account_mode: c.accountMode,
					site_billing: c.siteBilling,
					role_policy: c.rolePolicy,
					created_at: iso(c.createdAt),
					updated_at: iso(c.updatedAt),
					revoked_at: c.revokedAt === null ? null : iso(c.revokedAt),
					verified_at: c.verifiedAt === null ? null : iso(c.verifiedAt),
					meta: c.meta,
				})
				.select("*")
				.single();
			if (error || !data) fail("insert connection", error);
			return toConnection(data as ConnectionRow);
		},
		async updateConnection(id, patch) {
			const row: Record<string, unknown> = {};
			if (patch.hostAppId !== undefined) row.host_app_id = patch.hostAppId;
			if (patch.externalId !== undefined) row.external_id = patch.externalId;
			if (patch.name !== undefined) row.name = patch.name;
			if (patch.publicKey !== undefined) row.public_key = patch.publicKey || null;
			if (patch.ownerUserId !== undefined) row.owner_user_id = patch.ownerUserId;
			if (patch.accountMode !== undefined) row.account_mode = patch.accountMode;
			if (patch.siteBilling !== undefined) row.site_billing = patch.siteBilling;
			if (patch.rolePolicy !== undefined) row.role_policy = patch.rolePolicy;
			if (patch.updatedAt !== undefined) row.updated_at = iso(patch.updatedAt);
			if (patch.revokedAt !== undefined) row.revoked_at = patch.revokedAt === null ? null : iso(patch.revokedAt);
			if (patch.verifiedAt !== undefined) row.verified_at = patch.verifiedAt === null ? null : iso(patch.verifiedAt);
			if (patch.meta !== undefined) row.meta = patch.meta;
			const { data, error } = await db.from("host_connections").update(row).eq("id", id).select("*").maybeSingle();
			if (error) fail("update connection", error);
			return data ? toConnection(data as ConnectionRow) : null;
		},
		async clearConnectionLinks(connectionId) {
			if (!UUID.test(connectionId)) return 0;
			const { data, error } = await db
				.from("host_users")
				.update({ user_id: null, linked_at: null })
				.eq("connection_id", connectionId)
				.not("user_id", "is", null)
				.select("connection_id");
			if (error) fail("clear connection links", error);
			return Array.isArray(data) ? data.length : 0;
		},
		async recordLaunchNonce(jti, connectionId, expiresAt) {
			const { error } = await db
				.from("host_launch_nonces")
				.insert({ jti, connection_id: connectionId, expires_at: iso(expiresAt) });
			if (!error) return true;
			// unique_violation: the jti was already used.
			if ((error as { code?: string }).code === "23505") return false;
			fail("record launch nonce", error);
		},
		async touchHostUser(connectionId, hostUserId, role, now) {
			// Upsert without user_id so an existing link is kept.
			const { data, error } = await db
				.from("host_users")
				.upsert(
					{ connection_id: connectionId, host_user_id: hostUserId, role, last_seen: iso(now) },
					{ onConflict: "connection_id,host_user_id" },
				)
				.select("*")
				.single();
			if (error || !data) fail("record host user", error);
			return toHostUser(data as HostUserRow);
		},
		async getHostUser(connectionId, hostUserId) {
			if (!UUID.test(connectionId)) return null;
			const { data, error } = await db
				.from("host_users")
				.select("*")
				.eq("connection_id", connectionId)
				.eq("host_user_id", hostUserId)
				.maybeSingle();
			if (error) fail("read host user", error);
			return data ? toHostUser(data as HostUserRow) : null;
		},
	};
}
