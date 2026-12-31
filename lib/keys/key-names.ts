/** What a key may be called and how one is saved, wherever it is kept. Pure, browser-safe. */

export const KEY_NAME_MAX = 40;
/** Keys of one kind in one place: more than anyone needs, and an end to a list that grows by mistake. */
export const MAX_KEYS_PER_PROVIDER = 20;

/** How a key is saved: over an existing one, or beside the others. Neither: over the one in use. */
export interface SaveAs {
	/** Replace this key. Its name, its shares and the workflows on it stay. */
	connection?: string;
	/** Add a key with this name ('' when the person gave none). */
	name?: string;
	/** An added key: use it from now on. The first key of its kind always is. */
	use?: boolean;
}

/** Something the person can put right, in words for them. */
export class NamedKeyError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
		this.name = "NamedKeyError";
	}
}

/** A name as it is kept: one line, not too long. Null when it is empty or too long. */
export function cleanKeyName(v: unknown): string | null {
	const name = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
	return name && [...name].length <= KEY_NAME_MAX ? name : null;
}

type Named = { connection?: string | null; name?: string | null };

/** The name a key may be given among the others of its kind, or a NamedKeyError. `connection`: the key itself, when it is there already. */
export function nameFor(others: readonly Named[], raw: unknown, connection: string | null = null): string {
	const name = cleanKeyName(raw);
	if (!name) throw new NamedKeyError(`Give the key a name of 1 to ${KEY_NAME_MAX} characters.`);
	if (others.some((r) => (r.connection ?? "") !== connection && (r.name ?? "").toLowerCase() === name.toLowerCase())) {
		throw new NamedKeyError(`There is already a key named ${name}. Choose another name.`, 409);
	}
	return name;
}

/** The name of a key being added: what the person typed; "Key 2" or the next that is free beside others; none for a first one. */
export function nameOfAdded(others: readonly Named[], typed: string | undefined): string | null {
	if (others.length >= MAX_KEYS_PER_PROVIDER) throw new NamedKeyError(`You can keep ${MAX_KEYS_PER_PROVIDER} keys of one kind. Remove one first.`);
	if (typed?.trim()) return nameFor(others, typed);
	if (!others.length) return null;
	const taken = new Set(others.map((r) => (r.name ?? "").toLowerCase()));
	let n = others.length + 1;
	while (taken.has(`key ${n}`)) n++;
	return `Key ${n}`;
}
