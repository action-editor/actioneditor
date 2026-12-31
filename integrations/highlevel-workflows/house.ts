/**
 * In which of this site's own accounts a paid run's machine is, when its owner connected several (lib/site/paid-accounts.ts):
 * chosen when the run starts (chooseHouseMachine), and once more while its step waits there (moveHouseJobs). Server only.
 *
 * A waiting step goes on to another account when
 * - its own may not do it any more: removed, switched off, its key refused, its month's rent at the cap;
 * - its own brings up no machine: a rental was refused, or none came up in time;
 * - others are before it there, or a machine that is up does not take it, and one of another account has nothing to do.
 * It stays the same run at the same price: only the stamp on its job names another machine, and the run's row the other
 * account. The accounts that failed it are written on the job, so that none of them gets it twice. A step that a machine
 * has taken is never moved.
 *
 * A cloned voice takes a graphics card. A rented machine has one; a Space has not, and has it said on Hugging Face's, with
 * its account's minutes for them. When those run out in the middle of a step, another Hugging Face account's go on with
 * it (houseCard), and the account gets no cloned voice for an hour.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { offerJobNow } from "@/lib/fleet/job-offer";
import {
	isHouseMachineId,
	machineInWorkflowTarget,
	WORKFLOW_HOUSE,
	WORKFLOW_MACHINE_ARG,
	WORKFLOW_MACHINE_PREFIX,
	WORKFLOW_RUN_ARG,
	WORKFLOW_TRIED_ARG,
	workflowMachineArgs,
	workflowMachineId,
	workflowPoolId,
} from "@/lib/fleet/workflow-stamp";
import { accountRef, chooseMachineAccount, hasFreeMachine, kindOfJob, kindOfProvider, type MachineAccountLoad } from "@/lib/site/paid-accounts";
import type { WorkflowPriceKey } from "@/lib/site/workflow-paid";
import { isClonedVoiceId } from "@/lib/tts/cloned-voice-ids";
import { houseScope, loadHouse } from "./backend-store";
import { text } from "./logic";
import { atMonthlyCap, type House, type HouseRow, houseAccounts, machinePart } from "./paid";
import { paidAccountLoad } from "./paid-store";
import { changePoolDetails, GROW_AFTER_MS, machinesNow, type PoolMachine, RENT_RETRY_MS } from "./pool";
import { failJobs, noMachineText, SPACE_QUIET_MS, spaceNow, workflowSpaceToken } from "./space";

/** A Space that is not up this long after a step began to wait for it has failed that step. It wakes in a few minutes. */
export const SPACE_LATE_MS = 10 * 60_000;
/** A rented machine takes longer. After this, a step goes to a machine that has nothing to do, if there is one. So does the next step at one that is up and does not take it… */
export const RENTED_SLOW_MS = 15 * 60_000;
/** …and after this, to any other account. */
export const RENTED_LATE_MS = 60 * 60_000;
/** For how long an account that failed a step by being late is asked after the others. */
export const LATE_LATELY_MS = 30 * 60_000;
/** For how long an account that ran out of minutes for Hugging Face's graphics cards makes no cloned voice. They come back over the day. */
export const MINUTES_OUT_MS = 60 * 60_000;

/** The machines of all of these accounts, and what the steps for them are stamped with. An agency's id could begin the same way. */
const HOUSE_LIKE = `${WORKFLOW_MACHINE_PREFIX}%-c-${WORKFLOW_HOUSE}%`;
const STAMPED_FOR = `args->${WORKFLOW_MACHINE_ARG}->>instance`;
/** A read answers this many rows at most. */
const READ_ROWS = 1000;

/** What the steps of an account are stamped with: its Space, or its pool of rented machines. */
export function houseTarget(account: Pick<HouseRow, "provider" | "keyId">): string {
	const { scope, id } = houseScope(account.keyId);
	return account.provider === "huggingface" ? workflowMachineId(scope, id) : workflowPoolId("clore", "editor", scope, id);
}

