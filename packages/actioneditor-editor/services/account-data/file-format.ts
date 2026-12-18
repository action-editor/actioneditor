/**
 * The Account Data file: a zip holding `account-data.json` (the manifest) and
 * the bytes of every file and binary value under `files/`, each named after
 * its place in the manifest's `binaries` (`files/12.mp4`).
 *
 * A zip because a Claude artifact may only save files of the common types
 * (zip among them), and an unzipped export shows its files as they are. The
 * entries are stored, not compressed (zip-store.ts): the zip is a Blob made of
 * the stored Blobs themselves, and the import reads each one back as a slice,
 * so neither side ever holds more than one row's values.
 *
 * Files from before the zip (`.aedata`, 2026-12-17) still import:
 *
 *   "AEDATA1\n" · the manifest's length in bytes, 12 digits · "\n" · manifest · binaries
 *
 * IndexedDB rows are structured-clone values, so the manifest keeps what JSON
 * cannot say as tagged objects (`{ $t: … }`): Blobs and Files, ArrayBuffers
 * and typed arrays (their bytes go with the binaries), Dates, Maps, Sets,
 * BigInts, NaN and Infinity, `undefined` in arrays. A file handle
 * (FileSystemFileHandle) is a link to a file on one computer's disk: its bytes
 * travel instead, and the import puts them in the row's `blob` (the shape of
 * a This computer file, services/local-sources.ts). A CryptoKey or a
 * directory handle cannot leave the browser; it is left out and counted.
 *
 * Pure: Blob, TextEncoder and zip-store.ts only, so the unit test runs it in Node.
 */

import { looksLikeZip, openZip, writeZip, ZipError } from "./zip-store";

export const ACCOUNT_DATA_MAGIC = "AEDATA1\n";
export const ACCOUNT_DATA_FORMAT = "action-editor-account-data";
/** What an export is saved as. */
export const ACCOUNT_DATA_EXTENSION = "zip";
/** What the import's file picker takes: the zip, and files from before it. */
export const ACCOUNT_DATA_ACCEPT = ".zip,.aedata";
/** The manifest's name inside the zip. */
export const ACCOUNT_DATA_MANIFEST = "account-data.json";
const LENGTH_DIGITS = 12;
const HEAD_BYTES = ACCOUNT_DATA_MAGIC.length + LENGTH_DIGITS + 1;

export type Encoded = null | boolean | number | string | Encoded[] | { [key: string]: Encoded };

export interface BinaryRef {
	/** Where the bytes start after the manifest, in an `.aedata` file. */
	offset: number;
	size: number;
	type: string;
	/** The entry holding the bytes, in a zip. */
	entry?: string;
}

export interface ExportedIndex {
	name: string;
	keyPath: string | string[];
	unique: boolean;
	multiEntry: boolean;
}

export interface ExportedStore {
	name: string;
	keyPath: string | string[] | null;
	autoIncrement: boolean;
	indexes: ExportedIndex[];
	/** `k` only for a store whose keys are kept outside the value. */
	records: { k?: Encoded; v: Encoded }[];
}

export interface ExportedDatabase {
	name: string;
	version: number;
	category: string;
	stores: ExportedStore[];
}

export interface LeftOut {
	/** Video files left out because the person chose to. */
	videos: number;
	/** Files linked from a disk this browser may no longer read. */
	unreadableFiles: number;
	/** Values that cannot leave a browser (CryptoKeys, folder handles). */
	browserOnly: number;
}

/**
 * Signed in: what is saved under the account on our server
 * (server-data.ts). Its entries are files of the zip under `server/`; the
 * import keeps them in the file and leaves the account as it is.
 */
export interface ServerData {
	exportedAt: string;
	sections: Array<{ name: string; group: string; rows: number; error?: string }>;
	files: { listed: number; exported: number; empty: number; gone: number; failed: number; included: boolean };
	/** Each entry's path in the zip and its place in `binaries`. */
	entries: Array<{ path: string; i: number }>;
	/** Set when the server could not be read: the rest of the export was saved without it. */
	error?: string;
}

