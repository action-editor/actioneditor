/**
 * A HighLevel workflow step calling one of our actions. Server only.
 *
 * Every action runs as an account through the same tool calls a person or an
 * agent makes (lib/mcp/invoke-core.ts). Its work runs on backends the location
 * or its agency connected (which of the two the agency decides, policy.ts;
 * which one a step may name, runOn and aiKey), where the open models on their
 * machine write what no AI key of theirs does, or, for a step that says so, on
 * this site's own machines and AI as a paid run (paid.ts). Its files are saved
 * in the location's own HighLevel media library or a Hugging Face bucket of
 * theirs (saveTo). No plan, credit or trial is spent. A run is recorded in
 * ghl_workflow_runs whatever its outcome; it counts against the location's
 * limits unless a limit refused it.
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { invokeToolForUser } from "@/lib/mcp/invoke-core";
import { MACHINE_TRANSLATE_CHARACTERS, TRANSLATE_LANGUAGES_ARG, TRANSLATE_TOOL } from "@/lib/fleet/machine-translate";
import { OWN_MACHINE_LANGUAGE_ARG, OWN_MACHINE_LANGUAGE_TOOLS } from "@/lib/fleet/own-machine-language";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { siteName } from "@/lib/site/name";
import { accountRef } from "@/lib/site/paid-accounts";
import { olderDatabase } from "@/lib/site/paid-runs";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { wholeRunParts } from "@/lib/site/workflow-price-table";
import { getStorageUsage } from "@/lib/storage/usage";
import { getServiceSupabase } from "@/lib/supabase/service";
import { OwnKeyAccountError } from "@/lib/llm/own-keys";
import { hasWorkflowMachineArg, keyedScopeId, WORKFLOW_HOUSE, WORKFLOW_POST_ARG, WORKFLOW_RUN_ARG, type WorkflowSave, workflowMachineArgs, workflowMachineId, workflowPoolId, workflowSaveArgs } from "@/lib/fleet/workflow-stamp";
import { type WorkflowKeyRef, workflowKeyArgs, workflowKeyNote } from "@/lib/llm/own-keys/job-tools";
import { backendSecret, completeWithWorkflowKey, forwardToSite, loadBackendRows, loadHouse, workflowKeyLabel } from "./backend-store";
import {
	actionNeeds,
	type BackendRow,
	choiceLabel,
	forwardingSite,
	type KindPick,
	isChosenRow,
	isOwnModelsChoice,
	keyWrites,
	parseBackendChoice,
	payerRows,
	pickBackends,
	type Payer,
	type StepChoice,
	toolKinds,
} from "./backends";
import { loadPayer } from "./policy";
import { type ActionBranch, actionDef } from "./catalog";
import { resumeUrl } from "./fire";
import {
	ANSWERED_WAIT_MS,
	type ActionAnswer,
	type ActionCall,
	ActionInputError,
	actionOutput,
	answer,
	branchOfRun,
	branchOfId,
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
	RUN_STATUS,
	sourceRef,
	text,
	type ToolStep,
	translationWork,
	wantsTranscript,
} from "./logic";
import { isPaidChoice, PAID_FAILURES, paidKinds, paidParts, partsRefusal, pickHouse } from "./paid";
import { dropPaidRun, insist, keepPaidJob, type PaidRun, type PaidRunDeps, startPaidRun, unpaidReason } from "./paid-run";
import { type ChargeStep, finishCharge, noteAiAccount, paidRunsAccount, readCharge, stepOfCharge } from "./paid-store";
import { chargeWorkflowRun } from "./run-fee";
import { type Sold, type SoldText, translateOnMachine } from "./sold-translation";
import { accountForAction, type LocationAccounts, loadLocationAccounts, sharedLocationAllowed } from "./store";
import { type TranslationRules, translationInput } from "./translation";

export interface ActionHttpResult {
	status: number;
	body: ActionAnswer | { error: string };
	/** The step's row in the list of runs, when HighLevel holds the contact until it is told to go on although this is the step's answer (resume.ts resumeSoon). */
	held?: string;
	/** Of a call that was sent on to a site of theirs: whether that site sends the contact on (backend-store.ts forwardToSite). */
	sendsOn?: boolean;
}

/** Run statuses that count against a limit. A call that found no account to run in has a row too, without one, and is not counted. */
const COUNTED = ["done", "paused", "failed"];

type Invoke = typeof invokeToolForUser;

