/**
 * Keys in one place: every key a person can see on Settings → Keys,
 * read from the stores that keep them, as one list grouped by where each is kept.
 *
 * The stores stay as they are (K6): AI keys on the account (`user_llm_keys`, lib/llm/own-keys) or in
 * this browser's vault (lib/llm/own-keys/device.ts), compute connections on the account
 * (`compute_connections`, lib/compute/store.ts) or in the vault (lib/compute/device.ts), service keys
 * such as Apify's on the account (`user_provider_credentials`) or in the vault (./service-keys.ts), and the keys
 * an agency or a location connected for HighLevel workflows (`ghl_workflow_backends`), including a
 * scope that forwards its workflows to its own Action Editor site, whose keys that site reports.
 *
 * Pure: no I/O, no secrets. Each builder takes what a page may already see (hints, never keys).
 * Browser-safe.
 */

import type { NamedKeyInfo } from "@/lib/llm/own-keys/uses";
import { serviceKey } from "./service-keys";
import { chosenWorkflowModel, DEFAULT_MODEL_DETAIL, WORKFLOW_KEY_JOBS, type WorkflowKeyUsage } from "@/lib/llm/own-keys/workflow-models";

/** Said on the page when a key was added, removed or shared, so the Workflows card and others reread. */
export const KEYS_CHANGED_EVENT = "ae:keys-changed";

/** Where a key is kept, which decides what it can do (K1). */
export type KeyPlace = "browser" | "site" | "other-site";

/** Whose key it is. */
export type KeyOwner = "me" | "location" | "company";

/** The store a row came from: what Remove and Share call. */
export type KeyStore = "device-ai" | "account-ai" | "device-compute" | "account-compute" | "device-service" | "account-service" | "workflow" | "remote";

/** What a key is used for, as message keys under `keys.uses`. */
export type KeyUse =
	| "director"
	| "clipping"
	| "contentWriting"
	| "svgGraphics"
	| "notChosen"
	| "myMachines"
	| "webData"
	| "webDataBrowser"
	| "aiMedia"
	| "workflowWriting"
	| "workflowVoice"
	| "workflowRender"
	| "workflowOwnModels"
	| "workflowMedia"
	| "workflowAll";

/** How work that uses the key reaches the provider, as message keys under `keys.runsOn`. */
export type KeyRunsOn = "tab" | "tabMachines" | "tabStudio" | "siteAi" | "siteMachines" | "siteStudio" | "forward" | "kept";

export interface KeyRow {
	/** Stable within a list: `<store>:<owner>:<provider>`, and a named key's id (or a personal key's connection) after it. */
	id: string;
	/** A personal key: which one it is where it is kept (lib/keys/named.ts). "" for the first, and for every other row. */
	connection: string;
	/** What its owner calls a personal key; null without a name. */
	name: string | null;
	/** False for a personal key that is kept while another of its kind is used. */
	inUse: boolean;
	/** A named workflow key: the id steps hold and the name an admin gave it. Null for every other row. */
	named: { id: string; name: string } | null;
	store: KeyStore;
	place: KeyPlace;
	owner: KeyOwner;
	provider: string;
	/** The provider's name a person reads ("Claude"). */
	label: string;
	/** The last four characters, as "…a1b2", or null when none is known. */
	hint: string | null;
	/** Whose account at the provider, when it said ("my-hf-name"). */
	account: string | null;
	uses: KeyUse[];
	runsOn: KeyRunsOn;
	status: "ok" | "unchecked" | "refused" | "locked";
	/** What the provider last said about a refused key. */
	message: string | null;
	/**
	 * A key of this location's that replaces the agency's for the same provider: the agency's row
	 * is shown, marked as not used here.
	 */
	replaced: boolean;
	/** "Run this location's / the agency's workflows on my key" may be offered (K2): a key on the account, of a kind workflows take. */
	shareable: boolean;
	/**
	 * A workflow row that runs on a person's own key (a link, not a copy): whose, and whether it is
	 * the viewer's. Null for a key pasted for the location or agency, and for every personal row.
	 */
	linked: { name: string | null; you: boolean; connection?: string } | null;
	/** A personal key on the account: the HighLevel workflows that run on it here. */
	runsWorkflowsFor: Array<"location" | "company">;
	/** The other site's address, for a forwarding row or a row that site reported. */
	site: string | null;
	/**
	 * An AI key's model for each job it answers: a personal key's chosen uses ("own"), or the
	 * workflow jobs of a location's or the agency's key ("workflow"). Null for other rows.
	 */
	models: KeyModels | null;
	/** A workflow AI key's calls over the last 30 days; null when unknown or not an AI key. */
	usage: WorkflowKeyUsage | null;
	/** An AI key another person shared with the viewer, in use: their name. The key is theirs; what it is used for is the viewer's. */
	sharedBy?: string;
	/** The viewer's own key, put aside while they use one shared with them: that person's name. */
	pausedFor?: string;
}