export interface AccountDataManifest {
	format: typeof ACCOUNT_DATA_FORMAT;
	version: 1;
	exportedAt: string;
	includesVideo: boolean;
	categories: string[];
	databases: ExportedDatabase[];
	/** The preferences category: localStorage key → value. */
	localStorage: Record<string, string>;
	binaries: BinaryRef[];
	leftOut: LeftOut;
	/** The account's data on our server, when the export was made signed in. */
	server?: ServerData;
}

export function emptyLeftOut(): LeftOut {
	return { videos: 0, unreadableFiles: 0, browserOnly: 0 };
}

const VIDEO_EXTENSION = /\.(mp4|m4v|mov|webm|mkv|avi|mpe?g|m2ts|mts|ts|wmv|flv|3gp|ogv)$/i;

export function isVideoFile(type: string | undefined, name: string | undefined): boolean {
	if (type?.toLowerCase().startsWith("video/")) return true;
	return !!name && VIDEO_EXTENSION.test(name);
}

/** The binaries, in the order they are added: what follows the manifest. */
export class BinaryWriter {
	readonly parts: Blob[] = [];
	readonly refs: BinaryRef[] = [];
	private offset = 0;

	/** `entry` names the zip entry; by default `files/<i>.<ext>`. */
	add(blob: Blob, entry?: string): number {
		const i = this.refs.length;
		this.parts.push(blob);
		this.refs.push({ offset: this.offset, size: blob.size, type: blob.type, entry: entry ?? `files/${i}.${entryExtension(blob)}` });
		this.offset += blob.size;
		return i;
	}
}

const TYPE_EXTENSIONS: Record<string, string> = {
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
	"audio/webm": "weba",
	"audio/ogg": "ogg",
	"audio/mp4": "m4a",
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/svg+xml": "svg",
	"application/json": "json",
	"application/pdf": "pdf",
	"text/plain": "txt",
};

/** A file's own extension when it has a plain one, else one from its type, else `bin`. */
function entryExtension(blob: Blob): string {
	const name = typeof File !== "undefined" && blob instanceof File ? blob.name : "";
	const own = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
	if (own) return own.toLowerCase();
	return TYPE_EXTENSIONS[blob.type.split(";")[0].trim().toLowerCase()] ?? "bin";
}

export interface EncodeOptions {
	includeVideo: boolean;
	/** A file handle's bytes, or null when this browser may not read it now. */
	readHandle?: (handle: FileHandleLike) => Promise<Blob | null>;
}

export interface FileHandleLike {
	kind: "file";
	name: string;
	getFile(): Promise<File>;
}

const TYPED_ARRAYS = {
	Int8Array,
	Uint8Array,
	Uint8ClampedArray,
	Int16Array,
	Uint16Array,
	Int32Array,
	Uint32Array,
	Float32Array,
	Float64Array,
	BigInt64Array,
	BigUint64Array,
} as const;
type TypedArrayName = keyof typeof TYPED_ARRAYS;

function typedArrayName(value: ArrayBufferView): TypedArrayName | "DataView" | null {
	if (value instanceof DataView) return "DataView";
	for (const name of Object.keys(TYPED_ARRAYS) as TypedArrayName[]) {
		if (value instanceof TYPED_ARRAYS[name]) return name;
	}
	return null;
}

function isFileHandle(value: object): value is FileHandleLike {
	const v = value as { kind?: unknown; getFile?: unknown };
	return v.kind === "file" && typeof v.getFile === "function";
}

function isBrowserOnly(value: object): boolean {
	if (typeof CryptoKey !== "undefined" && value instanceof CryptoKey) return true;
	const v = value as { kind?: unknown; getDirectoryHandle?: unknown };
	return v.kind === "directory" && typeof v.getDirectoryHandle === "function";
}

