/**
 * Steer Clip Ideas with a saved Research list: the words that turn a list into
 * one short style line for the clip-picking prompt. Pure and browser-safe.
 *
 * The list holds its own words: what it is for (`purpose`) and a note on each
 * saved video (the item's `notes`). A signed-in person's list is in their
 * account; a guest's in this browser. A pipeline keeps only a reference to the
 * list (`generation_settings.agent.steerList`), and a job carries that
 * reference: the machine that runs the job reads the list and builds the line
 * here.
 */

/** Where the list lives: this browser (a guest's lists) or the person's account. */
export type SteerListWhere = "device" | "account";

/** The list a pipeline steers Clip Ideas with, or the person's content plan (planSteerId, lib/business/plan.ts), which steers its post texts too. */
export interface SteerChoice {
	where: SteerListWhere;
	listId: string;
}

/** The parts of a list item the line reads. */
export interface SteerListItem {
	id: string;
	kind: "video" | "account";
	platform: string | null;
	handle: string | null;
	/** A saved video: what the person likes about it. A person in the list: their name. */
	notes: string | null;
}

/** The parts of a list the line reads. */
export interface SteerList {
	name: string;
	/** What the list is for; "" when nothing is written. */
	purpose?: string | null;
	items: SteerListItem[];
}

/** The longest line the prompt takes (segment-detection-llm caps at 400 too). */
export const STEER_LINE_CAP = 400;
/** Longest note kept per video and for the list's purpose. */
export const STEER_NOTE_CAP = 160;
const MAX_NOTES = 6;
const MAX_PEOPLE = 4;

export const CLIP_STEER_CHANGED_EVENT = "ec:clip-steer-changed";

/** Collapses spaces and trims a note to its cap. */
export function cleanSteerNote(raw: string | null | undefined): string {
	return (raw ?? "").replace(/\s+/g, " ").trim().slice(0, STEER_NOTE_CAP);
}

/** Reads a stored choice; anything else is no choice. */
export function parseSteerChoice(raw: unknown): SteerChoice | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as { where?: unknown; listId?: unknown };
	if ((r.where !== "device" && r.where !== "account") || typeof r.listId !== "string" || !r.listId) return null;
	return { where: r.where, listId: r.listId };
}

function person(item: SteerListItem): string | null {
	const handle = item.handle?.trim();
	const name = item.notes?.trim();
	if (!handle && !name) return null;
	const who = handle ? `@${handle.replace(/^@/, "")}` : (name as string);
	return item.platform ? `${who} (${item.platform})` : who;
}

/**
 * The style line for the prompt, or "" when the person has written nothing about
 * the list yet: a list of bare links says nothing a small model can follow.
 * People in the list are named as creators to sound like, once there are words.
 */
export function buildSteerLine(list: SteerList): string {
	const purpose = cleanSteerNote(list.purpose);
	const videoNotes = list.items
		.filter((i) => i.kind === "video")
		.map((i) => cleanSteerNote(i.notes))
		.filter(Boolean)
		.slice(0, MAX_NOTES);
	if (!purpose && videoNotes.length === 0) return "";
	const people = list.items
		.filter((i) => i.kind === "account")
		.map(person)
		.filter((p): p is string => !!p)
		.slice(0, MAX_PEOPLE);
	const name = list.name.trim();
	const head = purpose ? `${name ? `"${name}": ` : ""}${purpose}.` : name ? `"${name}".` : "";
	const parts = [
		head,
		videoNotes.length ? `Saved videos: ${videoNotes.join("; ")}.` : "",
		people.length ? `Creators to sound like: ${people.join(", ")}.` : "",
	].filter(Boolean);
	const line = parts.join(" ").replace(/\.\./g, ".");
	return line.length > STEER_LINE_CAP ? `${line.slice(0, STEER_LINE_CAP - 1).trimEnd()}…` : line;
}