export interface KeyModels {
	kind: "own" | "workflow";
	/** Each job and its model; null where the key's default answers it (workflow only). */
	jobs: Array<{ job: string; model: string | null }>;
	/** The model a workflow job with no choice uses; null when unknown. */
	defaultModel: string | null;
}

export const KEY_LABELS: Readonly<Record<string, string>> = {
	anthropic: "Claude",
	openai: "OpenAI",
	gemini: "Gemini",
	huggingface: "Hugging Face",
	clore: "Clore.ai",
	salad: "SaladCloud",
	runpod: "RunPod",
	modal: "Modal",
	aws: "AWS",
	site: "Action Editor site",
	heygen: "HeyGen",
	higgsfield: "Higgsfield",
	apify: "Apify",
};

export const AI_KEY_PROVIDERS = ["anthropic", "openai", "gemini"] as const;
/** Compute providers HighLevel workflows can run on (integrations/highlevel-workflows/backends.ts). */
export const WORKFLOW_MACHINE_PROVIDERS = ["huggingface", "clore", "salad"] as const;

/** The machine keys that also go along with some of the work, to our studio Space (lib/compute/hf-studio-call.ts, or the tab itself): AI images and video, and a workflow's cloned voice. */
const STUDIO_KEY_PROVIDERS: readonly string[] = ["huggingface"];

/** What an agency or a location may keep several of, each with a name a workflow step chooses. */
export const NAMED_KEY_PROVIDERS: readonly string[] = [...AI_KEY_PROVIDERS, "huggingface"];

export function keyLabel(provider: string): string {
	return KEY_LABELS[provider] ?? provider;
}

/** "a1b2" or "…a1b2" → "…a1b2"; empty → null. */
export function normalizeHint(hint: string | null | undefined): string | null {
	const h = (hint ?? "").trim();
	if (!h) return null;
	return h.startsWith("…") ? h : `…${h}`;
}

const isAi = (provider: string) => (AI_KEY_PROVIDERS as readonly string[]).includes(provider);
const isWorkflowMachine = (provider: string) => (WORKFLOW_MACHINE_PROVIDERS as readonly string[]).includes(provider);

// ─── Inputs: the shapes the stores already give a page ──────────────────────

type Choice = { provider: string; model?: string } | null;

/** OwnKeysState / DeviceKeysState, narrowed to what the list needs. */
export interface AiKeysInput {
	providers: Array<{ id: string; label?: string; connected: boolean; hint: string | null; status: "ok" | "refused"; lastError: string | null; sharedBy?: string; ownKey?: boolean; keys?: NamedKeyInfo[] }>;
	uses: Record<string, Choice>;
	/** Device only: the vault is locked, so its keys cannot be used until it is opened. */
	unlocked?: boolean;
}

/** Which of several keys an input is; left out, the only one, in use. */
interface WhichKey {
	connection?: string;
	name?: string | null;
	inUse?: boolean;
}

/** ComputeConnectionInfo / DeviceComputeConnection, narrowed. */
export interface ComputeInput extends WhichKey {
	provider: string;
	method: string;
	hint: string;
	account: { name: string } | null;
	/** A device connection has none: it is checked when it is saved and on each job. */
	status?: "ok" | "unchecked" | "needs_reconnect";
	lastError?: string | null;
}

/** A service's key (./service-keys.ts): a row of the account's, or one in this browser. */
export interface ServiceInput extends WhichKey {
	provider: string;
	hint: string;
	account?: { label?: string } | null;
	status?: "ok" | "needs_reconnect";
	lastError?: string | null;
	/** Device only: the vault is locked. */
	locked?: boolean;
}

