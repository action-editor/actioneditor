/**
 * lib/media/named-files.ts — when a file somebody names counts as theirs to use.
 *
 * Most of what makes a file reachable is a name: a file chosen on a pipeline,
 * placed on a template, added to a library or reported after an upload is the
 * id that was sent. A name counts, because that is how people work together:
 * whoever opens a shared pipeline sees its files. What we keep about a file
 * (its words, its index, its address) is kept under that id alone, though, so
 * a name does not count for a file our own records hold for somebody else,
 * when nothing links that somebody to the person asking.
 *
 * On record for a file is
 *   - who made something we keep about it: its transcript, its search index, or
 *     its place in the catalogue of shared files (media_files);
 *   - whose My Files item it is, for a file named by its item (a link kept as
 *     it is, a copy in the person's own folder);
 *   - whose My Files, or which HighLevel location, our own listing found it in
 *     (provider_file_index; a pipeline selection's row there is a name too, so
 *     it is not read).
 *
 * The answer for each file (`NameVerdict`), first one that fits:
 *   clear   nobody else is on record for it (having worked on it does not make
 *           a file theirs that is in somebody else's folder or location);
 *   linked  somebody on record is on a pipeline it was chosen on, owns the
 *           pipeline or the template that has it, or shares the HighLevel
 *           connection it is kept in, or a location of it;
 *   held    the file is an item of the person's own, or our listing of their
 *           My Files folder or of a location they reach has it, and somebody
 *           they are not linked to is on record as well;
 *   others  none of these: it is somebody else's file.
 *
 * Reads only. The first question costs one round of reads and answers nearly
 * every file; the rest are asked for the files it leaves open. Throws when a
 * read fails twice: a caller that cannot tell must not hand the file out.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isSharedGhlLocation } from "@/lib/ghl/shared-location";
import { myFilesHeld } from "@/lib/my-files/held";
import { LOCATION_INDEX_USER } from "@/lib/storage/provider-file-index";

type Db = Pick<SupabaseClient, "from">;

/** Storage whose file ids name somebody's own file. */
export const STORED_FILE_PROVIDERS: ReadonlySet<string> = new Set([
	"HighLevel",
	"SharedStorage",
	// No longer written (people's files are not kept in Supabase); old rows stay.
	"IncludedStorage",
	"Campaign",
]);

/**
 * Providers whose files are named by their My Files item, the item's own id
 * being the file id, and the `library_items.source` those items have: "url" is
 * a link kept as it is or a copy in the person's own folder (Google Drive,
 * Dropbox, a Hugging Face bucket), "Share" a file of a pasted folder link
 * (lib/share/links.ts). lib/library-media/file-ref.ts gives an item its name.
 */
export const LIBRARY_ITEM_SOURCES: Readonly<Record<string, string>> = { url: "url", Share: "share" };

/** An account's or an item's id. PostgREST refuses a read that asks a uuid column for any other text. */
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** An item's id. Checked before it is asked for: the column is a uuid, and any other text fails the whole read. */
export function isLibraryItemId(id: string): boolean {
	return UUID.test(id);
}

/** Providers whose ids the app makes for one plan, page or feed: whoever has the plan or the pipeline has those. */
const NAMED_BY_PLACE: ReadonlySet<string> = new Set(["social-board", "Website", "Rss"]);

/** The ids storage gives: a uuid, or the 24 hex digits of HighLevel's older files. */
const looksStored = (id: string): boolean => UUID.test(id) || /^[0-9a-f]{24}$/i.test(id);

/**
 * Whether what is kept under this provider and id says whose file it is. Under
 * a provider that is not storage the id is one that somebody sent: an item's,
 * or one they made up ("interview"), and the next person can make up the same
 * one. An id that only looks like storage's says nothing there: it may be that
 * of a file whose owner is not on record yet, and the owner keeps it.
 */
function saysWhose(provider: string, id: string, isItem: boolean): boolean {
	if (STORED_FILE_PROVIDERS.has(provider)) return true;
	return !NAMED_BY_PLACE.has(provider) && (isItem || !looksStored(id));
}

