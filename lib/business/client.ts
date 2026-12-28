/** The browser's side of /api/account/business, /api/account/business/places and /api/research/industry-accounts. Each throws when the answer is not a good one. */
import type { BusinessState, IndustryAccount, Option, Reach } from "./profile";

const BUSINESS = "/api/account/business";
const ACCOUNTS = "/api/research/industry-accounts";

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
/** Has Claude look, when nobody had. Takes up to a minute or two. */
export const findAccounts = (industry: string, area: string) => ask<Found>(ACCOUNTS, "POST", { industry, area });
