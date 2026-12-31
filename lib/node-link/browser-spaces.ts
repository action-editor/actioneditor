/**
 * This browser as a node, and the Hugging Face Spaces it sends renders to.
 * For anyone, guests included: nothing
 * here asks a server of ours anything. Jobs and files go straight from this
 * browser to the person's own Space, signed with this browser's key.
 *
 * - This browser's key: an Ed25519 key pair made here, kept in IndexedDB with
 *   the private half non-extractable, so no script can copy it out.
 * - Setting up a Space: this browser makes the Space's key as well, shows it
 *   once to paste as the Space's AE_NODE_KEY secret, and keeps only its
 *   public half (the node id it signs to). With AE_TRUSTED_KEYS holding this
 *   browser's public key, the Space trusts this browser and nothing else, and
 *   both survive the Space restarting (it has no lasting disk).
 * - The list of Spaces: address, node id and name, in localStorage, with what
 *   is learnt about each: the tools its last hello listed, when it was last
 *   ready, how long its jobs take.
 * - The person's order for each kind of work (router.ts): this device, each
 *   Space, our cloud, tried in that order when a job comes up.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { isProjectHome } from "@/lib/site/project-home";
import { publicSiteOrigin } from "@/lib/site/public-site";
import { NodeClient, NodeLinkError } from "./client";
import { encodeNodeKey, formatTrustedKey } from "./env-keys";
import { generateIdentity, type NodeIdentity, nodeIdOf } from "./identity";
import { parseInvite } from "./pairing";
import { type HelloView, NODE_ID, type PairRequest, type PairResponse } from "./protocol";
import {
	formatWorkRows,
	keepUnlinked,
	orderFor,
	type PeerWork,
	parseMachineAddressesText,
	parseWorkRows,
	parseWorkRowsText,
	type RunContext,
	type RunStep,
	runPlan,
	type StoredWorkRow,
	type StoredWorkRows,
	smoothedMs,
	type WorkPlace,
} from "./router";

const DB_NAME = "action-editor-node-link";
const STORE = "identity";
const SPACES_KEY = "ae.node-link.spaces";
const ORDER_KEY = "ae.node-link.order";

/** The public Space people duplicate (docs/own-cloud-machines.md). */
export const EDITOR_SPACE_TO_DUPLICATE = "https://huggingface.co/spaces/actioneditor/action-editor-worker";

/**
 * This site's address, for a person who sets up that Space or a Modal app by hand: their image is built for the
 * project's own site, so a copy that is not told another address sends the person's key there and opens the editor
 * there. Null on the project's site.
 */
export function siteToSetByHand(): string | null {
	const site = publicSiteOrigin();
	return isProjectHome(site) ? null : site;
}

export interface LinkedSpace {
	/** https://<user>-<space>.hf.space */
	url: string;
	nodeId: string;
	name: string;
	addedAt: number;
	/** Tools its last ready hello listed. */
	tools?: string[];
	readyAt?: number;
	seenAt?: number;
	msPerJob?: Partial<Record<PeerWork, number>>;
	/**
	 * What it is: a Space (the default), or the desktop app (desktop/src/node-host.ts), linked
	 * with a one-time link the app shows (`linkMachine`).
	 */
	kind?: "space" | "desktop";
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => req.result.createObjectStore(STORE);
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				const tx = db.transaction(STORE, mode);
				const req = fn(tx.objectStore(STORE));
				req.onsuccess = () => resolve(req.result as T);
				req.onerror = () => reject(req.error);
				tx.oncomplete = () => db.close();
			}),
	);
}

let identity: Promise<NodeIdentity> | null = null;

/** This browser's node identity, made the first time it is asked for. */
export function browserIdentity(): Promise<NodeIdentity> {
	identity ??= (async () => {
		const saved = await idb<NodeIdentity | undefined>("readonly", (s) => s.get("self")).catch(() => undefined);
		if (saved?.privateKey && saved.pubkey) return { ...saved, nodeId: await nodeIdOf(saved.pubkey) };
		const made = await generateIdentity({ extractable: false });
		await idb("readwrite", (s) => s.put(made, "self"));
		return made;
	})().catch((err) => {
		identity = null;
		throw err;
	});
	return identity;
}

