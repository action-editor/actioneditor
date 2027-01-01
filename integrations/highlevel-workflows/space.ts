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
 *   is not heard from in SPACE_START_WAIT_MS fails: it is never handed to another
 *   machine, ours least of all. While a job runs, its Space is called every few
 *   minutes: Hugging Face puts one to sleep that long after its last visitor, as
 *   its owner set it, and a job that works there is no visitor.
 * - This site's own Spaces, for paid runs, are kept the same way (WORKFLOW_HOUSE). Only
 *   a paid run's step goes on to another account, which is this site's own too (house.ts).
 */

import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { onlyScope, openRowSecret, rowScope } from "./backend-store";
import { machineAppBaseUrl } from "@/lib/fleet/own-cloud";
import { ownCloudMachineUp, spaceAddress } from "@/lib/fleet/own-cloud-hosts";
import { lastHeardAt } from "@/lib/fleet/quiet";
import { asMachine } from "@/lib/fleet/registry";
import {
	isHouseMachineId,
	isWorkflowMachineId,
	splitKeyedScopeId,
	WORKFLOW_HOUSE,
	WORKFLOW_MACHINE_ARG,
	WORKFLOW_SPACE_PREFIX,
	workflowMachineId,
} from "@/lib/fleet/workflow-stamp";
import { siteName } from "@/lib/site/name";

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

/** No job fails until its Space was found silent this long ago: while this site was away, it had nobody to report to. */
export const SPACE_QUIET_MS = 3 * 60_000;

const WAKE_EVERY_MS = 60_000;
/** How often a Space whose job runs is called, so that it does not fall asleep under it. Hugging Face's shortest sleep time is five minutes. */
const AWAKE_EVERY_MS = 3 * 60_000;
const HF_API = "https://huggingface.co/api";

/**
 * What a job says that fails because no machine took it. `text` tells the ones who connected the
 * machine what to do about it. On this site's own machines the job is a paid run, and its reader has
 * no connection, account or cap here to look after.
 */
export function noMachineText(machineOrPool: string, text: string): string {
	return isHouseMachineId(machineOrPool) ? `${siteName()}'s machines are not available right now. Nothing was charged.` : text;
}

export function isWorkflowLinkCode(token: string | null | undefined): boolean {
	return typeof token === "string" && token.startsWith(WORKFLOW_LINK_PREFIX) && token.length > WORKFLOW_LINK_PREFIX.length + 20;
}

function hashCode(code: string): string {
	return createHash("sha256").update(code).digest("hex");
}

/**
 * The Space's repo name in their account: one per scope and named key, so an agency, its locations and their keys never share one.
 * This site's own, for paid runs, ends in `-house`: its owner's agency may use the same Hugging Face account.
 */
export function workflowSpaceRepo(account: string, scope: "company" | "location", id: string): string {
	const own = splitKeyedScopeId(id);
	const suffix = scope === "company" && own.id !== WORKFLOW_HOUSE ? "" : `-${own.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toLowerCase()}`;
	return `${account}/action-editor-workflows${suffix}${own.keyId ? `-k${own.keyId}` : ""}`;
}

/** Whether another connection of this site has this Space. Throws when that could not be read. */
async function isAnothersSpace(supabase: SupabaseClient, repo: string, machine: string): Promise<boolean> {
	const { data, error } = await supabase.from("ghl_workflow_backends").select("details").eq("provider", "huggingface").eq("details->>space", repo).limit(20);
	if (error) throw new Error(`connections not read: ${error.message}`);
	return ((data ?? []) as Array<{ details: Record<string, string> | null }>).some((r) => r.details?.machine !== machine);
}

/**
 * The Space a scope gets in a Hugging Face account: the one it has there, else the one its name says. A Space works for
 * one scope only, and somebody with two agencies on this site may connect one account in both: the second gets its own.
 */
