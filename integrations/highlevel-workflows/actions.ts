/**
 * A HighLevel workflow step calling one of our actions. Server only.
 *
 * Every action runs as an account through the same tool calls a person or an
 * agent makes (lib/mcp/invoke-core.ts), but never at this site's cost: its
 * work runs only on backends the location or its agency connected (which of
 * the two the agency decides, policy.ts; which one a step may name, runOn and
 * aiKey), and its files are saved in the location's own HighLevel media library
 * or a Hugging Face bucket of theirs (saveTo). No plan, credit or trial is
 * spent. A run is recorded in ghl_workflow_runs whatever its outcome; it counts
 * against the location's limits unless a limit refused it.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { invokeToolForUser } from "@/lib/mcp/invoke-core";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { getStorageUsage } from "@/lib/storage/usage";
import { getServiceSupabase } from "@/lib/supabase/service";
import { isClonedVoiceId } from "@/lib/tts/cloned-voice-ids";
import { OwnKeyAccountError } from "@/lib/llm/own-keys";
import { isWorkflowPoolId, keyedScopeId, type WorkflowSave, workflowMachineArgs, workflowMachineId, workflowPoolId, workflowSaveArgs } from "@/lib/fleet/workflow-stamp";
import { type WorkflowKeyRef, workflowKeyArgs, workflowKeyNote } from "@/lib/llm/own-keys/job-tools";
import { backendSecret, completeWithWorkflowKey, forwardToSite, loadBackendRows, workflowKeyLabel } from "./backend-store";
import {
	actionNeeds,
	type BackendRow,
	choiceLabel,
	forwardingSite,
	type KindPick,
	isChosenRow,
	parseBackendChoice,
	payerRows,
	pickBackends,
	type Payer,
	type StepChoice,
	toolKinds,
} from "./backends";
import { loadPayer } from "./policy";
import { actionDef } from "./catalog";
import { resumeUrl } from "./fire";
import {
	type ActionAnswer,
	ActionInputError,
	actionOutput,
	answer,
	classifyInvoke,
	effectiveLimits,
	isPortalTest,
	type LimitRow,
	limitRefusal,
	list,
	monthStart,
	PORTAL_TEST_NOTE,
	parseActionCall,
	planToolSteps,
	sourceRef,
	text,
	type ToolStep,
	wantsTranscript,
} from "./logic";
import { accountForAction, type LocationAccounts, loadLocationAccounts, sharedLocationAllowed } from "./store";

export interface ActionHttpResult {
	status: number;
	body: ActionAnswer | { error: string };
}

/** Run statuses that count against a limit. */
const COUNTED = ["done", "paused", "failed"];

type Invoke = typeof invokeToolForUser;

/** What one step did. */
type StepOutcome =
	| { kind: "done"; result: unknown }
	| { kind: "running"; jobId: string }
	| { kind: "limit"; reason: string }
	| { kind: "failed"; reason: string };

async function run(invoke: Invoke, userId: string, step: ToolStep): Promise<StepOutcome> {
	// handoff: a browser tool answers at once with its job, so the step never waits on a tab.
	return classifyInvoke(await invoke(userId, { tool: step.tool, args: step.args }, { handoff: true }));
}

async function runsThisMonth(supabase: SupabaseClient, locationId: string, userId: string, now: Date) {
	const since = monthStart(now);
	const count = async (byUser: boolean) => {
		let q = supabase
			.from("ghl_workflow_runs")
			.select("id", { count: "exact", head: true })
			.eq("kind", "action")
			.eq("location_id", locationId)
			.in("status", COUNTED)
			.gte("created_at", since);
		if (byUser) q = q.eq("user_id", userId);
		const { count: n } = await q;
		return n ?? 0;
	};
	const [location, user] = await Promise.all([count(false), count(true)]);
	return { location, user };
}

export async function loadLimitRows(supabase: SupabaseClient, companyId: string | null, locationId: string): Promise<LimitRow[]> {
	const filters = [`location_id.eq.${locationId}`];
	if (companyId) filters.push(`company_id.eq.${companyId}`);
	const { data } = await supabase
		.from("ghl_workflow_limits")
		.select("company_id, location_id, user_id, monthly_runs")
		.or(filters.join(","));
	return (data ?? []) as LimitRow[];
}

