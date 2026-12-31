/**
 * The pass a machine shows to have one queued job's prompts answered through
 * the job owner's own AI key, without ever holding the key.
 *
 * Our machines are rented, so whoever runs one could read its memory: the key
 * never goes to them. The machine does the work and sends each prompt to
 * `POST /api/llm/own-key/job-complete` with this pass. The route checks the
 * pass against the job row and answers through `completeForUser`.
 *
 * - Signed with WORKER_TOKEN_SECRET (HMAC-SHA256), like the artifact upload
 *   token (lib/fleet/authorize.ts), under its own purpose.
 * - It names one job, its owner and the machine that claimed it, and ends
 *   with the job's lease time. The row decides the rest: it must still be
 *   running, held by that machine, owned by that account, and a tool a key
 *   answers. The account, the kind of work and the key all come from the row
 *   and what the account saved, never from the pass's bearer.
 *
 * Server only.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { hasWorkflowMachineArg, isHouseMachineId } from "@/lib/fleet/workflow-stamp";
import { hasWorkflowKeyArg, isHouseKeyRef, ownKeyUseForTool, type WorkflowKeyRef, workflowKeyRef } from "./job-tools";
import type { OwnKeyUse } from "./uses";

const PURPOSE = "own-key-job";
/** Long jobs (a long transcript, many ideas) run past an hour; the row still has to be running. */
export const OWN_KEY_JOB_PASS_TTL_MS = 6 * 60 * 60 * 1000;

export interface OwnKeyJobPassClaims {
	purpose: typeof PURPOSE;
	userId: string;
	jobId: string;
	/** The machine (or tab) that claimed the job. */
	instanceId: string;
	exp: number;
}

function secret(): string | null {
	return process.env.WORKER_TOKEN_SECRET || null;
}

function sign(body: string, key: string): string {
	return createHmac("sha256", key).update(body).digest("base64url");
}

export function mintOwnKeyJobPass(opts: {
	userId: string;
	jobId: string;
	instanceId: string;
	ttlMs?: number;
	now?: number;
}): string {
	const key = secret();
	if (!key) throw new Error("WORKER_TOKEN_SECRET is required to mint an own-key job pass");
	if (!opts.userId || !opts.jobId || !opts.instanceId) throw new Error("A job pass needs a user, a job and a machine");
	const claims: OwnKeyJobPassClaims = {
		purpose: PURPOSE,
		userId: opts.userId,
		jobId: opts.jobId,
		instanceId: opts.instanceId,
		exp: (opts.now ?? Date.now()) + (opts.ttlMs ?? OWN_KEY_JOB_PASS_TTL_MS),
	};
	const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return `${body}.${sign(body, key)}`;
}

export function verifyOwnKeyJobPass(pass: string | null | undefined, now = Date.now()): OwnKeyJobPassClaims | null {
	const key = secret();
	if (!pass || !key) return null;
	const [body, sig, extra] = pass.split(".");
	if (!body || !sig || extra !== undefined) return null;
	const got = Buffer.from(sig, "base64url");
	const want = Buffer.from(sign(body, key), "base64url");
	if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
	let claims: OwnKeyJobPassClaims;
	try {
		claims = JSON.parse(Buffer.from(body, "base64url").toString()) as OwnKeyJobPassClaims;
	} catch {
		return null;
	}
	if (claims?.purpose !== PURPOSE) return null;
	if (!claims.userId || !claims.jobId || !claims.instanceId) return null;
	if (typeof claims.exp !== "number" || now > claims.exp) return null;
	return claims;
}

/** The parts of an `mcp_jobs` row the check reads. */
export interface JobRowForPass {
	id: string;
	user_id: string | null;
	tool: string | null;
	status: string | null;
	instance_id: string | null;
}

/**
 * Whether a pass still answers for its job row, and with which kind of work.
 * Pure. A finished, cancelled or re-claimed job, another account's row, or a
 * tool no key answers all refuse.
 */
