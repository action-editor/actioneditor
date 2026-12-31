/**
 * A workflow's files in the Hugging Face account an agency or a location connected
 * for its workflows (the `huggingface` row of ghl_workflow_backends: a write token).
 *
 * The files go in one private bucket of that account, `action-editor-workflows`, made
 * on the first write, under a folder per HighLevel location. Hugging Face bills the
 * account that owns the bucket, so nothing kept there costs this site.
 *
 * The token is used through the Hub's own API, as a signed-in storage connection is
 * (integrations/huggingface/writer.ts): a page uploads with a ticket for one file and
 * never holds the token, and a file is read through a signed address on Hugging Face's
 * file host. Unlike a sign-in, a pasted token reaches every bucket its owner allowed it,
 * so the bucket can be made and written whenever the token may write buckets; one that
 * may not (a read token, a fine-grained token without bucket access) is refused by
 * Hugging Face, and the save fails saying so.
 *
 * Core reaches this through lib/storage/workflow-save.ts. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { huggingFaceWriter, sealHubToken } from "@/integrations/huggingface";
import { checkHuggingFaceToken } from "@/lib/compute/providers";
import type { WorkflowSave } from "@/lib/fleet/workflow-stamp";
import { siteName } from "@/lib/site/name";
import type { StorageLocation, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { onlyScope, openRowSecret } from "./backend-store";

/** The bucket a scope's workflow files are kept in, in its own Hugging Face account. */
export const WORKFLOW_SAVE_BUCKET = "action-editor-workflows";

type Scope = Pick<WorkflowSave, "scope" | "id">;

export interface WorkflowSaveCredentials {
	/** The Hugging Face user the token belongs to: the bucket's owner. */
	namespace: string;
	creds: WriterCredentials;
}

export interface WorkflowSaveDeps {
	/** The scope's token (tests). */
	token?: (supabase: SupabaseClient, scope: Scope) => Promise<string>;
	/** The token's Hugging Face username (tests). */
	whoami?: (token: string) => Promise<string>;
	writer?: StorageWriter;
}

const who = (scope: Scope) => (scope.scope === "company" ? "this agency's" : "this location's");

/** The scope's own row, never another scope's or another key's: a location's save does not fall back to its agency's account. */
async function scopeToken(supabase: SupabaseClient, scope: Scope): Promise<string> {
	let q = supabase.from("ghl_workflow_backends").select("company_id, location_id, key_id, provider, secret_sealed, details, status").eq("provider", "huggingface");
	q = onlyScope(q, scope);
	const { data, error } = await q.maybeSingle();
	if (error) throw new Error(`The Hugging Face connection for ${who(scope)} workflows could not be read (${error.message}).`);
	const row = data as {
		company_id: string | null;
		location_id: string | null;
		key_id: string;
		provider: string;
		secret_sealed: string;
		details: Record<string, string> | null;
		status: string;
	} | null;
	if (!row) throw new Error(`No Hugging Face account is connected for ${who(scope)} workflows. Connect one in ${siteName()}'s HighLevel settings, or save to the HighLevel media library.`);
	if (row.status === "needs_reconnect") throw new Error(`The Hugging Face token connected for ${who(scope)} workflows needs connecting again.`);
	return openRowSecret(supabase, row);
}

/** Token → username, kept for this process: the name of a token's account does not change. */
const namespaces = new Map<string, string>();

async function usernameOf(token: string): Promise<string> {
	const known = namespaces.get(token);
	if (known) return known;
	const check = await checkHuggingFaceToken(token);
	if (!check.ok || !check.account?.name) throw new Error(check.ok ? "Hugging Face did not name the token's account." : check.message);
	if (namespaces.size > 500) namespaces.clear();
	namespaces.set(token, check.account.name);
	return check.account.name;
}

/** The scope's Hugging Face account, ready to write. Throws saying what is wrong with the connection. */
export async function workflowSaveCredentials(supabase: SupabaseClient, scope: Scope, deps: WorkflowSaveDeps = {}): Promise<WorkflowSaveCredentials> {
	const token = await (deps.token ?? scopeToken)(supabase, scope);
	let namespace: string;
	try {
		namespace = await (deps.whoami ?? usernameOf)(token);
	} catch (err) {
		throw new Error(`The Hugging Face token connected for ${who(scope)} workflows was not accepted (${err instanceof Error ? err.message : String(err)}).`);
	}
	return { namespace, creds: { huggingface: { namespace, token, sealedToken: sealHubToken(namespace, token) } } };
}

/** Buckets this process has seen take a write: `namespace` → true. */
const bucketsReady = new Set<string>();

/**
 * Where one location's workflow files go in the scope's account, with the bucket made when it
 * is missing (the writer's test write does both, once per process and account). Throws saying
 * why the account cannot take the file.
 */
export async function workflowSaveBucket(
	supabase: SupabaseClient,
	save: WorkflowSave,
	deps: WorkflowSaveDeps = {},
): Promise<WorkflowSaveCredentials & { writer: StorageWriter; location: StorageLocation; label: string }> {
	const writer = deps.writer ?? huggingFaceWriter;
	const { namespace, creds } = await workflowSaveCredentials(supabase, save, deps);
	const label = `Hugging Face: ${namespace}/${WORKFLOW_SAVE_BUCKET}`;
	if (!bucketsReady.has(namespace)) {
		try {
			await writer.checkWrite(creds, { namespace, bucket: WORKFLOW_SAVE_BUCKET, prefix: "" });
		} catch (err) {
			throw new Error(
				`The Hugging Face token connected for ${who(save)} workflows could not write the bucket ${namespace}/${WORKFLOW_SAVE_BUCKET} (${err instanceof Error ? err.message : String(err)}). It needs a token that may write to buckets.`,
			);
		}
		bucketsReady.add(namespace);
	}
	const folder = save.location.replace(/[^A-Za-z0-9_-]/g, "") || "location";
	return { namespace, creds, writer, location: { namespace, bucket: WORKFLOW_SAVE_BUCKET, prefix: `${folder}/` }, label };
}

export function _resetWorkflowSaveForTests(): void {
	namespaces.clear();
	bucketsReady.clear();
}
