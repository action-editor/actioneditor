/**
 * The contract between core and a third-party AI account a person connects with their own key
 * (HeyGen, Higgsfield): phases 1 and 2.
 *
 * Core owns the records and the rules: the stored key (lib/credentials/provider-credentials.ts), the job row
 * and its settling (lib/generators/external-job.ts), what is imported into the library
 * (lib/generators/import.ts), provenance and the training rule (lib/media/provenance.ts), prompt
 * checks and moderation. A provider (integrations/<id>/) owns everything that knows the vendor:
 * its requests, its status values, what its account can list.
 *
 * Types and pure helpers only. Browser-safe: a manifest and a settings page import this file.
 * No Node, no Supabase, no env reads.
 */

export {
	PROVIDER_CAPABILITIES,
	type ProviderBrowseKind,
	type ProviderCapability,
	type ProviderCredentialField,
	type ProviderDescriptor,
} from "@/integrations/define";

/** The decrypted credential, by `ProviderCredentialField.key`. Server only; never logged or sent on. */
export type ProviderSecrets = Record<string, string>;

/** What a verify call learned about the account. */
export interface ProviderAccount {
	/** The vendor's id for the account, when it gives one. */
	accountId?: string;
	/** A name or email the vendor returned, shown on the connect card. */
	label?: string;
	/** What is left to spend, as the vendor words it ("credits", "USD"). */
	balance?: { amount: number; unit: string };
	/**
	 * What the account spent through the API over the last `days` days, for a vendor that reports
	 * spend and no balance (Higgsfield's usage analytics). An estimate, never a bill.
	 */
	spent?: { amount: number; unit: string; days: number };
}

/** One entry of a browse list. */
export interface ProviderBrowseItem {
	id: string;
	kind: string;
	name: string;
	/** A still for the tile. May be a short-lived vendor URL: pages show it and never store it. */
	thumbnailUrl?: string;
	/** A playable or viewable preview (a looping clip, a voice sample). */
	previewUrl?: string;
	/** The file itself, when the list carries it. Often short-lived: import asks `resolveImport` again. */
	mediaUrl?: string;
	mime?: string;
	durationSec?: number;
	width?: number;
	height?: number;
	createdAt?: string;
	/** The vendor's state for an entry that is still being made ("processing", "failed"). */
	status?: string;
	/** An entry that opens into a further list (an avatar group, a folder). */
	isFolder?: boolean;
	/** Small vendor facts worth showing or passing back (gender, language, premium, type). Strings and numbers only. */
	meta?: Record<string, string | number | boolean>;
}

export interface ProviderBrowseRequest {
	kind: string;
	/** Opaque: whatever the adapter returned as `nextCursor`. */
	cursor?: string;
	/** Open one folder entry (`isFolder`). */
	parentId?: string;
	query?: string;
	limit?: number;
}

export interface ProviderBrowsePage {
	items: ProviderBrowseItem[];
	nextCursor?: string;
}

/** A file ready to be copied into the library: a fresh URL and what it is. */
export interface ProviderImportFile {
	url: string;
	mime: string;
	name: string;
	/** Headers the download needs, when the vendor's file URL is not public. */
	headers?: Record<string, string>;
	durationSec?: number;
	width?: number;
	height?: number;
}

/** One input of a model's form. The generate panel draws these; the server validates against them. */
export interface ProviderModelField {
	key: string;
	label: string;
	type: "text" | "textarea" | "select" | "number" | "boolean" | "image" | "audio" | "video" | "browse";
	required?: boolean;
	/** select: the allowed values. */
	options?: { value: string; label: string }[];
	/** browse: which of the provider's lists the value is picked from (`ProviderBrowseKind.kind`). */
	browseKind?: string;
	default?: string | number | boolean;
	min?: number;
	max?: number;
	help?: string;
}

/** Something the provider can make. */
export interface ProviderModel {
	/** The provider's own id, passed back as `ProviderGenRequest.model`. A free string, never a schema enum. */
	id: string;
	label: string;
	/** What comes out. */
	output: "image" | "video" | "audio";
	fields: ProviderModelField[];
	/** One line on what it is for. */
	about?: string;
}

export interface ProviderGenRequest {
	model: string;
	/** Values by `ProviderModelField.key`. Media fields carry a public https URL. */
	input: Record<string, unknown>;
}