/** Whether a cloned voice can be made with this account, as far as is known: it has a graphics card of its own, or minutes for one. */
export function hasCard(account: Pick<HouseRow, "provider" | "details">, now = Date.now()): boolean {
	return account.provider !== "huggingface" || now - (Number(account.details?.minutesOutAt) || 0) >= MINUTES_OUT_MS;
}

/**
 * The Hugging Face account whose graphics-card minutes pay for a cloned voice of a paid run: the one whose Space has
 * the step, then the others that may do it, in their order. `out`: those whose minutes ran out in this step, the last
 * one just now, which is noted. Null: none has any left. Throws when the accounts cannot be read.
 */
export async function houseCard(supabase: SupabaseClient, space: string, out: readonly string[], now = Date.now()): Promise<{ token: string; account: string } | null> {
	const house = await loadHouse(supabase);
	const nameOf = (a: HouseRow) => accountRef(a.provider, a.keyId);
	const own = house.rows.find((a) => a.provider === "huggingface" && houseTarget(a) === space);
	if (!own) return null;
	const accounts = [own, ...houseAccounts("voice", house, true).filter((a) => a.provider === "huggingface" && a !== own)];
	const empty = accounts.find((a) => nameOf(a) === out.at(-1));
	if (empty) {
		await changePoolDetails(supabase, "huggingface", houseScope(empty.keyId), () => ({ minutesOutAt: String(now) })).catch((e) =>
			console.warn("[highlevel-workflows] an account without graphics-card minutes not noted:", e instanceof Error ? e.message : e),
		);
	}
	for (const account of accounts) {
		if (out.includes(nameOf(account)) || !hasCard(account, now)) continue;
		const token = await workflowSpaceToken(supabase, houseTarget(account));
		if (token) return { token, account: nameOf(account) };
	}
	return null;
}

/** An account and its machines, as a step finds them now. */
interface Place extends MachineAccountLoad {
	row: HouseRow;
	ref: string;
	target: string;
	space: boolean;
	/** Machines that are really up: `up` counts a Space that sleeps too. */
	awake: number;
	/** On their way, or expected back. */
	coming: number;
	/** The most it may have. */
	most: number;
	/** When one was last heard from; now, while it is not certain that it is gone. */
	heardAt: number;
	/** A rental was refused a moment ago, and none is on its way. */
	refused: boolean;
	/** Whose steps its machines do now, or take next: one person's run one after another, on one machine. */
	people: Set<string>;
}

async function placesOf(supabase: SupabaseClient, rows: readonly HouseRow[], now: number): Promise<Place[]> {
	const { data, error } = await supabase.from("worker_instances").select("*").like("instance_id", HOUSE_LIKE).neq("status", "terminated").limit(READ_ROWS);
	if (error) throw new Error(`machines not read: ${error.message}`);
	const machines = (data ?? []) as PoolMachine[];
	return rows.map((row) => {
		const target = houseTarget(row);
		const own = machines.filter((m) => machineInWorkflowTarget(m.instance_id, target));
		const details = row.details ?? {};
		const base = { row, ref: accountRef(row.provider, row.keyId), target, open: 0, people: new Set<string>() };
		const lateLately = now - (Number(details.lateAt) || 0) < LATE_LATELY_MS;
		if (row.provider === "huggingface") {
			const { up, heardAt, quietSince } = spaceNow(details, own[0], now);
			// While this site was away, a Space had nobody to report to.
			const silent = now - quietSince >= SPACE_QUIET_MS;
			return { ...base, space: true, up: 1, awake: up ? 1 : 0, coming: 0, most: 1, heardAt: up || !silent ? now : heardAt, refused: false, stuck: !up && lateLately };
		}
		const { up, coming, most, heardAt, refusedAt } = machinesNow(details, own, now);
		const refused = up + coming === 0 && now - refusedAt < RENT_RETRY_MS;
		return { ...base, space: false, up, awake: up, coming, most, heardAt, refused, stuck: refused || (up === 0 && lateLately) };
	});
}