/** What one step did. */
type StepOutcome =
	| { kind: "done"; result: unknown }
	| {
			kind: "running";
			jobId: string;
			/** The job is the action's own work on the machine its step named, not a download before it. */
			stamped: boolean;
	  }
	| StepStop;
/** Why it gave nothing. */
type StepStop = { kind: "limit" | "failed"; reason: string };

async function run(invoke: Invoke, userId: string, step: ToolStep): Promise<StepOutcome> {
	// handoff: a browser tool answers at once with its job, so the step never waits on a tab.
	const out = classifyInvoke(await invoke(userId, { tool: step.tool, args: step.args }, { handoff: true }));
	return out.kind === "running" ? { ...out, stamped: hasWorkflowMachineArg(step.args) } : out;
}

async function runsThisMonth(supabase: SupabaseClient, locationId: string, userId: string, now: Date) {
	const since = monthStart(now);
	const count = async (byUser: boolean) => {
		let q = supabase
			.from("ghl_workflow_runs")
			.select("id", { count: "exact", head: true })
			.eq("kind", "action")
			.eq("location_id", locationId)
			.not("user_id", "is", null)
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

/** The account's status, for the account_status action. `pipelineId`: count that pipeline's videos alone. */
async function accountStatus(supabase: SupabaseClient, userId: string, pipelineId: string): Promise<Record<string, unknown>> {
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
		const videos = supabase.from("pipeline_queue").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", status);
		const { count: n } = await (pipelineId ? videos.eq("pipeline_id", pipelineId) : videos);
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
		/** No AI key does: the open models on the machine the step is on write it, theirs or, in a paid run, this site's (paid.ts PaidParts). */
		ownModels?: boolean;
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
		/** A paid run's row: the call for our machine is answered as soon as it is queued, so upkeep alone sees how it ended (settle.ts). */
		paid?: string;
	},
): Promise<{ outcome: StepOutcome; fields: Record<string, unknown> }> {
	const { supabase } = deps;
	const saveArgs = deps.saveArgs ?? {};
	const invoke: Invoke = (user, call, opts) =>
		deps.invoke(user, { ...call, args: { ...(call.args ?? {}), ...saveArgs } }, deps.paid && hasWorkflowMachineArg(call.args) ? { ...opts, claimTimeoutMs: 0 } : opts);
	const wk = deps.workflowKey ?? null;
	const wm = deps.workflowMachine ?? null;
	// Signed stamps (lib/fleet/workflow-stamp.ts). Writing is answered through the scope's key (a
	// one-job pass), or without one by the open models of the machine it runs on; when it runs in an
	// editor page, that page is on the scope's own editor machine
	// (its Space or its Clore/Salad editor pool, the one its renders use). A voice, render or media job
	// is taken by the scope's machine only. The scope is the location or its agency, or this site itself
	// for the paid part of a step (paid.ts). Never a tab, never a machine that is not for workflows: a
	// tool that needs work and has nowhere of the scope's to do it stops here.
	const off = () => new Error("HighLevel workflows are off on this site (no workflow secret).");
	const keyed = (called: string): Record<string, unknown> => {
		const tool = called === "scheduled_call" && deps.savedTool ? deps.savedTool : called;
		const kinds = toolKinds(tool) ?? [];
		if (kinds.length === 0) return {};
		const own = deps.ownModels === true && kinds.includes("writing");
		const machineKind = own ? "render" : (["voice", "render", "media"] as const).find((k) => kinds.includes(k));
		const target = machineKind ? (deps.workflowMachines?.[machineKind] ?? wm) : null;
		let out: Record<string, unknown> = {};
		if (machineKind) {
			if (!target) throw new Error("This step has no machine of the location's or its agency's to run on. Nothing was run.");
			const stamp = workflowMachineArgs(target, userId);
			if (!stamp) throw off();
			// Where such a job waits may still change (house.ts), and that goes by what its run is.
			out = { ...stamp, ...(deps.paid ? { [WORKFLOW_RUN_ARG]: deps.paid } : {}), ...(own && OWN_MACHINE_LANGUAGE_TOOLS.includes(tool) ? { [OWN_MACHINE_LANGUAGE_ARG]: true } : {}) };
		}
		if (kinds.includes("writing") && !own) {
			if (!wk) throw new Error("This step has no AI key of the location's or its agency's to write with. Nothing was run.");
			const stamp = workflowKeyArgs(wk, userId);
			if (!stamp) throw off();
			out = { ...out, ...stamp };
		}
		return out;
	};
	if (key === "account_status") {
		return { outcome: { kind: "done", result: null }, fields: await accountStatus(supabase, userId, text(data.pipelineId)) };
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
		// Nobody decides on a video this step adds itself: that starts no workflow waiting for an approval.
		const own = videoId ? {} : { [WORKFLOW_POST_ARG]: true };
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
			const outcome = await run(invoke, userId, { tool: "queue_schedule", args: { id: videoId, scheduledFor, accountIds, userApproved, ...own } });
			return { outcome, fields: { videoId, status: "scheduled", scheduledFor } };
		}
		// Approve, then post: not the `publish` macro, which runs QC and writes social copy with our
		// models (never our machines, W2) and would replace copy the workflow wrote with Write a caption.
		const approved = await run(invoke, userId, { tool: "queue_approve", args: { id: videoId, accountIds, userApproved, ...own } });
		if (approved.kind !== "done") return { outcome: approved, fields: { videoId, status: "", scheduledFor: "" } };
		const outcome = await run(invoke, userId, { tool: "queue_post_now", args: { id: videoId } });
		const posted = outcome.kind === "done" ? (outcome.result as { ok?: unknown; status?: unknown } | null) : null;
		if (posted && (posted.ok === false || posted.status === "failed")) {
			return { outcome: { kind: "failed", reason: "No account took the post." }, fields: { videoId, status: "failed", scheduledFor: "" } };
		}
		return { outcome, fields: { videoId, status: "posting", scheduledFor: "" } };
	}

	if (key === "translate" && deps.ownModels) {
		// A paid run's text was read together with its price (paid.ts).
		const input = deps.paid ? { data, toMake: 1 } : translationInput(data, OWN_TRANSLATION);
		if ("wrong" in input) throw new ActionInputError(`${input.wrong} Nothing was run.`);
		// It is in that language already, or has no word in it: it is given back as it is.
		if (input.toMake === 0) return { outcome: { kind: "done", result: null }, fields: actionOutput(key, null, input.data) };
		// One job for all its languages: in a paid run they are one charge. The tool names one of them and carries the others beside it.
		const { text: words, source, languages } = translationWork(input.data);
		const args = { text: words, source, target: languages[0], [TRANSLATE_LANGUAGES_ARG]: languages, ...keyed(TRANSLATE_TOOL) };
		return { outcome: await run(invoke, userId, { tool: TRANSLATE_TOOL, args }), fields: {} };
	}
	const steps = planToolSteps(key, data).map((step) => ({ ...step, args: { ...step.args, ...keyed(step.tool) } }));
	/** The step's answer: every language it asks for, in its order. */
	const translated = (results: Array<{ language: string; text: string }>) => ({ outcome: { kind: "done", result: { results } } as const, fields: actionOutput(key, { results }, data) });
	if (key === "translate" && wk) {
		// Translation through the scope's key, here: the translate tool's own models run in a tab or on a box.
		const translate = deps.translate ?? ((ref, t, target, source) => translateWithKey(supabase, ref, t, target, source));
		if (deps.paid) {
			const all = await translateAll(steps, wk, translate);
			return "results" in all ? translated(all.results) : { outcome: all, fields: {} };
		}
		const results: Array<{ language: string; text: string }> = [];
		for (const step of steps) {
			const target = String(step.args.target);
			try {
				results.push({ language: target, text: await translate(wk, String(step.args.text), target, text(step.args.source)) });
			} catch (e) {
				return { outcome: notTranslated(e, wk), fields: { results } };
			}
		}
		return translated(results);
	}
	if (key === "translate") {
		const results: Array<{ language: string; text: string }> = [];
		for (const step of steps) {
			const outcome = await run(invoke, userId, step);
			if (outcome.kind !== "done") return { outcome, fields: { results } };
			const r = (outcome.result ?? {}) as Record<string, unknown>;
			results.push({ language: String(step.args.target), text: text(r.text) || text(r.translation) || text(r.translated) });
		}
		return translated(results);
	}
	let last: StepOutcome = { kind: "done", result: null };
	for (const step of steps) {
		last = await run(invoke, userId, step);
		if (last.kind !== "done") break;
	}
	return { outcome: last, fields: last.kind === "done" ? actionOutput(key, last.result, data) : {} };
}

