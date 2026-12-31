/**
 * Language work in the tab answered through a person's own AI key
 * (lib/llm/own-keys) instead of a model this device loads.
 *
 * The decision sits above the engine: a key is not a model, so there is no
 * backend for it and nothing here touches the model manager. `acquireLlm`
 * (llm-session.ts) asks `ownKeyLeaseWanted` + `ownKeyChoiceFor`; when a key
 * answers that kind of work the lease loads nothing and opens a route here for
 * its lifetime. A caller then completes through the lease (`lease.complete`)
 * or, where the lease is out of reach, through
 * `completeForTask(scope, device, …)`, which sends the prompt to the key only
 * while a key lease of that same scope is open. Routes are kept per scope, so
 * a content-writing lease on a key and a clipping lease on a device model can
 * be alive together without a prompt going to the wrong place.
 *
 * Which key, and where it is kept (on the account, or in this browser's vault)
 * is one question, answered by lib/llm/own-keys/here.ts. An account key is
 * asked through our server; a device key is asked by this tab, and a route on
 * one holds its vault open so a long job does not lose the key halfway.
 *
 * Never on a worker box's page (it is signed in as whoever's job it runs; the
 * server decides that separately, and a box must not ask for a password),
 * never in the AI window (it serves other tabs), never for the Director
 * (lib/ai-director decides its own). A guest has no account, so only a key
 * kept on the device answers for one.
 *
 * Browser-safe: fetch only, through lib/llm/own-keys.
 */

import type { CompletionOptions } from "../llm/backends/types";
import { OwnKeyError } from "../llm/own-keys/client";
import { holdDeviceVault } from "../llm/own-keys/device";
import {
	completeWithOwnKeyHere,
	ownKeyAllowedHere,
	ownKeyHere,
	ownKeyProviderName,
	primeOwnKeysHere,
	resolveOwnKeyHere,
} from "../llm/own-keys/here";
import { jobKeyFor, parseJobKey, withJobKey } from "../llm/own-keys/job-key";
import { workflowKeyNote } from "../llm/own-keys/job-tools";
import { isOwnKeyUse, OWN_KEY_CONTEXT_SIZE, type OwnKeyAnswer, type OwnKeyChoice } from "../llm/own-keys/uses";
import type { LlmScope } from "./browser-ai-preference";
import type { LeasePriority } from "./types";

/** The context a gate assumes when a key answers. The number is kept with the shared shapes. */
export { OWN_KEY_CONTEXT_SIZE };

/** A page that may use a key: a person's tab, never a box page or the AI window. */
export { ownKeyAllowedHere };

/** "Claude", "OpenAI" or "Gemini": the provider's own label when it is loaded. */
export function ownKeyProviderLabel(choice: Pick<OwnKeyChoice, "provider"> & { place?: OwnKeyAnswer["place"] }): string {
	return ownKeyProviderName(choice);
}

/**
 * Whether a key answers this kind of work, from what is already loaded. The
 * one question for gates that used to ask "is a model ready, big enough, wide
 * enough": a key counts as all three. False before the first load, on a box
 * page and for the Director. A device key counts while its vault is open, or
 * while a person can be asked to open it.
 */
export function ownKeyAnswers(scope: LlmScope): boolean {
	return ownKeySyncChoice(scope) !== null;
}

/** The same question, with the answer: which provider and model, and where the key is kept. */
export function ownKeySyncChoice(scope: LlmScope): OwnKeyAnswer | null {
	if (scope === "director") return null;
	return ownKeyHere(scope);
}

/** Read the keys once, early, so the sync gates know. Nothing on a box page; a guest's account is not asked for. */
export function primeOwnKeys(): void {
	primeOwnKeysHere();
}

/**
 * Whether a lease request may be answered by a key at all, before asking. A
 * lease is for work. A request for a named model, or an explicit "load this"
 * click (`force`), is about the device, and idle work was asked for by nobody:
 * none of those may spend the person's key.
 */
export function ownKeyLeaseWanted(
	scope: LlmScope,
	opts: { modelId?: string; force?: boolean; priority?: LeasePriority } = {},
): boolean {
	if (scope === "director") return false;
	if (opts.modelId || opts.force || opts.priority === "idle") return false;
	return keyMayAnswerHere(scope);
}

