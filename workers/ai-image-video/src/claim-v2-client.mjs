/**
 * The machine side of job lanes v2 (routing design §3.3 and §3.4): claim,
 * renew, release and finish for a machine's own loop. The Salad job loop
 * (salad-job-loop.mjs) uses it today and the Clore controller next (T12).
 * It imports nothing, so the transcribe image copies it as it is.
 *
 * `/api/worker/pending` says when a machine is on v2: its reply carries
 * `claimV2: { enabled, runnerKind, lanes }` (lib/fleet/claim-v2-flags.ts
 * claimV2ReplyFor; read it with claimV2FromPending). From then on:
 *
 * - claim:   POST /api/worker/claim `{ instanceId, runnerKind, limit, waitMs,
 *            lanes?, textLlm?, quiet?, up? }` answers `{ v2, jobs, runnerKind,
 *            lanes, reason?, quietMs? }` (app/api/worker/claim/route.ts,
 *            lib/fleet/claim-v2.ts).
 *            Every job in it already belongs to this machine: status running,
 *            the lease taken (`epoch`, `leaseMs`), the claim line ("Starting",
 *            5 %) written. `adoptedFrom` names the holder whose lapsed lease
 *            this claim took over; `resume` is what that holder saved (also at
 *            `args.resume`). `v2: false` with a `reason` means: poll /pending.
 *            `quiet: true` is a machine with nothing to do, `up` the seconds
 *            since its start, `quietMs` how long the site then leaves it alone
 *            (wake-cadence.mjs createQuiet).
 * - renew:   PATCH /api/worker/jobs `{ jobId, renew: { epoch, progress? } }`
 *            answers `{ state, leaseUntil }`, state one of ok, lost, cancelled,
 *            done, error, paused, missing (renew_mcp_job_lease and
 *            mcp_job_holder_state, supabase/schema.sql). lost, cancelled,
 *            done and missing end the job on this machine (renewStopsJob).
 *            A server without the renew branch answers 400, or a plain write's
 *            reply with no state; the job is then kept with today's beat
 *            (`{ jobId, status: "running", claimed_by }` every 12 s).
 * - release: PATCH `{ jobId, release: { epoch, notBeforeMs?, argsPatch? } }`:
 *            back to pending, by the holder only (release_mcp_job). Until the
 *            route has that branch the reply has no state, and the caller lets
 *            the lease lapse instead.
 * - finish:  PATCH `{ jobId, status: "done" | "error", result?, error?,
 *            duration_ms?, leaseEpoch }`: today's last write plus the epoch, so
 *            the route can refuse a holder that lost the job (an old route
 *            ignores the field). withLeaseEpoch adds it to a body built
 *            elsewhere.
 *
 * Every call has a timeout and none throws. A raw reply is
 * `{ ok, status, body, error? }`: status 0 when nothing came back, the parsed
 * body kept on a non-2xx.
 *
 * API (createClaimV2Client):
 *   claim({ limit, waitMs, lanes?, textLlm?, quiet?, up? }) → ClaimResult
 *   renew(job, { progress? })                        → RenewResult
 *   startRenewing(job, { onState, onFail, onUnsupported, beat, ... })
 *                                                    → { stop, setEpoch, mode, epoch, fails, lastOkAt }
 *   release(job, { notBeforeMs?, argsPatch? })       → { released, state, status, error? }
 *   finish(job, { status, result?, error?, durationMs? }) → raw reply
 *   patch(body)                                      → raw reply (PATCH /api/worker/jobs)
 * `job` is a claimed job (jobFromClaim): `jobId`, `epoch`, `leaseMs`.
 */

/**
 * The longest gap between renews. Each renew is the job's check-in, carrying
 * the step it is on: the site calls a machine's job stalled after two missed
 * check-ins (lib/mcp/job-staleness.ts MACHINE_SILENCE_MS), retries it once
 * elsewhere, then fails it.
 */
