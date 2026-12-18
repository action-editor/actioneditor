/**
 * The job loop a thin SaladCloud server runs: heartbeat, poll, claim, beat,
 * finish, and die cleanly. workers/vision/src/server.mjs and
 * workers/transcribe/src/server.mjs run on it.
 *
 * The contract for a box Salad can replace without notice:
 * - A heartbeat every 10 s from its own timer, so a long unit does not look
 *   like a dead box. The claim beat carries `claimed_by`.
 * - A claim names the previous holder (`adoptFrom`, from `args.__adoptFrom`)
 *   when the app offered the job as an orphan; the app lets that write
 *   through its holder gate.
 * - Every fetch has a timeout, and a non-2xx PATCH is a reply
 *   `{ ok: false, status }`, never a throw the caller mistakes for a claim.
 * - A reply with `lost: true` means another box holds the job now (it
 *   adopted the row after this box's beats stopped reaching the app): the
 *   job is cancelled here, since the app drops every later write from it.
 * - Every claim beat that fails or is refused is logged with how long ago
 *   the last good one was; the app re-offers a job after 60 s without one.
 * - On SIGTERM the loop stops polling, lets each open job save where it is
 *   (`onShutdown`), and exits 0 without writing `error`: the next box
 *   finishes the job from what was saved.
 *
 * Claim v2 (routing design §3.3 to §3.5), for a loop given `runnerKind`
 * once a pending reply's `claimV2` says it is on (claim-v2-client.mjs):
 * - Work comes from POST /api/worker/claim and is already this box's when
 *   it arrives: no claim PATCH, and the pending reply's job lists are left
 *   alone. A job that cannot run here now goes back (`release`).
 * - A lease renew takes the claim beat's place: every 60 s for a
 *   transcription and every 40 s in the vision lanes (a third of the lease),
 *   12 s after one fails. lost, done and missing stop the job without an
 *   error write, cancelled cancels it, error and paused leave it running as
 *   today. A route without the renew branch gets today's beat instead.
 * - The job's last write (done or error) carries `leaseEpoch`.
 * - Every claim waits up to 10 s for work, at the /pending cadence. The
 *   site's POST /control/wake (`wake()`) starts one sooner; claims start at
 *   least a second apart.
 * - A claim route that says no, or fails, sends the loop back to /pending
 *   for 5 min; running jobs keep their leases.
 * - SIGTERM is as above: the leases lapse, and the next box adopts the jobs
 *   with what they saved (after the lease and the lane's quiet time).
 * Without `runnerKind`, or while no pending reply turns v2 on for it, the
 * loop sends exactly what it sent before claim v2.
 */

import {
	CLAIM_LONG_POLL_MS,
	claimV2FromPending,
	createClaimV2Client,
	RENEW_RETRY_MS,
	renewStopsJob,
	withLeaseEpoch,
} from "./claim-v2-client.mjs";
import { BUSY_POLL_MS, nextPollMs } from "./drain-policy.mjs";
import { cancelJob, isJobCancelledError, runWithJobCancel } from "./job-cancel.mjs";

export const DEFAULT_POLL_MS = 15_000;
export const DEFAULT_HEARTBEAT_MS = 10_000;
/** A running job checks in this often (lib/mcp/job-staleness.ts MACHINE_CHECKIN_MS: two missed and it is stalled). */
export const DEFAULT_BEAT_MS = 10_000;
export const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
export const DEFAULT_SHUTDOWN_GRACE_MS = 25_000;
/** The app re-offers a running Salad job after this long without a beat (lib/fleet/vision-replica.ts VISION_ORPHAN_AFTER_MS). */
export const ORPHAN_AFTER_MS = 60_000;
/** Claims start at least this far apart, however many wakes arrive (routing design §3.5). */
export const WAKE_MIN_GAP_MS = 1_000;
/** After the claim route said no or failed: poll /pending this long before taking `claimV2` at its word again. */
export const V2_RETRY_MS = 5 * 60_000;
/** A claimed job this box cannot run now goes back with this hold, so the next claim does not hand it straight back. */
export const RELEASE_HOLD_MS = 30_000;