function fileFields(blob: Blob): { name?: string; lastModified?: number } {
	if (typeof File !== "undefined" && blob instanceof File) return { name: blob.name, lastModified: blob.lastModified };
	return {};
}

/** A structured-clone value as JSON, its bytes added to `out`. */
export async function encodeValue(value: unknown, out: BinaryWriter, opts: EncodeOptions, leftOut: LeftOut): Promise<Encoded> {
	if (value === null) return null;
	switch (typeof value) {
		case "boolean":
		case "string":
			return value;
		case "number":
			return Number.isFinite(value) ? value : { $t: "num", v: String(value) };
		case "bigint":
			return { $t: "bigint", v: value.toString() };
		case "undefined":
			return { $t: "undef" };
		case "function":
		case "symbol":
			return { $t: "undef" };
	}
	const obj = value as object;
	if (Array.isArray(obj)) {
		const items: Encoded[] = [];
		for (const item of obj) items.push(await encodeValue(item, out, opts, leftOut));
		return items;
	}
	if (obj instanceof Date) return { $t: "date", v: Number.isNaN(obj.getTime()) ? null : obj.toISOString() };
	if (obj instanceof Blob) {
		const fields = fileFields(obj);
		if (!opts.includeVideo && isVideoFile(obj.type, fields.name)) {
			leftOut.videos++;
			return { $t: "omitted", why: "video" };
		}
		return { $t: "blob", i: out.add(obj), ...fields };
	}
	if (obj instanceof ArrayBuffer) return { $t: "ab", i: out.add(new Blob([obj])) };
	if (ArrayBuffer.isView(obj)) {
		const name = typedArrayName(obj);
		if (!name) {
			leftOut.browserOnly++;
			return { $t: "omitted", why: "browser" };
		}
		const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
		return { $t: "view", c: name, i: out.add(new Blob([bytes.slice()])) };
	}
	if (obj instanceof Map) {
		const entries: Encoded[] = [];
		for (const [k, v] of obj) entries.push([await encodeValue(k, out, opts, leftOut), await encodeValue(v, out, opts, leftOut)]);
		return { $t: "map", v: entries };
	}
	if (obj instanceof Set) {
		const items: Encoded[] = [];
		for (const v of obj) items.push(await encodeValue(v, out, opts, leftOut));
		return { $t: "set", v: items };
	}
	if (obj instanceof RegExp) return { $t: "re", source: obj.source, flags: obj.flags };
	if (isFileHandle(obj)) {
		if (!opts.includeVideo && isVideoFile(undefined, obj.name)) {
			leftOut.videos++;
			return { $t: "omitted", why: "video" };
		}
		const blob = opts.readHandle ? await opts.readHandle(obj) : null;
		if (!blob) {
			leftOut.unreadableFiles++;
			return { $t: "omitted", why: "unreadable" };
		}
		if (!opts.includeVideo && isVideoFile(blob.type, obj.name)) {
			leftOut.videos++;
			return { $t: "omitted", why: "video" };
		}
		const lastModified = typeof File !== "undefined" && blob instanceof File ? blob.lastModified : undefined;
		return { $t: "handle", i: out.add(blob), name: obj.name, ...(lastModified ? { lastModified } : {}) };
	}
	if (isBrowserOnly(obj)) {
		leftOut.browserOnly++;
		return { $t: "omitted", why: "browser" };
	}
	const fields: { [key: string]: Encoded } = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
		fields[k] = await encodeValue(v, out, opts, leftOut);
	}
	// A row's own `$t` field must not read as a tag.
	return "$t" in fields ? { $t: "obj", v: fields } : fields;
}

/** The bytes of binary `i` of the file being read. */
export type BinaryReader = (i: number) => Promise<Blob>;

const OMIT = Symbol("omit");
interface HandleBytes {
	[OMIT]: "handle";
	file: Blob;
}