export type NameVerdict = "clear" | "linked" | "held" | "others";

/** A file somebody names, and whom the place that names it links them to. */
export interface NamedFile {
	fileId: string;
	/** Accounts: the owner of the pipeline or of the template that has it, and who put it on the pipeline. */
	accounts?: Iterable<string>;
	/** Pipelines it was chosen on: everybody on one is linked to the others. */
	pipelineIds?: Iterable<string>;
}

export interface NamedFileDeps {
	/**
	 * Where another account names these files, for a file handed on twice: its
	 * owner's pipeline is shared with a second person, who chose the file on one
	 * of their own, shared with a third. `given` are the ones that account holds
	 * by a file share. Left out: links go one step.
	 */
	namesOf?: (accountId: string, fileIds: ReadonlySet<string>) => Promise<{ named: NamedFile[]; given: ReadonlySet<string> }>;
}

/** File ids in one read, and how much of its address they may take. */
const IDS_PER_READ = 100;
const ID_CHARS_PER_READ = 6_000;
/** Groups of ids read at once, five or six reads each. */
const GROUPS_AT_ONCE = 3;
/** How many people a file may have been handed on by, and how many of them are asked. */
const HANDED_ON_STEPS = 2;
const HANDED_ON_ACCOUNTS = 5;
/** How long a read that failed waits before it is asked once more: a hiccup must not close people's files to them. */
const ASK_AGAIN_MS = 250;
/** PostgREST answers one read with at most this many rows (max_rows). */
const ROWS_PER_READ = 1000;
/** Stands on a file's record for the people there was no room to name: more than one read answers. */
const MANY = "?";

/** What our records hold for one file. */
interface FileRecord {
	/** Accounts that made something we keep about it, each with the providers it is kept under. */
	makers: Map<string, Set<string>>;
	/** The account whose My Files item it is. */
	itemOf?: string;
	/** Accounts whose My Files our listing found it in. */
	listedFor: Set<string>;
	/** HighLevel locations our listing found it in. */
	locations: Set<string>;
}

type Row = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function grouped(ids: readonly string[]): string[][] {
	const out: string[][] = [];
	let group: string[] = [];
	let chars = 0;
	for (const id of ids) {
		const size = encodeURIComponent(id).length + 3;
		if (group.length > 0 && (group.length >= IDS_PER_READ || chars + size > ID_CHARS_PER_READ)) {
			out.push(group);
			group = [];
			chars = 0;
		}
		group.push(id);
		chars += size;
	}
	if (group.length > 0) out.push(group);
	return out;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));

async function rowsOf(what: string, read: () => PromiseLike<{ data: unknown; error: { message?: string } | null }>): Promise<Row[]> {
	let { data, error } = await read();
	if (error) {
		await pause();
		({ data, error } = await read());
	}
	if (error) throw new Error(`${what} could not be read: ${error.message || "no reason given"}`);
	return (data ?? []) as Row[];
}

/**
 * The rows of these ids. An answer as long as one read gets may have left some
 * out, so half the ids are asked for at a time then; `crowded` is told of an
 * id that fills one alone.
 */
async function rowsOfIds(
	what: string,
	ids: readonly string[],
	read: (ids: string[]) => PromiseLike<{ data: unknown; error: { message?: string } | null }>,
	crowded: (id: string) => void = () => {},
): Promise<Row[]> {
	if (ids.length === 0) return [];
	const rows = await rowsOf(what, () => read([...ids]));
	if (rows.length < ROWS_PER_READ) return rows;
	if (ids.length === 1) {
		crowded(ids[0]);
		return rows;
	}
	const half = Math.ceil(ids.length / 2);
	const parts = await Promise.all([ids.slice(0, half), ids.slice(half)].map((some) => rowsOfIds(what, some, read, crowded)));
	return parts.flat();
}

