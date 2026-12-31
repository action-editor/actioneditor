/**
 * Clore.ai marketplace client.
 * Header: `auth: <key>`. Rate limits: ~1 req/s, 1 create_order / 5s.
 */

const DEFAULT_BASE = "https://api.clore.ai/v1";
/** A request without an answer ends after this long: the caller has other accounts to look after. */
const REQUEST_MS = 20_000;

/** Worker HTTP + SSH. Clore replaces the ports object; 3000 must stay mapped. */
export const CLORE_WORKER_PORTS = {
	"22": "tcp",
	"3000": "http",
} as const;

/** Public OpenSSH line only. Rejects PEMs and the 32-char password/token mix-up. */
export function parseCloreSshPublicKey(
	raw: string | null | undefined,
): string | null {
	const k = (raw ?? "").trim();
	if (!k) return null;
	if (k.includes("PRIVATE KEY") || k.includes("BEGIN ")) return null;
	if (k.length > 3072) return null;
	if (
		!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh.com)\s+\S/.test(
			k,
		)
	) {
		return null;
	}
	return k;
}

/**
 * Clore `ssh_password`: 8–32 chars, letters, digits, whitespace and `-=.@+/`.
 * Whitespace is refused here so the stored value pastes cleanly.
 */
export const CLORE_SSH_PASSWORD_RE = /^[A-Za-z0-9\-=.@+/]{8,32}$/;

export function parseCloreSshPassword(raw: string | null | undefined): string | null {
	const p = (raw ?? "").trim();
	return CLORE_SSH_PASSWORD_RE.test(p) ? p : null;
}

export class CloreApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly body: unknown,
		/** The request it answers ("/create_order"), and whether Clore answered it with a no. */
		readonly path = "",
		readonly refused = false,
	) {
		super(message);
		this.name = "CloreApiError";
	}
}

/**
 * Whether this error means that Clore made no order: it answered create_order, and refused (an empty
 * balance, a server taken meanwhile). After any other error there may be one: no answer came, Clore had a
 * fault of its own, or its list does not show the order yet.
 */
export function cloreRefusedOrder(e: unknown): boolean {
	return e instanceof CloreApiError && e.path === "/create_order" && e.refused;
}

export interface CloreNet {
	up?: number;
	down?: number;
	cc?: string;
}

export interface CloreSpecs {
	gpu?: string;
	gpuram?: number;
	ram?: number;
	cpu?: string;
	disk?: string;
	net?: CloreNet;
}

export interface ClorePrice {
	usd?: { on_demand_usd?: number; spot_usd?: number };
	on_demand?: number;
	spot?: number;
}

export interface CloreOffer {
	id: number;
	specs?: CloreSpecs;
	gpu_array?: Array<{ name?: string; mem?: number }>;
	reliability?: number;
	rating?: number;
	cuda_version?: string;
	mrl?: number;
	price?: ClorePrice;
	image?: string;
}

export interface CloreOrder {
	id: number;
	server?: number;
	/** Marketplace server id; Clore my_orders names this `si`. */
	si?: number;
	image?: string;
	online?: boolean;
	http_pub?: string;
	http_port?: number;
	pub_cluster?: string | string[];
	tcp_ports?: Record<string, number> | Array<{ src?: number; dest?: number }>;
	mrl?: number;
	env?: Record<string, string> | string;
	created?: string;
	price?: number;
	expired?: boolean;
}

export interface CloreWallet {
	balance?: number;
	currency?: string;
	name?: string;
}

type Clock = () => number;
type Sleeper = (ms: number) => Promise<void>;

export class CloreClient {
	private lastReq = 0;
	private lastCreate = 0;

	constructor(
		private readonly apiKey: string,
		private readonly baseUrl = DEFAULT_BASE,
		private readonly now: Clock = Date.now,
		private readonly sleep: Sleeper = (ms) =>
			new Promise((r) => setTimeout(r, ms)),
	) {}

	private async throttle(kind: "get" | "create"): Promise<void> {
		// Clore: 1 req/s globally, plus 5s between create_order calls.
		const minGet = this.lastReq + 1000;
		const minCreate = kind === "create" ? this.lastCreate + 5000 : 0;
		const wait = Math.max(minGet, minCreate) - this.now();
		if (wait > 0) await this.sleep(wait);
		const t = this.now();
		this.lastReq = t;
		if (kind === "create") this.lastCreate = t;
	}

