// Off-main-thread progress heartbeat and cancel watch for long MCP jobs.
//
// Why this exists:
// source_transcribe (and the other Whisper tools) report "Transcribing (0/1)…"
// once, then block the main thread on WebGPU/WASM inference for many minutes.
// A long language job does the same while the model completes.
// The stall sweep treats a quiet mcp_jobs.updated_at as a dead browser, so a
// main-thread setInterval (see withSynthHeartbeat in mcp-editor-ops) never
// fires in time. This worker keeps PATCHing progress with an elapsed suffix
// even while the page is saturating the main thread — the same reason
// public/realtime/heartbeat-worker.js exists for the Realtime socket.
//
// It also watches for a cancel: the X on the job's row marks it error
// "Cancelled by caller" on the server (lib/mcp-job-cancel.ts). The PATCH reply
// says `cancelled` when the row is no longer this tab's, and a GET of the row
// every `watchInterval` says the same for a job that sends no heartbeat. Either
// way the worker posts { event: "cancelled" } and the page aborts the job.
//
// A job claimed through the v2 page claim holds a lease (lib/mcp/page-claim-v2.ts).
// The page then sends `renew`: the worker renews the lease every `renew.interval`
// (a minute) instead of reading the row, and the renew reply's state says
// cancelled, or lost when the row is no longer this page's (another holder has
// it, it finished or failed under the page, it is gone). The heartbeat PATCH
// carries the lease too, so it lands only while the page holds the row.
// A page from before leases sends no `renew` and gets exactly the old worker.
//
// Protocol:
//   main -> worker: { event: "start", jobId, interval, watchInterval, progress, renew?, firstAfter? }
//                   interval 0 = no heartbeat PATCH (cancel watch only)
//                   firstAfter = ms before the first PATCH (0: at once). A light edit
//                   that finishes in a moment then writes nothing; one stuck in a
//                   background tab, where Chrome slows the page's own timers to about
//                   once a minute, still reads as alive.
//                   renew = { owner, epoch, interval }: renew instead of the row GET
//   main -> worker: { event: "progress", progress: { phase, message, progress } }
//   main -> worker: { event: "stop" }
//   worker -> main: { event: "cancelled", jobId }
//   worker -> main: { event: "renewing", jobId }        this worker renews the lease
//   worker -> main: { event: "lost", jobId, state }     the row is no longer this page's
let timer = null;
let watchTimer = null;
let renewTimer = null;
let firstTimer = null;
let jobId = null;
let startedAt = 0;
let lease = null;
let latest = { phase: "transcribing", message: "Transcribing…", progress: 20 };
const CANCELLED = "Cancelled by caller";
// renew_mcp_job_lease states that mean the row is no longer this page's.
const LOST_STATES = ["lost", "done", "error", "missing"];
const RENEW_MIN_MS = 15000;

function sayCancelled(id) {
	if (!jobId || jobId !== id) return;
	postMessage({ event: "cancelled", jobId: id });
	stopAll();
}

function sayLost(id, state) {
	if (!jobId || jobId !== id) return;
	postMessage({ event: "lost", jobId: id, state: state });
	stopAll();
}

function stopAll() {
	if (timer !== null) clearInterval(timer);
	if (watchTimer !== null) clearInterval(watchTimer);
	if (renewTimer !== null) clearInterval(renewTimer);
	if (firstTimer !== null) clearTimeout(firstTimer);
	firstTimer = null;
	timer = null;
	watchTimer = null;
	renewTimer = null;
	jobId = null;
	lease = null;
}

// The start message's `renew`, or null: an owner, a whole epoch, an interval of at least 15 s.
function parseRenew(value) {
	if (!value || typeof value !== "object") return null;
	const owner = typeof value.owner === "string" ? value.owner : "";
	const epoch = value.epoch;
	if (!owner || typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0) return null;
	const interval =
		typeof value.interval === "number" && value.interval > 0 ? Math.max(RENEW_MIN_MS, value.interval) : 60000;
	return { owner: owner, epoch: epoch, interval: interval };
}