/** The account's status, for the account_status action. */
async function accountStatus(supabase: SupabaseClient, userId: string): Promise<Record<string, unknown>> {
	const [ent, usage, plan] = await Promise.all([
		getEntitlements(userId, supabase),
		getStorageUsage(userId, supabase).catch(() => null),
		supabase
			.from("payment_subscriptions")
			.select("product_id")
			.eq("user_id", userId)
			.in("status", ["active", "past_due"])
			.order("updated_at", { ascending: false })
			.limit(1)
			.maybeSingle(),
	]);
	const count = async (status: string) => {
		const { count: n } = await supabase
			.from("pipeline_queue")
			.select("id", { count: "exact", head: true })
			.eq("user_id", userId)
			.eq("status", status);
		return n ?? 0;
	};
	const [reviewing, scheduled, failed] = await Promise.all([count("reviewing"), count("scheduled"), count("failed")]);
	return {
		plan: (plan.data as { product_id?: string } | null)?.product_id ?? (ent.trialEligible ? "FREE" : "PAID"),
		paid: !ent.trialEligible,
		storageUsedBytes: usage?.usedBytes ?? null,
		storageLimitBytes: usage?.maxBytes ?? null,
		queueReviewing: reviewing,
		queueScheduled: scheduled,
		queueFailed: failed,
	};
}

/** The library row a source id names (its own id, or the storage id it was saved under). */
async function findSource(supabase: SupabaseClient, userId: string, sourceId: string) {
	const cols = "id, source, source_id, url, media_type, name";
	const byId = /^[0-9a-f-]{36}$/i.test(sourceId)
		? await supabase.from("library_items").select(cols).eq("user_id", userId).eq("id", sourceId).maybeSingle()
		: { data: null };
	if (byId.data) return byId.data as { id: string; source: string; source_id: string | null; url: string; media_type: string; name: string };
	const { data } = await supabase.from("library_items").select(cols).eq("user_id", userId).eq("source_id", sourceId).limit(1).maybeSingle();
	return (data as { id: string; source: string; source_id: string | null; url: string; media_type: string; name: string } | null) ?? null;
}

function filenameFromUrl(url: string): string {
	try {
		const last = new URL(url).pathname.split("/").filter(Boolean).pop();
		return last ? decodeURIComponent(last) : "Workflow source";
	} catch {
		return "Workflow source";
	}
}

/**
 * Do an action for an account. Returns the step outcome and the fields to
 * answer with. Long work comes back as `running` with its job.
 */