	private async request(
		path: string,
		init: RequestInit & { kind?: "get" | "create"; retried?: boolean } = {},
	): Promise<unknown> {
		const { kind, retried, ...fetchInit } = init;
		await this.throttle(kind ?? "get");
		const url = `${this.baseUrl.replace(/\/$/, "")}${path}`;
		let res: Response;
		try {
			res = await fetch(url, {
				signal: AbortSignal.timeout(REQUEST_MS),
				...fetchInit,
				headers: {
					auth: this.apiKey,
					"Content-Type": "application/json",
					...(fetchInit.headers ?? {}),
				},
			});
		} catch (e) {
			throw new CloreApiError(
				`Clore network error: ${e instanceof Error ? e.message : String(e)}`,
				0,
				null,
				path,
			);
		}
		const body = await res.json().catch(() => null);
		const code =
			body && typeof body === "object" && "code" in body
				? Number((body as { code?: unknown }).code)
				: null;
		const errText =
			body && typeof body === "object" && "error" in body
				? String((body as { error?: unknown }).error ?? "")
				: "";
		if (!res.ok || (code != null && Number.isFinite(code) && code !== 0)) {
			const rateLimited = res.status === 429 || code === 5;
			if (rateLimited && !retried) {
				await this.sleep(6000);
				return this.request(path, { ...init, retried: true });
			}
			const detail = errText || (body ? JSON.stringify(body).slice(0, 400) : "");
			throw new CloreApiError(
				`Clore ${path} → ${res.status}${code != null ? ` code=${code}` : ""}${detail ? ` ${detail}` : ""}`,
				res.status,
				body,
				path,
				// Code 1 is a fault of Clore's database: the request may have been carried out.
				res.status < 500 && (res.status >= 400 || code !== 1),
			);
		}
		return body;
	}

	async marketplace(): Promise<CloreOffer[]> {
		const body = (await this.request("/marketplace")) as {
			servers?: CloreOffer[];
			offers?: CloreOffer[];
		} | null;
		if (!body) throw new CloreApiError("Clore /marketplace sent no readable answer", 200, null, "/marketplace");
		return body.servers ?? body.offers ?? [];
	}

	async myOrders(): Promise<CloreOrder[]> {
		const body = (await this.request("/my_orders")) as { code?: unknown; orders?: unknown } | null;
		// An answer without a list is not an empty list, unless Clore says that all is well (code 0): a machine
		// missing from the list counts as ended.
		if (!Array.isArray(body?.orders) && body?.code !== 0) throw new CloreApiError("Clore /my_orders sent no readable answer", 200, null, "/my_orders");
		return ((body.orders ?? []) as CloreOrder[]).map(normalizeCloreOrder);
	}

	async wallets(): Promise<CloreWallet[]> {
		const body = (await this.request("/wallets")) as {
			wallets?: CloreWallet[];
			balance?: number;
		};
		if (Array.isArray(body.wallets)) return body.wallets;
		if (typeof body.balance === "number") return [{ balance: body.balance }];
		return [];
	}

	async createOrder(input: {
		id: number;
		image: string;
		env?: Record<string, string>;
		command?: string;
		rentHours?: number;
		spot?: boolean;
		sshKey?: string | null;
		sshPassword?: string | null;
		currency?: string;
	}): Promise<CloreOrder> {
		const currency = (input.currency ?? "").trim() || (await this.resolveCurrency());
		const payload = buildCreateOrderPayload({ ...input, currency });
		const body = (await this.request("/create_order", {
			method: "POST",
			kind: "create",
			body: JSON.stringify(payload),
		})) as { order?: CloreOrder } & CloreOrder;
		if (body.order?.id) return normalizeCloreOrder(body.order);
		if (typeof body.id === "number" && Number.isFinite(body.id) && body.id > 0) {
			return normalizeCloreOrder(body);
		}
		const found = await this.findNewOrder(input.id);
		if (found) return found;
		throw new CloreApiError(
			"create_order accepted but the new order is not in my_orders yet",
			200,
			body,
		);
	}

	private async resolveCurrency(): Promise<string> {
		const fromEnv = (process.env.CLORE_CURRENCY ?? "").trim();
		if (fromEnv) return fromEnv;
		const wallets = await this.wallets();
		const funded = wallets.filter((w) => (w.balance ?? 0) > 0);
		const pool = funded.length > 0 ? funded : wallets;
		pool.sort((a, b) => (b.balance ?? 0) - (a.balance ?? 0));
		return pool[0]?.name || pool[0]?.currency || "bitcoin";
	}

	private async findNewOrder(serverId: number): Promise<CloreOrder | null> {
		for (let i = 0; i < 8; i++) {
			if (i > 0) await this.sleep(1500);
			const orders = await this.myOrders();
			const hits = orders.filter(
				(o) =>
					!o.expired &&
					(Number(o.server) === serverId || Number(o.si) === serverId),
			);
			hits.sort((a, b) => Number(b.id) - Number(a.id));
			if (hits[0]) return hits[0];
		}
		return null;
	}

	async cancelOrder(orderId: number): Promise<void> {
		await this.request("/cancel_order", {
			method: "POST",
			body: JSON.stringify({ id: orderId }),
		});
	}

