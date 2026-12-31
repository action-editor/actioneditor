/**
 * Output destinations: renders and exports written to a person's own storage.
 * S3, Dropbox, Google
 * Drive and Hugging Face buckets; another storage plugin joins by exporting a `writer`
 * (lib/storage/providers/writer.ts). Every connection is read
 * from storage_connections (lib/storage/connections.ts, `destinationCredentials`).
 *
 * A person has two, by role:
 * `output` (users.output_destination: renders, exports and generated files)
 * and `input` (users.input_destination: what they upload; My Files then
 * browses it). Account storage writes through them in
 * lib/storage/account/connection-store.ts.
 *
 * Core's rules, all here:
 * - The account's default destination is one record on users.output_destination:
 *   a storage connection of theirs and a location inside it. None means
 *   today's behaviour (HighLevel or Supabase, lib/storage/destination.ts).
 * - A destination is saved only after the plugin proved the connection can
 *   write there, and a pasted shared link is never a write target.
 * - The provider file is the output and no copy is kept in account storage,
 *   unless `keepCopy` (D3): then account storage holds the output as before
 *   and the provider gets a second copy.
 * - A write that fails falls back to account storage and says so.
 * - An output's address is a signed one of ours (/api/storage/output/<token>)
 *   that works with no session and fetches a fresh provider URL at each use,
 *   as linked files do. It is not counted against storage.
 *
 * Server only.
 */

import { askedOrigin, isOwnAddress, requireAppOrigin } from "@/lib/site/app-origin";
import type { SupabaseClient } from "@supabase/supabase-js";
import { signState, verifyState } from "@/lib/ghl/sso";
import { destinationConnectionProvider, destinationCredentials } from "@/lib/storage/connections";
import type { ShareProvider, ShareRead } from "@/lib/storage/providers";
import { StorageConnectError } from "@/lib/storage/providers/connect";
import type {
	DirectUploadForm,
	StorageDirectUpload,
	StorageLocation,
	StorageObjectRef,
	StorageWriter,
	WriterCredentials,
} from "@/lib/storage/providers/writer";
import { storageRegistry } from "@/lib/storage/registry";

type Supabase = SupabaseClient;

/** Every plugin that can be written to: read from the storage registry (lib/storage/registry.ts). */
export function allStorageWriters(): readonly StorageWriter[] {
	return storageRegistry.writers();
}

/** The plugin's writer, when the plugin is present here (STORAGE_PROVIDERS). */
export function storageWriter(provider: string): StorageWriter | null {
	return storageRegistry.writer(provider);
}

/** The providers a destination can be on here, as stored values ("s3"). */
export function writableProviders(): ShareProvider[] {
	return allStorageWriters()
		.filter((w) => storageRegistry.definition(w.provider))
		.map((w) => w.provider);
}

/** Which of the person's two destinations: what they upload, or what they make. */
export type DestinationRole = "input" | "output";

const COLUMN: Record<DestinationRole, "input_destination" | "output_destination"> = {
	input: "input_destination",
	output: "output_destination",
};

export interface OutputDestination {
	v: 1;
	provider: ShareProvider;
	connectionId: string;
	location: StorageLocation;
	/** How to show it: "s3://bucket/folder/". */
	label: string;
	/** Also keep the output in account storage (D3). */
	keepCopy: boolean;
}

function parseStored(raw: unknown): OutputDestination | null {
	const d = raw as Partial<OutputDestination> | null;
	if (!d || d.v !== 1 || typeof d.provider !== "string" || typeof d.connectionId !== "string" || !d.location) return null;
	return {
		v: 1,
		provider: d.provider,
		connectionId: d.connectionId,
		location: d.location,
		label: typeof d.label === "string" ? d.label : d.provider,
		keepCopy: d.keepCopy === true,
	};
}

/** The account's destination for a role (default: outputs), or null for account storage. */
export async function loadOutputDestination(
	supabase: Supabase,
	userId: string,
	role: DestinationRole = "output",
): Promise<OutputDestination | null> {
	const column = COLUMN[role];
	const { data } = await supabase.from("users").select(column).eq("id", userId).maybeSingle();
	return parseStored((data as Record<string, unknown> | null)?.[column]);
}

/**
 * The role a My Files upload of something the person made (an export from the
 * editor) follows: their outputs folder when they chose one, else as any
 * other My Files upload (undefined).
 */
export async function roleForMadeFile(supabase: Supabase, userId: string): Promise<"output" | undefined> {
	try {
		return (await loadOutputDestination(supabase, userId, "output")) ? "output" : undefined;
	} catch (err) {
		// A destination must never block an upload.
		console.error("[output-destination] could not be read for a made file:", err);
		return undefined;
	}
}