export async function performAction(
	key: string,
	data: Record<string, unknown>,
	userId: string,
	deps: {
		supabase: SupabaseClient;
		invoke: Invoke;
		/** The agency's or location's AI key that does this action's writing (stage 2). */
		workflowKey?: WorkflowKeyRef | null;
		/** One translation through that key; translateWithKey by default. */
		translate?: (ref: WorkflowKeyRef, text: string, target: string, source: string) => Promise<string>;
		/** The scope's Hugging Face worker Space (its machine id) that does voice, renders and AI media (stage 3). */
		workflowMachine?: string | null;
		/** Per kind: the Space, or a Clore or SaladCloud pool (stage 4). Ahead of workflowMachine. */
		workflowMachines?: Partial<Record<"voice" | "render" | "media", string>>;
		/** run_saved_call: the saved call's own tool, whose kinds its stamps follow. */
		savedTool?: string | null;
		/** Where the step's files are saved (workflowSaveArgs): on every tool call, so none falls to the account's own rules. */
		saveArgs?: Record<string, unknown> | null;
	},
): Promise<{ outcome: StepOutcome; fields: Record<string, unknown> }> {
	const { supabase } = deps;
	const saveArgs = deps.saveArgs ?? {};
	const invoke: Invoke = (user, call, opts) => deps.invoke(user, { ...call, args: { ...(call.args ?? {}), ...saveArgs } }, opts);
	const wk = deps.workflowKey ?? null;
	const wm = deps.workflowMachine ?? null;
	// Signed stamps (lib/fleet/workflow-stamp.ts). Writing is answered through the scope's key (a
	// one-job pass); when it runs in an editor page, that page is on the scope's own editor machine
	// (its Space or its Clore/Salad editor pool, the one its renders use). A voice, render or media job
	// is taken by the scope's machine only. Never a tab, never one of this site's boxes: a tool that
	// needs work and has nowhere of the scope's to do it stops here.
	const off = () => new Error("HighLevel workflows are off on this site (no workflow secret).");
	const keyed = (tool: string): Record<string, unknown> => {
		const kinds = toolKinds(tool === "scheduled_call" && deps.savedTool ? deps.savedTool : tool) ?? [];
		if (kinds.length === 0) return {};
		const machineKind = (["voice", "render", "media"] as const).find((k) => kinds.includes(k));
		const target = machineKind ? (deps.workflowMachines?.[machineKind] ?? wm) : null;
		let out: Record<string, unknown> = {};
		if (machineKind) {
			if (!target) throw new Error("This step has no machine of the location's or its agency's to run on. Nothing was run.");
			const stamp = workflowMachineArgs(target, userId);
			if (!stamp) throw off();
			out = stamp;
		}
		if (kinds.includes("writing")) {
			if (!wk) throw new Error("This step has no AI key of the location's or its agency's to write with. Nothing was run.");
			const stamp = workflowKeyArgs(wk, userId);
			if (!stamp) throw off();
			out = { ...out, ...stamp };
		}
		return out;
	};
	if (key === "account_status") {
		return { outcome: { kind: "done", result: null }, fields: await accountStatus(supabase, userId) };
	}
	if (key === "add_source") {
		const url = text(data.url);
		if (!url) throw new ActionInputError("Link is required.");
		const mediaType = text(data.mediaType) || "video";
		const added = await run(invoke, userId, {
			tool: "source_add_from_url",
			args: {
				url,
				name: text(data.name) || filenameFromUrl(url),
				mediaType,
				...(text(data.folderId) ? { folderId: text(data.folderId) } : {}),
				...(text(data.pipelineId) ? { pipelineId: text(data.pipelineId) } : {}),
			},
		});
		if (added.kind !== "done") return { outcome: added, fields: {} };
		const item = (added.result as { item?: { id: string; source: string; source_id: string | null; url: string; media_type: string; name: string } })?.item;
		if (!item) return { outcome: { kind: "failed", reason: "The source was not saved." }, fields: {} };
		const fields = { sourceId: item.id, title: item.name, url: item.url, jobId: "" };
		if (!wantsTranscript(data)) return { outcome: added, fields };
		const ref = sourceRef(item);
		const transcribed = await run(invoke, userId, { tool: "source_transcribe", args: { ...ref, ...keyed("source_transcribe") } });
		return { outcome: transcribed, fields: { ...fields, jobId: transcribed.kind === "running" ? transcribed.jobId : "" } };
	}
	if (key === "generate_clip_ideas") {
		const sourceId = text(data.sourceId);
		if (!sourceId) throw new ActionInputError("Source id is required.");
		const item = await findSource(supabase, userId, sourceId);
		if (!item) return { outcome: { kind: "failed", reason: "No source with that id in this account." }, fields: {} };
		const ref = sourceRef(item);
		const count = Number(text(data.count));
		const outcome = await run(invoke, userId, {
			tool: "clip_generate_ideas",
			args: {
				provider: ref.provider,
				fileId: ref.fileId,
				sourceVideoUrl: ref.url,
				sourceVideoName: ref.name,
				...(text(data.pipelineId) ? { pipelineId: text(data.pipelineId) } : {}),
				...(Number.isFinite(count) && count >= 1 ? { maxClips: Math.floor(count) } : {}),
				...keyed("clip_generate_ideas"),
			},
		});
		return { outcome, fields: outcome.kind === "done" ? actionOutput(key, outcome.result, data) : {} };
	}
	if (key === "post_video") {
		const accountIds = list(data.accountIds);
		if (accountIds.length === 0) throw new ActionInputError("Pick at least one account.");
		let videoId = text(data.videoId);
		const caption = text(data.caption);
		if (!videoId) {
			const videoUrl = text(data.videoUrl);
			if (!videoUrl) throw new ActionInputError("Give a video id or a video link.");
			const added = await run(invoke, userId, {
				tool: "queue_add_video",
				args: {
					videoUrl,
					...(caption ? { title: caption.slice(0, 100), description: caption } : {}),
					...(text(data.pipelineId) ? { pipelineId: text(data.pipelineId) } : {}),
				},
			});
			if (added.kind !== "done") return { outcome: added, fields: {} };
			const r = added.result as { item?: { id?: string }; id?: string; queueItemId?: string };
			videoId = r?.item?.id ?? r?.queueItemId ?? r?.id ?? "";
			if (!videoId) return { outcome: { kind: "failed", reason: "The video was not added to the queue." }, fields: {} };
		}
		const scheduledFor = text(data.scheduledFor);
		// The person set the step up to post this video: their own yes (lib/mcp/approval.ts).
		const userApproved = true;
		if (scheduledFor) {
			const outcome = await run(invoke, userId, { tool: "queue_schedule", args: { id: videoId, scheduledFor, accountIds, userApproved } });
			return { outcome, fields: { videoId, status: "scheduled", scheduledFor } };
		}
		// Approve, then post: not the `publish` macro, which runs QC and writes social copy with our
		// models (never our machines, W2) and would replace copy the workflow wrote with Write a caption.
		const approved = await run(invoke, userId, { tool: "queue_approve", args: { id: videoId, accountIds, userApproved } });
		if (approved.kind !== "done") return { outcome: approved, fields: { videoId, status: "", scheduledFor: "" } };
		const outcome = await run(invoke, userId, { tool: "queue_post_now", args: { id: videoId } });
		const posted = outcome.kind === "done" ? (outcome.result as { ok?: unknown; status?: unknown } | null) : null;
		if (posted && (posted.ok === false || posted.status === "failed")) {
			return { outcome: { kind: "failed", reason: "No account took the post." }, fields: { videoId, status: "failed", scheduledFor: "" } };
		}
		return { outcome, fields: { videoId, status: "posting", scheduledFor: "" } };
	}

	if (key === "narrate" && isClonedVoiceId(text(data.voiceId))) {
		// A Space's processor cannot run the cloned-voice engine: say so now, not after a day's wait.
		const target = deps.workflowMachines?.voice ?? wm;
		if (target && !isWorkflowPoolId(target)) {
			return {
				outcome: {
					kind: "failed",
					reason: "A cloned voice needs a machine with a graphics card, and a Hugging Face Space has none. Choose a built-in voice, or connect Clore or SaladCloud for voice. Nothing was run.",
				},
				fields: {},
			};
		}
	}
	const steps = planToolSteps(key, data).map((step) => ({ ...step, args: { ...step.args, ...keyed(step.tool) } }));
	if (key === "translate" && wk) {
		// Translation through the scope's key, here: the translate tool's own models run in a tab or on a box.
		const translate = deps.translate ?? ((ref, t, target, source) => translateWithKey(supabase, ref, t, target, source));
		const results: Array<{ language: string; text: string }> = [];
		for (const step of steps) {
			const target = String(step.args.target);
			try {
				results.push({ language: target, text: await translate(wk, String(step.args.text), target, text(step.args.source)) });
			} catch (e) {
				const code = e instanceof OwnKeyAccountError ? e.code : "unavailable";
				const reason = workflowKeyNote(code, workflowKeyLabel(wk));
				return { outcome: code === "rate_limited" ? { kind: "limit", reason } : { kind: "failed", reason }, fields: { results } };
			}
		}
		return { outcome: { kind: "done", result: null }, fields: { results, text: results[0]?.text ?? "" } };
	}
	if (key === "translate") {
		const results: Array<{ language: string; text: string }> = [];
		for (const step of steps) {
			const outcome = await run(invoke, userId, step);
			if (outcome.kind !== "done") return { outcome, fields: { results } };
			const r = (outcome.result ?? {}) as Record<string, unknown>;
			results.push({ language: String(step.args.target), text: text(r.text) || text(r.translation) || text(r.translated) });
		}
		return { outcome: { kind: "done", result: null }, fields: { results, text: results[0]?.text ?? "" } };
	}
	let last: StepOutcome = { kind: "done", result: null };
	for (const step of steps) {
		last = await run(invoke, userId, step);
		if (last.kind !== "done") break;
	}
	return { outcome: last, fields: last.kind === "done" ? actionOutput(key, last.result, data) : {} };
}

