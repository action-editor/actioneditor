/**
 * What a browser or an email holds about a plan at /plan/<name>, signed here so nobody can write one:
 * that the plan's password was given (a cookie, until the password changes), that a plan started
 * without an account was started there (kept by the page, so its maker can put it on a pipeline once
 * they have an account), which video a picture in an email is of, and which reading of posts is over. Server only.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { signState, verifyState } from "@/lib/ghl/sso";

const DAY = 24 * 60 * 60_000;
export const PASS_SECONDS = 30 * 24 * 60 * 60;
export const PASSWORD_MAX = 200;

const scramble = (typed: string, salt: Buffer) => scryptSync(typed.normalize("NFKC"), salt, 32);

/** What is kept of a password. */
export function hashPassword(typed: string): string {
	const salt = randomBytes(16);
	return `${salt.toString("base64url")}.${scramble(typed, salt).toString("base64url")}`;
}

export function passwordOpens(typed: string, kept: string): boolean {
	const [salt, hash] = kept.split(".").map((part) => Buffer.from(part, "base64url"));
	return hash?.length === 32 && timingSafeEqual(scramble(typed, salt), hash);
}

/** The cookie that says a plan's password was given in this browser: by the page's id, which stays when its name changes. */
export const passCookie = (pageId: string): string => `ae_plan_${pageId}`;
/** A request's cookies. */
export interface Cookies {
	get(name: string): { value: string } | undefined;
}

/** Changes with the password, so a new one asks everybody again. */
const mark = (kept: string): string => createHash("sha256").update(kept).digest("base64url").slice(0, 16);

export const signPass = (page: { id: string; password: string }): string => signState({ k: "plan-pass", p: page.id, h: mark(page.password), exp: Date.now() + PASS_SECONDS * 1000 });

export function passOpens(pass: string | null | undefined, page: { id: string; password: string | null }): boolean {
	const said = verifyState<{ k?: unknown; p?: unknown; h?: unknown; exp?: unknown }>(pass);
	return page.password !== null && said?.k === "plan-pass" && said.p === page.id && said.h === mark(page.password) && typeof said.exp === "number" && said.exp > Date.now();
}

/** Given to whoever starts a plan without an account; null on a site that cannot sign, where nobody has one. */
export const signClaim = (pageId: string): string | null => (process.env.GHL_SHARED_SECRET ? signState({ k: "plan-claim", p: pageId, exp: Date.now() + 90 * DAY }) : null);

export function claims(claim: unknown, pageId: string): boolean {
	const said = typeof claim === "string" ? verifyState<{ k?: unknown; p?: unknown; exp?: unknown }>(claim) : null;
	return said?.k === "plan-claim" && said.p === pageId && typeof said.exp === "number" && said.exp > Date.now();
}

/** The name of a video's picture in an email (/api/plan-picture/<name>), which mail apps ask for without a cookie. */
export const signPicture = (queueId: string): string => signState({ k: "plan-picture", q: queueId, exp: Date.now() + 90 * DAY });

export function pictured(name: string): string | null {
	const said = verifyState<{ k?: unknown; q?: unknown; exp?: unknown }>(name);
	return said?.k === "plan-picture" && typeof said.q === "string" && typeof said.exp === "number" && said.exp > Date.now() ? said.q : null;
}

/** The name Apify calls when a reading of plans' numbers is over (/api/plan-read/<name>); `date`: the day it is for. */
export const signReading = (reading: string, date: string): string => signState({ k: "plan-read", r: reading, d: date, exp: Date.now() + 2 * DAY });

export function readingOf(name: string): { reading: string; date: string } | null {
	const said = verifyState<{ k?: unknown; r?: unknown; d?: unknown; exp?: unknown }>(name);
	return said?.k === "plan-read" && typeof said.r === "string" && typeof said.d === "string" && typeof said.exp === "number" && said.exp > Date.now() ? { reading: said.r, date: said.d } : null;
}
