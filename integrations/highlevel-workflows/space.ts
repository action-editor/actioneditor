/**
 * An agency's or a location's own Hugging Face worker Space for workflow voice,
 * renders and transcription. Server only.
 *
 * - Connecting Hugging Face duplicates our public worker Space into their
 *   account with their token, with a link code (`aewf_…`) as its AE_API_KEY
 *   secret: the Space's start script (workers/browser-editor-space/entry.sh)
 *   sends it to /api/worker/own-cloud-link, which links the Space as the
 *   scope's workflow machine (`wf-hfspace-…`, lib/fleet/workflow-stamp.ts).
 *   Only a hash of the code is kept.
 * - The machine has no owner: it takes only jobs a workflow stamped for it
 *   (lib/fleet/machine-owner.ts), and such a job goes nowhere else.
 * - A stamped job that waits while the Space sleeps wakes it; one whose Space
 *   does not come up in SPACE_START_WAIT_MS fails (W2: never our machines).
 */

import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { onlyScope, openRowSecret, rowScope } from "./backend-store";
import { ownCloudAppBaseUrl } from "@/lib/fleet/own-cloud";
import { ownCloudMachineUp, spaceAddress } from "@/lib/fleet/own-cloud-hosts";
import { asMachine } from "@/lib/fleet/registry";
import { isWorkflowMachineId, isWorkflowPoolId, splitKeyedScopeId, WORKFLOW_MACHINE_ARG, workflowMachineId } from "@/lib/fleet/workflow-stamp";

/** Our public worker Space that a scope's copy is made from. */
export const HF_WORKER_SPACE = "actioneditor/action-editor-worker";

/**
 * Where a workflow machine downloads its models: Hugging Face itself. Our worker images are built
 * with this site's model mirror in HF_MIRROR_BASE, and what a machine downloads from that mirror is
 * billed to this site; Hugging Face's own addresses have the layout the box asks a mirror for
 * (`<base>/<repo>/resolve/<rev>/<path>`), so naming it there sends every download straight to them.
 */
export const WORKFLOW_MODEL_SOURCE = "https://huggingface.co";

/** A link code a scope's Space sends as its AE_API_KEY. */
export const WORKFLOW_LINK_PREFIX = "aewf_";

/** A workflow job waits this long for its Space to come up before it fails. */
export const SPACE_START_WAIT_MS = 20 * 60_000;

const WAKE_EVERY_MS = 60_000;
const HF_API = "https://huggingface.co/api";

export function isWorkflowLinkCode(token: string | null | undefined): boolean {
	return typeof token === "string" && token.startsWith(WORKFLOW_LINK_PREFIX) && token.length > WORKFLOW_LINK_PREFIX.length + 20;
}

function hashCode(code: string): string {
	return createHash("sha256").update(code).digest("hex");
}

/** The Space's repo name in their account: one per scope and named key, so an agency, its locations and their keys never share one. */
export function workflowSpaceRepo(account: string, scope: "company" | "location", id: string): string {
	const own = splitKeyedScopeId(id);
	const suffix = scope === "company" ? "" : `-${own.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toLowerCase()}`;
	return `${account}/action-editor-workflows${suffix}${own.keyId ? `-k${own.keyId}` : ""}`;
}

/** Hugging Face's address for a Space: `<owner>-<name>.hf.space`, lower case, dots and underscores as dashes. */
export function spaceUrlFor(repo: string): string {
	return `https://${repo.replace("/", "-").replace(/[._]/g, "-").toLowerCase()}.hf.space`;
}

function hfError(status: number, text: string): string {
	if (status === 401 || status === 403) {
		return "Hugging Face did not let this token make a Space. Use a token with write access (huggingface.co/settings/tokens).";
	}
	if (status === 402 || /pro\b|subscription|upgrade/i.test(text)) {
		return "Hugging Face runs this kind of Space (Docker) only for PRO or team accounts ($9 a month). CPU Basic hardware is free on PRO.";
	}
	return `Hugging Face answered ${status} while making your Space. Try again in a minute.`;
}

/**
 * Make (or refresh) the scope's worker Space in their Hugging Face account and
 * give it a new link code. Returns the connection's non-secret fields.
 */