export async function spaceRepoFor(supabase: SupabaseClient, account: string, scope: "company" | "location", id: string, earlier: ConnectedSpace | null): Promise<string> {
	const named = workflowSpaceRepo(account, scope, id);
	const repo = earlier?.repo.startsWith(`${account}/`) ? earlier.repo : named;
	if (!(await isAnothersSpace(supabase, repo, workflowMachineId(scope, id)))) return repo;
	return `${named}-${splitKeyedScopeId(id).id.replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toLowerCase()}`;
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
 * give it a new link code. Returns the connection's non-secret fields. `env`: see missingForMachines.
 */
export async function prepareWorkflowSpace(
	opts: { token: string; account: string; scope: "company" | "location"; id: string; repo?: string },
	fetchImpl: typeof fetch = fetch,
	env?: Record<string, string | undefined>,
): Promise<{ details: Record<string, string> } | { error: string }> {
	const code = WORKFLOW_LINK_PREFIX + randomBytes(24).toString("base64url");
	const repo = opts.repo ?? workflowSpaceRepo(opts.account, opts.scope, opts.id);
	let appUrl: string;
	try {
		appUrl = machineAppBaseUrl(env);
	} catch (e) {
		return { error: `A Space could not link to this site. ${e instanceof Error ? e.message : String(e)}` };
	}
	const headers = { authorization: `Bearer ${opts.token}`, "content-type": "application/json" };
	const address = { key: "AE_APP_URL", value: appUrl };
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
				variables: [address, { key: modelSource.key, value: modelSource.value }],
			}),
			signal: AbortSignal.timeout(30_000),
		});
		if (made.status === 409) {
			// Their Space from an earlier connection: give it the new code and restart it. This site's address first:
			// a Space made from another site still names that one, and would send it the code.
			for (const [kind, value] of [["variables", address], ["secrets", secret]] as const) {
				const set = await fetchImpl(`${HF_API}/spaces/${repo}/${kind}`, {
					method: "POST",
					headers,
					body: JSON.stringify(value),
					signal: AbortSignal.timeout(20_000),
				});
				if (!set.ok) return { error: hfError(set.status, await set.text().catch(() => "")) };
			}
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
	updated_at?: string;
}

const SPACE_COLUMNS = "company_id, location_id, key_id, provider, secret_sealed, details, updated_at";

/** Null when there is no such connection. Throws when that could not be read: a Space nobody pauses goes on being billed. */
async function spaceRow(supabase: SupabaseClient, match: { linkHash?: string; machine?: string }): Promise<SpaceRow | null> {
	let q = supabase.from("ghl_workflow_backends").select(SPACE_COLUMNS).eq("provider", "huggingface");
	if (match.linkHash) q = q.eq("details->>linkHash", match.linkHash);
	if (match.machine) q = q.eq("details->>machine", match.machine);
	const { data, error } = await q.limit(1).maybeSingle();
	if (error) throw new Error(`connection not read: ${error.message}`);
	return (data as SpaceRow | null) ?? null;
}

/**
 * The Space sent its link code (POST /api/worker/own-cloud-link): make or
 * refresh its worker row, with no owner, and hand back what the box keeps.
 * A machine that was turned off gets a new control token (disableWorkflowMachine).
 * Null when no connection has that code. Throws when that could not be read or written.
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
	const { data: existing, error: unread } = await supabase
		.from("worker_instances")
		.select("control_token, enabled")
		.eq("instance_id", instanceId)
		.maybeSingle();
	if (unread) throw new Error(`machine not read: ${unread.message}`);
	let controlToken = existing?.enabled === false ? "" : ((existing?.control_token as string | undefined) ?? "");
	if (existing && controlToken) {
		const { error } = await supabase
			.from("worker_instances")
			.update({ provider: "hf_space", dedicated_user_id: null, enabled: true, updated_at: now })
			.eq("instance_id", instanceId);
		if (error) throw new Error(`machine not written: ${error.message}`);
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
		if (error) throw new Error(`machine not written: ${error.message}`);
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
	return { instanceId, controlToken, appBaseUrl: machineAppBaseUrl() };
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

/** A Space in somebody's Hugging Face account. */
export interface ConnectedSpace {
	repo: string;
	/** The key that can pause it there; null when that cannot be read any more. */
	token: string | null;
	/** Another connection of this site has the same one, and may be the one that it works for. */
	shared: boolean;
}