/** What a translation takes when a machine of theirs makes it, with no AI key. */
const OWN_TRANSLATION: TranslationRules = { called: "A translation without an AI key", most: MACHINE_TRANSLATE_CHARACTERS, longer: "Shorten it, or use an AI key.", told: true };

/** A paid translation: every language at the same time, and all of them or none, since they are one charge. */
async function translateAll(
	steps: readonly ToolStep[],
	key: WorkflowKeyRef,
	translate: (ref: WorkflowKeyRef, text: string, target: string, source: string) => Promise<string>,
): Promise<{ results: Array<{ language: string; text: string }> } | StepStop> {
	const answers = await Promise.allSettled(steps.map((s) => translate(key, String(s.args.text), String(s.args.target), text(s.args.source))));
	const results: Array<{ language: string; text: string }> = [];
	for (const [i, answer] of answers.entries()) {
		if (answer.status === "fulfilled" && answer.value) {
			results.push({ language: String(steps[i].args.target), text: answer.value });
			continue;
		}
		return notTranslated(answer.status === "rejected" ? answer.reason : null, key);
	}
	return { results };
}

/**
 * A text translated by this site for a run sold in another way than HighLevel's workflows (lib/site/paid-ways.ts): into
 * every language, or into none. Its own models do it on one of its machines, or an AI account of its own when its owner
 * gave it the step; each question to that is counted on the run's row. A refusal says that nothing was charged.
 */
