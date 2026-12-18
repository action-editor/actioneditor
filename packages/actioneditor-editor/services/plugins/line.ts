/**
 * One plugin's message line, the editor's end. The broker makes one of these per frame and feeds it what
 * arrives on that frame's MessagePort; who is speaking is the port, never a
 * name inside a message.
 *
 * What travels:
 *
 *   plugin → editor   { id, method, params }          a call
 *   editor → plugin   { id, result } | { id, error }  its answer
 *   editor → plugin   { req, event, params }          the editor asks (a ping, "run this command")
 *   plugin → editor   { res, result } | { res, error } the answer to that
 *   plugin → editor   { res, part }                    a piece before the answer, for a request that takes pieces
 *   editor → plugin   { event, params }               news, no answer wanted
 *   plugin → editor   { ready: 1 }                    the plugin's script has the port
 *
 * Every call is checked here before anything runs: it must be a row of the
 * call table, the user must have approved that row's permission, and it must
 * be within the size, rate and time limits. A refusal is answered and
 * reported (`refused`), so the Plugins tab can show it.
 *
 * Pure: no DOM, no stores. Tested in test/plugin-line.test.ts.
 */
import {
	approximateSize,
	isCallGranted,
	isPluginMethod,
	PLUGIN_CALL_LIMITS,
	PLUGIN_STAGE_BUILT,
	type PluginCallLimits,
	type PluginMethod,
	pluginCallSpec,
} from "./call-table";

export type PluginCallErrorCode =
	/** The user has not approved what the call needs. */
	| "refused"
	/** No such call. */
	| "unknown"
	/** A call this version of the editor does not answer yet. */
	| "unavailable"
	| "too_large"
	| "rate"
	| "timeout"
	/** The call ran and failed; the message says why. */
	| "failed";

export interface PluginCallError {
	code: PluginCallErrorCode;
	message: string;
}

export type PluginCallHandler = (params: unknown) => unknown | Promise<unknown>;
export type PluginCallHandlers = Partial<Record<PluginMethod, PluginCallHandler>>;

/** An error a handler throws to choose the code the plugin sees. Anything else thrown is `failed`. */
export class PluginCallFailure extends Error {
	constructor(
		readonly code: PluginCallErrorCode,
		message: string,
	) {
		super(message);
		this.name = "PluginCallFailure";
	}
}

export interface PluginLineDeps {
	/** What the user has approved, read at each call: a permission taken back stops working at once. */
	grants: () => readonly string[];
	handlers: PluginCallHandlers;
	/** Send to the plugin. May throw when the value cannot be sent. */
	post: (message: unknown) => void;
	/** A call was refused. The text is null for the repeats of a flood, which are answered and counted but not written down. */
	refused?: (text: string | null) => void;
	/** Something worth a line in the plugin's log that is not a refusal (a call that timed out, one not built yet). */
	note?: (text: string) => void;
	/** The plugin's script answered with the port in hand. */
	ready?: () => void;
	limits?: PluginCallLimits;
	now?: () => number;
}

const MESSAGE_MAX = 500;