function tick() {
	if (!jobId) return;
	const id = jobId;
	const secs = Math.round((Date.now() - startedAt) / 1000);
	const base = latest && typeof latest === "object" ? latest : {};
	const message =
		typeof base.message === "string" && base.message
			? base.message.replace(/\s*\(\d+s elapsed\)\s*$/, "")
			: "Transcribing…";
	const progress = {
		phase: typeof base.phase === "string" ? base.phase : "transcribing",
		message: message + " (" + secs + "s elapsed)",
		progress: typeof base.progress === "number" ? base.progress : 20,
	};
	if (typeof base.chunksDone === "number") progress.chunksDone = base.chunksDone;
	if (typeof base.chunksTotal === "number") progress.chunksTotal = base.chunksTotal;
	const body = { jobId: id, progress: progress };
	if (lease) body.lease = { owner: lease.owner, epoch: lease.epoch };
	try {
		fetch("/api/mcp/jobs", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify(body),
		})
			.then(function (res) {
				return res.json();
			})
			.then(function (reply) {
				if (reply && reply.cancelled === true) sayCancelled(id);
			})
			.catch(function () {});
	} catch {
		/* worker fetch unavailable */
	}
}

function watch() {
	if (!jobId) return;
	const id = jobId;
	try {
		fetch("/api/mcp/jobs/" + encodeURIComponent(id), { credentials: "include" })
			.then(function (res) {
				return res.ok ? res.json() : null;
			})
			.then(function (row) {
				if (row && row.status === "error" && row.error === CANCELLED) sayCancelled(id);
			})
			.catch(function () {});
	} catch {
		/* worker fetch unavailable */
	}
}

function renew() {
	if (!jobId || !lease) return;
	const id = jobId;
	try {
		fetch("/api/mcp/jobs", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ jobId: id, renew: { owner: lease.owner, epoch: lease.epoch } }),
		})
			.then(function (res) {
				return res.ok ? res.json() : null;
			})
			.then(function (reply) {
				if (!reply) return;
				if (reply.cancelled === true || reply.state === "cancelled") sayCancelled(id);
				else if (LOST_STATES.indexOf(reply.state) !== -1) sayLost(id, reply.state);
			})
			.catch(function () {});
	} catch {
		/* worker fetch unavailable */
	}
}

addEventListener("message", function (event) {
	const data = event && event.data;
	if (!data || typeof data.event !== "string") return;
	if (data.event === "start") {
		stopAll();
		jobId = typeof data.jobId === "string" ? data.jobId : null;
		startedAt = Date.now();
		if (data.progress && typeof data.progress === "object") {
			latest = data.progress;
		}
		lease = jobId ? parseRenew(data.renew) : null;
		const interval = typeof data.interval === "number" ? data.interval : 12000;
		const firstAfter = typeof data.firstAfter === "number" && data.firstAfter > 0 ? data.firstAfter : 0;
		if (interval > 0 && firstAfter > 0) {
			firstTimer = setTimeout(function () {
				firstTimer = null;
				tick();
				timer = setInterval(tick, interval);
			}, firstAfter);
		} else if (interval > 0) {
			tick();
			timer = setInterval(tick, interval);
		}
		const watchInterval =
			typeof data.watchInterval === "number" && data.watchInterval > 0 ? data.watchInterval : 0;
		if (lease) {
			// The renew reply carries the cancel: no row GET.
			renewTimer = setInterval(renew, lease.interval);
			postMessage({ event: "renewing", jobId: jobId });
		} else if (watchInterval > 0) watchTimer = setInterval(watch, watchInterval);
	} else if (data.event === "progress") {
		if (data.progress && typeof data.progress === "object") {
			latest = data.progress;
		}
	} else if (data.event === "stop") {
		stopAll();
	}
});