export async function translateOnHouse(
	supabase: SupabaseClient,
	run: SoldText,
	translate = (ref: WorkflowKeyRef, input: string, target: string, source: string) => translateWithKey(supabase, ref, input, target, source),
): Promise<Sold> {
	const { workflowPaidAiSteps: aiSteps } = siteSettings();
	const house = pickHouse("translate", wholeRunParts("translate", aiSteps), aiSteps, await loadHouse(supabase, run.way));
	if ("refusal" in house) return house;
	const [writer] = house.ai;
	if (!writer) return translateOnMachine(supabase, run, house.machines);
	const { provider, keyId } = writer;
	// Counted there from now on, so that it is not refused by a limit that others reach at this moment.
	await noteAiAccount(supabase, run.id, accountRef(provider, keyId));
	const key: WorkflowKeyRef = { scope: "company", id: keyedScopeId(WORKFLOW_HOUSE, keyId), provider: provider as WorkflowKeyRef["provider"], charge: run.id, way: run.way };
	const all = await translateAll(planToolSteps("translate", { text: run.text, languages: [...run.languages], source: run.source }), key, translate);
	return "results" in all ? all : { refusal: unpaidReason(all.reason) };
}

/** What a step answers when a translation through a key gave no whole text. */
function notTranslated(e: unknown, key: WorkflowKeyRef): StepStop {
	if (e instanceof ActionInputError) return { kind: "failed", reason: e.message };
	const code = e instanceof OwnKeyAccountError ? e.code : "unavailable";
	return { kind: code === "rate_limited" ? "limit" : "failed", reason: workflowKeyNote(code, workflowKeyLabel(key), siteName()) };
}

/** Write a run in the list of runs; throws when that fails. False when the database is an older version's, which cannot keep when its contact is to be sent on. */
async function writeRun(supabase: SupabaseClient, row: Record<string, unknown>): Promise<boolean> {
	let whole = true;
	let { error } = await supabase.from("ghl_workflow_runs").insert(row);
	if (row.resume_at && olderDatabase(error)) {
		whole = false;
		const { resume_at: _notYet, ...known } = row;
		({ error } = await supabase.from("ghl_workflow_runs").insert(known));
	}
	// With its own id, a row that is there already was written by a try whose answer was lost.
	if (error && error.code !== "23505") throw new Error(`run record failed: ${error.message}`);
	return whole;
}

/** Record a run that must not be lost: the contact that HighLevel holds goes on only by its row, whose id is the answer. None when the row cannot do that (writeRun). Throws when it was not written. */
async function recordSurely(supabase: SupabaseClient, row: Record<string, unknown>): Promise<string | undefined> {
	const id = randomUUID();
	return (await insist(() => writeRun(supabase, { id, ...row }))) ? id : undefined;
}

const notRecorded = (e: unknown) => {
	console.warn("[highlevel-workflows]", e instanceof Error ? e.message : e);
	return undefined;
};

const LANGUAGE_NAMES: Record<string, string> = {
	en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese", hi: "Hindi",
	ja: "Japanese", zh: "Chinese", ko: "Korean", ar: "Arabic", ru: "Russian", nl: "Dutch", tr: "Turkish", pl: "Polish",
};