/** The holder an orphaned job names, if any. */
export function adoptFromOf(job) {
	const fromArgs = job?.args?.__adoptFrom;
	const direct = job?.adoptFrom;
	const value = typeof fromArgs === "string" && fromArgs ? fromArgs : direct;
	return typeof value === "string" && value ? value : null;
}

/** The PATCH that takes a job, naming the holder it replaces. */
export function claimBody(job, instanceId, progress) {
	const adoptFrom = adoptFromOf(job);
	return {
		jobId: job.jobId,
		status: "running",
		claimed_by: instanceId,
		...(adoptFrom ? { adoptFrom } : {}),
		...(progress ? { progress } : {}),
	};
}

/** Jobs a pending reply lists under the given keys, in order, deduplicated. */
export function pickJobs(body, keys) {
	const out = [];
	const seen = new Set();
	for (const key of keys) {
		for (const job of Array.isArray(body?.[key]) ? body[key] : []) {
			const id = job?.jobId;
			if (!id || seen.has(id)) continue;
			seen.add(id);
			out.push(job);
		}
	}
	return out;
}

/**
 * What the last holder saved, from either place it travels: `args.resume`
 * (a pending offer, and Wave 0's light resume) or `job.resume` (a v2 claim,
 * which also copies it to args for a transcription and an adopted vision
 * pass). Null when there is none.
 */
export function resumeOf(job) {
	return job?.args?.resume ?? job?.resume ?? null;
}

/**
 * The job's args with `resume` read from either place: `job.args ?? {}`
 * unless only `job.resume` carries it, then a copy with `resume` set.
 */
export function argsWithResume(job) {
	const args = job?.args ?? {};
	if (job?.resume == null) return args;
	if (args && typeof args === "object" && args.resume != null) return args;
	return { ...(args && typeof args === "object" ? args : {}), resume: job.resume };
}

/** The job with `args.resume` filled from `job.resume` when only the claim carried it; the same object otherwise. */
export function withResume(job) {
	if (job?.resume == null) return job;
	const args = argsWithResume(job);
	return args === job.args ? job : { ...job, args };
}

/**
 * Whether a failure writes `error` on the row. A dying box and a cancelled
 * job do not: the first leaves the job for the next box, the second was
 * already closed by the app.
 */
export function shouldReportError({ stopping, error }) {
	if (stopping) return false;
	if (isJobCancelledError(error)) return false;
	return true;
}

function describe(e) {
	return e?.cause?.code || e?.cause?.message || e?.message || String(e);
}

/**
 * @param {{
 *   name: string,
 *   instanceId: string,
 *   appBaseUrl: string,
 *   controlToken: string,
 *   heartbeatParams: () => Record<string, string>,
 *   pendingParams?: () => Record<string, string>,
 *   pendingKeys: string[],
 *   runnerKind?: string,
 *   accept?: (job: object) => boolean,
 *   onPending?: (body: object, ctx: { patchJob: Function, instanceId: string }) => void | Promise<void>,
 *   ready: () => Promise<{ ok: boolean, reason?: string }>,
 *   run: (job: object, ctx: { patchJob: Function, instanceId: string }) => Promise<void>,
 *   onShutdown?: (job: object) => Promise<void>,
 *   onIdle?: () => Promise<void>,
 *   concurrency?: number,
 *   pollMs?: number,
 *   busyPollMs?: number,
 *   heartbeatMs?: number,
 *   beatMs?: number,
 *   renewMs?: number,
 *   claimLongPollMs?: number,
 *   fetchTimeoutMs?: number,
 *   shutdownGraceMs?: number,
 *   fetch?: typeof fetch,
 *   now?: () => number,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout,
 *   setInterval?: typeof setInterval,
 *   clearInterval?: typeof clearInterval,
 *   exit?: (code: number) => void,
 *   log?: (...args: unknown[]) => void,
 *   warn?: (...args: unknown[]) => void,
 * }} opts
 * `runnerKind` (salad_transcribe, salad_vision) lets the loop move to claim
 * v2 when the app says so; without it the loop never does. `now` and the
 * timers drive the v2 cadence in tests, `renewMs` overrides the renew
 * interval (a third of the lease, at most 60 s).
 */