/** `myFilesHeld`, asked again like the reads here. */
async function inOwnFolder(db: Db, userId: string, ids: readonly string[]): Promise<Set<string>> {
	return myFilesHeld(db, userId, ids).catch(async () => {
		await pause();
		return myFilesHeld(db, userId, ids);
	});
}

async function recordsOf(db: Db, fileIds: readonly string[]): Promise<Map<string, FileRecord>> {
	const out = new Map<string, FileRecord>();
	const record = (id: string): FileRecord => {
		let r = out.get(id);
		if (!r) {
			r = { makers: new Map(), listedFor: new Set(), locations: new Set() };
			out.set(id, r);
		}
		return r;
	};
	const made = (id: string, account: string, provider: string) => {
		if (!id || !account || !saysWhose(provider, id, !!out.get(id)?.itemOf)) return;
		const makers = record(id).makers;
		makers.set(account, (makers.get(account) ?? new Set<string>()).add(provider));
	};
	const crowded = (id: string) => record(id).makers.set(MANY, new Set());
	const readGroup = async (ids: string[]) => {
		// The items first: what is kept under an id counts for more when it is one.
		const items = await rowsOfIds("My Files items", ids.filter(isLibraryItemId), (some) =>
			db.from("library_items").select("id, user_id").in("source", Object.values(LIBRARY_ITEM_SOURCES)).in("id", some),
		);
		for (const row of items) if (text(row.id) && text(row.user_id)) record(text(row.id)).itemOf = text(row.user_id);
		// An id of storage's is asked for under storage alone: what else is kept under it does not say whose it
		// is (saysWhose), and anybody can keep a great deal there.
		const [stored, other]: [string[], string[]] = [[], []];
		for (const id of ids) (looksStored(id) && !out.get(id)?.itemOf ? stored : other).push(id);
		const work = async (what: string, table: string, columns: string, column: string) => [
			...(await rowsOfIds(what, stored, (some) => db.from(table).select(columns).in(column, some).in("provider", [...STORED_FILE_PROVIDERS]), crowded)),
			...(await rowsOfIds(what, other, (some) => db.from(table).select(columns).in(column, some), crowded)),
		];
		const [transcripts, vision, segments, catalogue, listed] = await Promise.all([
			work("transcripts", "external_media_transcripts", "provider, provider_file_id, created_by", "provider_file_id"),
			work("the video index", "source_vision_index", "provider, provider_file_id, user_id", "provider_file_id"),
			work("the scene index", "source_segment_index", "provider, provider_file_id, user_id", "provider_file_id"),
			work("shared files", "media_files", "provider, file_id, owner_id", "file_id"),
			rowsOfIds(
				"the file index",
				ids,
				(some) =>
					db
						.from("provider_file_index")
						.select("user_id, provider, location_id, file_id")
						.in("file_id", some)
						.in("provider", ["SharedStorage", "HighLevel"])
						.or(`provider.eq.SharedStorage,user_id.eq.${LOCATION_INDEX_USER}`)
						.eq("type", "file")
						.is("gone_at", null),
				crowded,
			),
		]);
		for (const row of transcripts) made(text(row.provider_file_id), text(row.created_by), text(row.provider));
		for (const row of [...vision, ...segments]) made(text(row.provider_file_id), text(row.user_id), text(row.provider));
		for (const row of catalogue) made(text(row.file_id), text(row.owner_id), text(row.provider));
		for (const row of listed) {
			const id = text(row.file_id);
			if (!id) continue;
			if (row.provider === "SharedStorage") {
				if (text(row.user_id)) record(id).listedFor.add(text(row.user_id));
			} else if (row.user_id === LOCATION_INDEX_USER && text(row.location_id) && !isSharedGhlLocation(text(row.location_id))) {
				// The app's own location has everybody's folder: a file there is told by its My Files row.
				record(id).locations.add(text(row.location_id));
			}
		}
	};
	const groups = grouped(fileIds);
	for (let i = 0; i < groups.length; i += GROUPS_AT_ONCE) {
		await Promise.all(groups.slice(i, i + GROUPS_AT_ONCE).map(readGroup));
	}
	return out;
}

