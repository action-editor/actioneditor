/**
 * Paid workflow runs: a step that runs on this site's own machines or AI, for one price a finished run or
 * for each minute of what it made, charged to the wallet HighLevel bills for the location.
 *
 * Only a step that says so is paid: `paid` in Where it runs (this site's machines), in AI key (this
 * site's AI), or in both. Automatic never becomes paid, and neither does a missing connection. This site's
 * AI is the open models on that same machine, at no price of their own, unless the site's owner gave the step
 * to an AI account (lib/site/workflow-price-table.ts AiSteps). The site's
 * owner sets the prices and connects what the runs use (the `workflowPaid…` settings, and rows of
 * ghl_workflow_backends under the company id WORKFLOW_HOUSE); the agency turns paid runs on, with a
 * monthly cap (paid-store.ts). A run's price, or the most it can cost, is put aside before it starts, and
 * its price is charged once when its job ended with something useful (settle.ts, billing.ts).
 *
 * Pure: no I/O. What a step does with this is in actions.ts.
 */

import { WORKFLOW_HOUSE } from "@/lib/fleet/workflow-stamp";
import { DEFAULT_MODEL_DETAIL } from "@/lib/llm/own-keys/workflow-models";
import { siteName } from "@/lib/site/name";
import { accountRef, accountsFor, accountTakes, kindOfJob, PAID_AI_PROVIDERS, PAID_MACHINE_PROVIDERS, type PaidAccounts, waysOf } from "@/lib/site/paid-accounts";
import { lengthInWords, type MinutePrice, priceEnds, WORKFLOW_PRICE_KEYS, type WorkflowMeter, type WorkflowPriceKey, type WorkflowPrices } from "@/lib/site/workflow-paid";
import { type AiSteps, PRICED_STEPS, stepAction, stepHasPlace, stepOfAction, stepParts, type StepParts } from "@/lib/site/workflow-price-table";
import { hasWords, textLanguage } from "@/lib/translate/text-language";
import { type BackendProvider, type KindPick, RUNNABLE, type WorkKind } from "./backends";
import { LANGUAGE_CHOICES } from "./catalog";
import { languagesOf, NARRATION_CHARACTERS, text } from "./logic";

/** What a step's Where it runs and AI key fields hold for a paid run. */
export const PAID_CHOICE = "paid";

/** What one paid run, and one location, may take. The numbers a person meets are in the texts below too. */
export const PAID_LIMITS = {
	/** Characters of a text to translate: a longer one would be cut off by the most a model writes at once. */
	translateCharacters: 5_000,
	clipIdeas: 10,
	clipIdeasUnsaid: 5,
	/** Paid runs of one location that may wait at the same time. */
	waiting: 100,
	/** Runs of one location in 24 hours that used our machines or AI and ended with nothing. */
	failed: 20,
	/**
	 * Pieces of a transcript, 50 seconds each: two hours. A file heard in parts (split when it was
	 * added, or too large to read at once) names no such pieces; runningMs is its limit.
	 */
	transcriptPieces: 144,
	/** A job of ours still running after this long is cancelled. */
	runningMs: 8 * 60 * 60_000,
} as const;

/**
 * The most one paid run may ask our AI: questions, tokens read and written, and questions open at once.
 * Clip ideas ask six at once, and a translation one for each of its eight languages: when a server stopped
 * in the middle of those, the same call made again still has room to ask them.
 */
export const PAID_AI_LIMITS = { calls: 300, input: 400_000, output: 80_000, open: 16 } as const;
/** What a question to an AI that was not reached, or that broke off, counts as written: a long answer. One run can lose 20 of them. */
export const PAID_AI_LOST_ANSWER = 4_000;

export function isPaidChoice(v: unknown): boolean {
	const raw = v && typeof v === "object" ? (v as { value?: unknown }).value : v;
	return typeof raw === "string" && raw.trim().toLowerCase() === PAID_CHOICE;
}

/** What of a run is this site's. */
export interface PaidParts {
	/** The machine it runs on. */
	machine: boolean;
	/** The AI account that writes it. */
	ai: boolean;
	/** This site's own models write it on that machine, for no more than the machine's price. */
	own?: true;
}

