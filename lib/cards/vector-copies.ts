/**
 * lib/cards/vector-copies.ts — a person's copy of browser-kept card meaning
 * vectors, in their own storage.
 *
 * On an install with no search store (or for a person whose search storage
 * is used up) a file's card meaning vectors are made and kept in the
 * browser, so another computer of theirs has none. When they have chosen a
 * folder of their own (Settings: where what they make is saved, else where
 * what they upload is), the tab writes each file's block there as one file
 * (./vector-copy.ts) once it is made; another browser reads it and need not
 * make the vectors again.
 *
 * The vectors go from the tab to the person's storage and back, never
 * through this server:
 *  - to save, the tab asks for an upload address ({@link offerVectorCopy}:
 *    the provider's own one-file address, lib/storage/providers/writer.ts
 *    `directUpload`), sends the file there itself, and says so
 *    ({@link confirmVectorCopy}: the provider is asked whether the file is
 *    there, and where it is gets noted);
 *  - to load, the tab asks for a read address ({@link vectorCopyRead}) and
 *    fetches it itself.
 * One exception, said in the answer (`through`): a provider that will not
 * hand a browser a file without the person's own token (Google Drive) is
 * read through this site's signed storage address, which streams it and
 * keeps none of it. No token of theirs is ever given to a tab.
 *
 * The database holds only where the file is (card_vector_copies: the
 * provider's ref), since a writer cannot look a file up by name. Nobody
 * without a folder is asked to choose one: with none, nothing is copied and
 * the answer says so.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { signState, verifyState } from "@/lib/ghl/sso";
import { connectionWriter, type DestinationRole, outputFileUrl, outputToken, resolveOutputDestination, uploadPageOrigin } from "@/lib/storage/output-destination";
import type { DirectUploadForm, StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { VECTOR_COPY_MAX_CHARS, VECTOR_COPY_MAX_ROWS } from "./vector-copy";

export const VECTOR_COPIES = "card_vector_copies";

type Db = Pick<SupabaseClient, "from">;

interface Place {
	provider: string;
	connectionId: string;
	location: StorageLocation;
	label: string;
	writer: StorageWriter;
	creds: WriterCredentials;
}

export interface VectorCopyDeps {
	/** The folder of the person's own a copy goes to, or null when they chose none. */
	place?: (userId: string) => Promise<Place | null>;
	/** The writer and credentials of a connection of theirs; null when it is gone. */
	writerOf?: (userId: string, provider: string, connectionId: string) => Promise<{ writer: StorageWriter; creds: WriterCredentials } | null>;
	/** Signs and reads the ticket a tab carries from the offer to the confirm. */
	sign?: (data: unknown) => string;
	verify?: (signed: string) => unknown;
	/** This site's address, for a provider whose upload address must name the page's site. */
	origin?: () => string;
	/** This site's own streamed address for one stored object (the exception above). */
	throughUrl?: (userId: string, connectionId: string, provider: string, ref: StorageObjectRef) => string;
	now?: () => Date;
}

const ROLES: readonly DestinationRole[] = ["output", "input"];

async function placeOf(supabase: SupabaseClient, userId: string): Promise<Place | null> {
	for (const role of ROLES) {
		const { resolved } = await resolveOutputDestination(supabase, userId, role);
		if (!resolved) continue;
		const { destination, writer, creds } = resolved;
		return { provider: destination.provider, connectionId: destination.connectionId, location: destination.location, label: destination.label, writer, creds };
	}
	return null;
}

/** The label of the folder this person's copies go to; null when they chose none. Never throws. */
export async function vectorCopyPlace(supabase: SupabaseClient, userId: string): Promise<string | null> {
	try {
		return (await placeOf(supabase, userId))?.label ?? null;
	} catch (err) {
		console.warn("[cards] the folder for a person's vector copies was not read:", err instanceof Error ? err.message : err);
		return null;
	}
}