/**
 * Set the account's default destination from what the person chose: one of
 * their connections and a place inside it. The plugin proves the connection
 * can write there first. Throws StorageConnectError.
 */
export async function saveOutputDestination(
	supabase: Supabase,
	userId: string,
	input: { connectionId?: unknown; keepCopy?: unknown } & Record<string, unknown>,
	role: DestinationRole = "output",
): Promise<OutputDestination> {
	const connectionId = typeof input.connectionId === "string" ? input.connectionId : "";
	const provider = await destinationConnectionProvider(supabase, userId, connectionId);
	if (!provider) throw new StorageConnectError("invalid", "Choose one of your storage connections.");
	const writer = storageWriter(provider);
	if (!writer) throw new StorageConnectError("invalid", "Outputs cannot be written to that provider yet.");
	const parsed = writer.parseLocation(input);
	const [mine] = await destinationCredentials(supabase, userId, writer.provider, { preferId: connectionId, limit: 1 });
	if (!mine || mine.connectionId !== connectionId) {
		throw new StorageConnectError("needs_reconnect", "That connection no longer works. Connect it again, then choose it.");
	}
	const location = await writer.checkWrite(mine.creds, parsed.location);
	const destination: OutputDestination = {
		v: 1,
		provider: writer.provider,
		connectionId,
		location,
		label: parsed.label,
		// Either role: account storage keeps the file (and, for uploads, My
		// Files), and this folder gets a copy (lib/storage/account).
		keepCopy: input.keepCopy === true,
	};
	const { error } = await supabase.from("users").update({ [COLUMN[role]]: destination }).eq("id", userId);
	if (error) throw new Error(`Could not save the destination: ${error.message}`);
	return destination;
}

/** Back to account storage. Outputs already written stay where they are. */
export async function clearOutputDestination(supabase: Supabase, userId: string, role: DestinationRole = "output"): Promise<void> {
	const { error } = await supabase.from("users").update({ [COLUMN[role]]: null }).eq("id", userId);
	if (error) throw new Error(`Could not clear the destination: ${error.message}`);
}

export interface ResolvedOutputDestination {
	destination: OutputDestination;
	writer: StorageWriter;
	creds: WriterCredentials;
}

/**
 * The destination an output of this account goes to now, with a working
 * credential; null when there is none or it cannot be used (the caller then
 * writes to account storage). `problem` says why a set destination was skipped.
 */
export async function resolveOutputDestination(
	supabase: Supabase,
	userId: string,
	role: DestinationRole = "output",
): Promise<{ resolved: ResolvedOutputDestination | null; problem: string | null; label?: string }> {
	const destination = await loadOutputDestination(supabase, userId, role);
	if (!destination) return { resolved: null, problem: null };
	const writer = storageWriter(destination.provider);
	if (!writer) return { resolved: null, problem: "that storage provider is switched off on this site", label: destination.label };
	const [mine] = await destinationCredentials(supabase, userId, destination.provider, {
		preferId: destination.connectionId,
		limit: 1,
	});
	if (!mine || mine.connectionId !== destination.connectionId) {
		return { resolved: null, problem: "its storage connection was removed or needs connecting again", label: destination.label };
	}
	return { resolved: { destination, writer, creds: mine.creds }, problem: null };
}

/** What to tell the person when their destination was not used. */
export function describeDestinationFallback(label: string, detail?: string | null): string {
	return `Could not save to ${label}${detail ? ` (${detail})` : ""}, so this was saved to your account storage instead.`;
}

// ── Names ────────────────────────────────────────────────────────────────────

/** "Summer Sale: v2!" → "summer-sale-v2"; "" when nothing usable is left. */
function slug(name: string): string {
	return name
		.normalize("NFKD")
		.replace(/[^\w\s-]/g, "")
		.trim()
		.replace(/[\s_]+/g, "-")
		.toLowerCase()
		.slice(0, 60)
		.replace(/^-+|-+$/g, "");
}