/** The line for the Space's AE_TRUSTED_KEYS variable that lets this browser in. */
export async function trustedKeyLine(name = "browser"): Promise<string> {
	return formatTrustedKey((await browserIdentity()).pubkey, name);
}

/** What the person pastes into a new Space. The private key is shown once and never kept here. */
export interface SpaceSetup {
	/** AE_NODE_KEY (a secret). */
	nodeKey: string;
	/** AE_TRUSTED_KEYS (a variable). */
	trustedKeys: string;
	/** The Space's node id, kept with its address once the person gives it. */
	spaceNodeId: string;
}

export async function newSpaceSetup(browserName = "browser"): Promise<SpaceSetup> {
	const space = await generateIdentity({ extractable: true });
	return { nodeKey: await encodeNodeKey(space), trustedKeys: await trustedKeyLine(browserName), spaceNodeId: space.nodeId };
}

/** A Space's address as the person typed it: its *.hf.space origin, from that or from its huggingface.co page. */
export function spaceOrigin(text: string): string | null {
	const s = text.trim();
	try {
		const u = new URL(s.includes("://") ? s : `https://${s}`);
		if (u.protocol === "https:" && /^[a-z0-9-]+\.hf\.space$/i.test(u.hostname)) return `https://${u.hostname.toLowerCase()}`;
		// https://huggingface.co/spaces/<owner>/<name> → https://<owner>-<name>.hf.space
		const m = /^\/spaces\/([^/]+)\/([^/]+)/.exec(u.pathname);
		if (u.hostname === "huggingface.co" && m) {
			const host = `${m[1]}-${m[2]}`.toLowerCase().replace(/[._]/g, "-");
			return `https://${host}.hf.space`;
		}
		// Local testing of the Space's program (scripts/node-link/space-direct-check.ts).
		if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return u.origin;
		return null;
	} catch {
		return null;
	}
}

export function linkedSpaces(): LinkedSpace[] {
	try {
		const list = JSON.parse(localStorage.getItem(SPACES_KEY) ?? "[]") as LinkedSpace[];
		return Array.isArray(list) ? list.filter((s) => s && typeof s.url === "string" && NODE_ID.test(s.nodeId)) : [];
	} catch {
		return [];
	}
}

function writeSpaces(list: LinkedSpace[]): void {
	localStorage.setItem(SPACES_KEY, JSON.stringify(list));
	window.dispatchEvent(new Event(SPACES_CHANGED));
}

/** Fired on window when the list changes. */
export const SPACES_CHANGED = "ae:node-link-spaces";

export function saveLinkedSpace(space: Pick<LinkedSpace, "url" | "nodeId" | "name"> & Pick<Partial<LinkedSpace>, "kind">): LinkedSpace {
	const list = linkedSpaces();
	const before = list.find((s) => s.url === space.url) ?? (space.kind === "desktop" ? list.find((s) => s.nodeId === space.nodeId) : undefined);
	// The same Space linked again keeps what was learnt about it; a new key starts afresh.
	const entry: LinkedSpace = {
		...space,
		addedAt: Date.now(),
		...(before && before.nodeId === space.nodeId && before.tools ? { tools: before.tools } : {}),
		...(before && before.nodeId === space.nodeId && before.msPerJob ? { msPerJob: before.msPerJob } : {}),
	};
	// The desktop app linked again (at a new address: its tunnel's changes) replaces the old entry: one per app.
	const rest = list.filter((s) => s.url !== space.url && !(space.kind === "desktop" && s.nodeId === space.nodeId));
	writeSpaces([entry, ...rest]);
	return entry;
}

/** An address on this computer (the desktop app's fixed one), which never changes. */
export function isLocalAddress(url: string): boolean {
	try {
		const h = new URL(url).hostname;
		return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
	} catch {
		return false;
	}
}

export class MachineLinkError extends Error {}

/**
 * Links this browser to the desktop app from the one-time link it shows
 * (desktop/src/node-host.ts `nodeInvites`): this browser's key is sent with the
 * code, and the answer must come from the key the link names. Nothing passes
 * through a server of ours.
 */