/** One translation through a scope's own AI key: the translation only, nothing around it. Throws when only a part of it was written. */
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
		// A language can take several tokens for one character of another.
		maxTokens: Math.min(8192, 512 + 4 * input.length),
		temperature: 0.2,
	}, undefined, { job: "translation" });
	if (answer.cut) throw new ActionInputError(`The text is too long to translate into ${name(target)} at once. Shorten it.`);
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
	const { body: said, ...out } = await forwardToSite(site, key, body);
	return { ...out, body: said as ActionAnswer };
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
		return { refusal: `${choiceLabel(parsed, "bucket")}, chosen in this step, is not there: Hugging Face is not connected for this location's workflows. Connect it under Workflows in ${siteName()}'s HighLevel settings, or choose another place in the step. Nothing was run.` };
	}
	if (row.status === "needs_reconnect") {
		return { refusal: `${choiceLabel({ ...parsed, keyName: row.keyName }, "bucket")}, chosen in this step, cannot be written: Hugging Face needs connecting again in ${siteName()}'s HighLevel settings. Nothing was run.` };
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
		/** HighLevel, for a paid run; for tests. */
		paid?: PaidRunDeps;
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
		return { status: 200, body: answer("failed", {}, `${siteName()} is not installed on this location, or it was disconnected.`) };
	}
	const base: Record<string, unknown> = {
		kind: "action",
		key,
		location_id: call.locationId,
		company_id: location.companyId,
		workflow_id: call.workflowId,
	};
	/** HighLevel keeps the contact at a step that can take long until it is told to go on, whatever this call answers. */
	const holds = def.long && resumeUrl() !== null;
	/**
	 * A step that is done: its workflow run has a price of its own (run-fee.ts). Not one that is still at work, which
	 * resume.ts counts when its job has ended, and none that another site sent here: that site counts it.
	 * `result`: what its tool answered, or null when there was nothing to do.
	 */
	const countRun = async (branch: ActionBranch, fields: Record<string, unknown>, result?: unknown): Promise<void> => {
		if (branch !== "done" || fields.status === "running" || deps.forwarded) return;
		await chargeWorkflowRun(supabase, { action: key, data: call.data, extras: call.extras, location }, result);
	};
	/** The step's answer, written in the list of runs. `about`: what its row says besides, of the charge for example. */
	const end = async (branch: ActionBranch, reason = "", fields: Record<string, unknown> = {}, about: Record<string, unknown> = {}, made?: unknown): Promise<ActionHttpResult> => {
		const row = { ...base, status: RUN_STATUS[branch], error: reason || null };
		const result = { status: 200, body: answer(branch, fields, reason) };
		const counted = countRun(branch, fields, made);
		if (!holds) {
			await writeRun(supabase, { ...row, result: { fields, ...about } }).catch(notRecorded);
			await counted;
			return result;
		}
		const held = await recordSurely(supabase, {
			...row,
			extras: call.extras,
			result: { data: call.data, fields, ...about },
			resume_at: new Date(Date.now() + ANSWERED_WAIT_MS).toISOString(),
		}).catch(notRecorded);
		await counted;
		return { ...result, ...(held ? { held } : {}) };
	};
	if (location.shared && !sharedLocationAllowed()) return end("failed", "Workflow actions are not turned on for this site's shared location.");
	// Where the work runs, unless the step chose a paid run: the scope's own backends.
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
		return end("failed", `${siteName()} could not read who pays for this location's workflows. Try again in a minute. Nothing was run.`);
	}
	// W6: a scope with its own Action Editor site runs every action there.
	const site = deps.forwarded ? null : forwardingSite(rows);
	if (site) {
		const out = await (deps.forward ?? ((c, l) => forwardToScopeSite(supabase, key, body, c, l, site.scope)))(location.companyId, call.locationId);
		const { ok, branchId, reason, ...fields } = out.body as Partial<ActionAnswer>;
		const branch = branchOfId(branchId, call.data) ?? (ok === false ? "failed" : "done");
		// Their site does not send the contact on, so this one does, with what it answered.
		if (holds && !out.sendsOn) return end(branch, text(reason), fields, { forwarded: true });
		const counted = countRun(branch, fields);
		await writeRun(supabase, { ...base, status: RUN_STATUS[branch], error: branch === "done" ? null : text(reason) || null, result: { forwarded: true } }).catch(notRecorded);
		await counted;
		return out;
	}

	// Who writes a paid step is a setting of this site's.
	if (isPaidChoice(call.data.runOn) || isPaidChoice(call.data.aiKey)) await refreshSiteSettings();
	const aiSteps = siteSettings().workflowPaidAiSteps;
	let userId = await accountForAction(supabase, location, call.contactId);
	// A paid run needs its payment and nothing else: whoever turned paid runs on stands for a location that nobody has opened yet.
	if (!userId && location.companyId && paidParts(key, actionNeeds(key, call.data).kinds, call.data, aiSteps)) {
		try {
			userId = await paidRunsAccount(supabase, location.companyId, call.locationId);
		} catch (e) {
			console.warn("[highlevel-workflows] paid run not started:", e instanceof Error ? e.message : e);
			return end("failed", PAID_FAILURES.unread);
		}
	}
	if (!userId) return end("failed", `No ${siteName()} account is linked to this location.`);
	base.user_id = userId;

	// W3: every plan may run actions; the work itself runs on the scope's own backends, or is paid for (below).

	// D4–D6: the admin's monthly limits.
	const refusal = limitRefusal(
		effectiveLimits(await loadLimitRows(supabase, location.companyId, call.locationId), {
			companyId: location.companyId,
			locationId: call.locationId,
			userId,
		}),
		await runsThisMonth(supabase, call.locationId, userId, now),
	);
	if (refusal) return end("limit_reached", refusal);

	// W2 + O2: every kind of work the action needs has a backend of the scope's or is a paid run's, or nothing runs.
	const savedTool = key === "run_saved_call" ? await savedCallTool(supabase, userId, text(call.data.scheduledId)) : null;
	const needs = actionNeeds(key, call.data, savedTool);
	if (needs.refused) return end("failed", needs.refused);
	// What the step itself named (runOn, aiKey, saveTo). A value that names nothing is refused, not
	// read as Automatic: the person meant one backend, and another could move the cost.
	const choice: StepChoice = {};
	const theirKey = keyWrites(call.data.aiKey, rows, deps.runnable);
	const parts = paidParts(key, needs.kinds, call.data, aiSteps, theirKey);
	for (const [field, slot] of [["aiKey", "key"], ["runOn", "machine"]] as const) {
		// Not a connection of theirs: what of the step is paid is in `parts`, and that no key writes it in `theirKey`.
		if (isPaidChoice(call.data[field]) || (slot === "key" && isOwnModelsChoice(call.data[field]))) continue;
		const parsed = parseBackendChoice(call.data[field]);
		if (parsed === "invalid") {
			return end("failed", `This step's ${slot === "key" ? "AI key" : "Where it runs"} choice was not understood. Open the step and choose again. Nothing was run.`);
		}
		choice[slot] = parsed;
	}
	const saved = saveTarget(call.data.saveTo, rows, location.companyId, call.locationId);
	if ("refusal" in saved) return end("limit_reached", saved.refusal);
	const paid = parts ? paidKinds(needs.kinds, parts) : [];
	const theirs = needs.kinds.filter((k) => !paid.includes(k));
	// What no key of theirs writes, their own machine does. Not when the step is on this site's machine: that one writes it
	// itself, or its owner gave the step to an AI account, which the step then has to choose.
	choice.ownModels = theirs.includes("writing") && !theirKey && !parts?.machine;
	const picked = pickBackends(theirs, rows, deps.runnable, choice);
	const mixed = parts ? partsRefusal(needs.kinds, parts, call.data.aiKey) : null;
	if (mixed || "refusal" in picked) {
		// What the step mixes first: connecting a backend would not make that run.
		return end("limit_reached", mixed ?? (picked as { refusal: string }).refusal);
	}
	// Last before the work: everything a paid run needs, and its price put aside.
	let paidRun: PaidRun | null = null;
	/** What a paid run's row in the list of runs says: which charge it is. */
	const ofCharge = () => (paidRun ? { charge: paidRun.id } : {});
	/** For the second of two equal translations: what the first one answered, once it has, in the time given. */
	const asTheFirst = async (forMs: number): Promise<ActionHttpResult | null> => {
		const first = paidRun?.repeat && !parts?.machine ? await runOfCharge(supabase, call.locationId, paidRun.id, forMs) : null;
		return first && end(branchOfRun(first.status), first.error ?? "", first.result?.fields ?? {}, ofCharge());
	};
	if (parts) {
		const started = await startPaidRun(
			supabase,
			{ action: key, kinds: needs.kinds, parts, call, location, userId, forwarded: deps.forwarded === true },
			deps.paid,
		);
		if ("branch" in started) return end(started.branch, started.reason);
		if ("nothingToDo" in started) return end("done", "", actionOutput(key, null, call.data), {}, null);
		paidRun = started;
		// HighLevel made the same call twice: this one waits for the job the first one started, or, for a
		// translation, which has none, for what the first one answers.
		if (paidRun.jobId) return waitForJob(supabase, { base, call, holds }, paidRun, paidRun.jobId, await fieldsOfJob(supabase, paidRun.jobId));
		const first = await asTheFirst(deps.paid?.firstAnswerMs ?? FIRST_ANSWER_MS);
		if (first) return first;
	}
	const reasonOf = (said: string) => (paidRun ? unpaidReason(said, paidRun.repeat) : said);
	const data = paidRun?.data ?? call.data;

	let performed: Awaited<ReturnType<typeof performAction>>;
	try {
		const picks = [...picked.picks, ...(paidRun?.picks ?? [])];
		const ownerOf = (p: KindPick) => p.ownerId ?? (p.scope === "company" ? (location.companyId as string) : call.locationId);
		const writing = picks.find((p) => p.kind === "writing");
		const workflowKey: WorkflowKeyRef | null =
			writing && (writing.provider === "anthropic" || writing.provider === "openai" || writing.provider === "gemini")
				? {
						scope: writing.scope,
						id: keyedScopeId(ownerOf(writing), writing.keyId),
						provider: writing.provider,
						// This site's own key answers only for the run it is for (backend-store.ts).
						...(writing.ownerId && paidRun ? { charge: paidRun.id } : {}),
					}
				: null;
		// Each kind's machine: the scope's Hugging Face Space, or its Clore or SaladCloud pool.
		const workflowMachines: Partial<Record<"voice" | "render" | "media", string>> = {};
		const machineFor = (p: KindPick) => {
			if (p.kind === "writing") return;
			const id = ownerOf(p);
			const own = keyedScopeId(id, p.keyId);
			if (p.provider === "huggingface") workflowMachines[p.kind] = workflowMachineId(p.scope, own);
			else if (p.provider === "clore" || p.provider === "salad") workflowMachines[p.kind] = workflowPoolId(p.provider, p.kind === "media" ? "media" : "editor", p.scope, own);
		};
		for (const p of picks) machineFor(p);
		const saveArgs = workflowSaveArgs(saved.save, userId);
		if (!saveArgs) throw new Error("HighLevel workflows are off on this site (no workflow secret).");
		performed = await performAction(key, data, userId, {
			supabase,
			invoke,
			workflowKey,
			ownModels: parts?.own || choice.ownModels,
			translate: deps.translate,
			workflowMachines,
			savedTool,
			saveArgs,
			...(paidRun ? { paid: paidRun.id } : {}),
		});
	} catch (e) {
		const said = e instanceof ActionInputError ? e.message : e instanceof Error ? e.message : "The action failed.";
		const other = paidRun ? await dropPaidRun(supabase, paidRun, said) : null;
		if (paidRun && other) return waitForJob(supabase, { base, call, holds }, paidRun, other, await fieldsOfJob(supabase, other));
		return end("failed", reasonOf(said), {}, ofCharge());
	}
	const { outcome, fields } = performed;
	if (outcome.kind !== "done" && outcome.kind !== "running") {
		// The same call was made twice, and the other one's job goes on: this step waits for it too.
		const other = paidRun ? await dropPaidRun(supabase, paidRun, outcome.reason) : null;
		if (paidRun && other) return waitForJob(supabase, { base, call, holds }, paidRun, other, await fieldsOfJob(supabase, other));
		const first = await asTheFirst(0);
		return first ?? end(outcome.kind === "limit" ? "limit_reached" : "failed", reasonOf(outcome.reason), fields, ofCharge());
	}
	if (paidRun && outcome.kind === "running" && outcome.stamped) {
		const job = { id: outcome.jobId, userId };
		let reason: string = PAID_FAILURES.notStarted;
		try {
			const jobId = await keepPaidJob(supabase, paidRun.id, job);
			// The same call's other job does the work: what the step says of it already (the source it added, for example) is that job's.
			const said = jobId && jobId !== job.id ? { ...fields, ...(await fieldsOfJob(supabase, jobId)) } : fields;
			if (jobId) return await waitForJob(supabase, { base, call, holds }, paidRun, jobId, said);
		} catch (e) {
			console.warn("[highlevel-workflows] paid run not kept:", e instanceof Error ? e.message : e);
			const other = await dropPaidRun(supabase, paidRun, "The run could not be written down.", job);
			if (paidRun.repeat || other) reason = "The run was not started.";
		}
		return end("failed", reason, fields, ofCharge());
	}
	if (paidRun) {
		// Ended in the call. Only a translation is work of ours then: anything else had nothing for our machine to do.
		if (outcome.kind === "done" && parts?.ai && !parts.machine) {
			// When this cannot be written, settle.ts finds this step's record.
			const held = await insist(() => finishCharge(supabase, paidRun.id)).catch((e) => console.warn("[highlevel-workflows] paid run not charged:", e instanceof Error ? e.message : e));
			// The first of two equal calls failed meanwhile and let the run go: nothing can be charged for this text any more.
			if (held === null && (await readCharge(supabase, paidRun.id).catch(() => null))?.status === "released") {
				const first = await asTheFirst(1_000);
				return first ?? end("failed", PAID_FAILURES.twice, {}, ofCharge());
			}
		} else {
			await dropPaidRun(supabase, paidRun, "Nothing ran on this site's machines.");
		}
	}
	if (outcome.kind === "running") {
		// Paused until the job ends when HighLevel's resume address is set; otherwise the
		// step goes on now with the job id, and a trigger (Render finished, …) can pick it up.
		await recordSurely(supabase, {
			...base,
			status: holds ? "paused" : "done",
			job_id: outcome.jobId,
			extras: call.extras,
			result: { data: call.data, fields, ...(deps.forwarded ? { sentHere: true } : {}) },
		}).catch(notRecorded);
		return { status: 200, body: answer("done", { ...fields, jobId: outcome.jobId, status: "running" }) };
	}
	return end("done", "", fields, ofCharge(), outcome.result ?? null);
}