/** Where a request stands, in core's words. The adapter maps every vendor status onto these. */
export type ExternalStatus =
	| { state: "queued" | "running"; progress?: number }
	| { state: "completed"; outputs: ExternalOutput[] }
	| { state: "failed" | "nsfw" | "canceled"; message: string };

export interface ExternalOutput {
	url: string;
	mime: string;
	/** Headers the download needs, when the vendor's file URL is not public (as `ProviderImportFile.headers`). Server only: they may carry the key. */
	headers?: Record<string, string>;
	durationSec?: number;
	width?: number;
	height?: number;
	thumbnailUrl?: string;
}

/** One media input's bytes, read by core with the starter's own storage access (lib/generators/input-file.ts). */
export interface ProviderInputFile {
	bytes: ArrayBuffer;
	/** What the storage said the file is, when it said. An adapter that must know looks at the bytes. */
	mime: string | null;
}

export interface ProviderSubmitContext {
	/** Core's webhook address for this job, with its own unguessable token. Pass it when the vendor takes a per-request callback. */
	webhookUrl: string;
	/** Core's job id: send it as the vendor's idempotency key when it has one. */
	idempotencyKey: string;
	/**
	 * For a vendor that takes uploads: one media input's address, as the request carries it.
	 * Answers null when any third party can fetch the address for as long as a job may wait (the
	 * adapter passes it on as it is), and the file's bytes when only this app can read it or the
	 * address expires (the adapter uploads them to the vendor and sends the vendor's own address).
	 * Throws `invalid_request` for a file that cannot be read from the server at all. Absent when
	 * the caller has no storage to read from (a test, an estimate): every address is passed on.
	 */
	readInput?(address: string, opts?: { timeoutMs?: number }): Promise<ProviderInputFile | null>;
}

/** Why a vendor call failed, in words core can act on. Adapters throw only this. */
export type ProviderErrorCode =
	| "bad_key" // the vendor refused the credential: the connection is marked needs_reconnect
	| "no_credit" // the account cannot pay for it
	| "invalid_request" // the vendor refused the input; `message` says what
	| "not_found"
	| "rate_limited"
	| "unavailable" // the vendor is down or timed out: safe to try again
	| "unsupported"; // this provider cannot do what was asked

export class ProviderError extends Error {
	readonly code: ProviderErrorCode;
	/** The vendor's HTTP status, when there was one. */
	readonly status?: number;
	constructor(code: ProviderErrorCode, message: string, status?: number) {
		super(message);
		this.name = "ProviderError";
		this.code = code;
		this.status = status;
	}
}

/** `fetch`, injectable so tests answer with recorded payloads. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * A provider's server-side adapter, exported from `integrations/<id>/index.ts` as `generator`.
 * Every method takes the caller's own secrets as an argument: an adapter reads no env and no table.
 * Every method throws `ProviderError` and nothing else.
 */
export interface GeneratorProvider {
	/** The integration id (the folder name). */
	id: string;
	/** A cheap call that proves the credential works. Throws `bad_key` when it does not. */
	verify(secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderAccount>;
	/** One page of one of the manifest's `browse` kinds. Throws `unsupported` for a kind it does not list. */
	browse(req: ProviderBrowseRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderBrowsePage>;
	/** A fresh download for one importable entry. */
	resolveImport(item: { kind: string; id: string }, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderImportFile>;
	/** What can be made. May call the vendor when its catalogue is live; otherwise a fixed list. */
	models(secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderModel[]>;
	/** Check a request against a model's fields with no network call. Returns a sentence, or null when it is fine. */
	validate(req: ProviderGenRequest, model: ProviderModel): string | null;
	/** A price shown before submit, never charged by us. Null when the vendor gives none. */
	estimateCost?(req: ProviderGenRequest, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<{ amount: number; unit: string } | null>;
	submit(req: ProviderGenRequest, secrets: ProviderSecrets, ctx: ProviderSubmitContext, fetchImpl?: FetchLike): Promise<{ requestId: string }>;
	/** `model` is the one the request was submitted with, for vendors whose status path depends on it. */
	poll(requestId: string, secrets: ProviderSecrets, hint: { model: string }, fetchImpl?: FetchLike): Promise<ExternalStatus>;
	cancel?(requestId: string, secrets: ProviderSecrets, hint: { model: string }, fetchImpl?: FetchLike): Promise<void>;
}