/** A value back from the manifest, its bytes read from `binary`. */
export async function decodeValue(value: Encoded, binary: BinaryReader): Promise<unknown> {
	const decoded = await decodeInner(value, binary);
	return isHandleBytes(decoded) || decoded === OMIT ? undefined : decoded;
}

function isHandleBytes(v: unknown): v is HandleBytes {
	return typeof v === "object" && v !== null && (v as HandleBytes)[OMIT] === "handle";
}

async function decodeInner(value: Encoded, binary: BinaryReader): Promise<unknown> {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		const items: unknown[] = [];
		for (const item of value) {
			const v = await decodeInner(item, binary);
			items.push(v === OMIT || isHandleBytes(v) ? undefined : v);
		}
		return items;
	}
	const tag = value.$t;
	if (typeof tag === "string") {
		switch (tag) {
			case "num":
				return Number(value.v);
			case "bigint":
				return BigInt(value.v as string);
			case "undef":
				return undefined;
			case "date":
				return value.v === null ? new Date(Number.NaN) : new Date(value.v as string);
			case "blob": {
				const blob = await binary(value.i as number);
				if (typeof value.name === "string" && typeof File !== "undefined") {
					return new File([blob], value.name, {
						type: blob.type,
						lastModified: typeof value.lastModified === "number" ? value.lastModified : undefined,
					});
				}
				return blob;
			}
			case "ab":
				return await (await binary(value.i as number)).arrayBuffer();
			case "view": {
				const buffer = await (await binary(value.i as number)).arrayBuffer();
				const name = value.c as TypedArrayName | "DataView";
				if (name === "DataView") return new DataView(buffer);
				const Ctor = TYPED_ARRAYS[name];
				return Ctor ? new Ctor(buffer) : new Uint8Array(buffer);
			}
			case "map": {
				const map = new Map();
				for (const pair of value.v as Encoded[][]) map.set(await decodeValue(pair[0], binary), await decodeValue(pair[1], binary));
				return map;
			}
			case "set": {
				const set = new Set();
				for (const item of value.v as Encoded[]) set.add(await decodeValue(item, binary));
				return set;
			}
			case "re":
				return new RegExp(value.source as string, value.flags as string);
			case "handle": {
				const blob = await binary(value.i as number);
				const name = typeof value.name === "string" ? value.name : "file";
				const file =
					typeof File !== "undefined"
						? new File([blob], name, {
								type: blob.type,
								lastModified: typeof value.lastModified === "number" ? value.lastModified : undefined,
							})
						: blob;
				return { [OMIT]: "handle", file } satisfies HandleBytes;
			}
			case "omitted":
				return OMIT;
			case "obj":
				return decodeObject(value.v as { [key: string]: Encoded }, binary);
		}
	}
	return decodeObject(value, binary);
}

async function decodeObject(fields: { [key: string]: Encoded }, binary: BinaryReader): Promise<object> {
	const out: Record<string, unknown> = {};
	let handleFile: Blob | null = null;
	for (const [k, v] of Object.entries(fields)) {
		const decoded = await decodeInner(v, binary);
		if (decoded === OMIT) continue;
		if (isHandleBytes(decoded)) {
			handleFile ??= decoded.file;
			continue;
		}
		out[k] = decoded;
	}
	// The disk file's bytes, where a This computer row keeps bytes it has no handle for.
	if (handleFile && out.blob === undefined) out.blob = handleFile;
	return out;
}

/**
 * The whole file: a zip of the manifest, then the binaries. `onProgress`
 * hears the bytes read for the zip's checksums out of the total.
 */
export async function writeAccountDataFile(
	manifest: AccountDataManifest,
	binaries: BinaryWriter,
	onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
	const json = new Blob([JSON.stringify(manifest)], { type: "application/json" });
	const files = [{ name: ACCOUNT_DATA_MANIFEST, data: json }];
	binaries.parts.forEach((data, i) => {
		files.push({ name: binaries.refs[i].entry ?? `files/${i}.bin`, data });
	});
	const modified = new Date(manifest.exportedAt);
	return writeZip(files, { modified: Number.isNaN(modified.getTime()) ? new Date() : modified, onProgress });
}