/** Rows whose `column` is one of `values`, read in groups. */
async function rowsWhere(db: Db, what: string, table: string, columns: string, column: string, values: Iterable<string>): Promise<Row[]> {
	const out: Row[] = [];
	for (const group of grouped([...new Set(values)])) {
		out.push(...(await rowsOfIds(what, group, (some) => db.from(table).select(columns).in(column, some))));
	}
	return out;
}

/** Everybody on each of these HighLevel connections. */
async function membersOfConnections(db: Db, connectionIds: Iterable<string>): Promise<Map<string, Set<string>>> {
	const out = new Map<string, Set<string>>();
	for (const row of await rowsWhere(db, "the HighLevel connections", "ghl_connection_users", "connection_id, user_id", "connection_id", connectionIds)) {
		const id = text(row.connection_id);
		out.set(id, (out.get(id) ?? new Set<string>()).add(text(row.user_id)));
	}
	return out;
}

/** Everybody who reaches each of these locations, as lib/media/access.ts reachesGhlLocation has it: its owner, or anybody on its connection. */
async function peopleOfLocations(db: Db, locationIds: Iterable<string>): Promise<Map<string, Set<string>>> {
	const rows = await rowsWhere(db, "the HighLevel locations", "ghl_locations", "location_id, user_id, connection_id", "location_id", locationIds);
	const members = await membersOfConnections(db, rows.map((row) => text(row.connection_id)).filter(Boolean));
	const out = new Map<string, Set<string>>();
	for (const row of rows) {
		const id = text(row.location_id);
		const people = out.get(id) ?? new Set<string>();
		if (text(row.user_id)) people.add(text(row.user_id));
		for (const member of members.get(text(row.connection_id)) ?? []) people.add(member);
		out.set(id, people);
	}
	return out;
}

/** The HighLevel connections each of these accounts is on, or owns a location of. */
async function connectionsOfAccounts(db: Db, accountIds: Iterable<string>): Promise<Map<string, Set<string>>> {
	const accounts = [...new Set(accountIds)].filter((id) => UUID.test(id));
	const out = new Map<string, Set<string>>();
	const [on, own] = await Promise.all([
		rowsWhere(db, "the HighLevel connections", "ghl_connection_users", "user_id, connection_id", "user_id", accounts),
		rowsWhere(db, "the HighLevel locations", "ghl_locations", "user_id, connection_id", "user_id", accounts),
	]);
	for (const row of [...on, ...own]) {
		if (!text(row.connection_id)) continue;
		out.set(text(row.user_id), (out.get(text(row.user_id)) ?? new Set<string>()).add(text(row.connection_id)));
	}
	return out;
}

const meets = (a: Iterable<string>, b: ReadonlySet<string>): boolean => {
	for (const item of a) if (b.has(item)) return true;
	return false;
};

/** On record only by a row of a My Files listing: no work of anybody else's, no item, no location. */
const onlyInAFolder = (file: OpenFile): boolean => file.makers.size === 0 && !file.record.itemOf && file.record.locations.size === 0;

interface OpenFile {
	id: string;
	record: FileRecord;
	/** Accounts other than the asker that made something we keep about the file. */
	makers: Set<string>;
	/** Accounts the asker is linked to where the file is named. */
	linkedTo: Set<string>;
	pipelineIds: Set<string>;
}

/** The verdict for each named file (see the head of this file). A file named twice has the links of both. */
export async function judgeNamedFiles(
	db: Db,
	userId: string,
	named: Iterable<NamedFile>,
	deps: NamedFileDeps = {},
): Promise<Map<string, NameVerdict>> {
	return judge(db, userId, named, deps, new Set([userId]), HANDED_ON_STEPS);
}