/**
 * A person's tab, or any page (a box page too) while a queued job holding a
 * pass for this kind of work runs on it (lib/llm/own-keys/job-key.ts).
 */
function keyMayAnswerHere(scope: LlmScope): boolean {
	if (scope === "director") return false;
	return ownKeyAllowedHere() || (isOwnKeyUse(scope) && jobKeyFor(scope) !== null);
}

/**
 * The key for this scope, loading what is not loaded yet. `ask`: a person
 * started this work, so a locked device key asks for the master password once
 * (and throws "locked" if they close the question). Without it a locked
 * device key is passed over.
 */
export async function ownKeyChoiceFor(
	scope: LlmScope,
	opts: { ask?: boolean; signal?: AbortSignal } = {},
): Promise<OwnKeyAnswer | null> {
	if (scope === "director") return null;
	return resolveOwnKeyHere(scope, opts);
}

// ─── Routes: one per scope, open while a key lease of that scope is alive ─────

interface ScopeRoute {
	choice: OwnKeyAnswer;
	leases: number;
	/** Set once the key is gone, refused or locked: every later prompt fails at once. */
	gone: OwnKeyError | null;
	/** A device key: lets the vault lock for inactivity again once the last lease is released. */
	unhold: () => void;
}

const routes = new Map<LlmScope, ScopeRoute>();

export interface OwnKeyRouteHandle {
	readonly scope: LlmScope;
	readonly choice: OwnKeyAnswer;
	complete(prompt: string, options?: CompletionOptions): Promise<string>;
	/** Idempotent. */
	close(): void;
}

/** Open (or join) the scope's route. The lease that took a key holds this until it is released. */
export function openOwnKeyRoute(scope: LlmScope, choice: OwnKeyAnswer): OwnKeyRouteHandle {
	let route = routes.get(scope);
	if (route) route.leases++;
	else {
		// While a job uses a device key its vault does not lock for inactivity. Lock, a reload
		// and a reset still end it, and the job then fails with the "locked" error below.
		route = { choice, leases: 1, gone: null, unhold: choice.place === "device" ? holdDeviceVault() : () => {} };
		routes.set(scope, route);
	}
	const held = route;
	let closed = false;
	return {
		scope,
		choice: held.choice,
		complete: (prompt, options) => completeOnRoute(scope, held, prompt, options),
		close: () => {
			if (closed) return;
			closed = true;
			held.leases--;
			if (held.leases <= 0) {
				held.unhold();
				if (routes.get(scope) === held) routes.delete(scope);
			}
		},
	};
}

/** The key answering this scope right now (a key lease of that scope is alive), or null. */
export function ownKeyRouteChoice(scope: LlmScope): OwnKeyAnswer | null {
	return routes.get(scope)?.choice ?? null;
}

export function ownKeyRouteActive(scope: LlmScope): boolean {
	return routes.has(scope);
}

/** The context size a gate should use: the key's when a key lease of this scope is alive, else the device model's. */
export function contextSizeForTask(scope: LlmScope, deviceContextSize: number): number {
	return routes.has(scope) ? OWN_KEY_CONTEXT_SIZE : deviceContextSize;
}

/** The codes that mean the key will not answer again in this job. */
const GONE_CODES = new Set(["no_key", "key_refused", "locked"]);

function goneError(choice: OwnKeyAnswer, err: OwnKeyError): OwnKeyError {
	const provider = ownKeyProviderLabel(choice);
	// A HighLevel workflow's key: the step fails, and is never run another way.
	if (choice.workflow) return new OwnKeyError(workflowKeyNote(err.code, choice.house ? null : provider), err.code, err.status);
	const message =
		err.code === "key_refused"
			? `${provider} refused your AI key, so this stopped. Replace the key in Settings, or start again to run it without the key.`
			: err.code === "locked"
				? `Your ${provider} key on this device was locked, so this stopped. Unlock it in Settings with your master password and start again.`
				: `Your ${provider} key is no longer chosen for this work, so it stopped. Start it again to run it without the key.`;
	return new OwnKeyError(message, err.code, err.status);
}