/** A scope's Space as it is connected now, or null when it has none. Throws when that could not be read. */
export async function connectedSpace(supabase: SupabaseClient, scope: "company" | "location", id: string): Promise<ConnectedSpace | null> {
	const machine = workflowMachineId(scope, id);
	const row = await spaceRow(supabase, { machine });
	const repo = row?.details?.space;
	if (!row || !repo) return null;
	return { repo, token: await rowToken(supabase, row), shared: await isAnothersSpace(supabase, repo, machine) };
}

/**
 * Pause a Space that a scope leaves: a paused one bills nothing, whatever hardware they chose for it, and asks this
 * site for nothing. One that another connection has as well goes on for that one. False when Hugging Face did not
 * confirm it.
 */
export async function pauseSpace(space: ConnectedSpace, fetchImpl: typeof fetch = fetch): Promise<boolean> {
	if (space.shared) return true;
	if (!space.token) return false;
	try {
		const res = await fetchImpl(`${HF_API}/spaces/${space.repo}/pause`, {
			method: "POST",
			headers: { authorization: `Bearer ${space.token}` },
			signal: AbortSignal.timeout(20_000),
		});
		return res.ok || res.status === 404;
	} catch {
		return false;
	}
}

/**
 * The app was uninstalled for this scope: turn its machine off here and pause its Space in their Hugging Face
 * account. True when both are done, or there was no Space to pause. False when that is not known. Never throws.
 */
export async function pauseWorkflowSpace(
	supabase: SupabaseClient,
	scope: "company" | "location",
	id: string,
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	const off = await disableWorkflowMachine(supabase, scope, id);
	try {
		const space = await connectedSpace(supabase, scope, id);
		return (!space || (await pauseSpace(space, fetchImpl))) && off;
	} catch {
		return false;
	}
}

const lastWake = new Map<string, number>();

/** Any request wakes a sleeping Space, and keeps one awake; theirs is private, so it carries their token. At most once a minute. */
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

/** Where the site calls a scope's workflow Space, and the sign-in that lets a call in: the Space is private. Null when either is gone. */
export async function workflowSpaceAddress(supabase: SupabaseClient, instanceId: string): Promise<{ url: string; token: string } | null> {
	const row = await spaceRow(supabase, { machine: instanceId });
	const url = spaceAddress(row?.details?.spaceUrl);
	const token = row && url ? await rowToken(supabase, row) : null;
	return url && token ? { url, token } : null;
}

const STAMPED_FOR = `args->${WORKFLOW_MACHINE_ARG}->>instance`;
/** A read answers this many rows at most. */
const READ_ROWS = 1000;

/** End waiting jobs with a reason, a hundred at a time. `at`: only those that still wait for this machine or pool. */
export async function failJobs(supabase: SupabaseClient, ids: readonly string[], message: string, now: number, at?: string): Promise<void> {
	for (let i = 0; i < ids.length; i += 100) {
		const q = supabase
			.from("mcp_jobs")
			.update({ status: "error", error: message, updated_at: new Date(now).toISOString() })
			.in("id", ids.slice(i, i + 100))
			.eq("status", "pending");
		await (at ? q.eq(STAMPED_FOR, at) : q);
	}
}

/**
 * End steps with a reason, because the machine or pool they wait for will not take them. One of this site's own is not
 * the only place for a paid run when its owner connected more: each step goes on to the next account that may do it, and
 * those that have none end (house.ts). One that another server sent on since it was read here is left alone. How many had no other place.
 */
