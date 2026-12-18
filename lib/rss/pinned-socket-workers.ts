/**
 * The socket of a pinned request on Cloudflare Workers
 * (lib/rss/pinned-request.ts): `cloudflare:sockets`, opened to a checked
 * address and to nothing else.
 *
 * Why not node:http there, as on Node: workerd's node:http is fetch underneath
 * and refuses the `createConnection` and `lookup` options, and its node:tls
 * does not check the certificate against `servername` (it accepted a
 * certificate for another name in a test), so neither can carry the pin.
 *
 * What holds on Workers, by kind of URL:
 * - http: the socket opens to the checked address itself. The same guarantee
 *   as on Node.
 * - https to an address (https://203.0.113.5/): TLS to that address, the
 *   certificate checked against the address. The same as on Node.
 * - https to a host name: the TCP socket opens to the checked address, then
 *   `startTls({ expectedServerHostname })` runs the handshake with the host
 *   name as the server name and checks the certificate against it. This is
 *   the one way workerd has to keep both the pin and the certificate check,
 *   and workerd marks the option unsupported: where it refuses it (a
 *   TypeError), this throws {@link PinnedTlsUnavailable} and no request is
 *   sent. There is no fallback to a connection by host name: that would
 *   connect to an address nobody checked.
 *
 * Cloudflare itself also refuses sockets to private and local addresses and
 * to its own address ranges (a site behind Cloudflare cannot be reached this
 * way), and to port 25. Those fail as a connection that could not be made.
 */

import { isIP } from "node:net";
import type { ByteDuplex } from "./pinned-http1";
import type { PinnedTarget } from "./pinned-request";

/** The parts of a `cloudflare:sockets` socket used here. */
interface WorkersSocket {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
	opened: Promise<unknown>;
	closed: Promise<void>;
	close(): Promise<void>;
	startTls(options?: { expectedServerHostname?: string }): WorkersSocket;
}

type WorkersConnect = (
	address: { hostname: string; port: number },
	options?: { secureTransport?: "off" | "on" | "starttls"; allowHalfOpen?: boolean },
) => WorkersSocket;

/**
 * This runtime cannot open a TLS connection to a checked address under the
 * host's own name, so an https request to a host name is refused.
 */
export class PinnedTlsUnavailable extends Error {
	constructor(cause: unknown) {
		super(
			"This server cannot make an https request to an address it has checked: its runtime refuses a TLS server name that differs from the address connected to. The request was not sent.",
			{ cause },
		);
		this.name = "PinnedTlsUnavailable";
	}
}

let warned = false;

async function workersConnect(): Promise<WorkersConnect> {
	// Not a module a bundler for Node can resolve, so none is shown its name:
	// the runtime is asked for it, by a name put together when this runs.
	const name = ["cloudflare", "sockets"].join(":");
	const builtin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.(name);
	const mod = (builtin ??
		(await import(/* @vite-ignore */ name))) as {
		connect: WorkersConnect;
	};
	return mod.connect;
}

/** `work`, or the signal's reason as soon as it aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return work;
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
		if (signal.aborted) stop();
	});
}

function quiet(socket: WorkersSocket): WorkersSocket {
	// Both reject when the connection fails; the failure is reported by whoever reads or writes.
	socket.opened.catch(() => {});
	socket.closed.catch(() => {});
	return socket;
}

function shut(socket: WorkersSocket | null): void {
	try {
		socket?.close().catch(() => {});
	} catch {
		// Already closed.
	}
}

/**
 * A socket to one of `target.addresses`, IPv4 first, the next address tried
 * when one cannot be connected to. Nothing is looked up: the runtime is given
 * addresses, never the host name, to connect to.
 */
export async function openPinnedOnWorkers(
	target: PinnedTarget,
	signal?: AbortSignal,
	connectWith?: WorkersConnect,
): Promise<ByteDuplex> {
	for (const { address } of target.addresses) {
		// The pin is only a pin if what is connected to is an address.
		if (!isIP(address)) throw new Error("a checked address is not an IP address");
	}
	const connect = connectWith ?? (await workersConnect());
	const hostIsAddress = isIP(target.hostname) !== 0;
	const ordered = [...target.addresses].sort((a, b) => a.family - b.family);
	let lastError: unknown = new Error("no checked address to connect to");
	for (const { address } of ordered) {
		signal?.throwIfAborted();
		let socket: WorkersSocket | null = null;
		try {
			// An IPv6 address goes in brackets: workerd connects to no bare one.
			const where = { hostname: isIP(address) === 6 ? `[${address}]` : address, port: target.port };
			if (!target.tls) {
				socket = quiet(connect(where, { secureTransport: "off", allowHalfOpen: false }));
			} else if (hostIsAddress) {
				// No server name for an address (RFC 6066); the certificate is checked against the address.
				socket = quiet(connect(where, { secureTransport: "on", allowHalfOpen: false }));
			} else {
				socket = quiet(connect(where, { secureTransport: "starttls", allowHalfOpen: false }));
				await untilAborted(socket.opened, signal);
				let secure: WorkersSocket;
				try {
					secure = socket.startTls({ expectedServerHostname: target.hostname });
				} catch (err) {
					if (err instanceof TypeError) {
						if (!warned) {
							warned = true;
							console.error(
								"[pinned-request] https requests to user-supplied hosts are refused on this runtime: startTls({ expectedServerHostname }) is not supported.",
								err,
							);
						}
						throw new PinnedTlsUnavailable(err);
					}
					throw err;
				}
				socket = quiet(secure);
			}
			await untilAborted(socket.opened, signal);
			const opened = socket;
			return {
				readable: opened.readable,
				writable: opened.writable,
				close: () => shut(opened),
			};
		} catch (err) {
			shut(socket);
			if (err instanceof PinnedTlsUnavailable || signal?.aborted) throw err;
			lastError = err;
		}
	}
	throw lastError;
}