async function record(supabase: SupabaseClient, row: Record<string, unknown>): Promise<void> {
	const { error } = await supabase.from("ghl_workflow_runs").insert(row);
	if (error) console.warn("[highlevel-workflows] run record failed:", error.message);
}

const LANGUAGE_NAMES: Record<string, string> = {
	en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese", hi: "Hindi",
	ja: "Japanese", zh: "Chinese", ko: "Korean", ar: "Arabic", ru: "Russian", nl: "Dutch", tr: "Turkish", pl: "Polish",
};

/** One translation through a scope's own AI key: the translation only, nothing around it. */
export async function translateWithKey(
	supabase: SupabaseClient,
	ref: WorkflowKeyRef,
	input: string,
	target: string,
	source: string,
): Promise<string> {
	const name = (code: string) => LANGUAGE_NAMES[code.toLowerCase()] ?? code;
	const answer = await completeWithWorkflowKey(supabase, ref, {
		systemPrompt:
			"You translate text for video scripts and social posts. Reply with the translation only: no notes, no quotes, no label. Keep line breaks, names, hashtags, links and emoji as they are.",
		prompt: `Translate ${source ? `from ${name(source)} ` : ""}into ${name(target)}:\n\n${input}`,
		maxTokens: Math.min(8192, 512 + input.length),
		temperature: 0.2,
	}, undefined, { job: "translation" });
	return answer.text.trim();
}