const needsMachine = (kinds: readonly WorkKind[]) => kinds.some((k) => k !== "writing");

/** The prices of an action's parts. None for an action that is never paid. */
function pricedParts(action: string, aiSteps: AiSteps): StepParts {
	const step = stepOfAction(action);
	return step ? stepParts(step, aiSteps) : {};
}

/**
 * What a step asks to pay for, out of what its action needs: `paid` in a field the action does not use counts for
 * nothing. Null: nothing. `theirKey`: whether an AI key of theirs writes it. Where none does, a step on this site's
 * machine is written by this site's own models, which cost nothing on top.
 */
export function paidParts(action: string, kinds: readonly WorkKind[], data: Record<string, unknown>, aiSteps: AiSteps, theirKey = true): PaidParts | null {
	const runsHere = needsMachine(kinds) && isPaidChoice(data.runOn);
	const writes = kinds.includes("writing") && (isPaidChoice(data.aiKey) || (runsHere && !theirKey));
	const own = writes && pricedParts(action, aiSteps).own === true;
	const ai = writes && !own && isPaidChoice(data.aiKey);
	// A step that only writes has no field for where it runs: with this site's own models that is a machine of this site's.
	const machine = runsHere || (own && !needsMachine(kinds));
	return machine || ai || own ? { machine, ai, ...(own ? { own } : {}) } : null;
}

/** Which parts of an action the site offers: those with a price and, as far as `ready` says, an account of the site's to run on (houseReady). */
export function paidOffer(action: string, prices: WorkflowPrices | null, aiSteps: AiSteps, ready: (part: WorkflowPriceKey) => boolean = () => true): PaidParts {
	const priced = pricedParts(action, aiSteps);
	const has = (key: WorkflowPriceKey | undefined) => !!key && prices?.[key] !== undefined && ready(key);
	const machine = has(priced.machine);
	// An account writes captions and clip ideas only in a page on this site's own machine; a translation needs none.
	return { machine, ai: has(priced.ai) && (machine || !priced.machine), ...(machine && priced.own ? { own: true } : {}) };
}

/** What can be chosen in the steps, of all actions together. */
export interface PaidOffers {
	/** This site's machines, under Where it runs. */
	machine: boolean;
	/** This site's AI, under AI key. */
	ai: boolean;
	/** The kinds of work it covers. */
	kinds: WorkKind[];
	/** The actions that an AI account of the site's writes only on its machines, so that both have to be chosen: captions, clip ideas. */
	both: string[];
	/** Those that the site's own models write there, so that they need no AI key. */
	own: string[];
}

/** What the site offers for any action at all, as paidOffer says for one. */
export function anyPaidOffer(prices: WorkflowPrices | null, aiSteps: AiSteps, ready?: (part: WorkflowPriceKey) => boolean): PaidOffers {
	const offers = PRICED_STEPS.map((step) => {
		const action = stepAction(step);
		const { machine, ai, own } = paidOffer(action, prices, aiSteps, ready);
		const machinePart = stepParts(step, aiSteps).machine;
		const placed = stepHasPlace(step);
		return { action, machine: machine && placed, ai: ai || own === true, does: machinePart && PART_WORK[machinePart], both: ai && placed, own: own === true && placed };
	});
	const ai = offers.some((o) => o.ai);
	const does = offers.flatMap((o) => (o.machine && o.does ? [o.does] : []));
	return {
		machine: does.length > 0,
		ai,
		kinds: [...new Set<WorkKind>([...(ai ? (["writing"] as const) : []), ...does])],
		both: offers.flatMap((o) => (o.both ? [o.action] : [])),
		own: offers.flatMap((o) => (o.own ? [o.action] : [])),
	};
}

const NOTHING = "Nothing was run or charged.";

/** Texts that name this site. Each is made when it is read: the owner may change the name (/admin → Site). */
function namingSite<K extends string>(texts: (site: string) => Record<K, string>): Readonly<Record<K, string>> {
	const keys = Object.keys(texts("")) as K[];
	return Object.defineProperties({}, Object.fromEntries(keys.map((key) => [key, { enumerable: true, get: () => texts(siteName())[key] }]))) as Record<K, string>;
}