function errorText(err: unknown): string {
	const text = err instanceof Error ? err.message : String(err);
	return text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX)}…` : text;
}

function isCallId(value: unknown, maxLength: number): value is string | number {
	if (typeof value === "number") return Number.isFinite(value);
	return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

export class PluginLine {
	private readonly limits: PluginCallLimits;
	private readonly now: () => number;
	private tokens: number;
	private refilledAt: number;
	private inFlight = 0;
	private closed = false;
	private floodLoggedAt = Number.NEGATIVE_INFINITY;
	private nextRequest = 1;
	private readonly waiting = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; onPart?: (part: unknown) => void }
	>();
	/** Calls refused since the line opened, the uncounted repeats of a flood included. */
	refusedCount = 0;

	constructor(private readonly deps: PluginLineDeps) {
		this.limits = deps.limits ?? PLUGIN_CALL_LIMITS;
		this.now = deps.now ?? Date.now;
		this.tokens = this.limits.burst;
		this.refilledAt = this.now();
	}

	/** Whatever arrived on the port. Never throws. */
	receive(data: unknown): void {
		if (this.closed) return;
		if (!data || typeof data !== "object" || Array.isArray(data)) {
			this.refuse(null, "refused", "That message is not a call.", "sent a message that is not a call");
			return;
		}
		const message = data as Record<string, unknown>;
		if (message.ready === 1 && message.id === undefined) {
			this.deps.ready?.();
			return;
		}
		if (typeof message.res === "number" && message.id === undefined) {
			if (message.part !== undefined && message.result === undefined && message.error === undefined) this.parted(message.res, message.part);
			else this.answered(message.res, message);
			return;
		}
		if (!isCallId(message.id, this.limits.maxIdLength) || typeof message.method !== "string") {
			this.refuse(null, "refused", "That message is not a call.", "sent a message that is not a call");
			return;
		}
		void this.call(message.id, message.method, message.params);
	}

	/**
	 * Ask the plugin something and wait for its answer. Rejects when it does not come in time or the line closes.
	 * With `onPart`, the pieces the plugin sends before its answer (`{ res, part }`) are handed over as they
	 * arrive; without it, and once the request has ended, a piece is dropped. The pieces are untrusted and
	 * unlimited here: whoever takes them counts them.
	 */
	request(event: string, params: unknown, timeoutMs: number, onPart?: (part: unknown) => void): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("The plugin is not running."));
		const req = this.nextRequest++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting.delete(req);
				reject(new Error("The plugin did not answer."));
			}, timeoutMs);
			this.waiting.set(req, { resolve, reject, timer, onPart });
			try {
				this.deps.post({ req, event, params });
			} catch (err) {
				clearTimeout(timer);
				this.waiting.delete(req);
				reject(new Error(errorText(err)));
			}
		});
	}

	/** Tell the plugin something. No answer is wanted. */
	emit(event: string, params?: unknown): void {
		if (this.closed) return;
		try {
			this.deps.post({ event, params });
		} catch {
			/* the port is gone */
		}
	}

	/** The frame is gone. Nothing more is sent, and whoever waits for the plugin is told. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const [, wait] of this.waiting) {
			clearTimeout(wait.timer);
			wait.reject(new Error("The plugin is not running."));
		}
		this.waiting.clear();
	}

	/** A piece for a request that is still open. One for a request that ended, or that takes none, is dropped. */
	private parted(req: number, part: unknown): void {
		const onPart = this.waiting.get(req)?.onPart;
		if (!onPart) return;
		try {
			onPart(part);
		} catch {
			/* the taker's own failure; the request goes on */
		}
	}

	private answered(req: number, message: Record<string, unknown>): void {
		const wait = this.waiting.get(req);
		if (!wait) return;
		this.waiting.delete(req);
		clearTimeout(wait.timer);
		if (message.error !== undefined && message.error !== null) {
			const error = message.error as { message?: unknown };
			wait.reject(new Error(errorText(typeof error === "object" && typeof error.message === "string" ? error.message : message.error)));
		} else wait.resolve(message.result);
	}

	private takeToken(): boolean {
		const now = this.now();
		const elapsed = Math.max(0, now - this.refilledAt);
		this.tokens = Math.min(this.limits.burst, this.tokens + (elapsed / 1000) * this.limits.perSecond);
		this.refilledAt = now;
		if (this.tokens < 1) return false;
		this.tokens -= 1;
		return true;
	}

	private send(message: unknown): void {
		if (this.closed) return;
		this.deps.post(message);
	}

	private refuse(id: string | number | null, code: PluginCallErrorCode, message: string, logText: string | null): void {
		this.refusedCount++;
		this.deps.refused?.(logText);
		if (id === null) return;
		try {
			this.send({ id, error: { code, message } satisfies PluginCallError });
		} catch {
			/* the port is gone */
		}
	}

	private async call(id: string | number, method: string, params: unknown): Promise<void> {
		// The rate first: a flood costs the editor nothing but this subtraction.
		if (!this.takeToken() || this.inFlight >= this.limits.maxInFlight) {
			// One line a second, however many calls are turned away.
			const now = this.now();
			const write = now - this.floodLoggedAt >= 1000;
			if (write) this.floodLoggedAt = now;
			this.refuse(id, "rate", "Too many calls at once. Wait and try again.", write ? "refused calls: too many at once" : null);
			return;
		}
		if (!isPluginMethod(method)) {
			this.refuse(id, "unknown", "There is no call with that name.", `refused "${method.slice(0, 60)}": no such call`);
			return;
		}
		const spec = pluginCallSpec(method);
		if (!isCallGranted(spec.permission, this.deps.grants())) {
			const needs = spec.permission === "network" ? "a network permission" : `the "${spec.permission}" permission`;
			this.refuse(id, "refused", `This plugin does not have ${needs}.`, `refused ${method}: the plugin does not have ${needs}`);
			return;
		}
		if (approximateSize(params, this.limits.maxCallBytes, { blobs: !spec.blobs }) > this.limits.maxCallBytes) {
			this.refuse(id, "too_large", "The call is too large.", `refused ${method}: the call is too large`);
			return;
		}
		const handler = this.deps.handlers[method];
		if (spec.stage > PLUGIN_STAGE_BUILT || !handler) {
			this.deps.note?.(`${method} is not available yet`);
			this.reply(id, { code: "unavailable", message: `"${method}" is not yet available in this version of Action Editor.` });
			return;
		}
		this.inFlight++;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeoutMs = spec.timeoutMs ?? this.limits.callMs;
			const result = await Promise.race([
				Promise.resolve().then(() => handler(params)),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new PluginCallFailure("timeout", `"${method}" took too long.`)), timeoutMs);
				}),
			]);
			this.reply(id, null, result);
		} catch (err) {
			const code = err instanceof PluginCallFailure ? err.code : "failed";
			if (code === "timeout") this.deps.note?.(`${method} took too long and was given up on`);
			// A handler refuses too (a tool a plugin may not run): counted and written down like a missing grant.
			if (code === "refused") {
				this.refusedCount++;
				this.deps.refused?.(`refused ${method}: ${errorText(err)}`);
			}
			this.reply(id, { code, message: errorText(err) });
		} finally {
			if (timer) clearTimeout(timer);
			this.inFlight--;
		}
	}

	private reply(id: string | number, error: PluginCallError | null, result?: unknown): void {
		try {
			this.send(error ? { id, error } : { id, result });
		} catch (err) {
			// The answer itself could not be sent (it held something a message cannot carry).
			try {
				this.send({ id, error: { code: "failed", message: errorText(err) } satisfies PluginCallError });
			} catch {
				/* the port is gone */
			}
		}
	}
}
