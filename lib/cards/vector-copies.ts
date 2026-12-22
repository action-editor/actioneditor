/**
 * lib/cards/vector-copies.ts — a person's copy of browser-kept card meaning
 * vectors, in their own storage.
 *
 * On an install with no search store (or for a person whose search storage
 * is used up) a file's card meaning vectors are made and kept in the
 * browser, so another computer of theirs has none. When they have chosen a
 * folder of their own (Settings: where what they make is saved, else where
 * what they upload is), the tab sends each file's block once it is made and
 * this writes it there as one file (./vector-copy.ts); another browser asks
 * for it and loads it, and need not make the vectors again.
 *
 * The vectors pass through this server on their way to and from the
 * person's storage and are kept nowhere on it: the database holds only
 * where the file is (card_vector_copies: the provider's ref), since a
 * writer cannot look a file up by name. Nobody without a folder is asked to
 * choose one: with none, nothing is copied and the answer says so.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { connectionWriter, type DestinationRole, resolveOutputDestination } from "@/lib/storage/output-destination";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { readVectorCopy, VECTOR_COPY_MAX_CHARS, type VectorCopy } from "./vector-copy";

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
	/** The writer and credentials of a connection of theirs, to read a copy back; null when it is gone. */
	writerOf?: (userId: string, provider: string, connectionId: string) => Promise<{ writer: StorageWriter; creds: WriterCredentials } | null>;
	fetch?: typeof fetch;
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

export type SaveVectorCopyResult = { kept: true; place: string; cards: number } | { kept: false; reason: "no-folder" | "empty" | "too-large" | "failed"; detail?: string };

/**
 * Write one file's copy to the person's folder and note where it is. The
 * copy is checked first and must be of `model` and of this address. A copy
 * written before, wherever it was, is removed when its provider can.
 * Never throws: a failed copy leaves the browser's vectors as they are.
 */
export async function saveVectorCopy(
	supabase: SupabaseClient,
	userId: string,
	address: { provider: string; fileId: string },
	raw: unknown,
	model: string,
	deps: VectorCopyDeps = {},
): Promise<SaveVectorCopyResult> {
	const copy = readVectorCopy(raw);
	if (!copy || copy.model !== model) return { kept: false, reason: "empty" };
	const body = JSON.stringify({ ...copy, provider: address.provider, fileId: address.fileId });
	if (body.length > VECTOR_COPY_MAX_CHARS) return { kept: false, reason: "too-large" };
	try {
		const place = await (deps.place ?? ((id) => placeOf(supabase, id)))(userId);
		if (!place) return { kept: false, reason: "no-folder" };
		const before = await rowOf(supabase, userId, address);
		const bytes = new TextEncoder().encode(body);
		const ref = await place.writer.upload(
			place.creds,
			place.location,
			{ name: await nameOf(address), contentType: "application/json", bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer },
			deps.fetch ? { fetch: deps.fetch } : undefined,
		);
		const { error } = await supabase.from(VECTOR_COPIES).upsert(
			{
				user_id: userId,
				provider: address.provider,
				provider_file_id: address.fileId,
				model: copy.model,
				storage_provider: place.provider,
				connection_id: place.connectionId,
				ref,
				cards: copy.rows.length,
				bytes: bytes.byteLength,
				updated_at: (deps.now?.() ?? new Date()).toISOString(),
			},
			{ onConflict: "user_id,provider,provider_file_id" },
		);
		if (error) throw new Error(error.message);
		// The copy before this one, when it is another object: a provider that numbers a second file of one name would keep both.
		if (before && JSON.stringify(before.ref) !== JSON.stringify(ref)) {
			try {
				const old = before.storage_provider === place.provider && before.connection_id === place.connectionId ? place : await (deps.writerOf ?? ((u, p, c) => connectionWriter(supabase, u, p, c)))(userId, before.storage_provider, before.connection_id);
				await old?.writer.remove?.(old.creds, before.ref);
			} catch (err) {
				console.warn("[cards] an older copy of a file's vectors was left in the person's storage:", err instanceof Error ? err.message : err);
			}
		}
		return { kept: true, place: place.label, cards: copy.rows.length };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		console.warn("[cards] a file's vectors were not copied to the person's storage:", detail);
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

/**
 * One file's copy, read from the person's storage and checked. Null when
 * there is none, it is of another model, its connection is gone, or what
 * came back is not a copy of this file.
 */
export async function loadVectorCopy(
	supabase: SupabaseClient,
	userId: string,
	address: { provider: string; fileId: string },
	model: string,
	deps: VectorCopyDeps = {},
): Promise<VectorCopy | null> {
	const row = await rowOf(supabase, userId, address);
	if (!row || row.model !== model) return null;
	const got = await (deps.writerOf ?? ((u, p, c) => connectionWriter(supabase, u, p, c)))(userId, row.storage_provider, row.connection_id);
	if (!got) return null;
	const read = await got.writer.read(got.creds, row.ref);
	const res = await (deps.fetch ?? fetch)(read.url, { method: read.method ?? "GET", headers: read.headers, signal: AbortSignal.timeout(20_000) });
	if (!res.ok) return null;
	const text = await res.text();
	if (text.length > VECTOR_COPY_MAX_CHARS) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	const copy = readVectorCopy(parsed);
	return copy && copy.model === model && copy.provider === address.provider && copy.fileId === address.fileId ? copy : null;
}