const inSettings = (site: string) => `under Workflows in ${site}'s HighLevel settings`;

/** Why a paid step was not run, as the step and the location's list of runs say it. None names an amount: a location reads them. */
export const PAID_REFUSALS = namingSite((site) => ({
	notOffered: `${site} does not offer this step as a paid run right now. Choose another place under Where it runs or AI key. ${NOTHING}`,
	forwarded: `A step sent on by another Action Editor site cannot be a paid run here. ${NOTHING}`,
	noAgency: `Paid runs need a location that belongs to a HighLevel agency. ${NOTHING}`,
	aiNeedsMachine: `${site}'s AI writes captions and clip ideas only on ${site}'s own machines. Choose ${site}'s machines under Where it runs too, or another AI key. ${NOTHING}`,
	noMachines: `${site}'s machines are not available right now. ${NOTHING}`,
	noAi: `${site}'s AI is not available right now. ${NOTHING}`,
	clonedVoice: `A cloned voice needs a machine with a graphics card, and ${site}'s machines have none right now. Choose a built-in voice, or Clore or SaladCloud machines of your own. ${NOTHING}`,
	price: `${site} cannot charge for this step right now: its price is outside what HighLevel takes for it. ${NOTHING}`,
	off: `Paid runs on ${site}'s machines and AI are not turned on for this location. An agency admin turns them on ${inSettings(site)}. ${NOTHING}`,
	cap: `The agency's monthly limit for paid runs is reached. ${NOTHING}`,
	unpaid: `Too many paid runs of this agency are not charged yet. Paid runs start again once they are. ${NOTHING}`,
	owed: `The charge for an earlier paid run at this location has not gone through, for example because the wallet is empty. Paid runs start again once it has; ${site} tries it again within 10 minutes. ${NOTHING}`,
	busy: `${PAID_LIMITS.waiting} paid runs are already waiting at this location. Put a Drip step before this one, so that fewer start at once. ${NOTHING}`,
	failing: `${PAID_LIMITS.failed} paid runs at this location ended with nothing in the last 24 hours, so no new one is started until some of them are a day old. The reasons are in the list of runs ${inSettings(site)}. ${NOTHING}`,
	noFunds: `The HighLevel wallet that pays for this location has no funds. Add funds in HighLevel, then run the step again. ${NOTHING}`,
	notConnected: `${site} is not connected to this location yet. Open ${site}'s settings at this location in HighLevel and choose Re-authorize in HighLevel. ${NOTHING}`,
	reinstall: `${site} may not charge at this location yet: it was installed before paid runs existed. Reinstall it on this location. Reinstalling removes the keys and triggers saved for the location, so note them first. ${NOTHING}`,
}));

export type PaidRefusal = keyof typeof PAID_REFUSALS;

/** Why a paid step failed for a reason of ours, on the Failed branch. */
export const PAID_FAILURES = namingSite((site) => ({
	unread: `${site} could not read what paid runs at this location need. Run the step again in a minute. ${NOTHING}`,
	funds: `HighLevel did not say whether this location's wallet has funds. Run the step again in a minute. ${NOTHING}`,
	notStarted: `The run was not started. ${NOTHING}`,
	twice: "HighLevel made this call twice, and the first one failed. Run the step again. Nothing was charged.",
}));

/** One paid run of a step: the input it takes, and its price. */
export interface PaidQuote {
	data: Record<string, unknown>;
	/** The meter it is charged on. */
	meterId: string;
	/** What one unit costs; by the minute, the most it can. */
	unitMicros: number;
	/** 1, or the number of languages. 0: nothing is left to do, and the step's text is its answer. */
	units: number;
	/** Set when the run is priced by the minute: what it costs is known when it has ended. */
	minute: MinutePrice | null;
}

/** This site's AI writes on this site's machines alone: why a step that asks for it on another cannot run, whatever is connected. */
export function partsRefusal(kinds: readonly WorkKind[], parts: PaidParts): string | null {
	return (parts.ai || parts.own) && !parts.machine && needsMachine(kinds) ? PAID_REFUSALS.aiNeedsMachine : null;
}