/**
 * Answer a paid step that waits for its job, once the run's row says so. Throws when that cannot be
 * written: the contact would never go on.
 */
async function waitForJob(
	supabase: SupabaseClient,
	step: { base: Record<string, unknown>; call: ActionCall; holds: boolean },
	paid: Pick<PaidRun, "id">,
	jobId: string,
	fields: Record<string, unknown>,
): Promise<ActionHttpResult> {
	const said = "jobId" in fields ? { ...fields, jobId } : fields;
	await recordSurely(supabase, {
		...step.base,
		status: step.holds ? "paused" : "done",
		job_id: jobId,
		extras: step.call.extras,
		result: { data: step.call.data, fields: said, charge: paid.id },
	});
	return { status: 200, body: answer("done", { ...said, jobId, status: "running" }) };
}

/**
 * What the first of two equal calls answered besides its job: the source it added, for example. It writes
 * that down just after its job, so one that is not there yet is looked for again, for a second at most.
 */
async function fieldsOfJob(supabase: SupabaseClient, jobId: string): Promise<Record<string, unknown>> {
	for (let tries = 1; ; tries++) {
		const { data } = await supabase.from("ghl_workflow_runs").select("result").eq("job_id", jobId).order("created_at", { ascending: true }).limit(1).maybeSingle();
		if (data || tries >= 5) return (data as { result?: { fields?: Record<string, unknown> } | null } | null)?.result?.fields ?? {};
		await new Promise((done) => setTimeout(done, 250));
	}
}

/** How long the second of two equal translations waits for the first one's row, before it writes its own. */
const FIRST_ANSWER_MS = 20_000;

/**
 * The row the first of two equal calls left in the list of runs, for a paid run without a job: what it
 * answered, or why it failed. Null when there is none after this long: its server may have stopped.
 */
async function runOfCharge(
	supabase: SupabaseClient,
	locationId: string,
	chargeId: string,
	forMs: number,
): Promise<ChargeStep | null> {
	const until = Date.now() + forMs;
	// The row is written when the first call ends, and a run counts as the same call for ten minutes.
	const since = new Date(Date.now() - 30 * 60_000).toISOString();
	for (;;) {
		const first = await stepOfCharge(supabase, locationId, chargeId, since).catch(() => null);
		if (first) return first;
		if (Date.now() >= until) return null;
		await new Promise((done) => setTimeout(done, Math.min(1_000, forMs)));
	}
}
