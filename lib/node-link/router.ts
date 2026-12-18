/**
 * The router: the person's own
 * order of where each kind of work runs, tried just in time. When a job comes
 * up, the first place in the order that can take it gets it; if that fails,
 * the next one does. Nothing runs, wakes or checks in before there is a job;
 * while a job runs its sender asks for its result until it has it.
 *
 * Places:
 * - `device`: this browser (or the desktop app around it).
 * - `space:<nodeId>`: one of the person's linked Hugging Face Spaces.
 * - `cloud`: Action Editor's own machines; only on a signed-in page (N1).
 *
 * Pure: the caller says what this device can do, which Spaces are linked and
 * whether the page has our cloud; the order itself is kept by the caller.
 */

/** Work the editor can send elsewhere, each with its own order. */
export const PEER_WORK = ["export", "gif", "captions", "narration", "translation"] as const;
export type PeerWork = (typeof PEER_WORK)[number];

/**
 * The tool on a Space that does each piece of work (the guest editor's own tools). Narration is
 * `editor_add_voiceover` on a scratch project, then `editor_export_audio` for the sound
 * (services/peer-work.ts); translation is the guest's own `translate` (text in, text out).
 */
export const PEER_WORK_TOOL: Readonly<Record<PeerWork, string>> = {
	export: "editor_export_video",
	gif: "editor_render_gif",
	captions: "editor_captions_from_audio",
	narration: "editor_add_voiceover",
	translation: "translate",
};

export type WorkPlace = "device" | "cloud" | `space:${string}`;

export interface PeerInfo {
	url: string;
	nodeId: string;
	name: string;
	/** Tools its last ready hello listed; absent until it has been asked. */
	tools?: readonly string[];
	/** Last time it answered ready (shown as awake; it does not change the order). */
	readyAt?: number;
	seenAt?: number;
	/** Measured: milliseconds per job of each kind, smoothed (shown beside it). */
	msPerJob?: Partial<Record<PeerWork, number>>;
}

/** How long a ready answer is shown as awake. */
export const AWAKE_FOR_MS = 10 * 60_000;

export function peerAwake(peer: Pick<PeerInfo, "readyAt">, now: number): boolean {
	return typeof peer.readyAt === "number" && now - peer.readyAt < AWAKE_FOR_MS;
}

export function spacePlace(nodeId: string): WorkPlace {
	return `space:${nodeId}`;
}

export function placeSpaceId(place: WorkPlace): string | null {
	return place.startsWith("space:") ? place.slice(6) : null;
}

/** The Space has the tool for this work, as far as its last hello said (not yet asked: taken on trust). */
export function peerCan(peer: Pick<PeerInfo, "tools">, work: PeerWork): boolean {
	return !peer.tools || peer.tools.includes(PEER_WORK_TOOL[work]) || peer.tools.includes("*");
}

/** Work an account sends to our cloud first today (the server translates, the tab only when it cannot). */
const CLOUD_FIRST: ReadonlySet<PeerWork> = new Set(["translation"]);

/**
 * The order with no choice made: this device, then each linked Space in the
 * order they were linked, then our cloud. That is today's behaviour: the device
 * when it can, a Space when it cannot, the cloud last. Translation, which an
 * account has always sent to the cloud first, keeps that: cloud, this device,
 * then the Spaces.
 */
export function defaultOrder(peers: readonly Pick<PeerInfo, "nodeId">[], work?: PeerWork): WorkPlace[] {
	const spaces = peers.map((p) => spacePlace(p.nodeId));
	if (work && CLOUD_FIRST.has(work)) return ["cloud", "device", ...spaces];
	return ["device", ...spaces, "cloud"];
}

/**
 * The person's stored order, made whole: places no longer linked are dropped,
 * and a Space linked since the order was set goes just before the cloud (or at
 * the end), so linking one is enough to use it. Every order holds `device` and
 * `cloud` once; the cloud is simply skipped where the page has none.
 */