/** What the site's owner set, as the price of one step goes by it. */
export interface PaidTerms {
	prices: WorkflowPrices | null;
	aiSteps: AiSteps;
	/** The step's own (meterOfAction). */
	meter: WorkflowMeter | null;
}

/** The price of a step's paid parts and the input it runs with, or why it cannot be a paid run. */
export function paidQuote(action: string, kinds: readonly WorkKind[], parts: PaidParts, data: Record<string, unknown>, site: PaidTerms): PaidQuote | { refusal: string } {
	const offer = paidOffer(action, site.prices, site.aiSteps);
	if (!site.meter || (parts.machine && !offer.machine) || (parts.ai && !offer.ai) || (parts.own && !pricedParts(action, site.aiSteps).own)) return { refusal: PAID_REFUSALS.notOffered };
	const mixed = partsRefusal(kinds, parts);
	if (mixed) return { refusal: mixed };
	const input = paidInput(action, parts, data);
	if ("refusal" in input) return input;
	const priced = pricedParts(action, site.aiSteps);
	const price = (key: WorkflowPriceKey | undefined) => (key && site.prices?.[key]) || 0;
	const machine = parts.machine ? price(priced.machine) : 0;
	const ai = priceEnds(parts.ai ? price(priced.ai) : 0);
	const { least, most } = priceEnds(machine);
	if (least + ai.least < site.meter.minMicros || most + ai.most > site.meter.maxMicros) return { refusal: PAID_REFUSALS.price };
	return { ...input, meterId: site.meter.id, unitMicros: most + ai.most, minute: typeof machine === "number" ? null : machine };
}

/** A step's input as one price covers it: how long a text, how many ideas, which languages. */
function paidInput(action: string, parts: PaidParts, data: Record<string, unknown>): Pick<PaidQuote, "data" | "units"> | { refusal: string } {
	if (action === "generate_clip_ideas") {
		const typed = Number(text(data.count));
		const count = Number.isFinite(typed) && typed >= 1 ? Math.floor(typed) : PAID_LIMITS.clipIdeasUnsaid;
		if (count > PAID_LIMITS.clipIdeas) return { refusal: `A paid run finds at most ${PAID_LIMITS.clipIdeas} clip ideas. Lower the number in the step. ${NOTHING}` };
		return { data: { ...data, count }, units: 1 };
	}
	if (action === "translate") {
		const words = text(data.text);
		if (!words) return { refusal: `Text is required. ${NOTHING}` };
		if (words.length > PAID_LIMITS.translateCharacters) {
			return { refusal: `A paid translation takes at most ${PAID_LIMITS.translateCharacters.toLocaleString("en-US")} characters, and this text has ${words.length.toLocaleString("en-US")}. Shorten it, or use an AI key of your own. ${NOTHING}` };
		}
		const into = languagesOf(data);
		if (into.length === 0) return { refusal: `Pick at least one language. ${NOTHING}` };
		// Both are written into the question to an AI: what is not in the list is refused, or a step could ask it anything.
		const from = text(data.source).toLowerCase();
		const listed = (code: string) => LANGUAGE_CHOICES.some((c) => c.value === code);
		const names = LANGUAGE_CHOICES.map((c) => c.label).join(", ");
		if (!into.every(listed)) return { refusal: `A paid translation is into ${names} only. ${NOTHING}` };
		if (from && !listed(from)) return { refusal: `A paid translation is from ${names} only. Pick one of them, or leave From empty. ${NOTHING}` };
		// An emoji, a number or an address is the same in every language: it comes back as it is, and is not charged.
		if (!hasWords(words)) return { data: { ...data, languages: into }, units: 0 };
		// An AI account sees by itself what language a text is in. The models that only translate have to be told it.
		const source = from || (parts.own ? textLanguage(words) : "");
		if (!source && parts.own) return { refusal: `Which language this text is in could not be told for certain. Choose it under From in the step. ${NOTHING}` };
		// Nor is a text translated into its own language, or charged for that.
		return { data: { ...data, languages: into, source }, units: into.filter((code) => code !== source).length };
	}
	// A free run speaks the first of a longer text; a paid one would charge the whole price for a part of it.
	if (action === "narrate" && text(data.text).length > NARRATION_CHARACTERS) {
		return { refusal: `A paid narration takes at most ${NARRATION_CHARACTERS} characters, and this text has ${text(data.text).length.toLocaleString("en-US")}. Shorten it. ${NOTHING}` };
	}
	return { data, units: 1 };
}