async function judge(
	db: Db,
	userId: string,
	named: Iterable<NamedFile>,
	deps: NamedFileDeps,
	/** Accounts whose question this is part of: what they made links nobody to them. */
	asking: ReadonlySet<string>,
	steps: number,
): Promise<Map<string, NameVerdict>> {
	const verdicts = new Map<string, NameVerdict>();
	const links = new Map<string, { accounts: Set<string>; pipelineIds: Set<string> }>();
	for (const file of named) {
		if (!file.fileId) continue;
		const link = links.get(file.fileId) ?? { accounts: new Set<string>(), pipelineIds: new Set<string>() };
		for (const account of file.accounts ?? []) if (account && !asking.has(account)) link.accounts.add(account);
		for (const id of file.pipelineIds ?? []) if (id) link.pipelineIds.add(id);
		links.set(file.fileId, link);
	}
	if (links.size === 0) return verdicts;

	const records = await recordsOf(db, [...links.keys()]);
	let open: OpenFile[] = [];
	const settle = (verdict: NameVerdict, fits: (file: OpenFile) => boolean) => {
		open = open.filter((file) => {
			if (!fits(file)) return true;
			verdicts.set(file.id, verdict);
			return false;
		});
	};
	for (const [id, link] of links) {
		const record = records.get(id);
		const makers = new Set([...(record?.makers.keys() ?? [])].filter((account) => account !== userId));
		const listedElsewhere = !!record && (!!record.itemOf || record.locations.size > 0 || [...record.listedFor].some((account) => account !== userId));
		if (!record || (makers.size === 0 && (!listedElsewhere || record.itemOf === userId))) verdicts.set(id, "clear");
		else open.push({ id, record, makers, linkedTo: link.accounts, pipelineIds: link.pipelineIds });
	}
	const linkedToOneOnRecord = (file: OpenFile) =>
		meets(file.linkedTo, file.makers) || meets(file.linkedTo, file.record.listedFor) || (!!file.record.itemOf && file.linkedTo.has(file.record.itemOf));
	settle("linked", linkedToOneOnRecord);
	settle("held", (file) => file.record.itemOf === userId);
	if (open.length === 0) return verdicts;

	// Everybody on the pipelines it was chosen on.
	const pipelineIds = new Set(open.flatMap((file) => [...file.pipelineIds]));
	if (pipelineIds.size > 0) {
		const members = new Map<string, Set<string>>();
		for (const row of await rowsWhere(db, "the people on a pipeline", "pipeline_shares", "pipeline_id, user_id", "pipeline_id", pipelineIds)) {
			members.set(text(row.pipeline_id), (members.get(text(row.pipeline_id)) ?? new Set<string>()).add(text(row.user_id)));
		}
		for (const file of open) {
			for (const id of file.pipelineIds) {
				for (const member of members.get(id) ?? []) if (member && !asking.has(member)) file.linkedTo.add(member);
			}
		}
		settle("linked", linkedToOneOnRecord);
	}

	// The HighLevel locations it is listed in, and who reaches them.
	const locationIds = new Set(open.flatMap((file) => [...file.record.locations]));
	if (locationIds.size > 0) {
		const people = await peopleOfLocations(db, locationIds);
		const reach = (file: OpenFile) => [...file.record.locations].map((id) => people.get(id) ?? new Set<string>());
		settle("linked", (file) =>
			reach(file).some((at) => meets(file.linkedTo, at) || (at.has(userId) && [...file.makers].every((maker) => at.has(maker)))),
		);
		settle("held", (file) => reach(file).some((at) => at.has(userId)));
		// A location nobody is connected to any more is nobody's: a file of it that its owner still uses.
		for (const file of open) {
			for (const id of [...file.record.locations]) if (!people.get(id)?.size) file.record.locations.delete(id);
		}
		settle("clear", (file) => onlyInAFolder(file) && ![...file.record.listedFor].some((account) => account !== userId));
	}
	if (open.length === 0) return verdicts;

	// Their own My Files folder, or a path under their own prefix in the storage it replaced.
	const mine = await inOwnFolder(db, userId, open.map((file) => file.id));
	settle("held", (file) => mine.has(file.id) || file.id.startsWith(`${userId}/`) || file.id.startsWith(`trial-outputs/${userId}/`));
	// A My Files row says whose folder it is only when its folders lead up to that person's own.
	const listers = new Map<string, string[]>();
	for (const file of open) {
		if (!onlyInAFolder(file)) continue;
		for (const account of file.record.listedFor) {
			if (account !== userId) listers.set(account, [...(listers.get(account) ?? []), file.id]);
		}
	}
	if (listers.size > 0) {
		const inAFolder = new Set<string>();
		for (const [account, ids] of listers) for (const id of await inOwnFolder(db, account, ids)) inAFolder.add(id);
		settle("clear", (file) => onlyInAFolder(file) && !inAFolder.has(file.id));
	}
	if (open.length === 0) return verdicts;

	// A HighLevel file no listing of ours has: whoever works in the same HighLevel account may have it.
	const colleaguesOn = (file: OpenFile) =>
		file.record.locations.size > 0
			? []
			: [...file.makers].filter((maker) => file.record.makers.get(maker)?.has("HighLevel") && !asking.has(maker));
	const unlisted = open.filter((file) => colleaguesOn(file).length > 0);
	if (unlisted.length > 0) {
		const accounts = new Set<string>([userId, ...unlisted.flatMap((file) => [...file.linkedTo, ...colleaguesOn(file)])]);
		const connections = await connectionsOfAccounts(db, accounts);
		const shares = (file: OpenFile, maker: string) => {
			const theirs = connections.get(maker);
			return !!theirs && [userId, ...file.linkedTo].some((account) => meets(connections.get(account) ?? [], theirs));
		};
		settle("linked", (file) => colleaguesOn(file).some((maker) => shares(file, maker)));
		// Or it was uploaded to a location the asker reaches, by one of those on record for it.
		const left = open.filter((file) => colleaguesOn(file).length > 0);
		if (left.length > 0) {
			const uploads = new Map<string, Set<string>>();
			for (const row of await rowsWhere(db, "the upload records", "storage_objects", "ghl_media_id, ghl_location_id, user_id", "ghl_media_id", left.map((file) => file.id))) {
				const at = text(row.ghl_location_id);
				const file = left.find((f) => f.id === row.ghl_media_id);
				if (!file || !at || isSharedGhlLocation(at) || !colleaguesOn(file).includes(text(row.user_id))) continue;
				uploads.set(file.id, (uploads.get(file.id) ?? new Set<string>()).add(at));
			}
			if (uploads.size > 0) {
				const people = await peopleOfLocations(db, [...uploads.values()].flatMap((at) => [...at]));
				settle("linked", (file) =>
					[...(uploads.get(file.id) ?? [])].some((at) => {
						const reach = people.get(at) ?? new Set<string>();
						return reach.has(userId) || meets(file.linkedTo, reach);
					}),
				);
			}
		}
	}

	// Handed on: somebody they are linked to may use it themselves.
	if (deps.namesOf && steps > 0 && open.length > 0) {
		const by = new Map<string, Set<string>>();
		for (const file of open) {
			for (const account of file.linkedTo) by.set(account, (by.get(account) ?? new Set<string>()).add(file.id));
		}
		for (const [account, ids] of [...by].slice(0, HANDED_ON_ACCOUNTS)) {
			const wanted = new Set([...ids].filter((id) => open.some((file) => file.id === id)));
			if (wanted.size === 0) continue;
			const theirs = await deps.namesOf(account, wanted);
			settle("linked", (file) => wanted.has(file.id) && theirs.given.has(file.id));
			const asked = theirs.named.filter((file) => wanted.has(file.fileId));
			const answers = await judge(db, account, asked, deps, new Set([...asking, account]), steps - 1);
			settle("linked", (file) => {
				const verdict = answers.get(file.id);
				return verdict === "linked" || verdict === "held";
			});
		}
	}

	for (const file of open) verdicts.set(file.id, "others");
	return verdicts;
}