/** BackendView (integrations/highlevel-workflows/backend-store.ts), narrowed. */
export interface WorkflowInput {
	scope: "company" | "location";
	provider: string;
	accountName: string | null;
	hint: string;
	status: "ok" | "unchecked" | "needs_reconnect";
	message: string | null;
	details: Record<string, string>;
	/** A named key, used only by steps that choose it; absent or null for the default connection. */
	keyId?: string | null;
	keyName?: string | null;
	linked?: { name: string | null; you: boolean; connection?: string } | null;
	usage?: WorkflowKeyUsage | null;
}

const OWN_USE_ORDER = ["director", "clipping", "contentWriting", "svgGraphics"] as const;

/** What says which key a personal row is, with the end of its id. */
const whichKey = (k: WhichKey) => ({ connection: k.connection ?? "", name: k.name ?? null, inUse: k.inUse !== false });
const personalId = (store: KeyStore, provider: string, k: WhichKey) => `${store}:me:${provider}${k.connection ? `:${k.connection}` : ""}`;

function aiRows(input: AiKeysInput, store: "device-ai" | "account-ai"): KeyRow[] {
	const place: KeyPlace = store === "device-ai" ? "browser" : "site";
	// A shared key in use answers the work, so it carries the uses; a key of one's own beside it is put aside.
	type Kept = AiKeysInput["providers"][number] & WhichKey & { pausedFor?: string };
	const kept = input.providers.flatMap((p): Kept[] => {
		const shared = p.sharedBy === undefined ? [] : [{ ...p, hint: null }];
		const own: Kept[] = p.keys
			? p.keys.map((k) => ({ ...p, ...k, sharedBy: undefined, ...(p.sharedBy !== undefined && k.inUse ? { pausedFor: p.sharedBy } : {}) }))
			: p.sharedBy === undefined
				? p.connected
					? [p]
					: []
				: p.ownKey
					? [{ ...p, sharedBy: undefined, pausedFor: p.sharedBy, status: "ok" as const }]
					: [];
		return [...shared, ...own];
	});
	return kept.map((p) => {
			const pausedFor = p.pausedFor;
			const which = p.sharedBy === undefined ? whichKey(p) : whichKey({});
			const uses = (pausedFor === undefined && which.inUse ? OWN_USE_ORDER.filter((u) => input.uses[u]?.provider === p.id) : []) as KeyUse[];
			const locked = store === "device-ai" && input.unlocked === false;
			return {
				id: p.sharedBy === undefined ? personalId(store, p.id, which) : `${store}:me:${p.id}:shared`,
				...which,
				named: null,
				store,
				place,
				owner: "me" as const,
				provider: p.id,
				label: keyLabel(p.id),
				hint: normalizeHint(p.hint),
				account: null,
				uses: uses.length ? uses : (["notChosen"] as KeyUse[]),
				runsOn: store === "device-ai" ? ("tab" as const) : ("siteAi" as const),
				status: p.status === "refused" ? ("refused" as const) : locked ? ("locked" as const) : ("ok" as const),
				message: p.status === "refused" ? p.lastError : null,
				replaced: false,
				shareable: store === "account-ai" && p.status !== "refused" && p.sharedBy === undefined,
				linked: null,
				runsWorkflowsFor: [],
				site: null,
				models: uses.length
					? { kind: "own" as const, jobs: uses.map((u) => ({ job: u as string, model: input.uses[u]?.model ?? null })), defaultModel: null }
					: null,
				usage: null,
				...(p.sharedBy === undefined ? {} : { sharedBy: p.sharedBy }),
				...(pausedFor === undefined ? {} : { pausedFor }),
			};
		});
}

function machineKeyRunsOn(provider: string, inTab = false): KeyRunsOn {
	const studio = STUDIO_KEY_PROVIDERS.includes(provider);
	if (inTab) return studio ? "tabStudio" : "tabMachines";
	return studio ? "siteStudio" : "siteMachines";
}

function computeRows(input: readonly ComputeInput[], store: "device-compute" | "account-compute"): KeyRow[] {
	return input.map((c) => ({
		id: personalId(store, c.provider, c),
		...whichKey(c),
		named: null,
		store,
		place: store === "device-compute" ? ("browser" as const) : ("site" as const),
		owner: "me" as const,
		provider: c.provider,
		label: keyLabel(c.provider),
		hint: normalizeHint(c.hint),
		account: c.account?.name ?? null,
		uses: ["myMachines"] as KeyUse[],
		runsOn: machineKeyRunsOn(c.provider, store === "device-compute"),
		status: c.status === "needs_reconnect" ? ("refused" as const) : c.status === "unchecked" ? ("unchecked" as const) : ("ok" as const),
		message: c.status === "needs_reconnect" ? (c.lastError ?? null) : null,
		replaced: false,
		// A sign-in (OAuth) runs out and is bound to this person; workflows need a pasted key.
		shareable: store === "account-compute" && c.method === "key" && isWorkflowMachine(c.provider) && c.status !== "needs_reconnect",
		linked: null,
		runsWorkflowsFor: [],
		site: null,
		models: null,
		usage: null,
	}));
}