/** One of this site's own accounts for paid runs, as a step needs it: no secret. */
export interface HouseRow {
	provider: BackendProvider;
	/** Empty for the first at its provider; any further one has a name of its own (lib/site/paid-accounts.ts accountRef). */
	keyId: string;
	status: "ok" | "unchecked" | "needs_reconnect";
	/** An AI key's model, for all that a paid run writes. Null until the site's owner picked one: it is not used before. */
	model: string | null;
	/** It takes no new run this month: its machines cost its cap already (atMonthlyCap), or it had as many runs as it may. */
	capped?: boolean;
	/** What upkeep keeps with a machine account's connection (pool.ts, space.ts). Not for a page. */
	details?: Readonly<Record<string, string>>;
}

/** This site's own accounts, as a run that is sold in one way finds them. */
export interface House {
	/** Oldest first. */
	rows: readonly HouseRow[];
	/** The order and the rules the site's owner set. */
	saved: PaidAccounts | null;
	/** lib/site/paid-ways.ts: an account may be for some of the ways only. */
	way: string;
}

/** What is kept of one of these accounts, as far as a run needs it (backend-store.ts). */
type KeptAccount = Pick<HouseRow, "provider" | "status"> & { keyId: string | null; details: Readonly<Record<string, string>> | null };

/** These accounts for runs that are sold in one way. `load`: what each did this month, by its name (paid-store.ts paidAccountLoad); only needed when one has a limit. */
export function houseOf(accounts: readonly KeptAccount[], load: ReadonlyMap<string, { runs: number }> | null, saved: PaidAccounts | null, way: string, now = Date.now()): House {
	const rows = accounts.map(({ provider, keyId, status, details }): HouseRow => {
		const ref = accountRef(provider, keyId);
		const runs = load?.get(ref)?.runs ?? 0;
		return {
			provider,
			keyId: keyId ?? "",
			status,
			model: details?.[DEFAULT_MODEL_DETAIL] || null,
			capped: atMonthlyCap(details, now) || runs >= (saved?.rules?.[ref]?.runs ?? Number.POSITIVE_INFINITY),
			...(HOUSE_MACHINES.includes(provider) ? { details: details ?? {} } : {}),
		};
	});
	return { rows, saved, way };
}

/** The month a pool's rent is counted for (UTC), such as `2027-01`: `spendMonth` beside `spendUsd` in its details. */
export function spendMonthOf(now: number): string {
	return new Date(now).toISOString().slice(0, 7);
}

/** Whether a pool's rent this month, as upkeep last counted it (pool.ts), has reached the monthly cap in its details. Last month's, until the first pass of a new one, says nothing. */
export function atMonthlyCap(details: Readonly<Record<string, string>> | null | undefined, now = Date.now()): boolean {
	const cap = Number(details?.cap);
	return cap > 0 && details?.spendMonth === spendMonthOf(now) && Number(details?.spendUsd) >= cap;
}

/** What the site's owner may connect for paid runs. */
export const HOUSE_MACHINES: readonly BackendProvider[] = PAID_MACHINE_PROVIDERS;
export const HOUSE_AI: readonly BackendProvider[] = PAID_AI_PROVIDERS;

/** The kind of work each priced part is, for the account that does it. A machine writes with this site's own models where it renders: in its page, or beside it. */
const PART_WORK = Object.fromEntries(WORKFLOW_PRICE_KEYS.map((key) => [key, kindOfJob(key) === "ai" ? "writing" : key === "voice" ? "voice" : "render"])) as Record<WorkflowPriceKey, WorkKind>;
const MACHINE_PARTS = WORKFLOW_PRICE_KEYS.filter((key) => PART_WORK[key] !== "writing");