export async function linkMachine(linkText: string, browserName = "browser"): Promise<LinkedSpace> {
	const invite = parseInvite(linkText);
	if (!invite) throw new MachineLinkError(libraryTextText("machineLink.notALink"));
	const identity = await browserIdentity();
	const client = new NodeClient(identity, { nodeId: invite.n, url: invite.u });
	const body: PairRequest = { code: invite.c, pubkey: identity.pubkey, name: browserName, kind: "tab", allowYou: [], urls: [] };
	let data: PairResponse;
	try {
		data = (await client.request<PairResponse>("POST", "/pair", { json: body })).data;
	} catch (err) {
		if (err instanceof NodeLinkError && (err.status === 403 || err.status === 410 || err.status === 400)) {
			throw new MachineLinkError(libraryTextText("machineLink.linkUsed"));
		}
		throw new MachineLinkError(libraryTextText("machineLink.noAnswer", { url: invite.u, reason: err instanceof Error ? err.message : String(err) }));
	}
	if (data.nodeId !== invite.n || (await nodeIdOf(data.pubkey)) !== invite.n) throw new MachineLinkError(libraryTextText("machineLink.wrongMachine"));
	return saveLinkedSpace({ url: invite.u.replace(/\/+$/, ""), nodeId: data.nodeId, name: data.name || "Action Editor app", kind: "desktop" });
}

// ---- where the desktop app is now (its tunnel's address changes each time it starts)

/** The account's copy of each machine's address (`peerAddresses`), read again at most once an hour. */
export const ADDRESS_LOOKUP_EVERY_MS = 60 * 60_000;
const LOOKUP_AT_KEY = "ae.node-link.address-lookup-at";

let addressLookup: (() => Promise<unknown>) | null = null;
/** A signed-in editor reads the account's addresses again (stores/settings-store.ts). */
export function setMachineAddressLookup(fn: (() => Promise<unknown>) | null): void {
	addressLookup = fn;
}

/**
 * The account's addresses, adopted: a linked desktop app reached over its
 * tunnel moves to the address the account has for it. One on this computer
 * keeps its fixed address. Answers whether any moved.
 */
export function adoptMachineAddresses(text: unknown): boolean {
	const addresses = parseMachineAddressesText(text);
	let moved = false;
	for (const space of linkedSpaces()) {
		if (space.kind !== "desktop" || isLocalAddress(space.url)) continue;
		const now = addresses[space.nodeId]?.u;
		if (!now || now === space.url) continue;
		updateLinkedSpace(space.url, () => ({ url: now }));
		moved = true;
	}
	return moved;
}

/** The address the account has for `nodeId` now, asking the account at most once an hour; null when it has none new. */
export async function lookUpMachineAddress(nodeId: string, now = Date.now()): Promise<string | null> {
	if (!addressLookup) return null;
	let last = 0;
	try {
		last = Number(localStorage.getItem(LOOKUP_AT_KEY) ?? "0") || 0;
	} catch {
		/* no storage: ask */
	}
	if (now - last < ADDRESS_LOOKUP_EVERY_MS) return null;
	try {
		localStorage.setItem(LOOKUP_AT_KEY, String(now));
	} catch {
		/* asked anyway */
	}
	const text = await addressLookup().catch(() => null);
	return parseMachineAddressesText(text)[nodeId]?.u ?? null;
}

export function forgetLinkedSpace(url: string): void {
	writeSpaces(linkedSpaces().filter((s) => s.url !== url));
}

/** Change what is kept about one Space, in place (the list keeps its order). */
export function updateLinkedSpace(url: string, patch: (space: LinkedSpace) => Partial<LinkedSpace>): void {
	const list = linkedSpaces();
	const i = list.findIndex((s) => s.url === url);
	if (i < 0) return;
	list[i] = { ...list[i], ...patch(list[i]) };
	writeSpaces(list);
}

function storedRows(): StoredWorkRows {
	try {
		return parseWorkRows(JSON.parse(localStorage.getItem(ORDER_KEY) ?? "{}") as unknown);
	} catch {
		return {};
	}
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Told of the person's own change to the rows (not of the account's copy
 * arriving): a signed-in editor saves them to the account
 * (stores/settings-store.ts), so every device keeps the same order.
 */
let rowsSaver: ((text: string) => void) | null = null;
export function setWorkRowsSaver(fn: ((text: string) => void) | null): void {
	rowsSaver = fn;
}