export class AccountDataFileError extends Error {}

function checkManifest(manifest: AccountDataManifest): void {
	if (manifest?.format !== ACCOUNT_DATA_FORMAT || !Array.isArray(manifest.databases)) {
		throw new AccountDataFileError("not an Account Data file");
	}
	if (manifest.version !== 1) throw new AccountDataFileError("made by a newer version of the editor");
	if (!Array.isArray(manifest.binaries)) throw new AccountDataFileError("not an Account Data file");
}

/** The manifest of an Account Data file (a zip, or an `.aedata` file), and a reader for its binaries. */
export async function readAccountDataFile(file: Blob): Promise<{ manifest: AccountDataManifest; binary: BinaryReader }> {
	const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
	if (looksLikeZip(head)) return readZipFile(file);
	if (new TextDecoder().decode(head).startsWith(ACCOUNT_DATA_MAGIC)) return readAedataFile(file);
	throw new AccountDataFileError("not an Account Data file");
}

async function readZipFile(file: Blob): Promise<{ manifest: AccountDataManifest; binary: BinaryReader }> {
	try {
		const zip = await openZip(file);
		// Zipped again from the unzipped folder, every name can carry the folder's.
		let prefix = "";
		let manifestEntry = zip.entries.get(ACCOUNT_DATA_MANIFEST);
		if (!manifestEntry) {
			for (const entry of zip.entries.values()) {
				if (entry.name.endsWith(`/${ACCOUNT_DATA_MANIFEST}`) && !entry.name.startsWith("__MACOSX/")) {
					manifestEntry = entry;
					prefix = entry.name.slice(0, -ACCOUNT_DATA_MANIFEST.length);
					break;
				}
			}
		}
		if (!manifestEntry) throw new AccountDataFileError("not an Account Data file");
		let manifest: AccountDataManifest;
		try {
			manifest = JSON.parse(await (await zip.read(manifestEntry)).text());
		} catch {
			throw new AccountDataFileError("the file's list of contents cannot be read");
		}
		checkManifest(manifest);
		const binary: BinaryReader = async (i) => {
			const ref = manifest.binaries[i];
			const entry = ref && zip.entries.get(`${prefix}${ref.entry ?? `files/${i}.bin`}`);
			if (!ref || !entry) throw new AccountDataFileError("the file is missing a part");
			return zip.read(entry, ref.type);
		};
		return { manifest, binary };
	} catch (err) {
		if (err instanceof ZipError) throw new AccountDataFileError(err.message);
		throw err;
	}
}

async function readAedataFile(file: Blob): Promise<{ manifest: AccountDataManifest; binary: BinaryReader }> {
	const head = await file.slice(0, HEAD_BYTES).text();
	const length = Number(head.slice(ACCOUNT_DATA_MAGIC.length, ACCOUNT_DATA_MAGIC.length + LENGTH_DIGITS));
	if (!Number.isSafeInteger(length) || length <= 0 || HEAD_BYTES + length > file.size) {
		throw new AccountDataFileError("the file is cut short");
	}
	let manifest: AccountDataManifest;
	try {
		manifest = JSON.parse(await file.slice(HEAD_BYTES, HEAD_BYTES + length).text());
	} catch {
		throw new AccountDataFileError("the file's list of contents cannot be read");
	}
	checkManifest(manifest);
	const base = HEAD_BYTES + length;
	const binary: BinaryReader = async (i) => {
		const ref = manifest.binaries[i];
		if (!ref) throw new AccountDataFileError("the file is missing a part");
		return file.slice(base + ref.offset, base + ref.offset + ref.size, ref.type);
	};
	return { manifest, binary };
}