/** Whether a run can begin there while its buyer waits for the answer: a Space wakes up within minutes, and a rented machine has to be up. */
const beginsSoon = (p: Place) => p.space || p.awake > 0;

/**
 * The account whose machine a new run gets, out of those that may do it, in their order. Null when there is none.
 * `waits`: its buyer waits for the answer, so no machine is rented for it, and one that is awake with nothing to do comes first.
 */
export async function chooseHouseMachine(supabase: SupabaseClient, accounts: readonly HouseRow[], now = Date.now(), waits = false): Promise<HouseRow | null> {
	if (accounts.length < 2 && !waits) return accounts[0] ?? null;
	const [load, all] = await Promise.all([paidAccountLoad(supabase), placesOf(supabase, accounts, now)]);
	const places = all.map((p) => ({ ...p, open: load.get(p.ref)?.open ?? 0 }));
	if (!waits) return chooseMachineAccount(places)?.row ?? null;
	const soon = places.filter(beginsSoon);
	return (soon.find((p) => p.awake > 0 && hasFreeMachine(p)) ?? chooseMachineAccount(soon))?.row ?? null;
}

/** Which of these parts of a run this site can begin now for a buyer who waits for the answer. It only looks: no machine is called or woken. Throws when that cannot be read. */
export async function partsBegunSoon(supabase: SupabaseClient, house: House, parts: readonly WorkflowPriceKey[], now = Date.now()): Promise<Set<WorkflowPriceKey>> {
	const out = new Set<WorkflowPriceKey>();
	for (const part of parts) {
		const accounts = houseAccounts(part, house, true);
		if (accounts.length === 0) continue;
		if (kindOfJob(part) === "ai" || (await placesOf(supabase, accounts, now)).some(beginsSoon)) out.add(part);
	}
	return out;
}

/** A step that waits for one of these accounts, or runs there. */
interface Step {
	id: string;
	userId: string;
	tool: string;
	args: Record<string, unknown>;
	waits: boolean;
	/** A follow-up job of a step that a machine is doing: it stays with that machine. */
	child: boolean;
	/** When it began to wait: made, put back after its machine was lost, or sent here from another account. */
	since: number;
	target: string;
	/** Its row in paid_runs. */
	run: string;
	/** The accounts that failed it. */
	tried: string[];
}

/** Those that run first, then the oldest. */
async function stepsOf(supabase: SupabaseClient, now: number): Promise<Step[]> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, status, created_at, args")
		.in("status", ["pending", "running"])
		.like(STAMPED_FOR, HOUSE_LIKE)
		.order("status", { ascending: false })
		.order("created_at", { ascending: true })
		.limit(READ_ROWS);
	if (error) throw new Error(`steps not read: ${error.message}`);
	const rows = (data ?? []) as Array<{ id: string; user_id: string; tool: string; status: string; created_at: string; args: Record<string, unknown> }>;
	return rows.flatMap((j) => {
		const target = String((j.args[WORKFLOW_MACHINE_ARG] as { instance?: unknown }).instance);
		if (!isHouseMachineId(target)) return [];
		const tried = j.args[WORKFLOW_TRIED_ARG];
		return {
			id: j.id,
			userId: j.user_id,
			tool: j.tool,
			args: j.args,
			waits: j.status === "pending",
			child: j.args.__parentJobId !== undefined,
			since: Math.max(Date.parse(j.created_at) || now, Number(j.args.__requeuedAt) || 0),
			target,
			run: text(j.args[WORKFLOW_RUN_ARG]),
			tried: Array.isArray(tried) ? tried.map(String) : [],
		};
	});
}

