/** The browser's side of /api/account/business, /api/account/business/places, /api/research/industry-accounts, /api/research/plan and /api/research/ideas. Each throws when the answer is not a good one. */
import { type ClientPlans, type ClientStep, clientOfSteer, planOfClient } from "./client-plan";
import type { PlanState, PostNumbers, Vote } from "./plan";
import type { BusinessState, IndustryAccount, Option, Reach } from "./profile";

const BUSINESS = "/api/account/business";
const ACCOUNTS = "/api/research/industry-accounts";
const PLAN = "/api/research/plan";

/** What the server did not take of a client: which field, or the person's own key and what is wrong with it. */
export class ClientRefused extends Error {
	constructor(
		readonly problem: string,
		readonly key = false,
	) {
		super(problem);
	}
}

/** What was typed is not a public website address. */
export class WebsiteRefused extends Error {}

async function ask<T>(url: string, method = "GET", body?: unknown): Promise<T> {
	const res = await fetch(url, {
		method,
		credentials: "same-origin",
		...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
	if (res.ok) return (await res.json()) as T;
	const said = (await res.json().catch(() => null)) as { problem?: unknown } | null;
	if (said?.problem === "website") throw new WebsiteRefused();
	throw new Error(`${url} ${res.status}`);
}

/** Throws for an answer without the profile too, so no screen has to check. */
async function state(answer: Promise<BusinessState>): Promise<BusinessState> {
	const got = await answer;
	if (!got.profile || !Array.isArray(got.industries)) throw new Error("no profile");
	return got;
}

export const loadBusiness = () => state(ask(BUSINESS));
export const saveBusiness = (change: { website?: string; industries?: string[]; reach?: Reach | null; places?: string[] }) => state(ask(BUSINESS, "PUT", change));
/** Takes up to a minute or two. */
export const lookUpBusiness = () => state(ask(`${BUSINESS}/lookup`, "POST"));

export async function searchPlaces(text: string): Promise<Option[]> {
	if (text.trim().length < 2) return [];
	return (await ask<{ places: Option[] }>(`/api/account/business/places?q=${encodeURIComponent(text)}`)).places;
}

type Found = { accounts: IndustryAccount[]; searched: boolean };
export const loadAccounts = (industry: string, area: string) => ask<Found>(`${ACCOUNTS}?${new URLSearchParams({ industry, area })}`);
/** Has Claude look, when nobody had, or for `more` to add to what is kept. Takes up to a few minutes. */
export const findAccounts = (industry: string, area: string, more = false) => ask<Found>(ACCOUNTS, "POST", { industry, area, more });

/** Throws for an answer that is not a plan's state. */
async function plan(answer: Promise<PlanState>): Promise<PlanState> {
	const got = await answer;
	if (typeof got?.steerId !== "string") throw new Error("no plan state");
	return got;
}
export const loadPlan = () => plan(ask(PLAN));
/** Takes a few minutes. */
export const makePlan = (locale: string) => plan(ask(PLAN, "POST", { locale }));
/** One of the plan's lines, for a pipeline steered by it: "" when the plan is someone else's or cannot be read. */
export async function planLineFor(listId: string, lineOf: (plan: PlanState["plan"]) => string): Promise<string> {
	const client = clientOfSteer(listId);
	if (client) return lineOf(planOfClient((await loadClients().catch(() => null))?.clients.find((c) => c.id === client)));
	const state = await loadPlan().catch(() => null);
	return state?.steerId === listId ? lineOf(state.plan) : "";
}

export const changeIdea = (id: string, change: { vote?: Vote; used?: true }) => ask<{ ok: true }>("/api/research/ideas", "PATCH", { id, ...change });

/** Throws for an answer that is not the posts. */
async function posts(answer: Promise<PostNumbers>): Promise<PostNumbers> {
	const got = await answer;
	if (!Array.isArray(got?.own?.posts) || !Array.isArray(got.market?.posts)) throw new Error("no posts");
	return got;
}
export const loadPosts = () => posts(ask("/api/research/posts"));
/** Takes up to a few minutes, and may use their Apify credit. */
export const readPosts = (which: "own" | "market") => posts(ask("/api/research/posts", "POST", { which }));

const CLIENTS = "/api/research/clients";
async function askClients<T extends ClientPlans>(url: string, method = "GET", body?: unknown): Promise<T> {
	const res = await fetch(url, { method, credentials: "same-origin", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
	const got = (await res.json().catch(() => null)) as (T & { problem?: string; error?: string; key?: boolean }) | null;
	if (res.ok && Array.isArray(got?.clients)) return got;
	throw got?.key ? new ClientRefused(got.error ?? "", true) : got?.problem ? new ClientRefused(got.problem) : new Error(`${url} ${res.status}`);
}
export interface ClientFields {
	name: string;
	website: string;
	accounts: string[];
	industry: string;
	area: string;
}
export const loadClients = () => askClients(CLIENTS);
export const addClient = (fields: ClientFields) => askClients<ClientPlans & { added: string }>(CLIENTS, "POST", fields);
export const changeClient = (id: string, change: Partial<ClientFields> & { shared?: boolean }) => askClients(CLIENTS, "PATCH", { id, ...change });
export const removeClient = (id: string) => askClients(CLIENTS, "DELETE", { id });
/** One step of a client's plan. Takes up to a few minutes. */
export const runClientStep = (id: string, step: ClientStep, locale: string) => askClients<ClientPlans & { failed: string[] }>(`${CLIENTS}/run`, "POST", { id, step, locale });