export function orderFor(stored: readonly string[] | null | undefined, peers: readonly Pick<PeerInfo, "nodeId">[], work?: PeerWork): WorkPlace[] {
	if (!stored?.length) return defaultOrder(peers, work);
	const linked = new Set(peers.map((p) => spacePlace(p.nodeId)));
	const out: WorkPlace[] = [];
	for (const raw of stored) {
		const place = raw as WorkPlace;
		if (out.includes(place)) continue;
		if (place === "device" || place === "cloud" || linked.has(place)) out.push(place);
	}
	for (const fixed of ["device", "cloud"] as const) if (!out.includes(fixed)) out.push(fixed);
	const missing = peers.map((p) => spacePlace(p.nodeId)).filter((p) => !out.includes(p));
	if (missing.length) {
		// Before the cloud, unless the cloud leads (then at the end).
		const cloudAt = out.indexOf("cloud");
		out.splice(cloudAt === 0 ? out.length : cloudAt, 0, ...missing);
	}
	return out;
}

/** What the caller knows when the job comes up. */
export interface RunContext {
	/** This device can do the work at all (an encoder at that size; the speech model may load). */
	deviceCan: boolean;
	/** The page has our cloud (signed in, N1). */
	cloud: boolean;
	peers: readonly PeerInfo[];
	/** Places the person turned off for this work. */
	off?: readonly WorkPlace[];
}

export type RunStep = { place: "device" } | { place: "cloud" } | { place: "space"; peer: PeerInfo };

/**
 * The places to try, in the person's order, with those that cannot take the
 * job left out. The caller runs the first and moves to the next when it fails.
 * Empty: nowhere can do it.
 */
export function runPlan(work: PeerWork, order: readonly WorkPlace[], ctx: RunContext): RunStep[] {
	const byId = new Map(ctx.peers.map((p) => [p.nodeId, p]));
	const steps: RunStep[] = [];
	for (const place of order) {
		if (ctx.off?.includes(place)) continue;
		if (place === "device") {
			if (ctx.deviceCan) steps.push({ place: "device" });
			continue;
		}
		if (place === "cloud") {
			if (ctx.cloud) steps.push({ place: "cloud" });
			continue;
		}
		const peer = byId.get(placeSpaceId(place) ?? "");
		if (peer && peerCan(peer, work)) steps.push({ place: "space", peer });
	}
	return steps;
}

/** A job's time folded into the measure (the newest counts for a third). */
export function smoothedMs(previous: number | undefined, latest: number): number {
	if (!(latest > 0)) return previous ?? 0;
	return previous && previous > 0 ? Math.round(previous * (2 / 3) + latest / 3) : Math.round(latest);
}

/** The order with one place moved up (-1) or down (+1). */
export function movePlace(order: readonly WorkPlace[], place: WorkPlace, by: -1 | 1): WorkPlace[] {
	const out = [...order];
	const i = out.indexOf(place);
	const j = i + by;
	if (i < 0 || j < 0 || j >= out.length) return out;
	[out[i], out[j]] = [out[j], out[i]];
	return out;
}

/** One kind of work's stored choice: its order and the places turned off. */
export interface StoredWorkRow {
	order?: string[];
	off?: string[];
}
export type StoredWorkRows = Partial<Record<PeerWork, StoredWorkRow>>;

const PLACE_RE = /^(?:device|cloud|space:[A-Za-z0-9]{1,100})$/;
/** Longest account copy of the rows kept (a few dozen Spaces). */
export const WORK_ROWS_MAX_CHARS = 4000;

function places(v: unknown): string[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const out: string[] = [];
	for (const x of v) if (typeof x === "string" && PLACE_RE.test(x) && !out.includes(x)) out.push(x);
	return out;
}

