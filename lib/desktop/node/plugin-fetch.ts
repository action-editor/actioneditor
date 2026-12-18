/**
 * The requests the desktop app makes for a plugin: `fetch`, and the download
 * behind `media.add({ url })`. The rules are lib/desktop/plugin-fetch.ts; this is the part that
 * touches the network and the disk.
 *
 * Everything is decided from what `deps.plugin(id)` answers, which is the
 * main process's own list. Nothing the page sends is believed: not that the
 * plugin is on, not that it may reach an address, not that a file is its own.
 * So a call that skips the editor's broker and comes straight over the bridge
 * meets the same refusals (test/plugin-fetch-engine.test.ts).
 *
 * - Each request goes out through `requestPinned` (lib/rss/pinned-request.ts)
 *   to the addresses that were checked, with no cookies and no agent. A
 *   redirect is answered, never followed there; it is followed here, and the
 *   new address goes through every check again.
 * - `{{secret:name}}` is filled just before each request leaves, for that
 *   request's address alone (lib/desktop/secret-fill.ts). Every log line and
 *   every error goes through `redactSecrets`, and so do the answer's headers
 *   and body.
 * - A file is never part of a call. The editor hands a large body over in
 *   pieces first (`openFile`, `writeFile`), into a file in `deps.dir` that is
 *   then streamed from the disk; a download is written to such a file and
 *   read back in pieces (`readFile`).
 *
 * Node only, no Electron: desktop/src/plugin-fetch.ts gives it the app's
 * list, its secrets and its log.
 */
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { type PinnedConnect, requestPinned } from "../../rss/pinned-request";
import { isPrivateIp } from "../../rss/public-url";
import {
	connectAddresses,
	declaredTooLarge,
	headersForHop,
	heldFileSizeRefusal,
	isHeldFileToken,
	megabytes,
	nextHop,
	PLUGIN_FETCH_LIMITS,
	type PluginFetchLimits,
	type PluginFetchParty,
	type PluginFetchRequest,
	pluginFetchRefusal,
	pluginFetchRequest,
	type ResolvedAddress,
	responseHeadersForPlugin,
} from "../plugin-fetch";
import { networkTargetOf, type PluginManifest } from "../plugin-manifest";
import { fillSecrets, mentionsSecret, redactSecretBytes, redactSecrets } from "../secret-fill";

/** Why a request got no answer. `refused` is the user's permission; the rest are the request's own failure. */
export type PluginFetchErrorCode = "refused" | "failed" | "timeout" | "too_large";

export interface PluginFetchFailure {
	ok: false;
	code: PluginFetchErrorCode;
	error: string;
}

export type PluginFetchAnswer =
	| {
			ok: true;
			status: number;
			statusText: string;
			/** Where the answer came from: the last address after redirects. */
			url: string;
			redirected: boolean;
			headers: Record<string, string>;
			body: Uint8Array;
	  }
	| PluginFetchFailure;

export type PluginDownloadAnswer = { ok: true; file: string; size: number; type: string } | PluginFetchFailure;
export type PluginHeldFileAnswer = { ok: true; file: string } | PluginFetchFailure;
export type PluginFileDone = { ok: true } | PluginFetchFailure;
export type PluginFileRead = { ok: true; bytes: Uint8Array } | PluginFetchFailure;

/** A plugin as the app's own list has it, with the secrets its manifest declares. */
export interface PluginFetchPlugin extends PluginFetchParty {
	manifest: Pick<PluginManifest, "permissions" | "secrets">;
}

export interface PluginFetchDeps {
	/** The app's own record of a plugin, or null when it is not installed. */
	plugin(id: string): PluginFetchPlugin | null;
	/** The ports the app listens on in this launch, beyond the fixed ones. */
	reservedPorts(): readonly number[];
	/** The app's offline test: nothing leaves this computer. */
	offline(): boolean;
	/** A stored secret's value, or null when it was never entered. */
	readSecret(id: string, name: string): string | null;
	/** One line for the app's log. Already free of secrets and of the address's query. */
	log(line: string): void;
	/** The folder files are held in. Only this class writes there. */
	dir: string;
	userAgent?: string;
	/** Stand-ins for the resolver and the socket. Tests only. */
	lookup?: (hostname: string) => Promise<readonly ResolvedAddress[]>;
	connect?: PinnedConnect;
	limits?: Partial<PluginFetchLimits>;
}