/** The tool a saved call runs, for run_saved_call's backend check; null when there is no such call. */
async function savedCallTool(supabase: SupabaseClient, userId: string, scheduledId: string): Promise<string | null> {
	if (!scheduledId) return null;
	const { data } = await supabase.from("scheduled_tool_calls").select("tool").eq("id", scheduledId).eq("user_id", userId).maybeSingle();
	return (data as { tool?: string } | null)?.tool ?? null;
}

async function forwardToScopeSite(
	supabase: SupabaseClient,
	key: string,
	body: unknown,
	companyId: string | null,
	locationId: string,
	scope: "company" | "location",
): Promise<ActionHttpResult> {
	const site = await backendSecret(supabase, companyId, locationId, "site", scope).catch(() => null);
	if (!site) return { status: 200, body: answer("failed", {}, "Your Action Editor site could not be read; connect it again.") };
	const out = await forwardToSite(site, key, body);
	return { status: out.status, body: out.body as ActionAnswer };
}

/**
 * Where a step's files are saved, from its Where to save field: the media library of the location
 * the workflow belongs to (the default, and what a workflow saved before the field existed gets),
 * or a bucket in the Hugging Face account the location or its agency connected for workflows.
 * `rows` are the ones the location may use (after payerRows).
 */
export function saveTarget(
	value: unknown,
	rows: readonly BackendRow[],
	companyId: string | null,
	locationId: string,
): { save: WorkflowSave } | { refusal: string } {
	const raw = text(typeof value === "object" && value ? (value as { value?: unknown }).value : value).toLowerCase();
	if (!raw || raw === "auto" || raw === "highlevel") return { save: { target: "highlevel", scope: "location", id: locationId, location: locationId } };
	const parsed = parseBackendChoice(raw);
	if (!parsed || parsed === "invalid" || parsed.provider !== "huggingface") {
		return { refusal: "This step's Where to save choice was not understood. Open the step and choose again. Nothing was run." };
	}
	const row = rows.find((r) => isChosenRow(r, parsed));
	const id = parsed.scope === "company" ? companyId : locationId;
	if (!row || !id) {
		return { refusal: `${choiceLabel(parsed, "bucket")}, chosen in this step, is not there: Hugging Face is not connected for this location's workflows. Connect it under Workflows in Action Editor's HighLevel settings, or choose another place in the step. Nothing was run.` };
	}
	if (row.status === "needs_reconnect") {
		return { refusal: `${choiceLabel({ ...parsed, keyName: row.keyName }, "bucket")}, chosen in this step, cannot be written: Hugging Face needs connecting again in Action Editor's HighLevel settings. Nothing was run.` };
	}
	return { save: { target: "huggingface", scope: parsed.scope, id: keyedScopeId(id, parsed.keyId), location: locationId } };
}