export const RENEW_EVERY_MS = 10_000;
/** After a renew that got no answer or a 5xx: again this soon, while the lease still runs. */
export const RENEW_RETRY_MS = 12_000;
/** The claim beat, for a route without the renew branch (salad-job-loop DEFAULT_BEAT_MS): the same 10 s check-in. */
export const BEAT_EVERY_MS = 10_000;
/** How long a claim waits at the route for work to turn up. */
export const CLAIM_LONG_POLL_MS = 10_000;
/** The route's ceiling on `waitMs` (lib/fleet/claim-v2.ts CLAIM_V2_MAX_WAIT_MS). */
export const CLAIM_MAX_WAIT_MS = 20_000;
/** The route's ceiling on `limit` (CLAIM_V2_MAX_LIMIT). */
export const CLAIM_MAX_LIMIT = 10;
/** On top of `waitMs`, how long a claim's answer may take (the route's own reads). */
export const CLAIM_REPLY_MARGIN_MS = 15_000;
export const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
/** What a renew can answer (mcp_job_holder_state). */
export const RENEW_STATES = Object.freeze(["ok", "lost", "cancelled", "done", "error", "paused", "missing"]);

function describe(e) {
	return e?.cause?.code || e?.cause?.message || e?.message || String(e);
}

function intIn(raw, min, max, fallback) {
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * How often a holder renews: a third of the lease, at most once a minute.
 * 60 s for a transcription (180 s lease), 40 s for the vision lanes (120 s),
 * which also keeps `updated_at` inside the 60 s a v1 replica's scan allows a
 * vision holder (lib/fleet/vision-replica.ts) while the fleet is mixed.
 */
export function renewIntervalMs(leaseMs) {
	const lease = Number(leaseMs);
	if (!Number.isFinite(lease) || lease <= 0) return RENEW_EVERY_MS;
	return Math.max(1_000, Math.min(RENEW_EVERY_MS, Math.floor(lease / 3)));
}

/** A lease epoch (`epoch`, or `leaseEpoch`), or null: a renew never names an epoch it was not given. */
export function leaseEpochOf(job) {
	const raw = job?.epoch ?? job?.leaseEpoch;
	const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
	return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Whether a renew state ends the job on this machine (today's `lost` or `cancelled`). */
export function renewStopsJob(state) {
	return state === "lost" || state === "cancelled" || state === "done" || state === "missing";
}

function laneList(raw) {
	const out = [];
	for (const lane of Array.isArray(raw) ? raw : []) {
		if (typeof lane === "string" && lane.trim() && !out.includes(lane.trim())) out.push(lane.trim());
	}
	return out;
}

/**
 * What a pending reply's `claimV2` says for a loop that claims as
 * `runnerKind`: null when the field is absent (nobody is on v2, or an old
 * app), `{ enabled: false, reason, mismatch? }` when this loop stays on
 * /pending (`mismatch` when the app reads the machine as another kind), and
 * `{ enabled: true, runnerKind, lanes }` when it claims through v2.
 */
export function claimV2FromPending(body, runnerKind) {
	const field = body?.claimV2;
	if (!field || typeof field !== "object") return null;
	if (field.enabled !== true) return { enabled: false, reason: "this machine is not on v2" };
	if (!runnerKind) return { enabled: false, reason: "this loop names no runner kind" };
	const kind = typeof field.runnerKind === "string" && field.runnerKind ? field.runnerKind : runnerKind;
	if (kind !== runnerKind) {
		return { enabled: false, mismatch: true, reason: `the app reads this machine as ${kind}, not ${runnerKind}` };
	}
	return { enabled: true, runnerKind: kind, lanes: laneList(field.lanes) };
}

/**
 * One job of a claim reply, as the runner sees it: every field the route
 * sent, `args` an object, `epoch` and `leaseMs` numbers. Null without a jobId.
 */
export function jobFromClaim(raw) {
	if (!raw || typeof raw !== "object" || typeof raw.jobId !== "string" || !raw.jobId) return null;
	const args = raw.args && typeof raw.args === "object" && !Array.isArray(raw.args) ? raw.args : {};
	const leaseMs = Number(raw.leaseMs);
	return {
		...raw,
		args,
		epoch: leaseEpochOf(raw),
		leaseMs: Number.isFinite(leaseMs) && leaseMs > 0 ? leaseMs : null,
		lane: typeof raw.lane === "string" ? raw.lane : null,
	};
}

/**
 * A claim's raw reply as `{ ok, status, error?, v2, jobs, lanes,
 * runnerKind, reason, quietMs? }`. `v2` is true only for a 2xx that says so,
 * and only then is there a `quietMs`.
 */
export function claimResult(res) {
	const body = res?.body && typeof res.body === "object" ? res.body : {};
	const v2 = Boolean(res?.ok) && body.v2 === true;
	return {
		ok: Boolean(res?.ok),
		status: Number(res?.status) || 0,
		...(res?.error ? { error: res.error } : {}),
		v2,
		jobs: v2 && Array.isArray(body.jobs) ? body.jobs.map(jobFromClaim).filter(Boolean) : [],
		lanes: laneList(body.lanes),
		runnerKind: typeof body.runnerKind === "string" && body.runnerKind ? body.runnerKind : null,
		reason: typeof body.reason === "string" && body.reason ? body.reason : null,
		...(v2 && typeof body.quietMs === "number" ? { quietMs: body.quietMs } : {}),
	};
}

/**
 * What a renew's raw reply means:
 * - `{ kind: "state", state, leaseUntil }`: the route's answer. Today's route
 *   answers a renew body as a plain write, and its `lost` / `cancelled`
 *   flags are read as those states (`legacy: true`).
 * - `{ kind: "unsupported", why }`: a 400, or a reply with no state the
 *   client knows: a route without the renew branch. Beat as v1 instead.
 * - `{ kind: "failed", why }`: no answer, or another non-2xx. Try again soon.
 */
export function renewOutcome(res) {
	const body = res?.body && typeof res.body === "object" ? res.body : {};
	const state = typeof body.state === "string" ? body.state : null;
	if (state && RENEW_STATES.includes(state)) {
		return { kind: "state", state, leaseUntil: typeof body.leaseUntil === "string" ? body.leaseUntil : null };
	}
	if (res?.ok) {
		if (body.lost === true) return { kind: "state", state: "lost", leaseUntil: null, legacy: true };
		if (body.cancelled === true) return { kind: "state", state: "cancelled", leaseUntil: null, legacy: true };
		return { kind: "unsupported", why: state ? `unknown state "${state}"` : "no state in the reply" };
	}
	if (res?.status === 400) return { kind: "unsupported", why: `http 400${res.error ? `: ${res.error}` : ""}` };
	return {
		kind: "failed",
		why: `${res?.status ? `http ${res.status}` : "no answer"}${res?.error ? `: ${res.error}` : ""}`,
	};
}

/**
 * `body` with `leaseEpoch` when it is a job's last write (status done or
 * error) and `epoch` is one; the same object otherwise. With `jobId`, only
 * that job's writes get it.
 */
export function withLeaseEpoch(body, epoch, jobId) {
	if (!body || typeof body !== "object") return body;
	if (body.status !== "done" && body.status !== "error") return body;
	if (jobId != null && body.jobId !== jobId) return body;
	if (body.leaseEpoch != null) return body;
	const e = leaseEpochOf({ epoch });
	return e == null ? body : { ...body, leaseEpoch: e };
}

/**
 * @param {{
 *   appBaseUrl: string,
 *   controlToken: string,
 *   instanceId: string,
 *   runnerKind?: string | null,
 *   fetch?: typeof fetch,
 *   fetchTimeoutMs?: number,
 *   now?: () => number,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout,
 * }} opts
 */
export function createClaimV2Client(opts) {
	const app = String(opts.appBaseUrl || "").replace(/\/$/, "");
	const token = String(opts.controlToken || "");
	const instanceId = String(opts.instanceId || "");
	const runnerKind = typeof opts.runnerKind === "string" && opts.runnerKind ? opts.runnerKind : null;
	const doFetch = opts.fetch ?? fetch;
	const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
	const now = opts.now ?? Date.now;
	const setT = opts.setTimeout ?? setTimeout;
	const clearT = opts.clearTimeout ?? clearTimeout;

	/** One call to the app; resolves `{ ok, status, body, error? }` and never throws. */
	async function request(method, path, body, timeoutMs) {
		if (!app || !token || !instanceId) return { ok: false, status: 0, body: {}, error: "not configured" };
		try {
			const res = await doFetch(`${app}${path}?instanceId=${encodeURIComponent(instanceId)}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
			const parsed = await res.json().catch(() => ({}));
			const reply = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
			if (!res.ok) {
				const error = typeof reply.error === "string" && reply.error ? reply.error : `http ${res.status}`;
				return { ok: false, status: res.status, body: reply, error };
			}
			return { ok: true, status: res.status, body: reply };
		} catch (e) {
			return { ok: false, status: 0, body: {}, error: describe(e) };
		}
	}

	/** PATCH /api/worker/jobs as this machine (`instance_id` is the caller today's route reads). */
	function patch(body) {
		return request("PATCH", "/api/worker/jobs", { ...body, instance_id: instanceId }, fetchTimeoutMs);
	}

	/**
	 * Claim up to `limit` jobs from this machine's lanes. `waitMs` (at most
	 * 20 s) lets the route wait for work, re-asking every 2 s. Without
	 * `lanes` the route serves every lane the machine's state allows now.
	 * `quiet` and `up` are what createQuiet's `ask` returned (wake-cadence.mjs).
	 */
	async function claim(req = {}) {
		const body = {
			instanceId,
			...(runnerKind ? { runnerKind } : {}),
			limit: intIn(req.limit, 1, CLAIM_MAX_LIMIT, 1),
			waitMs: intIn(req.waitMs, 0, CLAIM_MAX_WAIT_MS, 0),
		};
		const lanes = laneList(req.lanes);
		if (lanes.length > 0) body.lanes = lanes;
		if (req.textLlm === true) body.textLlm = true;
		if (req.quiet) {
			body.quiet = true;
			body.up = req.up;
		}
		const res = await request("POST", "/api/worker/claim", body, Math.max(fetchTimeoutMs, body.waitMs + CLAIM_REPLY_MARGIN_MS));
		return claimResult(res);
	}

	/** One renew: `{ kind, state?, leaseUntil?, why?, status, body, error? }` (renewOutcome). */
	async function renew(job, extra = {}) {
		const epoch = leaseEpochOf(job);
		if (epoch == null) return { kind: "unsupported", why: "no lease epoch", status: 0, body: {} };
		const progress = extra.progress && typeof extra.progress === "object" ? extra.progress : null;
		const res = await patch({ jobId: job.jobId, renew: { epoch, ...(progress ? { progress } : {}) } });
		return { ...renewOutcome(res), status: res.status, body: res.body, ...(res.error ? { error: res.error } : {}) };
	}

	/**
	 * Keep a claimed job's lease: a renew every `everyMs` (renewIntervalMs of
	 * its lease), again after `retryMs` when one fails. The first renew is due
	 * `everyMs` after the call, since the claim itself took the lease.
	 * - `onState(state, info)` for every answer; after lost, cancelled, done or
	 *   missing the renewer stops by itself.
	 * - `onFail({ why, status, error, fails, lastOkAt, sentAt })` per failed renew.
	 * - `onUnsupported({ why })` once, when the route has no renew branch: from
	 *   then on `beat()` runs at once and every `beatMs` after. A job with no
	 *   epoch is beaten from the start, the first beat `beatMs` in.
	 * - `progress()` may return a progress blob to send with each renew.
	 * Returns `{ stop(), setEpoch(epoch), mode, epoch, fails, lastOkAt }`;
	 * `mode` is "renew", "beat" or "stopped".
	 */
	function startRenewing(job, o = {}) {
		const jobId = job.jobId;
		let epoch = leaseEpochOf(job);
		const everyMs = o.everyMs ?? renewIntervalMs(job.leaseMs);
		const retryMs = o.retryMs ?? RENEW_RETRY_MS;
		const beatMs = o.beatMs ?? BEAT_EVERY_MS;
		let mode = "renew";
		let timer = null;
		let fails = 0;
		let lastOkAt = now();

		const call = (fn, ...args) => {
			try {
				fn?.(...args);
			} catch {
				// the caller's
			}
		};

		function schedule(ms) {
			if (mode === "stopped") return;
			timer = setT(() => {
				timer = null;
				void step();
			}, ms);
		}

		function toBeats(why) {
			mode = "beat";
			call(o.onUnsupported, { why });
		}

		async function beatOnce() {
			try {
				await o.beat?.();
			} catch {
				// a beat logs its own failures
			}
			schedule(beatMs);
		}

		async function step() {
			if (mode === "stopped") return;
			if (mode === "beat") {
				await beatOnce();
				return;
			}
			const sentAt = now();
			const sentEpoch = epoch;
			const progress = typeof o.progress === "function" ? o.progress() : undefined;
			const res = await renew({ jobId, epoch }, { progress });
			if (mode === "stopped") return;
			if (epoch !== sentEpoch) {
				// A claim handed the job back with a new epoch while this renew was
				// out: its answer is about the old lease. Renew the new one now.
				schedule(0);
				return;
			}
			if (res.kind === "unsupported") {
				toBeats(res.why);
				// The renew was a plain write on such a route; beat now all the same,
				// so the row reads as held the way today's scan reads it.
				await beatOnce();
				return;
			}
			if (res.kind === "failed") {
				fails += 1;
				call(o.onFail, { why: res.why, status: res.status, error: res.error, fails, lastOkAt, sentAt });
				schedule(retryMs);
				return;
			}
			const failedBefore = fails;
			if (res.state === "ok") {
				fails = 0;
				lastOkAt = now();
			}
			call(o.onState, res.state, { ...res, failedBefore, sentAt });
			if (renewStopsJob(res.state)) {
				mode = "stopped";
				return;
			}
			schedule(everyMs);
		}

		if (epoch == null) {
			toBeats("no lease epoch");
			schedule(beatMs);
		} else {
			schedule(everyMs);
		}

		return {
			stop() {
				mode = "stopped";
				if (timer) clearT(timer);
				timer = null;
			},
			setEpoch(next) {
				const e = leaseEpochOf({ epoch: next });
				if (e != null) epoch = e;
			},
			get mode() {
				return mode;
			},
			get epoch() {
				return epoch;
			},
			get fails() {
				return fails;
			},
			get lastOkAt() {
				return lastOkAt;
			},
		};
	}

	/**
	 * Put a claimed job back to pending. `notBeforeMs` keeps every runner off
	 * it that long; `argsPatch` is merged into its args. `released` is true
	 * only when the route says so; `state` is the holder state it answered
	 * instead, or null when the route has no release branch yet.
	 */
	async function release(job, extra = {}) {
		const epoch = leaseEpochOf(job);
		if (epoch == null) return { released: false, state: null, status: 0, error: "no lease epoch" };
		const body = { epoch };
		const hold = Number(extra.notBeforeMs);
		if (Number.isFinite(hold) && hold > 0) body.notBeforeMs = Math.round(hold);
		if (extra.argsPatch && typeof extra.argsPatch === "object" && !Array.isArray(extra.argsPatch)) {
			body.argsPatch = extra.argsPatch;
		}
		const res = await patch({ jobId: job.jobId, release: body });
		const reply = res.body ?? {};
		const state = typeof reply.state === "string" ? reply.state : null;
		const released = state === "released" || reply.released === true;
		return {
			released,
			state: released ? "released" : state && RENEW_STATES.includes(state) ? state : null,
			status: res.status,
			...(res.error ? { error: res.error } : {}),
		};
	}

	/** The job's last write: done with `result`, or error with `error`, and the lease epoch. */
	async function finish(job, out = {}) {
		if (out.status !== "done" && out.status !== "error") {
			return { ok: false, status: 0, body: {}, error: "finish needs status done or error" };
		}
		const body = { jobId: job.jobId, status: out.status };
		if (out.result !== undefined) body.result = out.result;
		if (out.error !== undefined) body.error = out.error;
		if (out.durationMs != null && Number.isFinite(Number(out.durationMs))) body.duration_ms = Math.round(Number(out.durationMs));
		return patch(withLeaseEpoch(body, leaseEpochOf(job)));
	}

	return { claim, renew, startRenewing, release, finish, patch, runnerKind, instanceId };
}