export async function prepareWorkflowSpace(
	opts: { token: string; account: string; scope: "company" | "location"; id: string },
	fetchImpl: typeof fetch = fetch,
	env: Record<string, string | undefined> = process.env,
): Promise<{ details: Record<string, string> } | { error: string }> {
	const code = WORKFLOW_LINK_PREFIX + randomBytes(24).toString("base64url");
	const repo = workflowSpaceRepo(opts.account, opts.scope, opts.id);
	let appUrl: string;
	try {
		appUrl = ownCloudAppBaseUrl(env);
	} catch {
		return { error: "This site has no public address set, so a Space could not link to it." };
	}
	const headers = { authorization: `Bearer ${opts.token}`, "content-type": "application/json" };
	const secret = { key: "AE_API_KEY", value: code, description: "Links this Space to Action Editor for HighLevel workflows." };
	const modelSource = { key: "HF_MIRROR_BASE", value: WORKFLOW_MODEL_SOURCE, description: "Models download straight from Hugging Face." };
	try {
		const made = await fetchImpl(`${HF_API}/spaces/${HF_WORKER_SPACE}/duplicate`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				repository: repo,
				private: true,
				hardware: "cpu-basic",
				secrets: [secret],
				variables: [{ key: "AE_APP_URL", value: appUrl }, { key: modelSource.key, value: modelSource.value }],
			}),
			signal: AbortSignal.timeout(30_000),
		});
		if (made.status === 409) {
			// Their Space from an earlier connection: give it the new code and restart it.
			const set = await fetchImpl(`${HF_API}/spaces/${repo}/secrets`, {
				method: "POST",
				headers,
				body: JSON.stringify(secret),
				signal: AbortSignal.timeout(20_000),
			});
			if (!set.ok) return { error: hfError(set.status, await set.text().catch(() => "")) };
			// A Space made before its models came straight from Hugging Face: say so now (a failure
			// here is not a reason to refuse the connection).
			await fetchImpl(`${HF_API}/spaces/${repo}/variables`, {
				method: "POST",
				headers,
				body: JSON.stringify(modelSource),
				signal: AbortSignal.timeout(20_000),
			}).catch(() => undefined);
			await fetchImpl(`${HF_API}/spaces/${repo}/restart`, { method: "POST", headers, signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
		} else if (!made.ok) {
			return { error: hfError(made.status, await made.text().catch(() => "")) };
		}
	} catch {
		return { error: "Could not reach Hugging Face. Try again in a minute." };
	}
	return {
		details: { space: repo, spaceUrl: spaceUrlFor(repo), linkHash: hashCode(code), machine: workflowMachineId(opts.scope, opts.id) },
	};
}

interface SpaceRow {
	company_id: string | null;
	location_id: string | null;
	key_id?: string;
	provider: string;
	secret_sealed: string;
	details: Record<string, string> | null;
}

async function spaceRow(supabase: SupabaseClient, match: { linkHash?: string; machine?: string }): Promise<SpaceRow | null> {
	let q = supabase.from("ghl_workflow_backends").select("company_id, location_id, key_id, provider, secret_sealed, details").eq("provider", "huggingface");
	if (match.linkHash) q = q.eq("details->>linkHash", match.linkHash);
	if (match.machine) q = q.eq("details->>machine", match.machine);
	const { data } = await q.limit(1).maybeSingle();
	return (data as SpaceRow | null) ?? null;
}

/**
 * The Space sent its link code (POST /api/worker/own-cloud-link): make or
 * refresh its worker row, with no owner, and hand back what the box keeps.
 * Null when no connection has that code.
 */
export async function linkWorkflowSpace(
	supabase: SupabaseClient,
	code: string,
	controlUrl: unknown,
): Promise<{ instanceId: string; controlToken: string; appBaseUrl: string } | null> {
	if (!isWorkflowLinkCode(code)) return null;
	const row = await spaceRow(supabase, { linkHash: hashCode(code) });
	const instanceId = row?.details?.machine;
	if (!row || !instanceId || !isWorkflowMachineId(instanceId)) return null;
	const now = new Date().toISOString();
	const { data: existing } = await supabase
		.from("worker_instances")
		.select("control_token, enabled")
		.eq("instance_id", instanceId)
		.maybeSingle();
	// One that was turned off was another Space's (disableWorkflowMachine): this one gets a token of its own.
	let controlToken = existing?.enabled === false ? "" : ((existing?.control_token as string | undefined) ?? "");
	if (existing && controlToken) {
		const { error } = await supabase
			.from("worker_instances")
			.update({ provider: "hf_space", dedicated_user_id: null, enabled: true, updated_at: now })
			.eq("instance_id", instanceId);
		if (error) return null;
	} else {
		controlToken = randomBytes(24).toString("base64url");
		const fields = {
			instance_id: instanceId,
			provider: "hf_space",
			status: "provisioning",
			enabled: true,
			control_token: controlToken,
			max_contexts: 1,
			image_family: "browser-editor",
			dedicated_user_id: null,
			last_seen_at: "1970-01-01T00:00:00Z",
		};
		const { error } = existing
			? await supabase.from("worker_instances").update(fields).eq("instance_id", instanceId)
			: await supabase.from("worker_instances").insert(fields);
		if (error) return null;
	}
	const address = spaceAddress(controlUrl);
	if (address && address !== row.details?.spaceUrl) {
		let up = supabase
			.from("ghl_workflow_backends")
			.update({ details: { ...row.details, spaceUrl: address }, updated_at: now })
			.eq("provider", "huggingface");
		up = onlyScope(up, rowScope(row));
		await up.then(undefined, () => undefined);
	}
	return { instanceId, controlToken, appBaseUrl: ownCloudAppBaseUrl() };
}