/** The runs of these steps that are still to be done, by their id. */
async function runsOf(supabase: SupabaseClient, steps: readonly Step[]): Promise<Map<string, { action: string; way: string }>> {
	const ids = [...new Set(steps.flatMap((s) => (s.run ? [s.run] : [])))];
	const out = new Map<string, { action: string; way: string }>();
	for (let i = 0; i < ids.length; i += 100) {
		const { data, error } = await supabase.from("paid_runs").select("id, action, way").eq("status", "held").in("id", ids.slice(i, i + 100));
		if (error) throw new Error(`paid runs not read: ${error.message}`);
		for (const r of (data ?? []) as Array<{ id: string; action: string; way: string }>) out.set(r.id, r);
	}
	return out;
}

/** Where a step goes on, and what its own account did wrong, if anything: `untaken`, a machine that is up let it lie. */
interface Move {
	to: Place | null;
	failed: "refused" | "late" | "untaken" | null;
}

/** Whether a machine here has nothing to do and would take this person's step now. */
const isFree = (p: Place, userId: string) => !p.stuck && !p.people.has(userId) && p.people.size < p.up;

/** Where a step goes that may stay where it is; null: it stays. `behind`: others are before it there. */
function betterPlace(step: Step, own: Place, behind: boolean, others: readonly Place[], now: number): Move | null {
	const free = others.find((p) => isFree(p, step.userId));
	if (own.awake === 0) {
		const waited = now - Math.max(step.since, own.heardAt);
		const late = waited >= (own.space ? SPACE_LATE_MS : RENTED_LATE_MS);
		if (late || own.refused) {
			const to = chooseMachineAccount(others);
			if (to && !to.stuck) return { to, failed: late ? "late" : "refused" };
		}
		if (free && !own.space && waited >= RENTED_SLOW_MS) return { to: free, failed: null };
	}
	if (!behind) {
		// The next one there: a machine that is up takes it within a minute. Not to an account that failed it, or a step that no machine takes would go round for a day.
		const other = own.awake > 0 && now - step.since >= RENTED_SLOW_MS && others.find((p) => isFree(p, step.userId) && !step.tried.includes(p.ref));
		return other ? { to: other, failed: "untaken" } : null;
	}
	if (free) return { to: free, failed: null };
	// With nothing free, a machine is started for it as late as its own pool would add one, and not when that pool will.
	const grows = !own.people.has(step.userId) && own.awake + own.coming < own.most;
	if (now - step.since < GROW_AFTER_MS || grows) return null;
	const start = others.find((p) => !p.space && !p.stuck && p.awake + p.coming + p.open === 0);
	return start ? { to: start, failed: null } : null;
}

/** Send a waiting step to another account. Null when a machine took it meanwhile, another server moved it, or it is not known: the next look finds it where it is. */
async function send(supabase: SupabaseClient, step: Step, to: Place, tried: readonly string[], now: number): Promise<Step | null> {
	const stamp = workflowMachineArgs(to.target, step.userId, now);
	if (!stamp) return null;
	const { __instanceId: _pin, instanceId: _named, ...rest } = step.args;
	const args: Record<string, unknown> = { ...rest, ...stamp, __requeuedAt: now, ...(tried.length ? { [WORKFLOW_TRIED_ARG]: tried } : {}) };
	const { data, error } = await supabase
		.from("mcp_jobs")
		.update({ args, instance_id: stamp.__instanceId ?? null, updated_at: new Date(now).toISOString() })
		.eq("id", step.id)
		.eq("status", "pending")
		.eq(STAMPED_FOR, step.target)
		.select("id");
	if (error) console.warn("[highlevel-workflows] not known whether a step went on to another account:", error.message);
	if (!data?.length) return null;
	const { error: unnoted } = await supabase.from("paid_runs").update({ machine_on: to.ref }).eq("id", step.run).eq("status", "held");
	if (unnoted) console.warn("[highlevel-workflows] the new account of paid run", step.run, "not noted:", unnoted.message);
	return { ...step, args, target: to.target };
}

