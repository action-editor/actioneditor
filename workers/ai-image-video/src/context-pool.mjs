/**
 * context-pool.mjs — Per-user headless Chrome context pool.
 *
 * Each entry is a Playwright persistent context (its own Chrome process) whose
 * user-data-dir is seeded from a prewarmed template profile (models already
 * cached), so a freshly-spun context starts warm instead of re-downloading
 * Kokoro/Whisper/GGUF weights. The context navigates to /worker/authorize which
 * sets the signed ae_session cookie and boots the relay + planner, becoming an
 * online device_session that drains that user's mcp_jobs — and exposes the
 * window.__worker bridge for direct REST calls.
 *
 * Contexts are keyed by userId, evicted LRU past `maxContexts`, and swept when
 * idle. Everything is serialized per user via a small promise queue so we never
 * double-launch the same user's context.
 *
 * A context also holds **one page per editor session** (`entry.sessionPages`).
 * The editor's stores are module singletons, so one page can hold exactly one
 * template; a user editing several templates at once therefore needs several
 * pages. They are pages rather than contexts because the expensive, per-user
 * thing is the Chrome profile — a second page inside the same profile shares the
 * warm model cache and the signed cookie, and costs about what a browser tab does.
 */

import { chromium } from "playwright";
import { chmod, cp, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { userIdFromAuthorizeUrl } from "./authorize-user.mjs";
import { askPage, missedPingLimit, readActiveJobs, readOpenPipeline } from "./page-active-jobs.mjs";
import { exitRestartsBox } from "./own-cloud.mjs";
import { withTimeout } from "./with-timeout.mjs";
import { chromeIgnoreHttpsErrors } from "./box-guards.mjs";
import { killProfileBrowsers } from "./chrome-orphans.mjs";
import { config, chromeArgs, chromeLaunchEnv, keepsIdlePages } from "./config.mjs";
import { getGpuMode } from "./gpu-mode-state.mjs";
import { completeLlm, llmOrigin, llmWeightsPresent } from "./llm-runtime.mjs";
import { askMachineLlm, machineLlmHere } from "./machine-llm.mjs";
import { installHfCache } from "./hf-cache.mjs";
import { installLocalModels } from "./local-models.mjs";
import { nvidiaVramMiB, tierTextModel } from "./llm-tier.mjs";

/**
 * Consecutive failing watchdog ticks before readiness drops. See isHealthy() for why
 * this is above 1; it must stay below config.maxBrowserFailures so that a wedged
 * browser is reported unready before the watchdog restarts the container.
 */
const UNREADY_AFTER_FAILURES = 2;

/** How long a page may take to save itself before a close gives up on it. */
const PARK_TIMEOUT_MS = 60_000;

/**
 * One line per page/context lifecycle step, so the controller log
 * (log-file.mjs) says which code path opened or closed a page and what the page
 * reported about its jobs. Added 2026-11-19 to find why box pages died seconds
 * after claiming a transcription.
 */
export function poolEvent(kind, fields = {}) {
	try {
		console.log(`[pool-event] ${kind} ${JSON.stringify(fields)}`);
	} catch {
		console.log(`[pool-event] ${kind}`);
	}
}

/** The code path that called into the pool: a few frames above `skip`. */
export function callerChain(skip = 2, depth = 5, stack = new Error().stack) {
	return String(stack ?? "")
		.split("\n")
		.slice(1 + skip, 1 + skip + depth)
		.map((l) =>
			l
				.trim()
				.replace(/^at (async )?/, "")
				.replace(/\(?file:\/\/\S*\/src\//, "(")
				.replace(/\(\/\S*\/src\//, "("),
		)
		.join(" < ");
}

/** Log page/context endings Playwright reports, with the user they belonged to. */
function watchPage(page, userId, label) {
	try {
		page.on("crash", () => poolEvent("page-crash", { userId, page: label }));
		page.on("close", () => poolEvent("page-close", { userId, page: label }));
		page.on("pageerror", (err) =>
			poolEvent("page-uncaught", { userId, page: label, error: String(err?.message ?? err).slice(0, 300) }),
		);
	} catch {
		// Event hooks are diagnostics only.
	}
}

async function exists(path) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/** Load a person's ordinary page and wait until it works: authorize 302s into /worker (relay) or /live (compositor). */
async function openWorkerPage(page, authorizeUrl) {
	await page.goto(authorizeUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await page.waitForFunction(
		() => window.__workerReady === true || window.__livestreamReady === true,
		null,
		{ timeout: config.readyTimeoutMs },
	);
}

export class ContextPool {
	constructor() {
		/** @type {Map<string, {context: import('playwright').BrowserContext, page: import('playwright').Page, dir: string, lastUsed: number, pipelineId: string|null, missedPings: number, pinned: boolean, sessionPages: Map<string, import('playwright').Page>}>} */
		this.entries = new Map();
		/** @type {Map<string, Promise<any>>} per-user launch/nav locks */
		this.locks = new Map();
		/** Consecutive watchdog ticks where the browser looked wedged / launches failed. */
		this.consecutiveHealthFailures = 0;
	}

	size() {
		return this.entries.size;
	}

	/** True if an open context already exists for this user. */
	has(userId) {
		const e = this.entries.get(userId);
		return Boolean(e && !e.page.isClosed());
	}

	/** Active relay jobs for a user's context (0 if none/closed). */
	async activeJobsFor(userId) {
		const e = this.entries.get(userId);
		if (!e || e.page.isClosed()) return 0;
		return this._activeJobs(e);
	}

	/** Sum of in-flight relay jobs across every open context. */
	async totalActiveJobs() {
		let n = 0;
		for (const e of this.entries.values()) {
			if (!e || e.page.isClosed()) continue;
			n += await this._activeJobs(e);
		}
		return n;
	}

	/**
	 * How many relay jobs a context is actively running (0 if unknown/idle). A page
	 * too busy to answer within ACTIVE_READ_TIMEOUT_MS counts as one (page-active-jobs.mjs).
	 */
	async _activeJobs(entry) {
		try {
			const { count, timedOut } = await readActiveJobs(entry.page);
			// A page at work is in use, whoever gave it the job: idle ones are closed by their last use.
			if (count > 0) entry.lastUsed = Date.now();
			if (timedOut) {
				if (entry.activeReadError !== "timeout") {
					entry.activeReadError = "timeout";
					poolEvent("active-read-timeout", { deviceId: entry.deviceId ?? null, caller: callerChain(1, 4) });
				}
				return count;
			}
			entry.activeReadError = null;
			// The last answered count: the watchdog's ping allowance goes by it
			// while the page is too busy to answer (missedPingLimit).
			entry.lastActiveCount = count;
			return count;
		} catch (e) {
			// Read as 0 below, which lets close/pack-apply paths proceed. Logged
			// once per distinct error so a dead page shows up in the log.
			const message = String(e?.message ?? e).slice(0, 200);
			if (entry.activeReadError !== message) {
				entry.activeReadError = message;
				poolEvent("active-read-failed", {
					deviceId: entry.deviceId ?? null,
					closed: entry.page?.isClosed?.() ?? null,
					error: message,
					caller: callerChain(1, 4),
				});
			}
			return 0;
		}
	}

	/**
	 * Whether the page has given up claiming jobs because its own code is out of
	 * date (a chunk it needs is no longer served after a deploy).
	 *
	 * Such a page still answers pings and still holds its pool slot, so nothing
	 * else here can tell it apart from an idle one — the drain loop skips the
	 * user as already covered, and their jobs sit pending until the ten-minute
	 * idle sweep. The page sets this flag on itself; we act on it.
	 */
	async _bundleStale(entry) {
		try {
			return await entry.page.evaluate(
				() => !!window.__mcpRelayBundleStale,
			);
		} catch {
			return false;
		}
	}

	async _withLock(userId, fn) {
		const prev = this.locks.get(userId) ?? Promise.resolve();
		let release;
		const next = new Promise((r) => {
			release = r;
		});
		this.locks.set(userId, prev.then(() => next));
		try {
			await prev;
			return await fn();
		} finally {
			release();
			if (this.locks.get(userId) === next) this.locks.delete(userId);
		}
	}

	/**
	 * Close one idle context, the one unused longest. One that will not close (a page that did
	 * not save) keeps its slot, and the next is asked. `keep` holds the people whose context
	 * stays. Returns true only if one was closed.
	 */
	async _tryEvictIdleLru(keep = new Set()) {
		const oldestFirst = [...this.entries].sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
		for (const [uid, e] of oldestFirst) {
			if (e.pinned || e.calls > 0 || keep.has(uid)) continue;
			if ((await this._activeJobs(e)) > 0) continue; // never evict mid-render
			if (await this.close(uid)) return true;
		}
		return false;
	}

	/**
	 * Whether there is a slot for one more person, closing an idle context for it when every slot
	 * is taken. Does not wait: false when nobody outside `keep` is idle, or no idle one would close.
	 */
	async makeRoom(keep = new Set()) {
		return this.entries.size < config.maxContexts || this._tryEvictIdleLru(keep);
	}

	/**
	 * Acquire a free pool slot. Frees idle contexts to make room; if every
	 * context is mid-render, WAITS (queue) for one to finish rather than failing
	 * the caller — so concurrent users are serialized on a single GPU: the
	 * current render completes and saves, then the next user is admitted. Only
	 * throws 503 if nothing frees within `admissionWaitMs`.
	 */
	async _acquireSlot() {
		const deadline = Date.now() + config.admissionWaitMs;
		for (;;) {
			while (this.entries.size >= config.maxContexts) {
				if (!(await this._tryEvictIdleLru())) break; // all busy
			}
			if (this.entries.size < config.maxContexts) return; // slot available
			if (Date.now() >= deadline) {
				const err = new Error(
					"All worker contexts are busy rendering; capacity reached — try again shortly.",
				);
				err.status = 503;
				throw err;
			}
			await new Promise((r) => setTimeout(r, config.admissionPollMs));
		}
	}

	_assertAuthorizeUser(userId, authorizeUrl) {
		if (userIdFromAuthorizeUrl(authorizeUrl) !== userId) {
			const err = new Error(
				"authorizeUrl is for a different user — refusing to open this profile",
			);
			err.status = 400;
			throw err;
		}
	}

	async _launch(userId, authorizeUrl, pipelineId) {
		this._assertAuthorizeUser(userId, authorizeUrl);
		const launchStarted = Date.now();
		poolEvent("launch-start", {
			userId,
			pipelineId: pipelineId ?? null,
			gpuMode: getGpuMode(),
			poolSize: this.entries.size,
			replacing: this.entries.has(userId),
			caller: callerChain(),
		});
		await this._acquireSlot();

		const dir = join(config.profilesRoot, userId.replace(/[^a-zA-Z0-9_-]/g, "_"));
		await mkdir(config.profilesRoot, { recursive: true });
		await chmod(config.profilesRoot, 0o700);
		// Seed from the prewarmed template so the context starts with cached models.
		if (!(await exists(dir)) && (await exists(config.templateProfileDir))) {
			await cp(config.templateProfileDir, dir, { recursive: true });
		}
		await mkdir(dir, { recursive: true });
		// Private to this user. Several profiles share one disk; a world-readable
		// cookie file would let another context read this user's session.
		await chmod(dir, 0o700);

		let context;
		try {
			context = await chromium.launchPersistentContext(dir, {
				headless: config.headless,
				args: chromeArgs({
					gpuEnabled: getGpuMode() !== "llm" && config.gpuEnabled,
				}),
				env: chromeLaunchEnv(),
				viewport: { width: 1280, height: 720 },
				// Certificate errors only for a loopback app (local dev). On a real box a
				// network attacker with a bad certificate must not see the signed-in page.
				ignoreHTTPSErrors: chromeIgnoreHttpsErrors(config.appBaseUrl),
				// Presence hard-codes this token in worker-boot.tsx; STT model
				// selection reads navigator.userAgent. Keep a Chrome product
				// token so ORT/transformers version sniffers still match.
				userAgent:
					"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 salad-headless-worker",
			});
			// Serve Hugging Face model files from the baked local mirror so datacenter
			// 403s can't break Kokoro/Whisper/GGUF downloads. Must be set before nav.
			await installHfCache(context);
			// The talking-portrait pack is fetched from the app's own origin
			// with flat filenames, so it needs its own route into the baked tree.
			await installLocalModels(context);
			await context.addInitScript(
				({ id, gpuMode, llmWeights, textModel, textFallback, vramMiB }) => {
					window.__workerInstanceId = id;
					window.__workerGpuMode = gpuMode;
					window.__llmWeightsPresent = llmWeights;
					if (textModel) window.__workerTextModelId = textModel;
					if (textFallback) window.__workerTextFallbackId = textFallback;
					if (vramMiB > 0) window.__workerVramMiB = vramMiB;
				},
				{
					id: config.instanceId,
					gpuMode: getGpuMode(),
					llmWeights: llmWeightsPresent(),
					// The editor loads the model of its probed tier (llm-tier.mjs);
					// the vision image keeps the baked 0.6B for its Chrome.
					textModel: config.browserEditor
						? tierTextModel(config.llmTier)
						: config.browserEditorVision
							? "qwen3-0.6b"
							: "",
					// The 4B GGUF is too large for the in-Chrome loader. Editor
					// images fall back to the baked 0.6B.
					textFallback:
						config.browserEditor || config.browserEditorVision ? "qwen3-0.6b" : "",
					// The page sizes the browser AI budget from the card so a
					// vision job evicts the Qwen and reloads it instead of failing.
					vramMiB: config.gpuEnabled ? nvidiaVramMiB() : 0,
				},
			);
			await context.exposeFunction("__llmReady", async () => {
				try {
					const res = await fetch(`${llmOrigin()}/health`);
					return res.ok;
				} catch {
					return false;
				}
			});
			await context.exposeFunction("__llmComplete", (payload) =>
				completeLlm(payload ?? {}),
			);
			// The writing and picture models on this machine's own processor. A page without this
			// function runs them itself (lib/llm/backends/machine-llama-backend.ts).
			if (machineLlmHere()) await context.exposeBinding("__machineLlm", ({ page }, ask) => askMachineLlm(ask, page));
			await context.exposeFunction("__nudenetGate", async (payload) => {
				const { gateGeneratedStill } = await import("./gate-still.mjs");
				const b64 = typeof payload?.b64 === "string" ? payload.b64 : "";
				if (!b64) return { keep: false, reason: "no-image" };
				const bytes = Buffer.from(b64, "base64");
				let referenceBytes = null;
				if (typeof payload?.referenceB64 === "string" && payload.referenceB64) {
					referenceBytes = Buffer.from(payload.referenceB64, "base64");
				}
				return gateGeneratedStill(bytes, {
					referenceBytes,
					minFace: payload?.minFaceSimilarity,
					minBody: payload?.minBodySimilarity,
					requireFace: payload?.requireFace,
					strict: payload?.strict === true,
				});
			});
			const page = context.pages()[0] ?? (await context.newPage());
			page.on("console", (msg) => {
				if (msg.type() === "error") {
					console.warn(`[ctx:${userId}] page error:`, msg.text());
				}
			});
			watchPage(page, userId, "main");
			context.on("close", () => poolEvent("context-close", { userId }));

			await openWorkerPage(page, authorizeUrl);

			const entry = {
				context,
				page,
				dir,
				lastUsed: Date.now(),
				pipelineId: pipelineId ?? null,
				missedPings: 0,
				pinned: false,
				/** sessionId → the page holding that editor session's template. */
				sessionPages: new Map(),
			};
			try {
				// The page's dev_ id (lib/clip-claim.ts) is what mcp_jobs.claimed_by
				// and device_sessions record, so log it to join the two.
				entry.deviceId = await page.evaluate(() => {
					try {
						return sessionStorage.getItem("ec_device_id");
					} catch {
						return null;
					}
				});
			} catch {
				entry.deviceId = null;
			}
			this.entries.set(userId, entry);
			poolEvent("launch-online", {
				userId,
				deviceId: entry.deviceId,
				pipelineId: entry.pipelineId,
				ms: Date.now() - launchStarted,
				poolSize: this.entries.size,
			});
			this.consecutiveHealthFailures = 0; // a successful launch = browser is healthy
			console.log(`[ctx:${userId}] online (pool size ${this.entries.size})`);
			return entry;
		} catch (e) {
			poolEvent("launch-failed", { userId, error: String(e?.message ?? e).slice(0, 300) });
			// A launch/nav failure is a strong "browser subsystem is unhealthy"
			// signal — surface it to the watchdog's restart escalation.
			this.consecutiveHealthFailures++;
			try {
				await context?.close();
			} catch {
				// ignore
			}
			throw e;
		}
	}

	/**
	 * Ping a page's JS event loop with a timeout; false if crashed/unresponsive.
	 *
	 * A ping answered after the timeout still clears the missed count. Whisper
	 * on a CPU Space holds the page's thread for minutes at a time, so a page
	 * can miss every ping on time and still be working: on 2026-12-23 one missed
	 * 24 in a row while its transcription went from chunk 9 to chunk 12, and was
	 * closed by force. Such a page answers each ping late, between chunks; a
	 * page that is really hung answers none, and is still closed at its limit.
	 */
	async _ping(entry, timeoutMs) {
		let timer;
		try {
			const answer = entry.page.evaluate(() => 1 + 1);
			let late = false;
			answer.then(
				(value) => {
					if (late && value === 2) entry.missedPings = 0;
				},
				() => {},
			);
			const result = await Promise.race([
				answer,
				new Promise((_, reject) => {
					timer = setTimeout(() => {
						late = true;
						reject(new Error("ping timeout"));
					}, timeoutMs);
				}),
			]);
			return result === 2;
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Watchdog tick: recycle contexts whose page crashed or went unresponsive
	 * (a hung WebGPU renderer stops answering `evaluate` even between async render
	 * ticks). A briefly-busy page is tolerated for `maxMissedPings` cycles before
	 * recycling. Tracks a browser-wide failure streak so the controller can
	 * restart the container when Chrome is wedged. Returns a small summary.
	 *
	 * Only a context that was really closed counts as reaped. On 2026-12-23 a
	 * CPU Space's page was busy transcribing: every close was skipped, every skip
	 * counted as a failed check, and after three the controller exited. A Space
	 * does not restart itself, so it stayed down until its owner restarted it.
	 */
	async runHealthCheck(timeoutMs) {
		let healthy = 0;
		let reaped = 0;
		for (const [uid, e] of [...this.entries]) {
			if (e.page.isClosed()) {
				if (e.pinned) continue;
				if (await this.close(uid)) reaped++;
				continue;
			}
			if (await this._ping(e, timeoutMs)) {
				e.missedPings = 0;
				// Responsive but useless: recycle it so the slot frees and the
				// next ensure() loads the current bundle. Only once its jobs have
				// drained — an in-flight render already has the code it needs.
				if (
					(await this._bundleStale(e)) &&
					(await this._activeJobs(e)) === 0 &&
					!e.pinned
				) {
					console.warn(
						`[watchdog] ctx ${uid} is running a stale bundle and has stopped claiming jobs — recycling`,
					);
					// A page that would not save keeps its slot: it answered, so it
					// counts as healthy, never as a failed check.
					if (await this.close(uid)) {
						reaped++;
						continue;
					}
				}
				healthy++;
				continue;
			}
			e.missedPings = (e.missedPings ?? 0) + 1;
			// A person's own machine (a host that does not restart its container)
			// always gets the long allowance. Its page takes a job and holds its
			// thread within seconds, on a CPU machine before any read has said
			// "one job": on 2026-12-24 the owner's CPU Space closed such a page a
			// minute into a transcription, about eight attempts in eleven, both a page just
			// opened and one that had sat idle. The cost is a page that really
			// hangs while idle there: it is closed after the long allowance.
			const limit = missedPingLimit(e.lastActiveCount, config.maxMissedPings, config.maxMissedPingsBusy, {
				alwaysLong: !exitRestartsBox(),
			});
			if (e.missedPings === config.maxMissedPings && limit > config.maxMissedPings) {
				console.warn(
					`[watchdog] ctx ${uid} busy on a job and not answering pings — allowing ${limit} missed pings`,
				);
			}
			if (e.missedPings >= limit) {
				if (e.pinned) {
					console.warn(
						`[watchdog] ctx ${uid} unresponsive but pinned (live compositor) — not recycling`,
					);
					continue;
				}
				console.warn(
					`[watchdog] ctx ${uid} unresponsive (${e.missedPings} missed pings) — recycling`,
				);
				// Forced: a page that answers nothing cannot save or report its
				// jobs, and asking it first left the slot held (close skipped)
				// while each skip counted as a failed check. The site retries the
				// job it held once its check-ins stop (lib/mcp/job-staleness.ts).
				if (await this.close(uid, { force: true })) reaped++;
			}
		}

		// Browser-wide health: healthy pings clear the streak; if contexts existed
		// but every one was dead/hung this tick, escalate.
		if (healthy > 0) this.consecutiveHealthFailures = 0;
		else if (reaped > 0) this.consecutiveHealthFailures++;
		else this.consecutiveHealthFailures = 0; // idle pool — nothing to judge

		return {
			healthy,
			reaped,
			live: this.entries.size,
			consecutiveHealthFailures: this.consecutiveHealthFailures,
		};
	}

	/**
	 * True when the browser subsystem looks healthy (for readiness probes).
	 *
	 * Tolerates a single failing tick, which is the difference between "a context
	 * ended" and "Chrome is wedged". Measured on a live node: every context recycle
	 * reaped an entry, that one tick made the instance unready, and SaladCloud pulled it
	 * out of the Container Gateway — so real requests got a gateway 503 for ~25s while
	 * the now-idle pool was perfectly able to launch a fresh context. About 12% of
	 * probes over half an hour. The next tick always cleared it, because an idle pool
	 * resets the streak, which is what made it look like a flap rather than a fault.
	 *
	 * Kept strictly below config.maxBrowserFailures (the exit(1) threshold) so a
	 * genuinely wedged browser still reports unready before it is restarted.
	 */
	isHealthy() {
		return this.consecutiveHealthFailures < UNREADY_AFTER_FAILURES;
	}

	/**
	 * Ensure an online context for `userId`. `authorizeUrl` is required — the
	 * container must not mint tokens (no WORKER_TOKEN_SECRET on rented hosts).
	 * `waitMs`: how long to wait for a job on the page before it opens another pipeline.
	 *
	 * @param {{ userId: string, authorizeUrl?: string | null, pipelineId?: string | null, waitMs?: number }} opts
	 */
	async ensure({ userId, authorizeUrl, pipelineId = null, waitMs = config.admissionWaitMs }) {
		if (authorizeUrl) this._assertAuthorizeUser(userId, authorizeUrl);
		return this._withLock(userId, async () => {
			const existing = this.entries.get(userId);
			if (existing && !existing.page.isClosed()) {
				existing.lastUsed = Date.now();
				if (pipelineId && pipelineId !== existing.pipelineId) {
					if (!authorizeUrl) {
						const err = new Error(
							"authorizeUrl is required to rebind pipeline — this container cannot mint tokens",
						);
						err.status = 400;
						throw err;
					}
					return this._rebind(userId, existing, authorizeUrl, pipelineId, waitMs);
				}
				return existing;
			}
			if (existing) await this._closeForRelaunch(userId);
			if (!authorizeUrl) {
				const err = new Error(
					"authorizeUrl is required — the app mints /worker/authorize; this container cannot",
				);
				err.status = 400;
				throw err;
			}
			return this._launch(userId, authorizeUrl, pipelineId);
		});
	}

	/** The pipeline this user's ordinary page was opened for, or null. */
	pipelineOf(userId) {
		return this.entries.get(userId)?.pipelineId ?? null;
	}

	/**
	 * Open another pipeline in the person's ordinary page. Only that page loads again: the pages
	 * holding their open edits stay. Closing the browser for it took an edit that lived in the
	 * ordinary page with it (2026-12-26), and would put every other edit away for each video run.
	 * A job on the page is finished first; one that outlasts `waitMs` ends in a 503. A page that has
	 * opened that pipeline itself in the meantime (page-active-jobs.mjs) is left as it is.
	 */
	async _rebind(userId, entry, authorizeUrl, pipelineId, waitMs) {
		const deadline = Date.now() + waitMs;
		while (entry.pinned || (await this._activeJobs(entry)) > 0) {
			if (entry.pinned || Date.now() >= deadline) {
				const err = new Error("The page is busy with another pipeline — try again shortly.");
				err.status = 503;
				throw err;
			}
			await new Promise((r) => setTimeout(r, config.admissionPollMs));
		}
		if ((await readOpenPipeline(entry.page)) === pipelineId) {
			entry.pipelineId = pipelineId;
			return entry;
		}
		console.log(`[ctx:${userId}] rebinding pipeline ${entry.pipelineId} → ${pipelineId}`);
		poolEvent("rebind", { userId, from: entry.pipelineId ?? null, to: pipelineId, caller: callerChain() });
		try {
			await openWorkerPage(entry.page, authorizeUrl);
		} catch (e) {
			console.warn(`[ctx:${userId}] the page did not come back, opening the browser again:`, e?.message ?? e);
			await this._closeForRelaunch(userId);
			return this._launch(userId, authorizeUrl, pipelineId);
		}
		entry.pipelineId = pipelineId;
		entry.missedPings = 0;
		entry.lastActiveCount = 0;
		entry.lastUsed = Date.now();
		return entry;
	}

	/**
	 * Close a browser so another can take its place. One that will not close (an export under way,
	 * an edit that did not save) keeps its slot: a second Chrome started on its profile folder.
	 */
	async _closeForRelaunch(userId) {
		if (await this.close(userId)) return;
		const err = new Error("The open browser is still exporting or saving — try again shortly.");
		err.status = 503;
		throw err;
	}

	/**
	 * Ensure a page in this user's context holding `sessionId`'s template.
	 *
	 * Idempotent: an open, live page for that session is returned as-is, because
	 * reloading it would throw away the loaded project the pinned jobs are waiting
	 * for. Past `maxSessionPages` the least-recently-used *idle* session page is
	 * closed — the session itself is not lost, it goes back to being a row the app
	 * can reopen later.
	 *
	 * @param {{ userId: string, authorizeUrl: string, sessionId: string, pipelineId?: string | null, contextAuthorizeUrl?: string | null }} opts
	 */
	async ensureSessionPage({ userId, authorizeUrl, sessionId, pipelineId = null, contextAuthorizeUrl = null }) {
		if (!sessionId) {
			const err = new Error("sessionId is required");
			err.status = 400;
			throw err;
		}
		if (!authorizeUrl) {
			const err = new Error(
				"authorizeUrl is required — the app mints /worker/authorize; this container cannot",
			);
			err.status = 400;
			throw err;
		}
		this._assertAuthorizeUser(userId, authorizeUrl);
		if (contextAuthorizeUrl) this._assertAuthorizeUser(userId, contextAuthorizeUrl);
		return this._withLock(userId, async () => {
			// The session page lives inside the user's context, so the context has to
			// exist first. It also keeps the pool accounting honest: one slot per user,
			// however many templates they hold. A page opened with another user's
			// authorize URL would replace the cookie for every page in this profile.
			//
			// The context's first page is the person's ordinary page, opened with
			// the address that names no session. Opened with the session's own
			// address it became a second copy of that session, which refuses every
			// other job: the person's transcriptions and renders then sat pending
			// behind an editor session (a Space, 2026-12-23). A site from before
			// `contextAuthorizeUrl` sends none, and the old address is used.
			let entry = this.entries.get(userId);
			if (!entry || entry.page.isClosed()) {
				if (entry) await this._closeForRelaunch(userId);
				entry = await this._launch(userId, contextAuthorizeUrl || authorizeUrl, pipelineId);
			}
			entry.lastUsed = Date.now();

			const open = entry.sessionPages.get(sessionId);
			if (open && !open.isClosed()) return open;
			if (open) entry.sessionPages.delete(sessionId);

			await this._evictIdleSessionPages(entry, sessionId);

			const page = await entry.context.newPage();
			page.on("console", (msg) => {
				if (msg.type() === "error") {
					console.warn(`[ctx:${userId}:${sessionId}] page error:`, msg.text());
				}
			});
			watchPage(page, userId, `session:${sessionId}`);
			poolEvent("session-page-open", { userId, sessionId, caller: callerChain() });
			try {
				await page.goto(authorizeUrl, {
					waitUntil: "domcontentloaded",
					timeout: 60_000,
				});
				await page.waitForFunction(() => window.__workerReady === true, null, {
					timeout: config.readyTimeoutMs,
				});
			} catch (e) {
				try {
					await page.close();
				} catch {
					// ignore
				}
				throw e;
			}
			entry.sessionPages.set(sessionId, page);
			console.log(
				`[ctx:${userId}] session ${sessionId} online (${entry.sessionPages.size} session pages)`,
			);
			return page;
		});
	}

	/** Close idle session pages until there is room for one more. */
	async _evictIdleSessionPages(entry, keepSessionId) {
		const max = Math.max(1, config.maxSessionPages ?? 1);
		for (const [sid, page] of [...entry.sessionPages]) {
			if (page.isClosed()) entry.sessionPages.delete(sid);
		}
		while (entry.sessionPages.size >= max) {
			let victim = null;
			for (const [sid, page] of entry.sessionPages) {
				if (sid === keepSessionId) continue;
				// Never pull the project out from under a running job — same rule as
				// context eviction.
				let active = 0;
				try {
					active = await page.evaluate(() => window.__workerActiveJobs || 0);
				} catch {
					active = 0;
				}
				if (active > 0) continue;
				// Ask the page to save and hibernate its session first. Closing it
				// outright would throw away edits that only exist in that realm.
				try {
					await page.evaluate(
						() => window.__parkSession?.() ?? Promise.resolve(true),
					);
				} catch {
					// Park is best effort; the eviction still has to happen.
				}
				victim = sid;
				break;
			}
			if (victim == null) break; // every session page is busy; let the caller wait
			const page = entry.sessionPages.get(victim);
			entry.sessionPages.delete(victim);
			try {
				await page?.close();
			} catch {
				// ignore
			}
			console.log(`[ctx] closed idle session page ${victim}`);
		}
	}

	/** The dev_ ids of the open main pages (diagnostics). */
	deviceIds() {
		return [...this.entries.values()].map((e) => e.deviceId ?? null);
	}

	/** Session ids this box currently holds pages for. */
	/**
	 * Close session pages that parked themselves. The page saves the template and
	 * marks the session hibernated before raising this flag, so the state is
	 * already durable — all that is left here is the memory.
	 *
	 * A job in one of these pages is use of the person's context too: without
	 * that, somebody who only edits looks unused, and is closed as idle or for
	 * the next person.
	 */
	async reapHibernatedSessionPages() {
		for (const [userId, entry] of this.entries) {
			for (const [sid, page] of [...(entry.sessionPages ?? [])]) {
				if (page.isClosed()) {
					entry.sessionPages.delete(sid);
					continue;
				}
				let state = null;
				try {
					state = await page.evaluate(() => ({
						hibernated: window.__sessionHibernated === true,
						working: window.__workerActiveJobs > 0,
					}));
				} catch {
					// The page does not answer: nothing is known, nothing is closed.
				}
				if (state?.working) entry.lastUsed = Date.now();
				if (!state?.hibernated || state.working) continue;
				entry.sessionPages.delete(sid);
				try {
					await page.close();
				} catch {
					// ignore
				}
				console.log(`[ctx:${userId}] session ${sid} hibernated — page closed`);
			}
		}
	}

	heldSessionIds() {
		const ids = [];
		for (const entry of this.entries.values()) {
			for (const [sid, page] of entry.sessionPages ?? []) {
				if (!page.isClosed()) ids.push(sid);
			}
		}
		return ids;
	}

	/**
	 * Tells the open pages that the site leaves this box alone, or that this is over. A page that rests asks for no
	 * work and is not online (app/(embeds)/worker/worker-boot.tsx); told to go on, it looks for work at once.
	 *
	 * `people`: whom the site just named, each with the address that signs their page in. A page is signed in for an
	 * hour after it last said that it is here, and for a day at most (lib/auth/box-session.ts), so one that rested,
	 * or that the site no longer knows, is signed in again before it looks. Until 2026-12-30 a page that was open
	 * for longer than a day claimed nothing any more, and its person's jobs waited here until the box started again.
	 */
	async rest(on, people = []) {
		for (const [userId, e] of [...this.entries]) {
			if (e.page.isClosed()) continue;
			if (!on) {
				const link = people.find((u) => u?.userId === userId)?.authorizeUrl;
				if (link && (e.resting || (await askPage(e.page, () => window.__workerSignedOut === true, null, false)))) {
					await this._signInAgain(userId, e, link);
				}
				if (!e.resting) continue;
			}
			// A page with a job answers that it does not rest, and so does one that an AI app is editing in.
			e.resting = (await askPage(e.page, (value) => window.__workerRest?.(value) ?? false, on, e.resting)) === true;
		}
	}

	/** The address answers with the sign-in, which every page of the context has at once. The page itself is not loaded again: the model in it stays. */
	async _signInAgain(userId, entry, authorizeUrl) {
		try {
			this._assertAuthorizeUser(userId, authorizeUrl);
			const res = await entry.context.request.get(authorizeUrl, { maxRedirects: 0, timeout: 15_000 });
			console.log(`[ctx:${userId}] signed in again (${res.status()})`);
		} catch (e) {
			console.warn(`[ctx:${userId}] sign-in failed:`, e?.message ?? e);
		}
	}

	pin(userId) {
		const e = this.entries.get(userId);
		if (e) e.pinned = true;
	}

	unpin(userId) {
		const e = this.entries.get(userId);
		if (e) e.pinned = false;
	}

	/**
	 * Evaluate in an already-open context. Does not mint/ensure a new page.
	 */
	async evaluateOnExisting(userId, fn, arg) {
		const e = this.entries.get(userId);
		if (!e || e.page.isClosed()) {
			const err = new Error(`no open context for ${userId}`);
			err.status = 409;
			throw err;
		}
		e.lastUsed = Date.now();
		return e.page.evaluate(fn, arg);
	}

	/**
	 * Run `fn(...args)` in the user's page context, ensuring the bridge is ready. The context is
	 * not given to somebody else meanwhile: the page counts a job only once its tools have loaded.
	 */
	async evaluate({ userId, authorizeUrl, pipelineId = null }, fn, arg) {
		const entry = await this.ensure({ userId, authorizeUrl, pipelineId });
		entry.lastUsed = Date.now();
		entry.calls = (entry.calls ?? 0) + 1;
		try {
			await entry.page.waitForFunction(() => window.__workerBridgeReady === true, null, {
				timeout: config.bridgeTimeoutMs,
			});
			return await entry.page.evaluate(fn, arg);
		} finally {
			entry.calls--;
			entry.lastUsed = Date.now();
		}
	}

	async closeIdle({ force = false } = {}) {
		for (const [uid, e] of [...this.entries]) {
			if (e.pinned && !force) continue;
			if (!force && (await this._activeJobs(e)) > 0) continue;
			await this.close(uid, { force });
		}
		this.reapOrphans();
	}

	/** Kill browsers on a pool profile the pool no longer tracks. They hold GPU memory. */
	reapOrphans() {
		const keep = new Set([...this.entries.values()].map((e) => e.dir));
		const killed = killProfileBrowsers(config.profilesRoot, keep);
		for (const browser of killed) {
			console.warn(`[ctx] killed orphan Chrome ${browser.pid} on ${browser.dir}`);
		}
		return killed.length;
	}

	/**
	 * Reload one person's /worker page onto the current app build: its job met a
	 * script file a publish removed (page-language-job.mjs). False with no open page.
	 */
	async reloadPage(userId) {
		const e = this.entries.get(userId);
		if (!e || e.page.isClosed()) return false;
		poolEvent("reload-page", { userId });
		await e.page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
		e.lastUsed = Date.now();
		return true;
	}

	/**
	 * Reload /worker pages so they pick up a newly deployed app bundle.
	 * Skips pinned live-compositor contexts unless force.
	 */
	async reloadPages({ force = false } = {}) {
		poolEvent("reload-pages", { force, contexts: this.entries.size, caller: callerChain() });
		const results = [];
		for (const [uid, e] of [...this.entries]) {
			if (e.pinned && !force) {
				results.push({ userId: uid, ok: false, error: "pinned" });
				continue;
			}
			if (e.page.isClosed()) continue;
			try {
				await e.page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
				// Session pages run the same bundle, so they go stale together. Each
				// reloads back onto its own session: the page URL carries the session id.
				for (const [sid, page] of [...(e.sessionPages ?? [])]) {
					if (page.isClosed()) {
						e.sessionPages.delete(sid);
						continue;
					}
					await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
				}
				e.lastUsed = Date.now();
				results.push({ userId: uid, ok: true });
			} catch (err) {
				results.push({
					userId: uid,
					ok: false,
					error: err?.message ?? String(err),
				});
			}
		}
		return { ok: true, reloaded: results, contexts: this.size() };
	}

	/**
	 * Save every open page before the slot is given away. A page that is
	 * exporting, or that could not save, keeps its slot.
	 */
	async parkUser(userId) {
		const entry = this.entries.get(userId);
		if (!entry) return true;
		const pages = [];
		if (entry.page && !entry.page.isClosed()) pages.push(entry.page);
		for (const page of entry.sessionPages?.values() ?? []) {
			if (page && page !== entry.page && !page.isClosed()) pages.push(page);
		}
		// Timed: a page that does not answer counts as busy and keeps its
		// slot, so a hung page never holds the caller (the drain tick, the
		// idle sweep). The watchdog closes that one by force.
		const busy = async (page) => {
			try {
				return (await readActiveJobs(page)).count > 0;
			} catch {
				return false;
			}
		};
		// Every page is asked before the first is put away: a job in one keeps the others open too.
		for (const page of pages) if (await busy(page)) return false;
		for (const page of pages) {
			if (await busy(page)) return false;
			let parked = true;
			try {
				parked = await withTimeout(
					page.evaluate(() => (window.__parkSession ? window.__parkSession() : true)),
					PARK_TIMEOUT_MS,
					"page park",
				);
			} catch {
				parked = false;
			}
			if (parked === false) return false;
		}
		return true;
	}

	/** True when the context was closed (or was already gone); false when the close was skipped. */
	async close(userId, { force = false } = {}) {
		const entry = this.entries.get(userId);
		if (!entry) return true;
		poolEvent("close", {
			userId,
			force,
			deviceId: entry.deviceId ?? null,
			pageClosed: entry.page?.isClosed?.() ?? null,
			activeJobs: await this._activeJobs(entry),
			sessionPages: entry.sessionPages?.size ?? 0,
			caller: callerChain(),
		});
		if (!force) {
			const parked = await this.parkUser(userId);
			if (!parked) {
				poolEvent("close-skipped", { userId, deviceId: entry.deviceId ?? null });
				console.warn(
					`[ctx:${userId}] close skipped — export in progress or the page did not save`,
				);
				return false;
			}
		}
		if (entry.pinned && !force) {
			console.warn(`[ctx:${userId}] close skipped — pinned (live compositor)`);
			return false;
		}
		this.entries.delete(userId);
		try {
			let closeTimer;
			await Promise.race([
				entry.context.close(),
				new Promise((_, reject) => {
					closeTimer = setTimeout(() => reject(new Error("close timed out after 15s")), 15_000);
				}),
			]).finally(() => clearTimeout(closeTimer));
		} catch (e) {
			console.warn(`[ctx:${userId}] close error:`, e?.message ?? e);
		}
		// A close that threw or hung leaves the browser running with its GPU memory.
		this.reapOrphans();
		// Leave the profile dir on disk so the next launch reuses the warm cache.
		console.log(`[ctx:${userId}] closed (pool size ${this.entries.size})`);
		return true;
	}

	/**
	 * What the watchdog does about a wedged browser on a host that does not
	 * start the container again after an exit (a person's own Space): close
	 * every context by force and kill what is left of Chrome, so the next job
	 * opens a fresh one. Returns how many contexts were closed.
	 */
	async recoverInPlace() {
		const open = this.entries.size;
		poolEvent("recover-in-place", { contexts: open });
		for (const uid of [...this.entries.keys()]) {
			await this.close(uid, { force: true });
		}
		this.reapOrphans();
		this.consecutiveHealthFailures = 0;
		return open;
	}

	async sweepIdle() {
		if (keepsIdlePages()) return;
		const now = Date.now();
		for (const [uid, e] of [...this.entries]) {
			if (e.pinned || e.calls > 0) continue;
			if (now - e.lastUsed <= config.idleMs) continue;
			// Never idle-kill a context that's still draining a render — the relay
			// works autonomously in the page, so bump its clock and keep it alive.
			if ((await this._activeJobs(e)) > 0) {
				e.lastUsed = now;
				continue;
			}
			await this.close(uid);
		}
	}

	async shutdown() {
		poolEvent("shutdown", {
			contexts: this.entries.size,
			gpuMode: getGpuMode(),
			caller: callerChain(),
		});
		for (const uid of [...this.entries.keys()]) {
			await this.close(uid, { force: true });
		}
	}

	/** Wipe a user's on-disk profile (e.g. corrupted cache). */
	async purgeProfile(userId) {
		const dir = join(config.profilesRoot, userId.replace(/[^a-zA-Z0-9_-]/g, "_"));
		await rm(dir, { recursive: true, force: true });
	}
}