export async function endSteps(supabase: SupabaseClient, machineOrPool: string, ids: readonly string[], why: string, now: number): Promise<number> {
	let left = ids;
	const house = isHouseMachineId(machineOrPool);
	if (ids.length > 0 && house) {
		try {
			left = await (await import("./house")).moveHouseJobs(supabase, now, { target: machineOrPool, must: ids });
		} catch (e) {
			// Where they could go was not read: they wait on, and the next pass looks again.
			console.warn(`[highlevel-workflows] steps at ${machineOrPool} not handed on:`, e instanceof Error ? e.message : e);
			return 0;
		}
	}
	await failJobs(supabase, left, noMachineText(machineOrPool, why), now, house ? machineOrPool : undefined);
	return left.length;
}

/** Whether a Space is up, when it was last heard from, and since when it is known to be silent while steps wait for it. */
export function spaceNow(details: Readonly<Record<string, string>>, machine: Record<string, unknown> | undefined, now: number): { up: boolean; heardAt: number; quietSince: number } {
	// One that was turned off reports on, but takes nothing.
	const heardAt = machine && machine.enabled !== false ? lastHeardAt(machine, now) : 0;
	const found = Number(details.quietSince) || 0;
	return { up: !!machine && ownCloudMachineUp(asMachine(machine, {}, now), now), heardAt, quietSince: found > heardAt && found <= now ? found : now };
}

interface SpaceJob {
	id: string;
	/** When it began to wait: made, or put back after its Space was lost. */
	since: number;
	/** No Space may take it after this (its stamp, workflow-stamp.ts). */
	until: number;
}

/** The jobs that wait for each Space, oldest first, and the Spaces where one runs. While one Space's line fills a whole read, the others are read without it. */
async function jobsOfSpaces(supabase: SupabaseClient, now: number): Promise<{ lines: Map<string, SpaceJob[]>; atWork: Set<string> }> {
	const lines = new Map<string, SpaceJob[]>();
	const atWork = new Set<string>();
	for (let reads = 0; reads < 20; reads++) {
		let q = supabase
			.from("mcp_jobs")
			.select("id, status, created_at, args")
			.in("status", ["pending", "running"])
			// Only what is for a Space: a Clore or SaladCloud pool's jobs are pool.ts's, and can wait for hours.
			.like(STAMPED_FOR, `${WORKFLOW_SPACE_PREFIX}%`);
		if (lines.size > 0) q = q.not(STAMPED_FOR, "in", `(${[...lines.keys()].join(",")})`);
		const { data, error } = await q.order("created_at", { ascending: true }).limit(READ_ROWS);
		if (error) throw new Error(`jobs of Spaces not read: ${error.message}`);
		const rows = (data ?? []) as Array<{ id: string; status: string; created_at: string; args: Record<string, unknown> | null }>;
		const found = new Map<string, SpaceJob[]>();
		for (const row of rows) {
			const stamp = row.args?.[WORKFLOW_MACHINE_ARG] as { instance?: unknown; exp?: unknown } | undefined;
			const instanceId = typeof stamp?.instance === "string" ? stamp.instance : "";
			if (!isWorkflowMachineId(instanceId)) continue;
			if (row.status === "running") {
				atWork.add(instanceId);
				continue;
			}
			const until = Number(stamp?.exp);
			const line = found.get(instanceId) ?? [];
			line.push({
				id: row.id,
				since: Math.max(Date.parse(row.created_at) || now, Number(row.args?.__requeuedAt) || 0),
				until: Number.isFinite(until) ? until : Number.POSITIVE_INFINITY,
			});
			found.set(instanceId, line);
		}
		for (const [instanceId, line] of found) lines.set(instanceId, line);
		if (rows.length < READ_ROWS || found.size === 0) break;
	}
	return { lines, atWork };
}

/** Rows whose `column` is one of `values`, a hundred at a time. */
async function rowsOf<T>(supabase: SupabaseClient, table: string, columns: string, column: string, values: readonly string[], only?: { provider: string }): Promise<T[]> {
	const out: T[] = [];
	for (let i = 0; i < values.length; i += 100) {
		let q = supabase.from(table).select(columns).in(column, values.slice(i, i + 100));
		if (only) q = q.eq("provider", only.provider);
		const { data, error } = await q;
		if (error) throw new Error(`${table} not read: ${error.message}`);
		out.push(...((data ?? []) as T[]));
	}
	return out;
}