export function createSaladJobLoop(opts) {
	const name = opts.name || "salad";
	const app = String(opts.appBaseUrl || "").replace(/\/$/, "");
	const token = String(opts.controlToken || "");
	const instanceId = String(opts.instanceId || "");
	const doFetch = opts.fetch ?? fetch;
	const timers = {
		setTimeout: opts.setTimeout ?? setTimeout,
		clearTimeout: opts.clearTimeout ?? clearTimeout,
		setInterval: opts.setInterval ?? setInterval,
		clearInterval: opts.clearInterval ?? clearInterval,
	};
	const exit = opts.exit ?? ((code) => process.exit(code));
	const log = opts.log ?? ((...a) => console.log(`[${name}]`, ...a));
	const warn = opts.warn ?? ((...a) => console.warn(`[${name}]`, ...a));
	const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
	const busyPollMs = opts.busyPollMs ?? BUSY_POLL_MS;
	/** Poll soon on the next arm: a job just finished and freed a slot. */
	let pollSoon = false;
	const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
	const beatMs = opts.beatMs ?? DEFAULT_BEAT_MS;
	const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
	const shutdownGraceMs = opts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
	const concurrency = Math.max(1, Number(opts.concurrency) || 1);

	/** @type {Map<string, { job: object, startedAt: number, beat: unknown, promise: Promise<void>, lastBeatOk: number, beatFails: number, lost: boolean, lostWhy?: string, lease?: { epoch: number | null, leaseMs: number | null, lane: string | null }, renewer?: { stop: () => void, setEpoch: (epoch: number) => void, mode: string }, renewState?: string }>} */
	const active = new Map();
	let stopping = false;
	let ticking = false;
	let pollTimer = null;
	let heartbeatTimer = null;
	let readyState = { ok: false, reason: "not checked" };
	/** The last discovery call; on claim v2 that is the claim (`via: "claim"`). */
	/** @type {{ at: number, status: number, via?: string }} */
	let lastPending = { at: 0, status: 0 };

	// ─── Claim v2 state ─────────────────────────────────────────────────────
	const runnerKind = typeof opts.runnerKind === "string" && opts.runnerKind ? opts.runnerKind : null;
	const now = opts.now ?? Date.now;
	const claimLongPollMs = opts.claimLongPollMs ?? CLAIM_LONG_POLL_MS;
	const client = runnerKind
		? createClaimV2Client({
				appBaseUrl: app,
				controlToken: token,
				instanceId,
				runnerKind,
				fetch: doFetch,
				fetchTimeoutMs,
				now,
				setTimeout: timers.setTimeout,
				clearTimeout: timers.clearTimeout,
			})
		: null;
	/** Set while this loop claims through /api/worker/claim. */
	let v2 = null;
	/** Before this, a pending reply's `claimV2` is not taken up again (the claim route said no). */
	let v2RetryAt = 0;
	/** The last reason logged for staying on /pending, so each is logged once. */
	let v2Note = "";
	let lastClaimAt = Number.NEGATIVE_INFINITY;
	let claims = 0;

	function headers() {
		return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
	}

	function configured() {
		return Boolean(app && token && instanceId);
	}

	function query(extra) {
		const q = new URLSearchParams({
			instanceId,
			contexts: String(active.size),
			...opts.heartbeatParams(),
			...(extra ?? {}),
		});
		return q.toString();
	}

	async function heartbeat() {
		if (!configured()) return;
		try {
			await doFetch(`${app}/api/worker/heartbeat?${query()}`, {
				headers: headers(),
				signal: AbortSignal.timeout(fetchTimeoutMs),
			});
		} catch (e) {
			warn("heartbeat", describe(e));
		}
	}

	/**
	 * PATCH /api/worker/jobs. Resolves the app's reply, or `{ ok: false,
	 * status, error }` on a non-2xx or a transport failure; never throws.
	 * A reply that says the row was cancelled stops the job's children.
	 */
	async function patchJob(body) {
		if (!configured()) return { ok: false, status: 0, error: "not configured" };
		try {
			const res = await doFetch(
				`${app}/api/worker/jobs?instanceId=${encodeURIComponent(instanceId)}`,
				{
					method: "PATCH",
					headers: headers(),
					body: JSON.stringify({ ...body, instance_id: instanceId }),
					signal: AbortSignal.timeout(fetchTimeoutMs),
				},
			);
			const reply = await res.json().catch(() => ({}));
			if (!res.ok) {
				warn(`jobs PATCH ${res.status} for ${body?.jobId ?? "?"}`, reply?.error ?? "");
				return { ok: false, status: res.status, error: reply?.error ?? `http ${res.status}` };
			}
			if (reply?.cancelled === true && typeof body?.jobId === "string") {
				if (cancelJob(body.jobId)) log(`${body.jobId} cancelled from its row`);
			} else if (reply?.lost === true && typeof body?.jobId === "string" && active.has(body.jobId)) {
				const entry = active.get(body.jobId);
				const since = entry?.lastBeatOk ? `${Math.round((Date.now() - entry.lastBeatOk) / 1000)}s` : "never";
				warn(`${body.jobId} is held by another box now (last good beat ${since} ago): stopping this copy`);
				if (entry) entry.lost = true;
				cancelJob(body.jobId);
			}
			return reply;
		} catch (e) {
			warn(`jobs PATCH failed for ${body?.jobId ?? "?"}`, describe(e));
			return { ok: false, status: 0, error: describe(e) };
		}
	}

	async function discover() {
		if (!configured()) return [];
		let res;
		try {
			res = await doFetch(`${app}/api/worker/pending?${query(opts.pendingParams?.())}`, {
				headers: headers(),
				signal: AbortSignal.timeout(fetchTimeoutMs),
			});
		} catch (e) {
			warn("pending", describe(e));
			return [];
		}
		lastPending = { at: Date.now(), status: res.status };
		if (!res.ok) {
			warn("pending", res.status);
			return [];
		}
		const body = await res.json().catch(() => ({}));
		if (typeof opts.onPending === "function") {
			try {
				await opts.onPending(body, { patchJob, instanceId });
			} catch (e) {
				warn("onPending", describe(e));
			}
		}
		// On claim v2 the claim route serves this loop; the lists here are v1's.
		if (client && takeUpClaimV2(body)) return [];
		const accept = typeof opts.accept === "function" ? opts.accept : () => true;
		return pickJobs(body, opts.pendingKeys).filter((job) => accept(job));
	}

	/**
	 * One claim beat. A failed or refused one is logged with how long since
	 * the last good one, so a job the app re-offered (60 s without a beat)
	 * can be traced to the box's side: the network, a non-2xx, or a refusal.
	 */
	async function beat(entry) {
		const jobId = entry.job.jobId;
		const sentAt = Date.now();
		const reply = await patchJob({ jobId, status: "running", claimed_by: instanceId });
		const gap = Math.round((sentAt - entry.lastBeatOk) / 1000);
		if (reply?.ok === false || reply?.skipped === true) {
			entry.beatFails += 1;
			const why = reply?.skipped
				? `refused${reply.lost ? " (held by another box)" : reply.cancelled ? " (cancelled)" : ""}`
				: `failed (${reply?.status ? `http ${reply.status}` : "no answer"}${reply?.error ? `: ${reply.error}` : ""})`;
			const late = sentAt - entry.lastBeatOk >= ORPHAN_AFTER_MS - beatMs ? "; the app may re-offer it" : "";
			warn(`claim beat ${why} for ${jobId}: ${entry.beatFails} in a row, last good ${gap}s ago, took ${Date.now() - sentAt} ms${late}`);
			return;
		}
		if (entry.beatFails > 0) {
			log(`claim beat for ${jobId} back after ${entry.beatFails} failed (gap ${gap}s)`);
		}
		entry.beatFails = 0;
		entry.lastBeatOk = Date.now();
	}

	/** Stop keeping a job: its v1 beat timer, or its v2 renewer. */
	function releaseHold(entry) {
		entry.renewer?.stop();
		timers.clearInterval(entry.beat);
	}

	/** Run a held job; the row's `error` is written only for a real failure. */
	function runEntry(entry, ctx) {
		const { job } = entry;
		const jobId = job.jobId;
		return runWithJobCancel(jobId, () => opts.run(job, ctx))
			.then(() => {
				log(`done ${job.tool} ${jobId} in ${Math.round((Date.now() - entry.startedAt) / 1000)}s`);
			})
			.catch(async (e) => {
				if (entry.lost) {
					log(`${job.tool} ${jobId} stopped: ${entry.lostWhy ?? "another box holds it"}`);
					return;
				}
				warn(`${job.tool} ${jobId} failed:`, describe(e));
				if (shouldReportError({ stopping, error: e })) {
					await ctx.patchJob({
						jobId,
						status: "error",
						error: describe(e),
						duration_ms: Date.now() - entry.startedAt,
					});
				}
			})
			.finally(() => {
				releaseHold(entry);
				active.delete(jobId);
				wake();
			});
	}

	/** Claim, then run; the row's `error` is written only for a real failure. */
	async function take(job) {
		const jobId = job.jobId;
		const adoptFrom = adoptFromOf(job);
		const claimed = await patchJob(claimBody(job, instanceId, { progress: 5, message: "Starting", phase: "claimed" }));
		if (claimed?.ok === false || claimed?.skipped) {
			log(`${jobId} not claimed${adoptFrom ? ` (adopt from ${adoptFrom})` : ""}`);
			return;
		}
		log(`claimed ${job.tool} ${jobId}${adoptFrom ? ` adopt from ${adoptFrom}` : ""}`);
		const entry = { job, startedAt: Date.now(), beat: null, promise: null, lastBeatOk: Date.now(), beatFails: 0, lost: false };
		entry.beat = timers.setInterval(() => {
			void beat(entry);
		}, beatMs);
		active.set(jobId, entry);
		entry.promise = runEntry(entry, { patchJob, instanceId });
	}

	// ─── Claim v2 ───────────────────────────────────────────────────────────

	/**
	 * A pending reply that turns claim v2 on for this loop moves it there
	 * (true). One that leaves it off, names another runner kind, or comes
	 * within V2_RETRY_MS of the claim route saying no keeps it on /pending.
	 */
	function takeUpClaimV2(body) {
		const said = claimV2FromPending(body, runnerKind);
		if (!said) return false;
		if (!said.enabled) {
			if (said.mismatch && said.reason !== v2Note) warn(`claim v2 stays off: ${said.reason}`);
			v2Note = said.reason;
			return false;
		}
		if (now() < v2RetryAt) return false;
		v2 = { lanes: said.lanes, since: now() };
		v2Note = "";
		log(`claim v2 on as ${runnerKind}${said.lanes.length ? ` (${said.lanes.join(", ")})` : ""}: claiming through /api/worker/claim`);
		return true;
	}

	/** Back to /pending: the claim route said no or failed. Running jobs keep their leases. */
	function leaveV2(why) {
		if (!v2) return;
		v2 = null;
		v2RetryAt = now() + V2_RETRY_MS;
		warn(`claim v2 off (${why}): polling /api/worker/pending, asking again in ${Math.round(V2_RETRY_MS / 60_000)} min`);
	}

	async function claimV2Jobs(limit) {
		lastClaimAt = now();
		claims += 1;
		const reply = await client.claim({ limit, waitMs: claimLongPollMs });
		lastPending = { at: Date.now(), status: reply.status, via: "claim" };
		if (!reply.v2) {
			leaveV2(
				reply.ok
					? `the claim route says no${reply.reason ? `: ${reply.reason}` : ""}`
					: `claim ${reply.status ? `http ${reply.status}` : "failed"}${reply.error ? `: ${reply.error}` : ""}`,
			);
			return [];
		}
		if (v2 && !stopping && reply.lanes.length > 0) v2.lanes = reply.lanes;
		return reply.jobs;
	}

	/** Hand a claimed job back: `notBeforeMs` keeps every runner off it that long. */
	function giveBack(job, notBeforeMs, why) {
		log(`${job.tool} ${job.jobId} claimed but ${why}: releasing it`);
		void client.release(job, { notBeforeMs }).then((r) => {
			if (!r.released) {
				log(`${job.jobId} release ${r.state ? `answered ${r.state}` : `not taken (${r.error ?? `http ${r.status}`})`}: its lease lapses instead`);
			}
		});
	}

	/**
	 * The claim handed back a job this box is running: its own lease lapsed
	 * (renews that did not get through) and the claim adopted it again. The
	 * run goes on under the new epoch. A job taken through /pending before
	 * the move to v2 keeps its beat.
	 */
	function keepClaim(entry, job) {
		if (!entry.lease || job.epoch == null || job.epoch === entry.lease.epoch) return;
		log(`${job.jobId} claimed again under epoch ${job.epoch} (was ${entry.lease.epoch}): the run goes on`);
		entry.lease.epoch = job.epoch;
		entry.renewer?.setEpoch(job.epoch);
	}

	function onRenewState(entry, state, info) {
		const jobId = entry.job.jobId;
		const previous = entry.renewState;
		entry.renewState = state;
		if (state === "ok") {
			if (info?.failedBefore > 0) log(`lease renew for ${jobId} back after ${info.failedBefore} failed`);
			entry.beatFails = 0;
			entry.lastBeatOk = Date.now();
			return;
		}
		if (state === "cancelled") {
			if (cancelJob(jobId)) log(`${jobId} cancelled from its row`);
			return;
		}
		if (renewStopsJob(state)) {
			const since = `${Math.round((Date.now() - entry.lastBeatOk) / 1000)}s`;
			warn(
				`${jobId} ${state === "lost" ? "is held by another box now" : `is ${state} on its row`} (last good renew ${since} ago): stopping this copy`,
			);
			entry.lost = true;
			if (state !== "lost") entry.lostWhy = `the row is ${state}`;
			cancelJob(jobId);
			return;
		}
		if (state !== previous) warn(`lease renew for ${jobId}: the row is ${state}; the job runs on`);
	}

	function onRenewFail(entry, f) {
		entry.beatFails = f.fails;
		const quiet = now() - f.lastOkAt;
		const leaseMs = entry.lease?.leaseMs;
		const late = leaseMs && quiet >= leaseMs - RENEW_RETRY_MS ? "; the lease may lapse and another box adopt the job" : "";
		warn(`lease renew failed (${f.why}) for ${entry.job.jobId}: ${f.fails} in a row, last good ${Math.round(quiet / 1000)}s ago${late}`);
	}

	/** Run a job the claim route handed over: already held, so no claim PATCH; its lease is renewed instead of beaten. */
	function startClaimed(job) {
		const jobId = job.jobId;
		log(
			`claimed ${job.tool} ${jobId} (${job.lane ?? "no lane"}, epoch ${job.epoch ?? "none"})${job.adoptedFrom ? ` adopted from ${job.adoptedFrom}` : ""}`,
		);
		const entry = {
			job,
			startedAt: Date.now(),
			beat: null,
			promise: null,
			lastBeatOk: Date.now(),
			beatFails: 0,
			lost: false,
			lease: { epoch: job.epoch, leaseMs: job.leaseMs, lane: job.lane },
			renewer: null,
			renewState: "ok",
		};
		active.set(jobId, entry);
		entry.renewer = client.startRenewing(job, {
			...(opts.renewMs ? { everyMs: opts.renewMs } : {}),
			beatMs,
			beat: () => beat(entry),
			onState: (state, info) => onRenewState(entry, state, info),
			onFail: (f) => onRenewFail(entry, f),
			onUnsupported: ({ why }) => {
				log(`lease renew not on this app (${why}) for ${jobId}: beating it every ${Math.round(beatMs / 1000)}s instead`);
			},
		});
		entry.promise = runEntry(entry, {
			patchJob: (body) => patchJob(withLeaseEpoch(body, entry.lease.epoch, jobId)),
			instanceId,
		});
	}

	async function tickV2() {
		const free = concurrency - active.size;
		if (free <= 0) return;
		const jobs = await claimV2Jobs(free);
		const accept = typeof opts.accept === "function" ? opts.accept : () => true;
		for (const job of jobs) {
			const held = active.get(job.jobId);
			if (held) keepClaim(held, job);
			else if (stopping) giveBack(job, 0, "the box is stopping");
			else if (active.size >= concurrency) giveBack(job, 0, "no slot is free");
			else if (!accept(job)) giveBack(job, RELEASE_HOLD_MS, "it cannot run here now");
			else startClaimed(job);
		}
	}

	// ─── The loop ───────────────────────────────────────────────────────────

	async function tick() {
		if (ticking || stopping || !configured()) return;
		ticking = true;
		pollSoon = false;
		try {
			readyState = await opts.ready();
			if (!readyState.ok) {
				warn("not ready:", readyState.reason);
				return;
			}
			if (active.size >= concurrency) return;
			if (v2) {
				await tickV2();
			} else {
				const jobs = await discover();
				if (v2) {
					// The pending reply just moved this loop to claim v2: claim now.
					await tickV2();
				} else {
					for (const job of jobs) {
						if (stopping || active.size >= concurrency) break;
						if (!job?.jobId || active.has(job.jobId)) continue;
						await take(job);
					}
				}
			}
			if (active.size === 0 && typeof opts.onIdle === "function") await opts.onIdle();
		} catch (e) {
			warn("tick", describe(e));
		} finally {
			ticking = false;
		}
	}

	/** The next v2 claim: on the cadence, a second after the last claim at the earliest. */
	function v2Delay() {
		const gap = Math.max(0, lastClaimAt + WAKE_MIN_GAP_MS - now());
		const cadence = pollSoon
			? Math.min(pollMs, 1_000)
			: nextPollMs({ active: active.size, capacity: concurrency, baseMs: pollMs, busyMs: busyPollMs });
		return Math.max(cadence, gap);
	}

	/** The next poll: sooner when slots are free, at once after a job ends (drain-policy nextPollMs). */
	function arm() {
		if (stopping) return;
		if (pollTimer) timers.clearTimeout(pollTimer);
		const delay = v2
			? v2Delay()
			: pollSoon
				? Math.min(pollMs, 1_000)
				: nextPollMs({ active: active.size, capacity: concurrency, baseMs: pollMs, busyMs: busyPollMs });
		pollTimer = timers.setTimeout(() => {
			pollTimer = null;
			tick().finally(arm);
		}, delay);
	}

	/** A slot freed: poll soon. A tick already running re-arms with this when it ends. */
	function wake() {
		if (stopping) return;
		pollSoon = true;
		if (!ticking) arm();
	}

	/** Stop polling, let each open job save where it is, and exit 0. */
	async function stop(signal) {
		if (stopping) return;
		stopping = true;
		log(`${signal ?? "stop"}: ${active.size} job(s) open, saving and leaving them for the next box`);
		if (pollTimer) timers.clearTimeout(pollTimer);
		if (heartbeatTimer) timers.clearInterval(heartbeatTimer);
		const saves = [...active.values()].map(async (entry) => {
			releaseHold(entry);
			try {
				if (typeof opts.onShutdown === "function") await opts.onShutdown(entry.job);
			} catch (e) {
				warn(`shutdown save ${entry.job.jobId}:`, describe(e));
			}
		});
		const grace = new Promise((resolve) => timers.setTimeout(resolve, shutdownGraceMs));
		await Promise.race([Promise.all(saves), grace]);
		exit(0);
	}

	function start() {
		heartbeatTimer = timers.setInterval(() => {
			void heartbeat();
		}, heartbeatMs);
		process.once("SIGTERM", () => void stop("SIGTERM"));
		process.once("SIGINT", () => void stop("SIGINT"));
		void heartbeat().then(() => tick()).finally(arm);
	}

	return {
		start,
		stop,
		tick,
		/** Look for work now: the site sent a job (POST /control/wake). */
		wake,
		heartbeat,
		patchJob,
		discover,
		take,
		get stopping() {
			return stopping;
		},
		activeJobs: () => [...active.values()].map((e) => ({ jobId: e.job.jobId, tool: e.job.tool, startedAt: e.startedAt })),
		activeCount: () => active.size,
		readyState: () => readyState,
		lastPending: () => lastPending,
		/** Where this loop gets work: v1 (/pending) or v2 (the claim route). */
		claimState: () => ({
			v2: Boolean(v2),
			runnerKind,
			lanes: v2 ? [...v2.lanes] : [],
			retryAt: v2RetryAt || null,
			claims,
			lastClaimAt: Number.isFinite(lastClaimAt) ? lastClaimAt : null,
			leases: [...active.values()]
				.filter((e) => e.lease)
				.map((e) => ({ jobId: e.job.jobId, epoch: e.lease.epoch, mode: e.renewer?.mode ?? null, state: e.renewState ?? null })),
		}),
	};
}
