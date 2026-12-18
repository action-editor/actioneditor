/**
 * A person's own AI Generation Machine kept on their account (Settings → My GPU), so
 * every browser they sign in from is connected. One per account, in
 * `gpu_machine_connections` (service role only). The MCP key is stored sealed to
 * its row (lib/credentials/seal.ts) and handed back only to the account's own signed-in editor, which calls
 * the machine with it directly; the app never sends jobs to the machine itself.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isLegacyV1, openLegacyV1, sealLegacyV1 } from "@/lib/credentials/legacy-v1";
import { open as openSealed, seal } from "@/lib/credentials/seal";
import { isMachineKey, normalizeMachineUrl } from "@/lib/gpu/machine-address";

export interface GpuMachineConnection {
	url: string;
	key: string;
	/** Send the editor's AI images and video here (Settings → My GPU); false keeps it for the form only. */
	runJobs: boolean;
}

/** The older `v1.` key's label; also the seal.ts purpose of this store. */
const LABEL = "gpu-machine-key";

/** The row a machine key is bound to: one per account. */
export function machineKeyAad(userId: string): string {
	return `${userId}:gpu-machine`;
}

/**
 * The older unbound `v1.` form (lib/credentials/legacy-v1.ts). Still used by
 * the own-cloud secrets (app/api/user/own-cloud, lib/fleet/own-cloud.ts);
 * this store seals with {@link sealMachineKey}.
 */
export function encryptMachineKey(plain: string, secret = process.env.GHL_SHARED_SECRET): string {
	if (!secret) throw new Error("GHL_SHARED_SECRET is required to keep a GPU machine key");
	return sealLegacyV1(LABEL, plain, secret);
}

export function decryptMachineKey(stored: string, secret = process.env.GHL_SHARED_SECRET): string {
	if (!secret) throw new Error("GHL_SHARED_SECRET is required to keep a GPU machine key");
	if (!isLegacyV1(stored)) throw new Error("Unrecognized GPU machine key");
	return openLegacyV1(LABEL, stored, secret);
}

/** Seal an account's machine key for its row (lib/credentials/seal.ts, `v2.`). */
export function sealMachineKey(userId: string, plain: string, env: Record<string, string | undefined> = process.env): string {
	return seal(LABEL, machineKeyAad(userId), plain, env);
}

/** Open an account's machine key: a `v2.` value only on its own row; an older `v1.` value as before. */
export function openMachineKey(userId: string, stored: string, env: Record<string, string | undefined> = process.env): string {
	if (isLegacyV1(stored)) return decryptMachineKey(stored, env.GHL_SHARED_SECRET);
	return openSealed(LABEL, machineKeyAad(userId), stored, env);
}

/** The checked connection from a request body, or a sentence saying what is wrong. */
export function parseMachineConnection(raw: unknown): GpuMachineConnection | string {
	const body = raw && typeof raw === "object" ? (raw as { url?: unknown; key?: unknown; runJobs?: unknown }) : {};
	const url = normalizeMachineUrl(typeof body.url === "string" ? body.url : "");
	if (!url) return "Enter the machine's https address.";
	const key = typeof body.key === "string" ? body.key.trim() : "";
	if (!isMachineKey(key)) return "That isn't an MCP key from the machine's panel (it starts with lg_).";
	return { url, key, runJobs: body.runJobs !== false };
}

const TABLE = "gpu_machine_connections";

export async function getMachineConnection(supabase: SupabaseClient, userId: string): Promise<GpuMachineConnection | null> {
	const { data, error } = await supabase.from(TABLE).select("url, key_ciphertext, run_jobs").eq("user_id", userId).maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) return null;
	return {
		url: data.url as string,
		key: openMachineKey(userId, data.key_ciphertext as string),
		runJobs: data.run_jobs !== false,
	};
}

export async function putMachineConnection(supabase: SupabaseClient, userId: string, conn: GpuMachineConnection): Promise<void> {
	const { error } = await supabase.from(TABLE).upsert(
		{ user_id: userId, url: conn.url, key_ciphertext: sealMachineKey(userId, conn.key), run_jobs: conn.runJobs, updated_at: new Date().toISOString() },
		{ onConflict: "user_id" },
	);
	if (error) throw new Error(error.message);
}

export async function deleteMachineConnection(supabase: SupabaseClient, userId: string): Promise<void> {
	const { error } = await supabase.from(TABLE).delete().eq("user_id", userId);
	if (error) throw new Error(error.message);
}