function serviceRows(input: readonly ServiceInput[], store: "device-service" | "account-service"): KeyRow[] {
	return input.map((s) => {
		const refused = s.status === "needs_reconnect";
		return {
			id: personalId(store, s.provider, s),
			...whichKey(s),
			named: null,
			store,
			place: store === "device-service" ? ("browser" as const) : ("site" as const),
			owner: "me" as const,
			provider: s.provider,
			label: keyLabel(s.provider),
			hint: normalizeHint(s.hint),
			account: s.account?.label ?? null,
			// What reads data from the web runs on the server (lib/business/post-numbers.ts), which never sees a browser's key.
			uses: [!serviceKey(s.provider) ? "aiMedia" : store === "device-service" ? "webDataBrowser" : "webData"] as KeyUse[],
			runsOn: store === "device-service" ? ("tab" as const) : ("siteAi" as const),
			status: refused ? ("refused" as const) : s.locked ? ("locked" as const) : ("ok" as const),
			message: refused ? (s.lastError ?? null) : null,
			replaced: false,
			// "Shareable" is about HighLevel workflows, which have no use for it. People: ./shareable.ts.
			shareable: false,
			linked: null,
			runsWorkflowsFor: [],
			site: null,
			models: null,
			usage: null,
		};
	});
}

/** The line under a key about what workflows used of it, in the `keys` messages. */
export function usageLine(usage: WorkflowKeyUsage): "usage.none" | "usage.line" | "usage.lineAtLeast" {
	if (usage.calls === 0) return "usage.none";
	return usage.atLeast ? "usage.lineAtLeast" : "usage.line";
}

function workflowUses(provider: string): KeyUse[] {
	if (provider === "site") return ["workflowAll"];
	if (isAi(provider)) return ["workflowWriting"];
	// The writing: where no AI key of theirs does it (integrations/highlevel-workflows/backends.ts writtenByMachine).
	return ["workflowVoice", "workflowRender", "workflowOwnModels", "workflowMedia"];
}

function workflowRows(input: readonly WorkflowInput[], store: "workflow" | "remote", site: string | null): KeyRow[] {
	const locationHas = new Set(input.filter((b) => b.scope === "location" && !b.keyId).map((b) => b.provider));
	return input.map((b) => {
		const owner: KeyOwner = b.scope === "company" ? "company" : "location";
		const forwards = store === "workflow" && b.provider === "site";
		const rowSite = forwards ? (b.details.url ?? (b.accountName ? `https://${b.accountName}` : null)) : site;
		return {
			id: `${store}:${owner}:${b.provider}${b.keyId ? `:${b.keyId}` : ""}`,
			connection: "",
			name: null,
			inUse: true,
			named: b.keyId ? { id: b.keyId, name: b.keyName || b.keyId } : null,
			store,
			place: store === "remote" ? ("other-site" as const) : ("site" as const),
			owner,
			provider: b.provider,
			label: keyLabel(b.provider),
			hint: normalizeHint(b.hint),
			account: b.provider === "site" ? null : b.accountName,
			uses: workflowUses(b.provider),
			runsOn: store === "remote" ? ("kept" as const) : forwards ? ("forward" as const) : isAi(b.provider) ? ("siteAi" as const) : machineKeyRunsOn(b.provider),
			status: b.status === "needs_reconnect" ? ("refused" as const) : b.status === "unchecked" ? ("unchecked" as const) : ("ok" as const),
			message: b.status === "needs_reconnect" ? b.message : null,
			replaced: owner === "company" && !b.keyId && locationHas.has(b.provider),
			shareable: false,
			linked: store === "workflow" && b.linked ? b.linked : null,
			runsWorkflowsFor: [],
			site: rowSite,
			models:
				store === "workflow" && isAi(b.provider)
					? {
							kind: "workflow" as const,
							jobs: WORKFLOW_KEY_JOBS.map((job) => ({ job: job as string, model: chosenWorkflowModel(b.details, job) })),
							defaultModel: b.details[DEFAULT_MODEL_DETAIL] || null,
						}
					: null,
			usage: store === "workflow" && isAi(b.provider) ? (b.usage ?? null) : null,
		};
	});
}