/**
 * End a scope's workflow machine: its Hugging Face connection was removed or replaced, or the app uninstalled.
 * Its Space may go on running in an account that is this scope's no more, and whoever has that account has the
 * Space's control token: it is worth nothing from now on, and the next Space to link gets a new one. Terminated,
 * so that a page which is still open there is not kept signed in (lib/fleet/box-page-machine.ts). False when
 * that could not be written.
 */
export async function disableWorkflowMachine(supabase: SupabaseClient, scope: "company" | "location", id: string): Promise<boolean> {
	return supabase
		.from("worker_instances")
		.update({ enabled: false, status: "terminated", control_token: randomBytes(24).toString("base64url"), updated_at: new Date().toISOString() })
		.eq("instance_id", workflowMachineId(scope, id))
		.then(
			({ error }) => !error,
			() => false,
		);
}

/**
 * The app was uninstalled for this scope: pause its Space in their Hugging Face account (a paused
 * Space bills nothing, whatever hardware they chose for it) and turn its machine off here. True
 * when Hugging Face took the pause, or there was no Space to pause. Never throws.
 */
export async function pauseWorkflowSpace(
	supabase: SupabaseClient,
	scope: "company" | "location",
	id: string,
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	await disableWorkflowMachine(supabase, scope, id);
	const row = await spaceRow(supabase, { machine: workflowMachineId(scope, id) });
	const repo = row?.details?.space;
	if (!row || !repo) return true;
	const token = await rowToken(supabase, row);
	if (!token) return false;
	try {
		const res = await fetchImpl(`${HF_API}/spaces/${repo}/pause`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(20_000),
		});
		return res.ok || res.status === 404;
	} catch {
		return false;
	}
}

const lastWake = new Map<string, number>();

/** Any request wakes a sleeping Space; theirs is private, so it carries their token. At most once a minute. */
export async function wakeWorkflowSpace(
	supabase: SupabaseClient,
	instanceId: string,
	now = Date.now(),
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	if (!isWorkflowMachineId(instanceId)) return false;
	if (now - (lastWake.get(instanceId) ?? 0) < WAKE_EVERY_MS) return false;
	lastWake.set(instanceId, now);
	if (lastWake.size > 2_000) lastWake.clear();
	const row = await spaceRow(supabase, { machine: instanceId });
	const url = row?.details?.spaceUrl;
	const token = row ? await rowToken(supabase, row) : null;
	if (!url || !token) return false;
	await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
	return true;
}

/** The Space's token: the scope's own copy, or the linked person's token read now. */
async function rowToken(supabase: SupabaseClient, row: SpaceRow): Promise<string | null> {
	try {
		return await openRowSecret(supabase, row);
	} catch {
		return null;
	}
}

/**
 * The Hugging Face sign-in of the scope whose workflow machine this is: its AI images and video run on
 * our studio Space with it (app/api/compute/huggingface/studio). Null when the connection is gone.
 */
export async function workflowSpaceToken(supabase: SupabaseClient, instanceId: string): Promise<string | null> {
	if (!isWorkflowMachineId(instanceId)) return null;
	const row = await spaceRow(supabase, { machine: instanceId });
	return row ? rowToken(supabase, row) : null;
}

/**
 * Upkeep: wake Spaces whose workflow jobs wait, and fail the jobs whose Space
 * did not come up in time. Nothing is handed to our machines.
 */
export async function sweepWorkflowSpaceJobs(
	supabase: SupabaseClient,
	now = Date.now(),
	wake: (instanceId: string) => Promise<unknown> = (id) => wakeWorkflowSpace(supabase, id, now),
): Promise<{ waiting: number; failed: number }> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("id, created_at, args")
		.eq("status", "pending")
		.not(`args->>${WORKFLOW_MACHINE_ARG}`, "is", null)
		.limit(200);
	const rows = (data ?? []) as Array<{ id: string; created_at: string; args: Record<string, unknown> | null }>;
	const up = new Map<string, boolean>();
	let failed = 0;
	for (const row of rows) {
		const stamp = row.args?.[WORKFLOW_MACHINE_ARG] as { instance?: unknown } | undefined;
		const instanceId = typeof stamp?.instance === "string" ? stamp.instance : "";
		// A Clore or SaladCloud pool's jobs are pool.ts's (machines there can take an hour or two).
		if (isWorkflowPoolId(instanceId)) continue;
		if (!up.has(instanceId)) {
			const { data: m } = await supabase.from("worker_instances").select("*").eq("instance_id", instanceId).maybeSingle();
			up.set(instanceId, Boolean(m && ownCloudMachineUp(asMachine(m, {}), now)));
		}
		if (up.get(instanceId)) continue;
		if (now - Date.parse(row.created_at) >= SPACE_START_WAIT_MS) {
			const { error } = await supabase
				.from("mcp_jobs")
				.update({
					status: "error",
					error: "Your Hugging Face Space for HighLevel workflows did not start within 20 minutes. Open it on huggingface.co to see why, then run the step again.",
					updated_at: new Date(now).toISOString(),
				})
				.eq("id", row.id)
				.eq("status", "pending");
			if (!error) failed++;
			continue;
		}
		await wake(instanceId);
	}
	return { waiting: rows.length, failed };
}