async function completeOnRoute(
	scope: LlmScope,
	route: ScopeRoute,
	prompt: string,
	options?: CompletionOptions,
): Promise<string> {
	if (options?.signal?.aborted) throw new Error("Stopped");
	// A box page sends a prompt through a key only with the running job's own pass.
	if (!keyMayAnswerHere(scope) || (!ownKeyAllowedHere() && route.choice.place !== "job")) {
		throw new Error("An AI key cannot answer on this page.");
	}
	// Pictures are not sent through a key yet, and this lease loaded no model that could read them.
	if (options?.images?.length) {
		throw new Error(
			`Pictures cannot be read through your ${ownKeyProviderLabel(route.choice)} key yet. Turn the key off for this kind of work to use a model on this device.`,
		);
	}
	// The key went mid-job: say so once per prompt without asking again, and never
	// start a model download in the middle of the work.
	if (route.gone) throw route.gone;
	try {
		return await completeWithOwnKeyHere(
			route.choice,
			scope,
			{
				prompt,
				...(options?.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
				...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
				...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
				...(options?.schema ? { schema: options.schema } : {}),
			},
			options?.signal,
		);
	} catch (err) {
		if (err instanceof OwnKeyError && GONE_CODES.has(err.code)) {
			route.gone = goneError(route.choice, err);
			throw route.gone;
		}
		throw err;
	}
}

/**
 * One prompt for a kind of work, from code that cannot reach its lease: to the
 * key while a key lease of this scope is alive, otherwise to `device` (the
 * engine's `complete`). The scope is always said by the caller; nothing is
 * guessed from what the engine last loaded.
 */
export function completeForTask(
	scope: LlmScope,
	device: (prompt: string, options?: CompletionOptions) => Promise<string>,
	prompt: string,
	options?: CompletionOptions,
): Promise<string> {
	const route = routes.get(scope);
	if (route && keyMayAnswerHere(scope)) return completeOnRoute(scope, route, prompt, options);
	// A HighLevel workflow's job: only its scope's key answers, lease or no lease. The route is
	// opened for this one prompt, and a model on this machine is never asked (W2).
	const job = workflowJobAnswer(scope);
	if (job) {
		const handle = openOwnKeyRoute(scope, job);
		return handle.complete(prompt, options).finally(() => handle.close());
	}
	return device(prompt, options);
}

/** The key of the HighLevel workflow job running this kind of work on this page, or null. */
function workflowJobAnswer(scope: LlmScope): OwnKeyAnswer | null {
	if (!isOwnKeyUse(scope)) return null;
	const key = jobKeyFor(scope);
	return key?.workflow ? { provider: key.provider, model: key.model, place: "job", workflow: true, ...(key.house ? { house: true as const } : {}) } : null;
}

/**
 * Runs a queued job's handler with its key (`withJobKey`) and that key's route open from start
 * to finish, so every prompt of that kind of work goes to the key: the ones asked under a lease
 * and the ones asked between leases (a clip-ideas run labels cards, plans a joined idea and
 * types links outside its detection lease). A job with no key runs as it is.
 */
export function withJobKeyRoute<T>(raw: unknown, run: () => Promise<T>): Promise<T> {
	const key = parseJobKey(raw);
	if (!key) return run();
	return withJobKey(raw, async () => {
		const held = jobKeyFor(key.use);
		const handle = held
			? openOwnKeyRoute(key.use, {
					provider: held.provider,
					model: held.model,
					place: "job",
					...(held.workflow ? { workflow: true as const } : {}),
					...(held.house ? { house: true as const } : {}),
				})
			: null;
		try {
			return await run();
		} finally {
			handle?.close();
		}
	});
}

/** True for the error a prompt throws once the key is gone, refused or (a device key) locked mid-job. */
export function isOwnKeyGone(err: unknown): err is OwnKeyError {
	return err instanceof OwnKeyError && GONE_CODES.has(err.code);
}

export function _resetOwnKeyRoutesForTests(): void {
	for (const route of routes.values()) route.unhold();
	routes.clear();
}