/** The valid rows in a raw object (a parsed account field or this browser's copy), nothing else. */
export function parseWorkRows(raw: unknown): StoredWorkRows {
	const out: StoredWorkRows = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const work of PEER_WORK) {
		const row = (raw as Record<string, unknown>)[work];
		if (!row || typeof row !== "object") continue;
		const order = places((row as StoredWorkRow).order);
		const off = places((row as StoredWorkRow).off);
		if (!order && !off) continue;
		out[work] = { ...(order ? { order } : {}), ...(off ? { off } : {}) };
	}
	return out;
}

/** The rows as the account keeps them: one JSON string, kinds in a fixed order; null when too long. */
export function formatWorkRows(rows: StoredWorkRows): string | null {
	const clean = parseWorkRows(rows);
	const ordered: StoredWorkRows = {};
	for (const work of PEER_WORK) if (clean[work]) ordered[work] = clean[work];
	const text = JSON.stringify(ordered);
	return text.length <= WORK_ROWS_MAX_CHARS ? text : null;
}

/** The account's copy read back; empty when it is not one. */
export function parseWorkRowsText(text: unknown): StoredWorkRows {
	if (typeof text !== "string" || text.length > WORK_ROWS_MAX_CHARS) return {};
	try {
		return parseWorkRows(JSON.parse(text));
	} catch {
		return {};
	}
}

/**
 * A new order with the Spaces this browser has not linked put back where the
 * saved order had them (after the place they followed). The order is the
 * account's across devices: a Space linked only on the laptop must not drop
 * out of it when the phone moves a row.
 */
export function keepUnlinked(saved: readonly string[], next: readonly string[]): string[] {
	const out = [...next];
	for (let i = 0; i < saved.length; i++) {
		const place = saved[i];
		if (out.includes(place) || !place.startsWith("space:")) continue;
		let at = 0;
		for (let j = i - 1; j >= 0; j--) {
			const k = out.indexOf(saved[j]);
			if (k >= 0) {
				at = k + 1;
				break;
			}
		}
		out.splice(at, 0, place);
	}
	return out;
}

// ---- the account's copy of where each desktop app is (its tunnel's address changes each start)

/** One machine's address on the account: the URL and when it was set. */
export interface MachineAddress {
	u: string;
	t: number;
}
export type MachineAddresses = Record<string, MachineAddress>;

/** Most machines one account keeps addresses for (the oldest drop out). */
export const MACHINE_ADDRESSES_MAX = 20;
const NODE_ID_RE = /^[A-Za-z0-9]{1,100}$/;

/** A tunnel address the account may keep: https only, no path beyond "/", no credentials. */
export function validMachineUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.length > 300) return null;
	try {
		const u = new URL(raw);
		if (u.protocol !== "https:" || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
		return u.origin;
	} catch {
		return null;
	}
}

/** The valid entries of the account field, newest first, at most {@link MACHINE_ADDRESSES_MAX}. */
export function parseMachineAddresses(raw: unknown): MachineAddresses {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const entries: Array<[string, MachineAddress]> = [];
	for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!NODE_ID_RE.test(id) || !v || typeof v !== "object") continue;
		const u = validMachineUrl((v as MachineAddress).u);
		const t = Number((v as MachineAddress).t);
		if (u && Number.isFinite(t) && t > 0) entries.push([id, { u, t }]);
	}
	entries.sort((a, b) => b[1].t - a[1].t);
	return Object.fromEntries(entries.slice(0, MACHINE_ADDRESSES_MAX));
}

export function parseMachineAddressesText(text: unknown): MachineAddresses {
	if (typeof text !== "string" || text.length > 20_000) return {};
	try {
		return parseMachineAddresses(JSON.parse(text));
	} catch {
		return {};
	}
}

/** The field with one machine's address set (or taken out, with null), as the account keeps it. */
export function withMachineAddress(text: unknown, nodeId: string, url: string | null, now = Date.now()): string {
	const all = parseMachineAddressesText(text);
	const valid = url ? validMachineUrl(url) : null;
	if (valid) all[nodeId] = { u: valid, t: now };
	else delete all[nodeId];
	return JSON.stringify(parseMachineAddresses(all));
}