function saveRow(work: PeerWork, row: StoredWorkRow): void {
	const rows = storedRows();
	const saved = rows[work] ?? {};
	// Spaces linked on another device stay where they were in the order.
	const next: StoredWorkRow = { ...saved, ...row, ...(row.order ? { order: keepUnlinked(saved.order ?? [], row.order) } : {}) };
	const all = { ...rows, [work]: next };
	localStorage.setItem(ORDER_KEY, JSON.stringify(all));
	window.dispatchEvent(new Event(SPACES_CHANGED));
	const text = formatWorkRows(all);
	if (text !== null) rowsSaver?.(text);
}

/** This browser's rows as the account keeps them (one JSON string). */
export function workRowsText(): string | null {
	return formatWorkRows(storedRows());
}

/**
 * The account's rows, adopted in this browser: they replace what is kept here
 * (the account is newer: it came from the server's copy). Empty or unreadable
 * text changes nothing. Not passed back to the saver.
 */
export function adoptWorkRows(text: unknown): boolean {
	const rows = parseWorkRowsText(text);
	if (Object.keys(rows).length === 0) return false;
	const now = formatWorkRows(storedRows());
	const incoming = formatWorkRows(rows);
	if (incoming === null || incoming === now) return false;
	localStorage.setItem(ORDER_KEY, incoming);
	window.dispatchEvent(new Event(SPACES_CHANGED));
	return true;
}

/** The person's order for this work, made whole against the Spaces linked now. */
export function workOrder(work: PeerWork): WorkPlace[] {
	return orderFor(strings(storedRows()[work]?.order), linkedSpaces(), work);
}

/** The places turned off for this work. */
export function workOff(work: PeerWork): WorkPlace[] {
	return strings(storedRows()[work]?.off) as WorkPlace[];
}

export function setWorkOrder(work: PeerWork, order: readonly WorkPlace[]): void {
	saveRow(work, { order: [...order] });
}

export function setWorkPlaceOn(work: PeerWork, place: WorkPlace, on: boolean): void {
	const off = workOff(work).filter((p) => p !== place);
	saveRow(work, { off: on ? off : [...off, place] });
}

/** Where to try this job, in the person's order (router.ts runPlan), with the Space records attached. */
export function workPlan(work: PeerWork, ctx: Omit<RunContext, "peers">): Array<RunStep & { space?: LinkedSpace }> {
	const spaces = linkedSpaces();
	return runPlan(work, workOrder(work), { ...ctx, peers: spaces, off: workOff(work) }).map((step) =>
		step.place === "space" ? { ...step, space: spaces.find((s) => s.nodeId === step.peer.nodeId) } : step,
	);
}

/** A job's time on a Space, for ranking (router.ts). */
export function noteSpaceJobTime(url: string, work: PeerWork, ms: number): void {
	updateLinkedSpace(url, (s) => ({ msPerJob: { ...s.msPerJob, [work]: smoothedMs(s.msPerJob?.[work], ms) }, seenAt: Date.now() }));
}

/** Whether any linked Space can take this work at all (the export menu says so). */
export function anySpaceFor(work: PeerWork): boolean {
	return workPlan(work, { deviceCan: false, cloud: false }).some((s) => s.place === "space");
}

export async function spaceClient(space: Pick<LinkedSpace, "url" | "nodeId">): Promise<NodeClient> {
	return new NodeClient(await browserIdentity(), { nodeId: space.nodeId, url: space.url });
}

/** Something on the Space needs changing; waiting will not help. */
export class SpaceSetupError extends Error {}

const wait = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason ?? new Error("Stopped."));
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(signal.reason ?? new Error("Stopped."));
		});
	});

/** Failed connections in a row before a Space counts as unreachable (seconds, not the whole wait). */
export const UNREACHABLE_TRIES = 3;
/** How long one wake request may take before it counts as a failed try. */
const WAKE_TRY_MS = 15_000;