/**
 * Look at the steps that wait for this site's own machines, and send those on that another account serves better (above).
 * One at an account that is switched off ends when no other may do it. `target`: only the steps of these machines.
 * `must`: only these of them, which cannot stay there, whatever is known of it. Answers the ids of those that no other
 * account may do. Throws when something could not be read: then nothing was moved.
 */
export async function moveHouseJobs(supabase: SupabaseClient, now = Date.now(), only: { target?: string; must?: readonly string[] } = {}): Promise<string[]> {
	const steps = await stepsOf(supabase, now);
	const asked = steps.filter((s) => s.waits && (only.target ?? s.target) === s.target && (only.must?.includes(s.id) ?? true));
	if (asked.length === 0) return [];
	const house = await loadHouse(supabase);
	const rows = house.rows.filter((r) => kindOfProvider(r.provider) === "machine");
	const isOff = (row: HouseRow) => house.saved?.rules?.[accountRef(row.provider, row.keyId)]?.off === true;
	// The usual case, one account: there is nowhere else to go.
	if (!rows.some((r) => isOff(r) || asked.some((s) => s.target !== houseTarget(r)))) return asked.map((s) => s.id);
	const [places, runs] = await Promise.all([placesOf(supabase, rows, now), runsOf(supabase, asked)]);

	const at = new Map(places.map((p) => [p.target, p]));
	const behind = new Set<string>();
	for (const s of steps) {
		const p = at.get(s.target);
		if (!p) continue;
		p.open++;
		const next = !s.waits || p.people.size < Math.max(1, p.awake + p.coming);
		if (p.people.has(s.userId) || !next) behind.add(s.id);
		else p.people.add(s.userId);
	}

	const moved: Step[] = [];
	/** Those that no other account may do, and which of them end here. */
	const left: string[] = [];
	const over: Step[] = [];
	const late = new Set<Place>();
	for (const step of asked) {
		const run = runs.get(step.run);
		const part = run && !step.child && machinePart(run.action);
		if (!part) {
			left.push(step.id);
			continue;
		}
		const own = at.get(step.target);
		/** Accounts that may do it, in their order. */
		const may = (toStart: boolean) => houseAccounts(part, { ...house, way: run.way }, toStart).flatMap((row) => places.find((p) => p.row === row) ?? []);
		const cloned = isClonedVoiceId(text(step.args.voiceId));
		const able = (p: Place) => !cloned || hasCard(p.row, now);
		const others = may(true).filter((p) => p !== own && able(p) && (p.awake > 0 || !step.tried.includes(p.ref)));
		const stays = !only.must && own && may(false).includes(own) && !atMonthlyCap(own.row.details, now) && able(own);
		const move: Move | null = stays ? betterPlace(step, own, behind.has(step.id), others, now) : { to: chooseMachineAccount(others), failed: only.must ? "refused" : null };
		if (!move) continue;
		if (!move.to) {
			left.push(step.id);
			if (own && isOff(own.row) && !only.must) over.push(step);
			continue;
		}
		const sent = await send(supabase, step, move.to, own && move.failed ? [...new Set([...step.tried, own.ref])] : step.tried, now);
		if (!sent) continue;
		moved.push(sent);
		move.to.open++;
		move.to.people.add(step.userId);
		if (!own) continue;
		own.open--;
		if (move.failed === "late") late.add(own);
	}
	for (const target of new Set(over.map((s) => s.target))) {
		const ids = over.filter((s) => s.target === target).map((s) => s.id);
		await failJobs(supabase, ids, noMachineText(target, ""), now, target);
	}
	for (const { row } of late) {
		await changePoolDetails(supabase, row.provider as "clore" | "huggingface", houseScope(row.keyId), () => ({ lateAt: String(now) })).catch((e) =>
			console.warn("[highlevel-workflows] a late account not noted:", e instanceof Error ? e.message : e),
		);
	}
	// The new machine is called, woken or rented now, not at the next pass.
	await Promise.all(moved.map(({ id, tool, userId, args }) => offerJobNow({ id, tool, userId, args })));
	return left;
}