interface HeldFile {
	id: string;
	token: string;
	file: string;
	/** `upload`: from the editor, to be sent as a body. `download`: fetched, to be read by the editor. */
	kind: "upload" | "download";
	size: number;
	written: number;
	/** One write at a time, in the order they were asked for. */
	turn: Promise<unknown>;
	/** A request is reading it. */
	inUse: boolean;
	timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Limits of the app's own for one request, in place of the engine's. Only
 * code in the main process passes these (the tool-server client, which lets a
 * tool run longer than a plugin's `fetch`); the bridge's `plugins.fetch` never
 * does, so nothing a page sends can change a limit.
 */
export interface PluginFetchOwnLimits {
	timeoutMs?: number;
	maxResponseBytes?: number;
}

class Refused extends Error {
	constructor(
		readonly code: PluginFetchErrorCode,
		message: string,
	) {
		super(message);
	}
}

const TIMED_OUT = "plugin-fetch-timeout";

function fail(code: PluginFetchErrorCode, error: string): PluginFetchFailure {
	return { ok: false, code, error };
}

function bytesOf(value: unknown): Uint8Array | null {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return null;
}

/** An address for a log line: no query (it can carry a key of the plugin's own making) and no fragment. */
function addressForLog(url: string): string {
	try {
		const parsed = new URL(url);
		const text = `${parsed.origin}${parsed.pathname}`;
		return text.length > 200 ? `${text.slice(0, 200)}…` : text;
	} catch {
		return "(not an address)";
	}
}

/** Why a request failed, in a few words: the code of what went wrong underneath, never a stack. */
function causeWords(err: unknown): string {
	let at: unknown = err;
	for (let depth = 0; depth < 4 && at instanceof Error; depth++) {
		const code = (at as { code?: unknown }).code;
		if (typeof code === "string" && code) return code;
		if (!(at.cause instanceof Error)) return at.message;
		at = at.cause;
	}
	return at instanceof Error ? at.message : String(err);
}

export class PluginFetchEngine {
	private readonly limits: PluginFetchLimits;
	private readonly held = new Map<string, HeldFile>();
	/** Places each plugin has reached in this launch: the first request to each is written to the log. */
	private readonly reached = new Set<string>();
	private failuresLogged = 0;

	constructor(private readonly deps: PluginFetchDeps) {
		this.limits = { ...PLUGIN_FETCH_LIMITS, ...deps.limits };
	}

	// ---------------------------------------------------------------- the two calls

	/** `fetch`: one request for a plugin, redirects followed, the answer held in memory up to the limit. */
	async fetch(id: string, raw: unknown, own: PluginFetchOwnLimits = {}): Promise<PluginFetchAnswer> {
		const parsed = pluginFetchRequest(raw, this.limits);
		if (!parsed.ok) return fail("failed", parsed.error);
		const outcome = await this.run(id, parsed.request, "memory", own);
		if (!outcome.ok) return outcome;
		return {
			ok: true,
			status: outcome.status,
			statusText: outcome.statusText,
			url: outcome.url,
			redirected: outcome.redirected,
			headers: outcome.headers,
			body: outcome.body ?? new Uint8Array(0),
		};
	}

	/**
	 * `media.add({ url })`: fetch a file into a held file for the editor to
	 * read. The same rules as `fetch`, a GET with no body, a larger limit, and
	 * the plugin must also hold `media.import`.
	 */
	async download(id: string, raw: unknown): Promise<PluginDownloadAnswer> {
		// An address and nothing else. No headers, so no `{{secret:…}}`: the file becomes media the plugin can
		// open and read, and a key a server repeated into it would be a way to read the key.
		const { url } = (raw && typeof raw === "object" ? raw : {}) as { url?: unknown };
		const parsed = pluginFetchRequest({ url, method: "GET" }, this.limits);
		if (!parsed.ok) return fail("failed", parsed.error);
		const party = this.deps.plugin(id);
		if (party?.enabled && !this.granted(party, "media.import")) return fail("refused", 'This plugin does not have the "media.import" permission.');
		const outcome = await this.run(id, parsed.request, "file");
		if (!outcome.ok) return outcome;
		if (!outcome.file) return fail("failed", "The file could not be kept.");
		return { ok: true, file: outcome.file.token, size: outcome.file.size, type: outcome.headers["content-type"] ?? "" };
	}

	// ---------------------------------------------------------------- held files

	/** The editor is about to hand over a file of `size` bytes to be sent as a body. */
	async openFile(id: string, raw: unknown): Promise<PluginHeldFileAnswer> {
		const party = this.deps.plugin(id);
		if (!party) return fail("refused", "That plugin is not installed.");
		if (!party.enabled) return fail("refused", "That plugin is switched off.");
		// A file is held only to be sent, so only for a plugin that may send to somewhere.
		if (!party.grants.some((grant) => grant.startsWith("network:") && (party.manifest.permissions as readonly string[]).includes(grant))) {
			return fail("refused", "This plugin does not have a network permission.");
		}
		const size = (raw && typeof raw === "object" ? (raw as { size?: unknown }).size : undefined) as unknown;
		const refusal = heldFileSizeRefusal(size, this.limits.maxFileBodyBytes);
		if (refusal) return fail("too_large", refusal);
		if (this.heldBy(id).length >= this.limits.maxHeldFiles) return fail("failed", "Too many files are waiting to be sent. Wait for one to finish.");
		try {
			const held = await this.hold(id, "upload", size as number);
			return { ok: true, file: held.token };
		} catch (err) {
			this.logFailure(`${id}: a file could not be held: ${causeWords(err)}`);
			return fail("failed", "The file could not be kept on this computer.");
		}
	}

	/** The next piece of a file being handed over. Pieces arrive in order. */
	writeFile(id: string, token: unknown, chunk: unknown): Promise<PluginFileDone> {
		const held = this.mine(id, token, "upload");
		if (!held || held.inUse) return Promise.resolve(fail("failed", "That is not a file the app holds for this plugin."));
		const bytes = bytesOf(chunk);
		if (!bytes || bytes.byteLength === 0) return Promise.resolve(fail("failed", "That is not a piece of a file."));
		if (bytes.byteLength > this.limits.chunkBytes) return Promise.resolve(fail("too_large", "That piece is too large."));
		const next = held.turn.then(async (): Promise<PluginFileDone> => {
			if (this.held.get(held.token) !== held) return fail("failed", "That is not a file the app holds for this plugin.");
			if (held.written + bytes.byteLength > held.size) return fail("too_large", "More was sent than the file's size.");
			try {
				await fsp.appendFile(held.file, bytes);
			} catch (err) {
				this.drop(held);
				this.logFailure(`${id}: a held file could not be written: ${causeWords(err)}`);
				return fail("failed", "The file could not be kept on this computer.");
			}
			held.written += bytes.byteLength;
			this.touch(held);
			return { ok: true };
		});
		held.turn = next.catch(() => undefined);
		return next;
	}

	/** A piece of a downloaded file, for the editor to put together. */
	async readFile(id: string, token: unknown, offset: unknown, length: unknown): Promise<PluginFileRead> {
		const held = this.mine(id, token, "download");
		if (!held) return fail("failed", "That is not a file the app holds for this plugin.");
		if (typeof offset !== "number" || typeof length !== "number" || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) return fail("failed", "That is not a piece of a file.");
		if (offset < 0 || length <= 0 || length > this.limits.chunkBytes || offset + length > held.size) return fail("failed", "That is not a piece of a file.");
		try {
			const handle = await fsp.open(held.file, "r");
			try {
				const bytes = new Uint8Array(length);
				const { bytesRead } = await handle.read(bytes, 0, length, offset);
				this.touch(held);
				return { ok: true, bytes: bytesRead === length ? bytes : bytes.subarray(0, bytesRead) };
			} finally {
				await handle.close();
			}
		} catch (err) {
			this.logFailure(`${id}: a held file could not be read: ${causeWords(err)}`);
			return fail("failed", "The file could not be read.");
		}
	}

	/** The editor is done with a file (or gave up on it). */
	closeFile(id: string, token: unknown): PluginFileDone {
		const held = isHeldFileToken(token) ? this.held.get(token) : undefined;
		if (held && held.id === id && !held.inUse) this.drop(held);
		return { ok: true };
	}

	/** A plugin was switched off or removed: what was held for it goes. */
	forget(id: string): void {
		for (const held of this.heldBy(id)) if (!held.inUse) this.drop(held);
	}

	/** At start and at quit: nothing held outlives a launch. Only files this class names are removed. */
	clear(): void {
		for (const held of [...this.held.values()]) this.drop(held);
		let names: string[] = [];
		try {
			names = fs.readdirSync(this.deps.dir);
		} catch {
			return;
		}
		for (const name of names) {
			if (!isHeldFileToken(name)) continue;
			try {
				fs.unlinkSync(path.join(this.deps.dir, name));
			} catch {
				/* gone already */
			}
		}
	}

	get heldCount(): number {
		return this.held.size;
	}

	private heldBy(id: string): HeldFile[] {
		return [...this.held.values()].filter((held) => held.id === id);
	}

	private mine(id: string, token: unknown, kind: HeldFile["kind"]): HeldFile | null {
		if (!isHeldFileToken(token)) return null;
		const held = this.held.get(token);
		return held && held.id === id && held.kind === kind ? held : null;
	}

	private async hold(id: string, kind: HeldFile["kind"], size: number): Promise<HeldFile> {
		await fsp.mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
		const token = randomBytes(16).toString("hex");
		const file = path.join(this.deps.dir, token);
		// `wx`: a new file, readable by this user alone.
		await fsp.writeFile(file, new Uint8Array(0), { mode: 0o600, flag: "wx" });
		const held: HeldFile = { id, token, file, kind, size, written: 0, turn: Promise.resolve(), inUse: false, timer: null };
		this.held.set(token, held);
		this.touch(held);
		return held;
	}

	/** Used again: its time to lie unused starts over. */
	private touch(held: HeldFile): void {
		if (held.timer) clearTimeout(held.timer);
		held.timer = setTimeout(() => {
			if (held.inUse) this.touch(held);
			else this.drop(held);
		}, this.limits.heldFileIdleMs);
		held.timer.unref?.();
	}

	private drop(held: HeldFile): void {
		if (held.timer) clearTimeout(held.timer);
		held.timer = null;
		if (this.held.get(held.token) === held) this.held.delete(held.token);
		fs.unlink(held.file, () => undefined);
	}

	// ---------------------------------------------------------------- one request

	private granted(party: PluginFetchPlugin, permission: string): boolean {
		return (party.manifest.permissions as readonly string[]).includes(permission) && party.grants.includes(permission);
	}

	private logFailure(line: string): void {
		if (this.failuresLogged >= 100) return;
		this.failuresLogged++;
		this.deps.log(line);
	}

	private async lookup(hostname: string): Promise<readonly ResolvedAddress[]> {
		if (this.deps.lookup) return this.deps.lookup(hostname);
		return dnsLookup(hostname, { all: true, verbatim: true });
	}

	private async run(
		id: string,
		request: PluginFetchRequest,
		sink: "memory" | "file",
		own: PluginFetchOwnLimits = {},
	): Promise<
		| { ok: true; status: number; statusText: string; url: string; redirected: boolean; headers: Record<string, string>; body: Uint8Array | null; file: HeldFile | null }
		| PluginFetchFailure
	> {
		/** Every secret value read for this request, so nothing that leaves this function can show one. */
		const values = new Set<string>();
		const clean = (text: string) => redactSecrets(text, [...values]);
		const what = `${id}: ${sink === "file" ? "download" : "fetch"} ${request.method}`;

		let body = request.body;
		let upload: HeldFile | null = null;
		let url = request.url;
		let method = request.method;
		let headers = request.headers;

		const controller = new AbortController();
		const streaming = sink === "file" || body?.kind === "file";
		const expire = () => controller.abort(new Error(TIMED_OUT));
		// Sending or receiving a file: 30 s from the last byte that moved, and a limit on the whole.
		let idle: ReturnType<typeof setTimeout> | null = null;
		const moved = () => {
			if (!streaming) return;
			if (idle) clearTimeout(idle);
			idle = setTimeout(expire, this.limits.timeoutMs);
		};
		const whole = setTimeout(expire, streaming ? this.limits.streamTotalMs : (own.timeoutMs ?? this.limits.timeoutMs));
		moved();

		try {
			if (body?.kind === "file") {
				const held = this.mine(id, body.file, "upload");
				if (!held || held.inUse) throw new Refused("failed", "That is not a file the app holds for this plugin.");
				// Every piece asked for has been written before the file is read.
				await held.turn;
				held.inUse = true;
				// From here it goes when this request ends, sent or not.
				upload = held;
				if (held.written !== held.size) throw new Refused("failed", "The file was not handed over whole.");
			}

			for (let hop = 0; ; hop++) {
				// Asked for the first address and again for every one a redirect names, from the app's own list.
				const party = this.deps.plugin(id);
				const refusal = pluginFetchRefusal({ party, url, reservedPorts: this.deps.reservedPorts(), offline: this.deps.offline() });
				if (refusal || !party) throw new Refused(refusal?.code ?? "refused", hop > 0 && refusal ? `${refusal.error} (The request was redirected there.)` : (refusal?.error ?? "That plugin is not installed."));
				const text = body?.kind === "text" ? body.text : undefined;
				const asksForSecret = Object.values(headers).some(mentionsSecret) || (text !== undefined && mentionsSecret(text));
				if (asksForSecret && !this.granted(party, "secrets")) throw new Refused("refused", 'This plugin does not have the "secrets" permission.');
				// Filled for this address alone: a secret is not carried to a host it was not declared for.
				const filled = fillSecrets(
					{ url, headers, body: text },
					{
						specs: party.manifest.secrets,
						read: (name) => {
							const value = this.deps.readSecret(id, name);
							if (value) values.add(value);
							return value;
						},
					},
				);
				if (!filled.ok) throw new Refused(filled.code === "unset" || filled.code === "malformed" || filled.code === "value" ? "failed" : "refused", filled.error);

				const parsed = new URL(url);
				const target = networkTargetOf(parsed);
				if (!target) throw new Refused("refused", "This plugin has no permission to send a request there.");
				const resolved = target.kind === "host" ? await this.untilAborted(this.lookup(target.host).catch(() => null), controller.signal) : null;
				// Before any socket opens: a name that answers a private address is not connected to.
				const where = connectAddresses(parsed, target, resolved, isPrivateIp);
				if (!where.ok) throw new Refused("refused", where.error);

				const send: Record<string, string> = { "user-agent": this.deps.userAgent ?? "ActionEditor-Plugin", ...filled.headers };
				let payload: string | Uint8Array | fs.ReadStream | Transform | undefined;
				if (body?.kind === "text") {
					payload = Buffer.from(typeof filled.body === "string" ? filled.body : body.text, "utf8");
					send["content-length"] = String((payload as Buffer).byteLength);
					send["content-type"] ??= "text/plain;charset=UTF-8";
				} else if (body?.kind === "bytes") {
					payload = body.bytes;
					send["content-length"] = String(body.bytes.byteLength);
				} else if (body?.kind === "file" && upload) {
					send["content-length"] = String(upload.size);
					send["content-type"] ??= "application/octet-stream";
					const counter = new Transform({
						transform(chunk, _encoding, done) {
							moved();
							done(null, chunk);
						},
					});
					payload = fs.createReadStream(upload.file).on("error", (err) => counter.destroy(err)).pipe(counter);
				} else if (method !== "GET" && method !== "HEAD") {
					send["content-length"] = "0";
				}

				const res = await requestPinned(
					parsed,
					{ addresses: where.addresses, port: where.port, hostname: parsed.hostname.replace(/^\[|\]$/g, ""), tls: where.tls },
					{ method, headers: send, body: payload, signal: controller.signal },
					this.deps.connect,
				);
				moved();

				const next = nextHop({ url, method, status: res.status, location: res.headers.get("location"), hop, maxRedirects: this.limits.maxRedirects });
				if (next.kind === "refuse") {
					await res.body?.cancel().catch(() => undefined);
					throw new Refused("failed", next.error);
				}
				if (next.kind === "follow") {
					// An unread body would hold its socket open.
					await res.body?.cancel().catch(() => undefined);
					headers = headersForHop(headers, next);
					if (!next.keepBody) body = null;
					url = next.url;
					method = next.method;
					continue;
				}

				const answerHeaders = responseHeadersForPlugin(res.headers as unknown as Iterable<[string, string]>);
				for (const name of Object.keys(answerHeaders)) answerHeaders[name] = clean(answerHeaders[name]);
				const place = `${id} ${target.kind === "host" ? target.host : target.kind === "local" ? `local:${target.port}` : `lan:${target.host}:${target.port}`}`;
				if (!this.reached.has(place)) {
					this.reached.add(place);
					const used = filled.used.length ? `, with ${filled.used.map((name) => `{{secret:${name}}}`).join(", ")} filled in` : "";
					this.deps.log(clean(`${what} ${addressForLog(url)} answered ${res.status}${used} (later requests there are not listed)`));
				}

				if (sink === "file") {
					if (!res.ok) {
						await res.body?.cancel().catch(() => undefined);
						throw new Refused("failed", `The address answered ${res.status}, so there is no file to add.`);
					}
					const file = await this.receive(id, res, moved);
					return { ok: true, status: res.status, statusText: res.statusText, url, redirected: hop > 0, headers: answerHeaders, body: null, file };
				}
				const bytes = await this.readCapped(res, own.maxResponseBytes ?? this.limits.maxResponseBytes, moved);
				return {
					ok: true,
					status: res.status,
					statusText: clean(res.statusText),
					url,
					redirected: hop > 0,
					headers: answerHeaders,
					// A server that repeats the key back must not be how the plugin reads it.
					body: values.size ? redactSecretBytes(bytes, [...values]) : bytes,
					file: null,
				};
			}
		} catch (err) {
			const timedOut = controller.signal.aborted && (controller.signal.reason as Error | undefined)?.message === TIMED_OUT;
			const failure =
				err instanceof Refused
					? fail(err.code, clean(err.message))
					: timedOut
						? fail("timeout", "The request took too long.")
						: fail("failed", clean(`The request could not be made (${causeWords(err)}).`));
			this.logFailure(clean(`${what} ${addressForLog(url)} ${failure.code === "refused" ? "refused" : "failed"}: ${failure.error}`));
			return failure;
		} finally {
			clearTimeout(whole);
			if (idle) clearTimeout(idle);
			// A body file is for one request: sent or not, it goes.
			if (upload) {
				upload.inUse = false;
				this.drop(upload);
			}
		}
	}

	/** `work`, or a rejection as soon as the signal aborts: a lookup cannot be stopped, only no longer waited for. */
	private untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const stop = () => reject(signal.reason);
			signal.addEventListener("abort", stop, { once: true });
			work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
			if (signal.aborted) stop();
		});
	}

	private async readCapped(res: Response, maxBytes: number, moved: () => void): Promise<Uint8Array> {
		const tooLarge = () => new Refused("too_large", `The answer is larger than ${megabytes(maxBytes)}, the most a plugin's request can read.`);
		if (declaredTooLarge(res.headers.get("content-length"), maxBytes)) {
			await res.body?.cancel().catch(() => undefined);
			throw tooLarge();
		}
		if (!res.body) return new Uint8Array(0);
		const reader = res.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw tooLarge();
			}
			chunks.push(value);
			moved();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return merged;
	}

	/** Write an answer's body to a held file, up to the download limit. */
	private async receive(id: string, res: Response, moved: () => void): Promise<HeldFile> {
		const maxBytes = this.limits.maxDownloadBytes;
		const tooLarge = () => new Refused("too_large", `The file is larger than ${megabytes(maxBytes)}, the most a plugin can add from an address.`);
		if (declaredTooLarge(res.headers.get("content-length"), maxBytes)) {
			await res.body?.cancel().catch(() => undefined);
			throw tooLarge();
		}
		if (!res.body) throw new Refused("failed", "The address answered with no file.");
		if (this.heldBy(id).length >= this.limits.maxHeldFiles) {
			await res.body.cancel().catch(() => undefined);
			throw new Refused("failed", "Too many files are waiting. Wait for one to finish.");
		}
		const held = await this.hold(id, "download", 0);
		held.inUse = true;
		const reader = res.body.getReader();
		try {
			const handle = await fsp.open(held.file, "a");
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					if (!value) continue;
					held.written += value.byteLength;
					if (held.written > maxBytes) throw tooLarge();
					await handle.write(value);
					moved();
				}
			} finally {
				await handle.close();
			}
			if (held.written === 0) throw new Refused("failed", "The address answered with an empty file.");
			held.size = held.written;
			held.inUse = false;
			this.touch(held);
			return held;
		} catch (err) {
			await reader.cancel().catch(() => undefined);
			held.inUse = false;
			this.drop(held);
			throw err;
		}
	}
}