	/** Dashboard "Reboot machine". Data inside the container is kept. */
	async resetContainer(orderId: number, serverId?: number): Promise<unknown> {
		const urls = ["https://clore.ai/webapi/marketplace/reset_container"];
		const bodies: Array<Record<string, number>> = [
			{ id: orderId },
			{ order_id: orderId },
			{ orderId },
		];
		if (serverId && serverId > 0) {
			bodies.push(
				{ id: orderId, si: serverId },
				{ order_id: orderId, server: serverId },
				{ si: serverId },
			);
		}
		let last = "reset_container failed";
		for (const url of urls) {
			for (const payload of bodies) {
				const res = await fetch(url, {
					method: "POST",
					headers: {
						auth: this.apiKey,
						"Content-Type": "application/json",
					},
					body: JSON.stringify(payload),
				});
				const text = await res.text();
				const bad =
					res.status === 404 ||
					/"code"\s*:\s*4/.test(text) ||
					/"error"\s*:\s*"[^"]+"/.test(text);
				if (res.ok && !bad) {
					return { url, payload, body: text.slice(0, 500) };
				}
				last = `${url} ${JSON.stringify(payload)} → ${res.status} ${text.slice(0, 220)}`;
			}
		}
		throw new Error(last);
	}
}

export function buildCreateOrderPayload(input: {
	id: number;
	image: string;
	env?: Record<string, string>;
	command?: string;
	spot?: boolean;
	sshKey?: string | null;
	/** Generated per rental and stored on the row; the key is optional, this is not. */
	sshPassword?: string | null;
	currency: string;
}): Record<string, unknown> {
	const sshKey = parseCloreSshPublicKey(input.sshKey);
	const sshPassword = parseCloreSshPassword(input.sshPassword);
	if (!sshPassword) {
		throw new Error(
			"create_order needs an ssh_password (8–32 chars of letters, digits, -=.@+/); every rental must be reachable over SSH",
		);
	}
	const payload: Record<string, unknown> = {
		currency: input.currency,
		image: input.image,
		renting_server: input.id,
		type: input.spot ? "spot" : "on-demand",
		env: input.env,
		command: input.command,
		// HTTP + SSH. Omitting 3000 when requesting 22 would drop the worker URL.
		ports: CLORE_WORKER_PORTS,
		// Playwright image has no sshd; Clore wraps entrypoint and still runs `command`.
		autossh_entrypoint: true,
	};
	payload.ssh_password = sshPassword;
	if (sshKey) payload.ssh_key = sshKey;
	return payload;
}

/**
 * Where `ssh root@host -p port` reaches the order. Clore reports the
 * forwarded port either as `{ "22": 10022 }`, as `[{ src: 22, dest: 10022 }]`,
 * or as `["22:10022"]`; the host is the first `pub_cluster` entry.
 */
export function orderSshEndpoint(
	order: Pick<CloreOrder, "pub_cluster" | "tcp_ports">,
): { host: string; port: number } | null {
	const cluster = Array.isArray(order.pub_cluster)
		? order.pub_cluster[0]
		: order.pub_cluster;
	const host = (cluster ?? "").trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
	if (!host) return null;
	const ports = order.tcp_ports;
	let port: number | null = null;
	if (Array.isArray(ports)) {
		for (const entry of ports as unknown[]) {
			if (typeof entry === "string") {
				const [src, dest] = entry.split(":");
				if (src?.trim() === "22" && dest) port = Number(dest);
			} else if (entry && typeof entry === "object") {
				const e = entry as { src?: unknown; dest?: unknown };
				if (Number(e.src) === 22 && e.dest != null) port = Number(e.dest);
			}
			if (port != null) break;
		}
	} else if (ports && typeof ports === "object") {
		const v = (ports as Record<string, unknown>)["22"];
		if (v != null) port = Number(v);
	}
	if (port == null || !Number.isFinite(port) || port <= 0) return null;
	return { host, port: Math.trunc(port) };
}

function normalizeCloreOrder(raw: CloreOrder): CloreOrder {
	const cluster = raw.pub_cluster;
	const pub =
		typeof cluster === "string"
			? cluster
			: Array.isArray(cluster)
				? cluster[0]
				: undefined;
	return {
		...raw,
		server: raw.server ?? raw.si,
		pub_cluster: pub,
	};
}

export function createCloreClient(env: NodeJS.ProcessEnv = process.env): CloreClient | null {
	const key = env.CLORE_API_KEY;
	if (!key) return null;
	return new CloreClient(key, env.CLORE_API_BASE || DEFAULT_BASE);
}

export function orderPublicUrl(order: CloreOrder): string | null {
	if (order.http_pub) {
		const v = order.http_pub;
		if (v.startsWith("http")) return v.replace(/\/$/, "");
		return `https://${v.replace(/\/$/, "")}`;
	}
	const cluster = Array.isArray(order.pub_cluster)
		? order.pub_cluster[0]
		: order.pub_cluster;
	if (cluster) {
		return `https://${cluster.replace(/\/$/, "")}`;
	}
	return null;
}

export function parseOrderEnv(order: CloreOrder): Record<string, string> {
	if (order.env && typeof order.env === "object" && !Array.isArray(order.env)) {
		return order.env;
	}
	if (typeof order.env === "string") {
		try {
			const parsed = JSON.parse(order.env) as unknown;
			if (parsed && typeof parsed === "object") {
				return parsed as Record<string, string>;
			}
		} catch {
			return {};
		}
	}
	return {};
}