/**
 * Upkeep: wake Spaces whose workflow jobs wait, keep those awake where one runs, and end the jobs whose Space is not
 * heard from in time. No job is handed to a machine other than the one it is stamped for, save a paid run's, which
 * another account of this site's own may do instead (endSteps).
 */
export async function sweepWorkflowSpaceJobs(
	supabase: SupabaseClient,
	now = Date.now(),
	wake: (instanceId: string) => Promise<unknown> = (id) => wakeWorkflowSpace(supabase, id, now),
): Promise<{ waiting: number; failed: number }> {
	const { lines, atWork } = await jobsOfSpaces(supabase, now);
	const ids = [...lines.keys()];
	const machines = new Map((await rowsOf<Record<string, unknown>>(supabase, "worker_instances", "*", "instance_id", ids)).map((m) => [String(m.instance_id), m]));
	const silent = ids.filter((id) => !spaceNow({}, machines.get(id), now).up);
	const rows = new Map(
		(await rowsOf<SpaceRow>(supabase, "ghl_workflow_backends", SPACE_COLUMNS, "details->>machine", silent, { provider: "huggingface" })).map((r) => [r.details?.machine ?? "", r]),
	);
	let failed = 0;
	const fail = async (instanceId: string, jobs: SpaceJob[], why: string) => {
		if (jobs.length === 0) return;
		failed += await endSteps(
			supabase,
			instanceId,
			jobs.map((j) => j.id),
			why,
			now,
		);
	};
	const wakes: Promise<unknown>[] = [];
	for (const [instanceId, line] of lines) {
		await fail(
			instanceId,
			line.filter((j) => j.until <= now),
			"This step waited a day for your Hugging Face Space for HighLevel workflows, the longest a step can wait, so it did not run. Run it again.",
		);
		const jobs = line.filter((j) => j.until > now);
		if (jobs.length === 0 || !silent.includes(instanceId)) continue;
		const row = rows.get(instanceId);
		if (!row) {
			await fail(
				instanceId,
				jobs.filter((j) => now - j.since >= SPACE_START_WAIT_MS),
				"Hugging Face was disconnected before its Space took this step, so it did not run. Connect Hugging Face again in the app's settings, then run it again.",
			);
			continue;
		}
		// The wait counts from when the Space was last heard from.
		const { heardAt: heard, quietSince } = spaceNow(row.details ?? {}, machines.get(instanceId), now);
		if (quietSince === now) {
			// Kept if nobody else wrote the connection in between; the next pass writes it otherwise.
			let up = supabase
				.from("ghl_workflow_backends")
				.update({ details: { ...row.details, quietSince: String(now) }, updated_at: new Date(now).toISOString() })
				.eq("provider", "huggingface");
			if (row.updated_at) up = up.eq("updated_at", row.updated_at);
			await onlyScope(up, rowScope(row)).then(undefined, () => undefined);
		}
		const over = now - quietSince >= SPACE_QUIET_MS ? jobs.filter((j) => now - Math.max(j.since, heard) >= SPACE_START_WAIT_MS) : [];
		await fail(instanceId, over, "Your Hugging Face Space for HighLevel workflows did not start within 20 minutes. Open it on huggingface.co to see why, then run the step again.");
		if (over.length < jobs.length) wakes.push(wake(instanceId).catch(() => undefined));
	}
	for (const instanceId of atWork) if (now - (lastWake.get(instanceId) ?? 0) >= AWAKE_EVERY_MS) wakes.push(wake(instanceId).catch(() => undefined));
	// Side by side: Hugging Face may take seconds to answer for each.
	await Promise.all(wakes);
	return { waiting: [...lines.values()].reduce((n, line) => n + line.length, 0), failed };
}