export interface KeyInventoryInput {
	deviceAi?: AiKeysInput | null;
	accountAi?: AiKeysInput | null;
	deviceCompute?: readonly ComputeInput[] | null;
	accountCompute?: readonly ComputeInput[] | null;
	deviceService?: readonly ServiceInput[] | null;
	accountService?: readonly ServiceInput[] | null;
	/** Keys other people shared with the viewer (lib/keys/shares.ts). */
	sharedWithMe?: readonly { provider: string; sharedBy: string; inUse: boolean }[] | null;
	workflow?: readonly WorkflowInput[] | null;
	/** What the scope's own Action Editor site reported, when workflows forward there (stage 5). */
	remote?: { site: string; backends: readonly WorkflowInput[] } | null;
}

export interface KeyGroup {
	place: KeyPlace;
	/** For "other-site": that site's address. */
	site: string | null;
	rows: KeyRow[];
}

const OWNER_ORDER: Record<KeyOwner, number> = { me: 0, location: 1, company: 2 };

function sortRows(rows: KeyRow[]): KeyRow[] {
	return [...rows].sort((a, b) => OWNER_ORDER[a.owner] - OWNER_ORDER[b.owner] || a.label.localeCompare(b.label) || Number(b.inUse) - Number(a.inUse) || (a.named?.name ?? a.name ?? "").localeCompare(b.named?.name ?? b.name ?? ""));
}

/** Every key, in the order Settings → Keys shows it: this browser, this site, then the other site. */
export function keyInventory(input: KeyInventoryInput): KeyGroup[] {
	const browser = sortRows([
		...(input.deviceAi ? aiRows(input.deviceAi, "device-ai") : []),
		...(input.deviceCompute ? computeRows(input.deviceCompute, "device-compute") : []),
		...serviceRows(input.deviceService ?? [], "device-service"),
	]);
	const workflow = input.workflow ? workflowRows(input.workflow, "workflow", null) : [];
	// A personal key says which workflows here run on it; a location's own key wins over the agency's.
	const mine = (rows: KeyRow[]) =>
		rows.map((r) => {
			const runs = workflow.filter((w) => r.sharedBy === undefined && w.linked?.you && (w.linked.connection ?? "") === r.connection && w.provider === r.provider && !w.replaced).map((w) => w.owner as "location" | "company");
			return runs.length ? { ...r, runsWorkflowsFor: runs } : r;
		});
	// A machine sign-in (Hugging Face) or a service's key of one's own while a shared one does the work.
	const paused = (r: KeyRow): KeyRow => {
		if (!r.inUse) return r;
		const by = input.sharedWithMe?.find((s) => s.inUse && s.provider === r.provider);
		return by ? { ...r, pausedFor: by.sharedBy } : r;
	};
	const site = sortRows([
		...mine(input.accountAi ? aiRows(input.accountAi, "account-ai") : []),
		...mine(input.accountCompute ? computeRows(input.accountCompute, "account-compute").map(paused) : []),
		...serviceRows(input.accountService ?? [], "account-service").map(paused),
		...workflow,
	]);
	const groups: KeyGroup[] = [
		{ place: "browser", site: null, rows: browser },
		{ place: "site", site: null, rows: site },
	];
	if (input.remote) {
		groups.push({ place: "other-site", site: input.remote.site, rows: sortRows(workflowRows(input.remote.backends, "remote", input.remote.site)) });
	}
	return groups;
}

/**
 * Which providers a personal key on the account may be shared to a HighLevel scope as (K2), and the
 * workflow backend fields it becomes. Null when this row cannot be shared.
 */
export function shareTargetProvider(row: Pick<KeyRow, "store" | "provider" | "shareable">): string | null {
	if (!row.shareable) return null;
	if (row.store === "account-ai" && isAi(row.provider)) return row.provider;
	if (row.store === "account-compute" && isWorkflowMachine(row.provider)) return row.provider;
	return null;
}

/** The host a person reads for a site address ("studio.example.com"), or the text itself when it is not a URL. */
export function siteHost(url: string | null): string {
	if (!url) return "";
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}