export function jobPassAnswers(
	claims: OwnKeyJobPassClaims,
	row: JobRowForPass | null,
): { ok: true; userId: string; use: OwnKeyUse } | { ok: false; status: 403 | 409; error: string } {
	if (!row || row.id !== claims.jobId) return { ok: false, status: 409, error: "This job was cancelled or already finished." };
	if (row.status !== "running") return { ok: false, status: 409, error: "This job was cancelled or already finished." };
	if (!row.user_id || row.user_id !== claims.userId) return { ok: false, status: 403, error: "This pass is not for this job." };
	if ((row.instance_id ?? "").trim() !== claims.instanceId) {
		return { ok: false, status: 409, error: "Another machine holds this job." };
	}
	const use = ownKeyUseForTool(row.tool);
	if (!use) return { ok: false, status: 403, error: "No AI key answers this kind of job." };
	return { ok: true, userId: row.user_id, use };
}

/**
 * What a machine is handed with a job a key answers: the pass, and which key it stands for.
 * `workflow`: the key is a HighLevel workflow's (an agency's or a location's), so when it
 * fails the job fails and nothing else answers it (W2). `house`: beside it, when the key is this
 * site's own, for a paid run: the line the step reports then names no key anyone connected.
 */
export type OwnKeyJobGrant = { pass: string; use: string; provider: string; model: string; workflow?: true; house?: true };

/**
 * Whether a machine may have a workflow key's answers. This site's own key, for a paid run, answers
 * only for a machine of its own for paid runs, whatever machine the row says holds the job. Any other
 * key is its scope's, whose machine the job's own stamp names.
 */
export function workflowKeyAnswersOn(ref: WorkflowKeyRef, instanceId: string): boolean {
	return !isHouseKeyRef(ref) || isHouseMachineId(instanceId);
}

/** The workflow job a kind of work is, for the scope key's model choice: clip ideas, or writing. */
export function workflowJobForUse(use: OwnKeyUse): "clipping" | "contentWriting" {
	return use === "clipping" ? "clipping" : "contentWriting";
}

/**
 * The pass for a job one of our machines runs, when a key answers this kind of
 * work for it: the job owner's own key, or the agency's or location's key a
 * HighLevel workflow stamped on the job (`__workflowKey`, read from the row's
 * args, never from the machine). Given to a box page with its claim
 * (app/api/mcp/jobs) or to a box's controller with the job it hands its page
 * (app/api/worker/pending). Null when no key answers, or a pass cannot be made;
 * a workflow job's page then fails the job rather than answer it another way.
 */
export async function ownKeyGrantForJob(
	db: unknown,
	opts: { userId: string; jobId: string; tool: unknown; instanceId: string; args?: unknown },
): Promise<OwnKeyJobGrant | null> {
	if (!opts.instanceId || !opts.jobId || typeof opts.tool !== "string") return null;
	try {
		const use = ownKeyUseForTool(opts.tool);
		if (!use) return null;
		const args = opts.args && typeof opts.args === "object" ? (opts.args as Record<string, unknown>) : null;
		if (hasWorkflowKeyArg(args)) {
			const ref = workflowKeyRef(args, opts.userId);
			if (!ref) return null;
			if (!workflowKeyAnswersOn(ref, opts.instanceId)) return null;
			const { workflowKeyModel } = await import("@/integrations/highlevel-workflows");
			const { provider, model } = await workflowKeyModel(db as never, ref, workflowJobForUse(use));
			const pass = mintOwnKeyJobPass({ userId: opts.userId, jobId: opts.jobId, instanceId: opts.instanceId });
			return { pass, use, provider, model, workflow: true, ...(isHouseKeyRef(ref) ? { house: true as const } : {}) };
		}
		// A workflow's job with no key is written by its machine's own model, and never on the key of the
		// person whose account the location is linked to.
		if (hasWorkflowMachineArg(args)) return null;
		const { ownKeyChoicesFor } = await import("./index");
		const choice = (await ownKeyChoicesFor(db as never, [opts.userId], use)).get(opts.userId);
		if (!choice) return null;
		const pass = mintOwnKeyJobPass({ userId: opts.userId, jobId: opts.jobId, instanceId: opts.instanceId });
		return { pass, use, provider: choice.provider, model: choice.model };
	} catch (err) {
		console.warn("[own-key] no pass for this job:", err instanceof Error ? err.message : "unknown error");
		return null;
	}
}
