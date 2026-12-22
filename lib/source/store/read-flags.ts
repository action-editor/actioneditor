/**
 * Which records-backed readers are on (plan D5).
 * Pure, no imports:
 * a reader imports this statically and lib/source/store/read.ts only once a
 * flag here says it is wanted, so with both flags off nothing of the store is
 * loaded or called.
 *
 *   SOURCE_STORE_READ=transcript,cards          answer from records when current
 *   SOURCE_STORE_READ_SHADOW=links,details      answer from rows, compare records after the reply
 *   SOURCE_STORE_READ_SPLIT=transcript,cards    split uploads too (below)
 *
 * Each is a list of reader names split on commas or spaces, read at every
 * call (as lib/fleet/claim-v2-flags.ts reads its list). Either needs
 * TURBOPUFFER_API_KEY. A reader named in both answers from records: the
 * shadow is for a reader not switched yet.
 *
 * Answering from records also needs SOURCE_STORE_WRITE on: the marks that say
 * a file's records are current are kept only while the write is on (a pass
 * with it off changes rows and marks nothing), so with it off every reader
 * answers from rows. The shadow runs either way.
 *
 * The first four read one file at a time (lib/source/store/read.ts). The
 * second four answer over everything a person reaches (search, similar,
 * related, hubs; lib/source/store/reach-read.ts): files whose records are
 * current answer from records and the rest from rows, in one answer.
 *
 * A split upload (one video uploaded in parts, each part an address of one
 * file at its start) is written whole, and every part's mark keeps a note,
 * information only when the write read every part and refused nothing
 * (lib/source/store/mark-note.ts). Such a file answers from records only for
 * a reader named in SOURCE_STORE_READ_SPLIT as well as in SOURCE_STORE_READ,
 * and only when the gate lets the asked address read the whole file (part 1).
 * Otherwise it answers from rows and its records are compared after the
 * reply, counted as `<reader> split shadow: same|differs|rows only (<why>)`:
 * the evidence for switching it on. Only transcript, cards and links take
 * it (details reads rows for a split file: part 1's rows hold only part 1's
 * frames); the reach
 * readers read rows for every noted file (reach-read.ts markCurrent).
 */

export const STORE_READERS = ["transcript", "cards", "links", "details", "search", "similar", "related", "hubs"] as const;
export type StoreReader = (typeof STORE_READERS)[number];

import { storeKeyed } from "./endpoint";

type Env = Record<string, string | undefined>;

function listed(raw: string | undefined): Set<string> {
	return new Set(
		String(raw ?? "")
			.split(/[\s,]+/)
			.map((t) => t.trim().toLowerCase())
			.filter(Boolean),
	);
}

/** A store is set: a turbopuffer key of the install's own, or a hosted store's key (./endpoint.ts). */
const keyed = (env: Env): boolean => storeKeyed(env);

/** lib/source/store/turbopuffer.ts sourceStoreWriteOn, without its import. */
function writing(env: Env): boolean {
	const value = String(env.SOURCE_STORE_WRITE ?? "")
		.trim()
		.toLowerCase();
	return keyed(env) && (value === "1" || value === "true");
}

/** The reader answers from the store's records when its file's records are current, and from rows otherwise. */
export function storeReadOn(reader: StoreReader, env: Env = process.env): boolean {
	return writing(env) && listed(env.SOURCE_STORE_READ).has(reader);
}

/** The reader answers from rows and, after the reply, reads the records too and logs where they differ. */
export function storeShadowOn(reader: StoreReader, env: Env = process.env): boolean {
	return keyed(env) && !storeReadOn(reader, env) && listed(env.SOURCE_STORE_READ_SHADOW).has(reader);
}

/** Either of the two: the reader needs lib/source/store/read.ts for this call. */
export function storeReaderWanted(reader: StoreReader, env: Env = process.env): boolean {
	return storeReadOn(reader, env) || storeShadowOn(reader, env);
}

/**
 * The readers a split upload's records can answer through part 1, as its rows
 * do: the only ones SOURCE_STORE_READ_SPLIT names and the split shadow runs
 * for. Not details: part 1's rows hold part 1's frames, the records every
 * part's, so a window past part 1's footage would always differ.
 */
const SPLIT_READERS: ReadonlySet<StoreReader> = new Set<StoreReader>(["transcript", "cards", "links"]);

/** A split upload's records may be read for this reader at all (served with SOURCE_STORE_READ_SPLIT, compared without). */
export function storeSplitReader(reader: StoreReader): boolean {
	return SPLIT_READERS.has(reader);
}

/** A split upload whose write left nothing out answers from records too, where the reader answers from records at all (module note). */
export function storeSplitOn(reader: StoreReader, env: Env = process.env): boolean {
	return SPLIT_READERS.has(reader) && storeReadOn(reader, env) && listed(env.SOURCE_STORE_READ_SPLIT).has(reader);
}
