/**
 * The writing half of the storage provider contract:
 * how a render, export or
 * generated file is put in a person's own storage.
 *
 * Core owns the destination record and the rules (lib/storage/output-destination.ts):
 * which destination applies, the "keep a copy" switch, the fallback to account
 * storage when a write fails, and the signed address an output is read by. A
 * plugin's writer owns everything that knows the provider. A `location` (where
 * to write: for S3 a bucket and prefix) and a `ref` (one written object) are
 * plain JSON of the plugin's own shape; core stores them and hands them back.
 *
 * Types only. A plugin's `writer` is exported from its index.ts.
 *
 * Core reaches a writer through the plugin's definition
 * (`storageRegistry.writer`, lib/storage/registry.ts): there is no list of
 * writers to add to.
 */

import type { FetchLike, ProviderCredentials, ShareProvider, ShareRead } from "./types";

export type StorageLocation = Record<string, string | null>;
export type StorageObjectRef = Record<string, string | null>;
export type WriterCredentials = ProviderCredentials;

export interface StorageWriteFile {
	/** The file's name inside the location, already safe for a path. */
	name: string;
	contentType: string;
	/**
	 * The site a tab will upload from, for a provider whose upload address
	 * must name it to answer a page (Drive). Core fills it in.
	 */
	origin?: string;
}

/**
 * An upload the holder of the address makes itself, with no lasting
 * credential: a tab or a box. The body is the file's bytes (S3, Drive:
 * PUT; Dropbox: POST), or with `form` a multipart form of `fields` then the
 * file under `form.file`. A header may carry a token good for this
 * one folder's uploads only. lib/storage/direct-upload.ts sends it.
 */
export interface StorageDirectUpload {
	url: string;
	method: "PUT" | "POST";
	headers: Record<string, string>;
	form?: DirectUploadForm;
	ref: StorageObjectRef;
	expiresAt: string;
}

export interface DirectUploadForm {
	/** The form field the file goes in. */
	file: string;
	/** Fields sent before the file, in this order. */
	fields: Record<string, string>;
}

export interface StorageWriter {
	provider: ShareProvider;
	/**
	 * What Settings asks for to choose a place: `bucket` (S3) and `folder`, a
	 * folder path that is made when missing. Left out: both.
	 */
	locationFields?: readonly ("bucket" | "folder")[];
	/**
	 * A location from what the person typed, checked for shape only, with how
	 * to show it. Throws StorageConnectError("invalid").
	 */
	parseLocation(input: Record<string, unknown>): { location: StorageLocation; label: string };
	/**
	 * Proves these credentials may write there, by writing and removing a small
	 * marker file. Returns the location with what was learned (S3: the bucket's
	 * region). Throws StorageConnectError("invalid") saying what is missing.
	 */
	checkWrite(creds: WriterCredentials, location: StorageLocation, opts?: { fetch?: FetchLike }): Promise<StorageLocation>;
	/** An address the tab or a box uploads one file to directly. */
	directUpload(creds: WriterCredentials, location: StorageLocation, file: StorageWriteFile): Promise<StorageDirectUpload>;
	/** Writes bytes the server already holds. Throws on any failure. */
	upload(
		creds: WriterCredentials,
		location: StorageLocation,
		file: StorageWriteFile & { bytes: ArrayBuffer },
		opts?: { fetch?: FetchLike },
	): Promise<StorageObjectRef>;
	/**
	 * The size of a written object, or null when it is not there. `ref`: the
	 * object's full ref, when the one asked about lacked what only the
	 * provider knows after the upload (a tab's Dropbox upload: its id). Core keeps that one, so the file has one address.
	 */
	stat(
		creds: WriterCredentials,
		ref: StorageObjectRef,
		opts?: { fetch?: FetchLike },
	): Promise<{ size: number | null; ref?: StorageObjectRef } | null>;
	/** How to fetch a written object's bytes now. */
	read(creds: WriterCredentials, ref: StorageObjectRef): Promise<ShareRead>;
	/** Copies an object to another key in the same place. Throws when the provider refuses. */
	copy?(creds: WriterCredentials, from: StorageObjectRef, to: StorageObjectRef, opts?: { fetch?: FetchLike }): Promise<StorageObjectRef>;
	/** Deletes a written object; a missing one is not an error. Throws when the provider refuses. */
	remove?(creds: WriterCredentials, ref: StorageObjectRef, opts?: { fetch?: FetchLike }): Promise<void>;
}