/** What a run of an action that is on one of this site's machines pays that machine for. Null: it is never paid. */
export function machinePart(action: string): WorkflowPriceKey | null {
	const step = stepOfAction(action);
	return (step && stepParts(step, []).machine) ?? null;
}

/** The accounts that can do a priced part of a run, in the order they are tried. `toStart`: for a run that starts now, so none that takes no more this month. */
export function houseAccounts(part: WorkflowPriceKey, house: House, toStart = false, runnable: ReadonlySet<string> = RUNNABLE): HouseRow[] {
	const work = PART_WORK[part];
	return accountsFor(part, house.rows, house.saved).filter(
		(a) =>
			runnable.has(`${a.provider}:${work}`) &&
			a.status !== "needs_reconnect" &&
			(work !== "writing" || !!a.model) &&
			!(toStart && a.capped) &&
			accountTakes(a, house.way, house.saved),
	);
}

/** Which priced parts this site has an account for. `now`: one that can take a run at this moment, and not only next month. */
export function houseReady(house: House, now = false, runnable: ReadonlySet<string> = RUNNABLE): (part: WorkflowPriceKey) => boolean {
	return (part) => houseAccounts(part, house, now, runnable).length > 0;
}

/** Whether this site has a machine account for any part that needs a machine, whatever has a price. */
export function houseHasMachines(house: House, now = false): boolean {
	return MACHINE_PARTS.some(houseReady(house, now));
}

/** The machine accounts at which a run of any kind can start now, by their names (accountRef). */
export function startableAccounts(house: House): Set<string> {
	return new Set(waysOf("machine").flatMap(({ id: way }) => MACHINE_PARTS.flatMap((part) => houseAccounts(part, { ...house, way }, true).map((a) => accountRef(a.provider, a.keyId)))));
}

/** This site's own accounts for the paid parts of a run, in the order they are tried, or why it cannot run. None for a part that is not paid. */
export function pickHouse(action: string, parts: PaidParts, aiSteps: AiSteps, house: House, runnable: ReadonlySet<string> = RUNNABLE): { machines: HouseRow[]; ai: HouseRow[] } | { refusal: string } {
	const priced = pricedParts(action, aiSteps);
	const of = (part: WorkflowPriceKey | undefined) => (part ? houseAccounts(part, house, true, runnable) : []);
	const machines = parts.machine ? of(priced.machine) : [];
	const ai = parts.ai ? of(priced.ai) : [];
	if (parts.ai && ai.length === 0) return { refusal: PAID_REFUSALS.noAi };
	if (parts.machine && machines.length === 0) return { refusal: PAID_REFUSALS.noMachines };
	return { machines, ai };
}

/** What a step runs on when its paid parts are done by these accounts of this site's. What no AI account writes is work for the machine (PART_WORK). */
export function housePicks(kinds: readonly WorkKind[], machine: HouseRow | null, ai: HouseRow | null): KindPick[] {
	const work = new Set(kinds.map((kind) => (kind === "writing" && !ai ? "render" : kind)));
	return [...work].flatMap((kind) => {
		const account = kind === "writing" ? ai : machine;
		return account ? [{ kind, provider: account.provider, scope: "company" as const, ownerId: WORKFLOW_HOUSE, ...(account.keyId ? { keyId: account.keyId } : {}) }] : [];
	});
}

/** The kinds of work a paid part covers; the rest runs on the location's or its agency's connections, as in any step. */
export function paidKinds(kinds: readonly WorkKind[], parts: PaidParts): WorkKind[] {
	return kinds.filter((k) => (k === "writing" ? parts.ai || parts.own : parts.machine));
}

/** What the charge says in HighLevel's wallet: "Write a caption: machine and AI", and by the minute also how long it was: "Render a template: machine, 1 min 32 s". */
export function chargeDescription(actionName: string, parts: PaidParts, seconds: number | null = null): string {
	const length = lengthInWords(seconds);
	return `${actionName}: ${parts.machine && parts.ai ? "machine and AI" : parts.ai ? "AI" : "machine"}${length ? `, ${length}` : ""}`;
}