/** 64 bits of the address as 16 hex: the file's name in the folder says nothing of the file. */
async function nameOf(address: { provider: string; fileId: string }): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${address.provider}\u0000${address.fileId}`)));
	const hex = [...bytes.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `action-editor-search-${hex}.json`;
}

/** What a tab carries from the offer to the confirm: which object was offered, for which file, to whom. */
interface Ticket {
	vc: 1;
	u: string;
	/** The file's address. */
	p: string;
	f: string;
	/** The storage provider and the connection. */
	sp: string;
	c: string;
	r: StorageObjectRef;
	/** Good until (ms). */
	e: number;
}

/** A ticket is good for this long: the upload is one small file. */
const TICKET_MS = 30 * 60_000;

function readTicket(raw: unknown): Ticket | null {
	const t = (raw ?? {}) as Partial<Ticket>;
	return t.vc === 1 && typeof t.u === "string" && typeof t.p === "string" && typeof t.f === "string" && typeof t.sp === "string" && typeof t.c === "string" && t.r && typeof t.r === "object" && typeof t.e === "number"
		? (t as Ticket)
		: null;
}

export type VectorCopyOffer =
	| {
			offered: true;
			/** Where the tab sends the file itself (lib/storage/direct-upload.ts). */
			upload_url: string;
			upload_method: "PUT" | "POST";
			upload_headers: Record<string, string>;
			upload_form?: DirectUploadForm;
			/** Handed back on confirm. */
			ticket: string;
			place: string;
	  }
	| { offered: false; reason: "no-folder" | "failed"; detail?: string };

/**
 * An address in the person's folder for one file's copy, for the tab to
 * upload to. Never throws: a failed offer leaves the browser's vectors as
 * they are.
 */
export async function offerVectorCopy(supabase: SupabaseClient, userId: string, address: { provider: string; fileId: string }, deps: VectorCopyDeps = {}): Promise<VectorCopyOffer> {
	try {
		const place = await (deps.place ?? ((id) => placeOf(supabase, id)))(userId);
		if (!place) return { offered: false, reason: "no-folder" };
		const up = await place.writer.directUpload(place.creds, place.location, {
			name: await nameOf(address),
			contentType: "application/json",
			origin: (deps.origin ?? uploadPageOrigin)(),
		});
		const ticket: Ticket = { vc: 1, u: userId, p: address.provider, f: address.fileId, sp: place.provider, c: place.connectionId, r: up.ref, e: (deps.now?.() ?? new Date()).getTime() + TICKET_MS };
		return {
			offered: true,
			upload_url: up.url,
			upload_method: up.method,
			upload_headers: up.headers,
			...(up.form ? { upload_form: up.form } : {}),
			ticket: (deps.sign ?? signState)(ticket),
			place: place.label,
		};
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		console.warn("[cards] no upload address for a file's vector copy:", detail);
		return { offered: false, reason: "failed", detail: detail.slice(0, 200) };
	}
}

/** What tells one stored object from another, whichever provider. */
const objectOf = (ref: StorageObjectRef): string => String(ref.fileId ?? ref.id ?? ref.key ?? ref.path ?? JSON.stringify(ref));

export type ConfirmVectorCopyResult = { kept: true; place: string; cards: number } | { kept: false; reason: "bad-ticket" | "not-there" | "too-large" | "failed"; detail?: string };

/**
 * After the tab says it uploaded: the ticket must be this person's, for this
 * file and still good, and the provider must have the object. Where it is
 * gets noted, and a copy written before in another object is removed when
 * its provider can (one that writes a new object each time would keep both).
 * The server does not read the file: the browser that loads it checks it
 * (./vector-copy.ts readVectorCopy). Never throws.
 */
export async function confirmVectorCopy(
	supabase: SupabaseClient,
	userId: string,
	address: { provider: string; fileId: string },
	given: { ticket: unknown; model: string; cards: unknown },
	deps: VectorCopyDeps = {},
): Promise<ConfirmVectorCopyResult> {
	const now = deps.now?.() ?? new Date();
	const t = typeof given.ticket === "string" ? readTicket((deps.verify ?? ((s: string) => verifyState(s)))(given.ticket)) : null;
	if (!t || t.u !== userId || t.p !== address.provider || t.f !== address.fileId || t.e < now.getTime()) return { kept: false, reason: "bad-ticket" };
	const cards = Math.max(0, Math.min(VECTOR_COPY_MAX_ROWS, Math.floor(Number(given.cards)) || 0));
	const writerOf = deps.writerOf ?? ((u: string, p: string, c: string) => connectionWriter(supabase, u, p, c));
	try {
		const got = await writerOf(userId, t.sp, t.c);
		if (!got) return { kept: false, reason: "failed", detail: "the storage connection is gone" };
		const stat = await got.writer.stat(got.creds, t.r);
		if (!stat) return { kept: false, reason: "not-there" };
		// The provider may know more now (Dropbox: the file's id): keep that ref.
		const ref = stat.ref ?? t.r;
		if (stat.size !== null && stat.size > VECTOR_COPY_MAX_CHARS) {
			await got.writer.remove?.(got.creds, ref).catch(() => {});
			return { kept: false, reason: "too-large" };
		}
		const before = await rowOf(supabase, userId, address);
		const { error } = await supabase.from(VECTOR_COPIES).upsert(
			{
				user_id: userId,
				provider: address.provider,
				provider_file_id: address.fileId,
				model: given.model,
				storage_provider: t.sp,
				connection_id: t.c,
				ref,
				cards,
				bytes: stat.size ?? 0,
				updated_at: now.toISOString(),
			},
			{ onConflict: "user_id,provider,provider_file_id" },
		);
		if (error) throw new Error(error.message);
		// The copy before this one, when it is another object. One written over in place is the new copy: it stays.
		if (before && (before.storage_provider !== t.sp || before.connection_id !== t.c || objectOf(before.ref) !== objectOf(ref))) {
			try {
				const old = before.storage_provider === t.sp && before.connection_id === t.c ? got : await writerOf(userId, before.storage_provider, before.connection_id);
				await old?.writer.remove?.(old.creds, before.ref);
			} catch (err) {
				console.warn("[cards] an older copy of a file's vectors was left in the person's storage:", err instanceof Error ? err.message : err);
			}
		}
		const label = (await (deps.place ?? ((id) => placeOf(supabase, id)))(userId).catch(() => null))?.label ?? t.sp;
		return { kept: true, place: label, cards };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		console.warn("[cards] a file's vector copy was not confirmed:", detail);
		return { kept: false, reason: "failed", detail: detail.slice(0, 200) };
	}
}

interface CopyRow {
	provider: string;
	provider_file_id: string;
	model: string;
	storage_provider: string;
	connection_id: string;
	ref: StorageObjectRef;
	cards: number;
	updated_at: string;
}

const COLUMNS = "provider, provider_file_id, model, storage_provider, connection_id, ref, cards, updated_at";

async function rowOf(db: Db, userId: string, address: { provider: string; fileId: string }): Promise<CopyRow | null> {
	const { data, error } = await db.from(VECTOR_COPIES).select(COLUMNS).eq("user_id", userId).eq("provider", address.provider).eq("provider_file_id", address.fileId).maybeSingle();
	if (error) throw new Error(error.message);
	return (data as CopyRow | null) ?? null;
}

/** The files this person has a copy of, newest first: what another browser of theirs can load. */
export async function listVectorCopies(db: Db, userId: string, model: string, limit = 200): Promise<Array<{ provider: string; fileId: string; cards: number; updatedAt: string }>> {
	const { data, error } = await db.from(VECTOR_COPIES).select(COLUMNS).eq("user_id", userId).eq("model", model).order("updated_at", { ascending: false }).limit(limit);
	if (error) throw new Error(error.message);
	return ((data ?? []) as CopyRow[]).map((r) => ({ provider: r.provider, fileId: r.provider_file_id, cards: Number(r.cards) || 0, updatedAt: r.updated_at }));
}

export interface VectorCopyRead {
	/** The address the tab fetches the copy from itself. */
	url: string;
	/** True when that address is this site's own streamed one: the provider gives a browser no address of its own. */
	through: boolean;
}

/**
 * Where a tab reads one file's copy from. The provider's own short-lived
 * address when it gives one a browser can fetch with no credential;
 * otherwise this site's signed, streamed address. Null when there is no
 * copy, it is of another model, or its connection is gone.
 */
export async function vectorCopyRead(
	supabase: SupabaseClient,
	userId: string,
	address: { provider: string; fileId: string },
	model: string,
	deps: VectorCopyDeps = {},
): Promise<VectorCopyRead | null> {
	const row = await rowOf(supabase, userId, address);
	if (!row || row.model !== model) return null;
	const got = await (deps.writerOf ?? ((u, p, c) => connectionWriter(supabase, u, p, c)))(userId, row.storage_provider, row.connection_id);
	if (!got) return null;
	const read = await got.writer.read(got.creds, row.ref);
	// A read that needs a header carries the person's token: that never goes to a tab.
	const direct = !read.crossSiteBlocked && (read.method ?? "GET") === "GET" && Object.keys(read.headers ?? {}).length === 0;
	if (direct) return { url: read.url, through: false };
	const through = deps.throughUrl ?? ((u, c, p, r) => outputFileUrl(outputToken(u, c, p, r)));
	return { url: through(userId, row.connection_id, row.storage_provider, row.ref), through: true };
}