/** A readable, unique file name: "<title>-20261201-153000-1a2b3c4d.mp4". */
export function outputFileName(opts: { title?: string | null; id: string; ext: string; now?: Date }): string {
	const stamp = (opts.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
	return `${slug(opts.title ?? "") || "render"}-${stamp}-${opts.id.replace(/-/g, "").slice(0, 8)}.${opts.ext}`;
}

// ── Signed tokens ────────────────────────────────────────────────────────────

type OutputPayload = { o: 1; u: string; c: string; p: string; r: StorageObjectRef };

export function appOrigin(): string {
	return requireAppOrigin({}, "Saved-output links");
}

/**
 * The page an upload address is made for: the one asking, on whichever of the site's domains it is
 * open. A storage may answer that page's upload alone (Google Drive).
 */
export function uploadPageOrigin(): string {
	return askedOrigin() ?? appOrigin();
}

/** Names one written object and whose connection reads it. Signed, so the client can carry it between two requests. */
export function outputToken(userId: string, connectionId: string, provider: string, ref: StorageObjectRef): string {
	return signState({ o: 1, u: userId, c: connectionId, p: provider, r: ref } satisfies OutputPayload);
}

function readToken(token: string): OutputPayload | null {
	const v = verifyState<Partial<OutputPayload>>(token);
	return v?.o === 1 && typeof v.u === "string" && typeof v.c === "string" && typeof v.p === "string" && v.r ? (v as OutputPayload) : null;
}

/** Whose file a token names, or null when this site did not sign it. */
export function outputTokenOwner(token: string): string | null {
	return readToken(token)?.u ?? null;
}

/** The token in a `/api/storage/output/<token>` address on this site ({@link outputFileUrl}, on any of its domains), or null for any other address. */
export function outputTokenIn(url: string): string | null {
	const prefix = "/api/storage/output/";
	try {
		const parsed = new URL(url);
		if (!isOwnAddress(parsed) || !parsed.pathname.startsWith(prefix)) return null;
		const token = decodeURIComponent(parsed.pathname.slice(prefix.length));
		return token && !token.includes("/") ? token : null;
	} catch {
		return null;
	}
}

/** Whose file an output address on this site names: the user id signed into its token, or null for any other address (or a token not signed by us). */
export function outputFileOwner(url: string): string | null {
	const token = outputTokenIn(url);
	return token && outputTokenOwner(token);
}

/** The permanent address an output in the person's storage is fetched by. */
export function outputFileUrl(token: string): string {
	return `${appOrigin()}/api/storage/output/${token}`;
}

/** One of the person's connections with a working credential, for a write the store confirms later. */
export async function connectionWriter(
	supabase: Supabase,
	userId: string,
	provider: string,
	connectionId: string,
): Promise<{ writer: StorageWriter; creds: WriterCredentials } | null> {
	return credsForToken(supabase, { o: 1, u: userId, c: connectionId, p: provider, r: {} });
}

/**
 * A token's connection when the file is not in a person's own storage but in the
 * Hugging Face account an agency or a location connected for its HighLevel workflows
 * (lib/storage/workflow-save.ts): `wf:company:<id>` or `wf:location:<id>`. A person's
 * connection id is a uuid, so the two never meet. The token still names the account
 * the file was made for (`u`), which is what {@link outputFileOwner} answers.
 */
const WORKFLOW_CONNECTION = /^wf:(company|location):([A-Za-z0-9_-]+)$/;

export function workflowConnectionId(scope: "company" | "location", id: string): string {
	return `wf:${scope}:${id}`;
}

/** The scope a workflow connection id names, or null for a person's connection. */
export function workflowConnectionScope(connectionId: string): { scope: "company" | "location"; id: string } | null {
	const m = WORKFLOW_CONNECTION.exec(connectionId);
	return m ? { scope: m[1] as "company" | "location", id: m[2] } : null;
}

async function credsForToken(supabase: Supabase, t: OutputPayload): Promise<{ writer: StorageWriter; creds: WriterCredentials } | null> {
	const scope = workflowConnectionScope(t.c);
	if (scope) {
		// Loaded on the call: the integration's index reaches the whole tool list.
		const { workflowSaveCredentials } = await import("@/integrations/highlevel-workflows");
		const writer = storageWriter(t.p);
		if (!writer) return null;
		// A connection that was removed or no longer works reads as gone (404), as a person's does.
		const got = await workflowSaveCredentials(supabase, scope).catch(() => null);
		return got ? { writer, creds: got.creds } : null;
	}
	const writer = storageWriter(t.p);
	if (!writer) return null;
	const [mine] = await destinationCredentials(supabase, t.u, writer.provider, { preferId: t.c, limit: 1 });
	return mine && mine.connectionId === t.c ? { writer, creds: mine.creds } : null;
}

/** A fresh read for an output's signed address; null when the token, connection or plugin is gone. */
export async function readOutputFile(supabase: Supabase, token: string): Promise<ShareRead | null> {
	const t = readToken(token);
	if (!t) return null;
	const got = await credsForToken(supabase, t);
	if (!got) return null;
	const read = await got.writer.read(got.creds, t.r);
	// A workflow's file: its bytes are never carried by this site when the address alone serves them
	// (Hugging Face's file host answers other sites' pages), so a page's own fetch is redirected too.
	return workflowConnectionScope(t.c) && read.portable ? { ...read, pageReadable: true } : read;
}

// ── Uploads ──────────────────────────────────────────────────────────────────

export interface DestinationUpload {
	/** Where the tab or box sends the file (lib/storage/direct-upload.ts). */
	upload_url: string;
	upload_method: "PUT" | "POST";
	upload_headers: Record<string, string>;
	upload_form?: DirectUploadForm;
	/** Handed back on confirm; proves which object was offered and to whom. */
	output_token: string;
	provider: ShareProvider;
	label: string;
}

/**
 * An upload address in the account's destination for one new output, for the
 * tab or a box to PUT to. `primary` is set when the provider file is the
 * output; `copy` when account storage stays the output and the provider gets
 * a second copy (keepCopy). Both null: no usable destination.
 */
export async function destinationUploadFor(
	supabase: Supabase,
	userId: string,
	file: { title?: string | null; id: string; ext: string; contentType: string },
): Promise<{ primary: DestinationUpload | null; copy: DestinationUpload | null; problem: string | null }> {
	const { resolved, problem } = await resolveOutputDestination(supabase, userId);
	if (!resolved) return { primary: null, copy: null, problem };
	const { destination, writer, creds } = resolved;
	let direct: StorageDirectUpload;
	try {
		direct = await writer.directUpload(creds, destination.location, {
			name: outputFileName(file),
			contentType: file.contentType,
			origin: uploadPageOrigin(),
		});
	} catch (e) {
		return { primary: null, copy: null, problem: e instanceof Error ? e.message : String(e) };
	}
	const upload: DestinationUpload = {
		upload_url: direct.url,
		upload_method: direct.method,
		upload_headers: direct.headers,
		...(direct.form ? { upload_form: direct.form } : {}),
		output_token: outputToken(userId, destination.connectionId, destination.provider, direct.ref),
		provider: destination.provider,
		label: destination.label,
	};
	return destination.keepCopy ? { primary: null, copy: upload, problem: null } : { primary: upload, copy: null, problem: null };
}

export interface ConfirmedOutput {
	provider: ShareProvider;
	fileUrl: string;
	/** For shotstack_renders.storage_meta: where the file is, never a credential. */
	meta: Record<string, unknown>;
	size: number | null;
}

/**
 * After the tab says it uploaded: check the token is this person's and the
 * object is really there. Null when it is not (the caller keeps or falls back
 * to account storage).
 */
export async function confirmDestinationUpload(supabase: Supabase, userId: string, token: string): Promise<ConfirmedOutput | null> {
	const t = readToken(token);
	if (!t || t.u !== userId) return null;
	const got = await credsForToken(supabase, t);
	if (!got) return null;
	const stat = await got.writer.stat(got.creds, t.r).catch(() => null);
	if (!stat) return null;
	// The provider may know more now (Dropbox: the file's id): keep that ref.
	const ref = stat.ref ?? t.r;
	return {
		provider: got.writer.provider,
		fileUrl: stat.ref ? outputFileUrl(outputToken(userId, t.c, t.p, ref)) : outputFileUrl(token),
		meta: { provider: got.writer.provider, connection_id: t.c, ...ref, direct_upload: true },
		size: stat.size,
	};
}

/**
 * Write bytes the server holds to the account's destination. `output` is set
 * when the write worked; `keepCopy` says account storage must hold the output
 * too; `problem` says why a set destination was not used.
 */
export async function uploadToDestination(
	supabase: Supabase,
	userId: string,
	file: { title?: string | null; id: string; ext: string; contentType: string; bytes: ArrayBuffer },
): Promise<{ output: ConfirmedOutput | null; keepCopy: boolean; label: string | null; problem: string | null }> {
	const { resolved, problem } = await resolveOutputDestination(supabase, userId);
	if (!resolved) return { output: null, keepCopy: false, label: null, problem };
	const { destination, writer, creds } = resolved;
	try {
		const ref = await writer.upload(creds, destination.location, {
			name: outputFileName(file),
			contentType: file.contentType,
			bytes: file.bytes,
		});
		const token = outputToken(userId, destination.connectionId, destination.provider, ref);
		return {
			output: {
				provider: destination.provider,
				fileUrl: outputFileUrl(token),
				meta: { provider: destination.provider, connection_id: destination.connectionId, ...ref },
				size: file.bytes.byteLength,
			},
			keepCopy: destination.keepCopy,
			label: destination.label,
			problem: null,
		};
	} catch (e) {
		return { output: null, keepCopy: destination.keepCopy, label: destination.label, problem: e instanceof Error ? e.message : String(e) };
	}
}