/** The Space's address did not answer at all, or answered that no Space is there, several times in a row. */
export class SpaceUnreachableError extends Error {
	override readonly name = "SpaceUnreachableError";
	constructor(url: string, notFound = false, desktop = false) {
		const where = url.replace(/^https?:\/\//, "");
		super(libraryTextText(`machineLink.${desktop ? "app" : "space"}.${notFound ? "notFound" : "unreachable"}`, { where }));
	}
}

/**
 * The Space up and its editor ready. A sleeping Space wakes on any request
 * (tested 2026-12-05: about 6 s to answer, then its editor tab opens), so this
 * asks /healthz and then the signed hello until its editor is ready.
 */
export async function wakeSpace(
	space: Pick<LinkedSpace, "url" | "nodeId"> & Pick<Partial<LinkedSpace>, "kind">,
	opts: { timeoutMs?: number; signal?: AbortSignal; onWaiting?: (why: string) => void } = {},
): Promise<HelloView> {
	try {
		return await wakeSpaceAt(space, opts);
	} catch (err) {
		// The desktop app over its tunnel: started again since, at an address the account may know.
		if (!(err instanceof SpaceUnreachableError) || space.kind !== "desktop" || isLocalAddress(space.url)) throw err;
		const now = await lookUpMachineAddress(space.nodeId);
		if (!now || now === space.url) throw err;
		updateLinkedSpace(space.url, () => ({ url: now }));
		// The caller's record moves too: it asks the Space's client next, at this address.
		space.url = now;
		opts.onWaiting?.(libraryTextText("machineLink.foundNewAddress"));
		return wakeSpaceAt(space, opts);
	}
}

async function wakeSpaceAt(
	space: Pick<LinkedSpace, "url" | "nodeId"> & Pick<Partial<LinkedSpace>, "kind">,
	opts: { timeoutMs?: number; signal?: AbortSignal; onWaiting?: (why: string) => void } = {},
): Promise<HelloView> {
	const until = Date.now() + (opts.timeoutMs ?? 4 * 60_000);
	const client = await spaceClient(space);
	// The desktop app is not a Space: its texts name the app and what to do there.
	const desktop = space.kind === "desktop";
	const say = (key: string, values?: Record<string, string>) => libraryTextText(`machineLink.${desktop ? "app" : "space"}.${key}`, values);
	let last = "";
	// A sleeping Space still answers (Hugging Face's own page while it starts),
	// so waiting is worth it. When the address does not answer at all (no
	// network, a deleted Space, a blocked host), waiting the whole allowance
	// only delays the next place in the person's order: a few tries, then out.
	let unreachable = 0;
	let notFound = 0;
	for (;;) {
		try {
			// Only to wake it: the answer is not read, so it needs no CORS header.
			// Each try has its own limit, so a connection that hangs counts as a
			// failed try instead of holding the whole wait.
			const tryStop = new AbortController();
			const stopTry = () => tryStop.abort();
			const timer = setTimeout(stopTry, WAKE_TRY_MS);
			opts.signal?.addEventListener("abort", stopTry, { once: true });
			try {
				await fetch(`${space.url}/healthz`, { mode: "no-cors", cache: "no-store", signal: tryStop.signal });
				unreachable = 0;
			} catch (err) {
				if (opts.signal?.aborted) throw err;
				unreachable += 1;
				if (unreachable >= UNREACHABLE_TRIES) throw new SpaceUnreachableError(space.url, false, desktop);
				throw err;
			} finally {
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", stopTry);
			}
			const hello = await client.hello();
			if (hello.nodeId !== space.nodeId) throw new SpaceSetupError(say("different"));
			const at = Date.now();
			if (hello.status?.ready === true) {
				updateLinkedSpace(space.url, () => ({ seenAt: at, readyAt: at, ...(Array.isArray(hello.tools) ? { tools: hello.tools.slice(0, 500) } : {}) }));
				return hello;
			}
			updateLinkedSpace(space.url, () => ({ seenAt: at }));
			last = say("starting");
		} catch (err) {
			if (opts.signal?.aborted || err instanceof SpaceSetupError || err instanceof SpaceUnreachableError) throw err;
			// No Space at that address (deleted, renamed): waiting will not bring it.
			if (err instanceof NodeLinkError && err.status === 404) {
				notFound += 1;
				if (notFound >= UNREACHABLE_TRIES) throw new SpaceUnreachableError(space.url, true, desktop);
			} else notFound = 0;
			// Refusals that waiting will not fix: say what to change on the Space.
			if (err instanceof NodeLinkError && err.status === 401) {
				throw new SpaceSetupError(say(/wrong-node/.test(err.message) ? "wrongKey" : "unknownBrowser"));
			}
			last = err instanceof Error ? err.message : String(err);
		}
		if (Date.now() > until) throw new Error(last ? say("notReadyWhy", { why: last }) : say("notReady"));
		opts.onWaiting?.(last || say("waking"));
		await wait(4000, opts.signal);
	}
}