/** One action call from HighLevel, already authenticated by its secret header. */
export async function handleActionCall(
	key: string,
	body: unknown,
	deps: {
		supabase?: SupabaseClient;
		invoke?: Invoke;
		now?: Date;
		locations?: (ids: string[]) => Promise<Map<string, LocationAccounts>>;
		/** The scope's connected backends (backend-store.ts loadBackendRows by default). */
		backends?: (companyId: string | null, locationId: string) => Promise<BackendRow[]>;
		/** Who pays at this location (policy.ts loadPayer by default). */
		payer?: (companyId: string | null, locationId: string) => Promise<Payer>;
		/** Send the call to the scope's own Action Editor site (W6). */
		forward?: (companyId: string | null, locationId: string) => Promise<ActionHttpResult>;
		/** This call was forwarded here by another site: never forward it again. */
		forwarded?: boolean;
		/** The provider:kind pairs that can run (backends.ts RUNNABLE); for tests. */
		runnable?: ReadonlySet<string>;
		/** One translation through a scope's key; for tests. */
		translate?: (ref: WorkflowKeyRef, text: string, target: string, source: string) => Promise<string>;
	} = {},
): Promise<ActionHttpResult> {
	const def = actionDef(key);
	if (!def) return { status: 404, body: { error: `No action ${key}.` } };
	if (isPortalTest(body)) {
		return { status: 200, body: { ok: true, branchId: "done", ...def.sample, reason: PORTAL_TEST_NOTE, test: true } as ActionAnswer };
	}
	const call = parseActionCall(body);
	if (!call) return { status: 400, body: { error: "The call names no location (extras.locationId)." } };
	const supabase = deps.supabase ?? getServiceSupabase();
	const invoke = deps.invoke ?? invokeToolForUser;
	const now = deps.now ?? new Date();

	const locations = await (deps.locations ?? ((ids) => loadLocationAccounts(supabase, ids)))([call.locationId]);
	const location = locations.get(call.locationId);
	if (!location) {
		return { status: 200, body: answer("failed", {}, "Action Editor is not installed on this location, or it was disconnected.") };
	}
	if (location.shared && !sharedLocationAllowed()) {
		return { status: 200, body: answer("failed", {}, "Workflow actions are not turned on for this site's shared location.") };
	}
	// Where the work runs: the scope's own backends.
	let rows: BackendRow[] = [];
	try {
		rows = await (deps.backends ?? ((c, l) => loadBackendRows(supabase, c, l)))(location.companyId, call.locationId);
	} catch (e) {
		console.warn("[highlevel-workflows] backends not read:", e instanceof Error ? e.message : e);
	}
	// Who pays: the agency lets the location run on the agency's backends, or only on its own.
	// Unread, nothing runs: a guess could put a sub-account's work on the agency's bill.
	try {
		const payer = await (deps.payer ?? (async (c, l) => (await loadPayer(supabase, c, l)).effective))(location.companyId, call.locationId);
		rows = payerRows(rows, payer);
	} catch (e) {
		console.warn("[highlevel-workflows] payer not read:", e instanceof Error ? e.message : e);
		return { status: 200, body: answer("failed", {}, "Action Editor could not read who pays for this location's workflows. Try again in a minute. Nothing was run.") };
	}
	// W6: a scope with its own Action Editor site runs every action there.
	const site = deps.forwarded ? null : forwardingSite(rows);
	if (site) {
		const out = await (deps.forward ?? ((c, l) => forwardToScopeSite(supabase, key, body, c, l, site.scope)))(location.companyId, call.locationId);
		const branch = (out.body as { branchId?: unknown }).branchId;
		await record(supabase, {
			kind: "action",
			key,
			location_id: call.locationId,
			company_id: location.companyId,
			workflow_id: call.workflowId,
			status: branch === "limit_reached" ? "limit" : branch === "failed" ? "failed" : "done",
			error: branch === "done" ? null : text((out.body as { reason?: unknown }).reason) || null,
			result: { forwarded: true },
		});
		return out;
	}

	const userId = await accountForAction(supabase, location, call.contactId);
	if (!userId) return { status: 200, body: answer("failed", {}, "No Action Editor account is linked to this location.") };

	const base = {
		kind: "action",
		key,
		location_id: call.locationId,
		company_id: location.companyId,
		user_id: userId,
		workflow_id: call.workflowId,
	};

	// W3: every plan may run actions; the work itself runs on the scope's own backends (below).

	// D4–D6: the admin's monthly limits.
	const refusal = limitRefusal(
		effectiveLimits(await loadLimitRows(supabase, location.companyId, call.locationId), {
			companyId: location.companyId,
			locationId: call.locationId,
			userId,
		}),
		await runsThisMonth(supabase, call.locationId, userId, now),
	);
	if (refusal) {
		await record(supabase, { ...base, status: "limit", error: refusal });
		return { status: 200, body: answer("limit_reached", {}, refusal) };
	}

	// W2 + O2: every kind of work the action needs has a backend of the scope's, or nothing runs.
	const savedTool = key === "run_saved_call" ? await savedCallTool(supabase, userId, text(call.data.scheduledId)) : null;
	const needs = actionNeeds(key, call.data, savedTool);
	if (needs.refused) {
		await record(supabase, { ...base, status: "failed", error: needs.refused });
		return { status: 200, body: answer("failed", {}, needs.refused) };
	}
	// What the step itself named (runOn, aiKey, saveTo). A value that names nothing is refused, not
	// read as Automatic: the person meant one backend, and another could move the cost.
	const choice: StepChoice = {};
	for (const [field, slot] of [["aiKey", "key"], ["runOn", "machine"]] as const) {
		const parsed = parseBackendChoice(call.data[field]);
		if (parsed === "invalid") {
			const reason = `This step's ${slot === "key" ? "AI key" : "Where it runs"} choice was not understood. Open the step and choose again. Nothing was run.`;
			await record(supabase, { ...base, status: "failed", error: reason });
			return { status: 200, body: answer("failed", {}, reason) };
		}
		choice[slot] = parsed;
	}
	const saved = saveTarget(call.data.saveTo, rows, location.companyId, call.locationId);
	if ("refusal" in saved) {
		await record(supabase, { ...base, status: "limit", error: saved.refusal });
		return { status: 200, body: answer("limit_reached", {}, saved.refusal) };
	}
	const picked = pickBackends(needs.kinds, rows, deps.runnable, choice);
	if ("refusal" in picked || needs.notYet) {
		// "Not in this build" first: connecting a backend would not make it run.
		const refusal = needs.notYet ?? (picked as { refusal: string }).refusal;
		await record(supabase, { ...base, status: "limit", error: refusal });
		return { status: 200, body: answer("limit_reached", {}, refusal) };
	}

	let performed: Awaited<ReturnType<typeof performAction>>;
	try {
		const writing = picked.picks.find((p) => p.kind === "writing");
		const workflowKey: WorkflowKeyRef | null =
			writing && (writing.provider === "anthropic" || writing.provider === "openai" || writing.provider === "gemini")
				? { scope: writing.scope, id: keyedScopeId(writing.scope === "company" ? (location.companyId as string) : call.locationId, writing.keyId), provider: writing.provider }
				: null;
		// Each kind's machine: the scope's Hugging Face Space, or its Clore or SaladCloud pool.
		const workflowMachines: Partial<Record<"voice" | "render" | "media", string>> = {};
		const machineFor = (p: KindPick) => {
			if (p.kind === "writing") return;
			const id = p.scope === "company" ? (location.companyId as string) : call.locationId;
			if (p.provider === "huggingface") workflowMachines[p.kind] = workflowMachineId(p.scope, keyedScopeId(id, p.keyId));
			else if (p.provider === "clore" || p.provider === "salad") workflowMachines[p.kind] = workflowPoolId(p.provider, p.kind === "media" ? "media" : "editor", p.scope, id);
		};
		for (const p of picked.picks) machineFor(p);
		const saveArgs = workflowSaveArgs(saved.save, userId);
		if (!saveArgs) throw new Error("HighLevel workflows are off on this site (no workflow secret).");
		performed = await performAction(key, call.data, userId, { supabase, invoke, workflowKey, translate: deps.translate, workflowMachines, savedTool, saveArgs });
	} catch (e) {
		const reason = e instanceof ActionInputError ? e.message : e instanceof Error ? e.message : "The action failed.";
		await record(supabase, { ...base, status: "failed", error: reason });
		return { status: 200, body: answer("failed", {}, reason) };
	}
	const { outcome, fields } = performed;
	if (outcome.kind === "limit") {
		await record(supabase, { ...base, status: "limit", error: outcome.reason });
		return { status: 200, body: answer("limit_reached", fields, outcome.reason) };
	}
	if (outcome.kind === "failed") {
		await record(supabase, { ...base, status: "failed", error: outcome.reason });
		return { status: 200, body: answer("failed", fields, outcome.reason) };
	}
	if (outcome.kind === "running") {
		// Paused until the job ends when HighLevel's resume address is set; otherwise the
		// step goes on now with the job id, and a trigger (Render finished, …) can pick it up.
		const pausing = def.long && resumeUrl() !== null;
		await record(supabase, {
			...base,
			status: pausing ? "paused" : "done",
			job_id: outcome.jobId,
			extras: call.extras,
			result: { data: call.data, fields },
		});
		return { status: 200, body: answer("done", { ...fields, jobId: outcome.jobId, status: "running" }) };
	}
	await record(supabase, { ...base, status: "done", result: { fields } });
	return { status: 200, body: answer("done", fields) };
}
