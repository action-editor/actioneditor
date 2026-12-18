/**
 * A plugin as files: reading an `.aeplugin` (the plugin's folder, zipped),
 * unpacking it, and the SHA-256 the user's approval is tied to.
 *
 *   <userData>/plugins/<id>/<version>/    one unpacked plugin
 *     plugin.json
 *     index.html …
 *
 * A package is a file from a stranger, so nothing in it is trusted:
 *
 * - The list of entries is read from the raw bytes here, not taken from the
 *   zip library, which tidies names (`../x` becomes `x`) and keeps the last of
 *   two entries with one name. Every name is checked as written, and the
 *   library must then find exactly the same files or the package is refused.
 * - Sizes are counted from the bytes that come out, never from what a header
 *   claims, and reading stops at the limit.
 * - Only web file types are accepted. A plugin runs in a frame fed by the
 *   app's own server and needs nothing else; with no programs, scripts or
 *   installers allowed in, an `.aeplugin` can never be the way something a
 *   double click would run reaches a person's disk.
 * - Nothing is written until the whole package has passed, and then into a
 *   folder beside its destination that is renamed into place.
 *
 * Node only, no Electron: the main process drives it and the tests run it
 * against archives built in memory (test/plugin-package.test.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import {
	isSafePluginPath,
	PLUGIN_MANIFEST_FILE,
	PLUGIN_MANIFEST_MAX_BYTES,
	type PluginManifest,
	parsePluginManifestText,
	pluginPathExtension,
} from "../plugin-manifest";
import { pluginStatusFill } from "../plugin-status-text";

export interface PluginPackageLimits {
	/** The `.aeplugin` file itself. */
	maxPackedBytes: number;
	/** Every file added together, once unpacked. */
	maxUnpackedBytes: number;
	maxFiles: number;
}

export const PLUGIN_PACKAGE_LIMITS: PluginPackageLimits = {
	maxPackedBytes: 50 * 1024 * 1024,
	maxUnpackedBytes: 200 * 1024 * 1024,
	maxFiles: 2000,
};

/**
 * The file types a plugin may hold: pages, scripts, styles, data, images,
 * fonts, sound and video. No executables, shell or batch scripts, installers,
 * shortcuts or archives: the app would never run one, and their only use
 * inside a plugin would be to wait on disk for something else to.
 */
export const PLUGIN_FILE_EXTENSIONS: readonly string[] = [
	"html",
	"js",
	"mjs",
	"css",
	"json",
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"svg",
	"woff",
	"woff2",
	"ttf",
	"wasm",
	"txt",
	"md",
	"map",
	"mp3",
	"mp4",
	"webm",
	"wav",
];

export interface PluginFile {
	/** Inside the plugin, with forward slashes. */
	path: string;
	size: number;
}

export interface PluginContents {
	manifest: PluginManifest;
	/** Sorted by path. */
	files: PluginFile[];
	unpackedBytes: number;
	/**
	 * For a package: what `hashPluginFolder` gives for the folder it unpacks
	 * to. For a developer folder: the manifest-only hash.
	 */
	hash: string;
}

export type PluginPackageResult = ({ ok: true } & PluginContents) | { ok: false; error: string };
export type PluginUnpackResult = ({ ok: true; dir: string } & PluginContents) | { ok: false; error: string };
export type PluginHashResult = { ok: true; hash: string } | { ok: false; error: string };

export interface PluginPackageOptions {
	/** Smaller limits, for tests. */
	limits?: Partial<PluginPackageLimits>;
}

export interface PluginUnpackOptions extends PluginPackageOptions {
	/** Replace this version when it is already there. */
	overwrite?: boolean;
}

class Refusal extends Error {}

function refuse(sentence: string): never {
	throw new Refusal(sentence);
}

async function answer<T extends object>(work: () => Promise<T>): Promise<({ ok: true } & T) | { ok: false; error: string }> {
	try {
		return { ok: true, ...(await work()) };
	} catch (error) {
		if (error instanceof Refusal) return { ok: false, error: error.message };
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (typeof code === "string") return { ok: false, error: pluginStatusFill("filesUnreadable", { code }) };
		throw error;
	}
}

const DAMAGED = pluginStatusFill("fileDamaged");

const megabytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
const tooBig = (limits: PluginPackageLimits) => pluginStatusFill("unpackedTooLarge", { size: megabytes(limits.maxUnpackedBytes) });
const tooMany = (limits: PluginPackageLimits) => pluginStatusFill("tooManyFiles", { count: limits.maxFiles.toLocaleString("en-US") });

/** A name as a sentence can carry it: short, one line. */
function shown(name: string): string {
	const clean = name.replace(/[^\x20-\x7e]/g, "?");
	return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

/** What a computer leaves behind in a folder. Never part of a plugin, never a reason to refuse one. */
const LITTER = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

/** The Mac's zip adds a `__MACOSX` folder of its own notes beside the real one. */
function isLitter(name: string): boolean {
	return name.startsWith("__MACOSX/") || LITTER.has(name.slice(name.lastIndexOf("/") + 1));
}

function checkFilePath(file: string): void {
	if (!isSafePluginPath(file)) {
		refuse(
			`The plugin has a file whose name the app will not unpack: "${shown(file)}". Use letters, digits, ".", "-" and "_", with no hidden files and at most eight folders deep.`,
		);
	}
	if (!PLUGIN_FILE_EXTENSIONS.includes(pluginPathExtension(file))) {
		refuse(`The plugin has a file of a type that is not allowed: "${shown(file)}". A plugin may hold web files only (pages, scripts, styles, images, fonts, sound and video).`);
	}
}

/**
 * Two names that differ only by case are one file on Windows and on a Mac,
 * and two on Linux. That holds for folders as well, so every step of every
 * path is compared. A name cannot be a file and a folder at once either.
 */
function checkCollisions(files: readonly string[]): void {
	const spelling = new Map<string, string>();
	const folders = new Set<string>();
	const note = (name: string) => {
		const key = name.toLowerCase();
		const earlier = spelling.get(key);
		if (earlier !== undefined && earlier !== name) {
			refuse(`The plugin has two names that differ only by upper and lower case: "${shown(earlier)}" and "${shown(name)}".`);
		}
		spelling.set(key, name);
	};
	for (const file of files) {
		for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
			note(file.slice(0, slash));
			folders.add(file.slice(0, slash));
		}
		note(file);
	}
	const clash = files.find((file) => folders.has(file));
	if (clash) refuse(`The plugin uses "${shown(clash)}" as a file and as a folder.`);
}

function checkManifestFiles(manifest: PluginManifest, files: readonly string[]): void {
	if (manifest.main !== undefined && !files.includes(manifest.main)) refuse(`The plugin's page "${manifest.main}" is not in the plugin.`);
	if (manifest.icon !== undefined && !files.includes(manifest.icon)) refuse(`The plugin's icon "${manifest.icon}" is not in the plugin.`);
}

function readManifest(bytes: Uint8Array): PluginManifest {
	let source: string;
	try {
		source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return refuse("plugin.json is not text.");
	}
	const parsed = parsePluginManifestText(source);
	return parsed.ok ? parsed.manifest : refuse(parsed.error);
}

/**
 * The hash an approval is tied to. Each file goes in as its path and the
 * SHA-256 of its bytes, in path order. Paths use forward slashes and nothing
 * about dates or permissions is included, so the same files give the same
 * hash on every system. The manifest-only hash starts differently, so the two
 * can never be mistaken for each other.
 */
class FolderHash {
	private readonly outer = createHash("sha256");
	private inner = createHash("sha256");

	constructor(manifestOnly = false) {
		this.outer.update(manifestOnly ? "aeplugin-manifest-v1\n" : "aeplugin-files-v1\n");
	}

	/** Bytes of the file that `endFile` will name. */
	write(bytes: Uint8Array): void {
		this.inner.update(bytes);
	}

	endFile(file: string): void {
		this.outer.update(`${file}\0${this.inner.digest("hex")}\n`);
		this.inner = createHash("sha256");
	}

	digest(): string {
		return this.outer.digest("hex");
	}
}

interface ZipEntry {
	name: string;
	folder: boolean;
	/** What the header says the entry unpacks to. A claim, used only to refuse early. */
	claimedSize: number;
}

/**
 * The entries of a zip as its own list (the central directory) gives them,
 * with names exactly as written. Refuses what the app has no use for and what
 * could make two readers disagree: several volumes, the 64-bit format, bytes
 * before or between the parts, passwords, a name listed twice, links and
 * device files.
 */
function readZipEntries(bytes: Uint8Array): ZipEntry[] {
	const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	if (end < 0 || end + 22 > data.length) refuse(DAMAGED);
	const count = data.readUInt16LE(end + 10);
	const size = data.readUInt32LE(end + 12);
	const start = data.readUInt32LE(end + 16);
	if (data.readUInt16LE(end + 4) !== 0 || data.readUInt16LE(end + 6) !== 0 || data.readUInt16LE(end + 8) !== count) refuse(DAMAGED);
	if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) refuse(pluginStatusFill("fileZipFormat"));
	if (start + size !== end) refuse(DAMAGED);

	const entries: ZipEntry[] = [];
	const names = new Set<string>();
	let at = start;
	for (let i = 0; i < count; i++) {
		if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50) refuse(DAMAGED);
		const flags = data.readUInt16LE(at + 8);
		const method = data.readUInt16LE(at + 10);
		const nameLength = data.readUInt16LE(at + 28);
		const next = at + 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
		if (next > end) refuse(DAMAGED);
		let name: string;
		try {
			name = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(at + 46, at + 46 + nameLength));
		} catch {
			return refuse("The plugin has a file name that is not plain text.");
		}
		if (flags & 1) refuse(pluginStatusFill("fileLocked"));
		if (method !== 0 && method !== 8) refuse(pluginStatusFill("fileZipFormat"));
		// The top half of this field is the Unix file type and permissions.
		// It is read whichever system the zip says it was made on.
		const attributes = data.readUInt32LE(at + 38);
		const type = (attributes >>> 16) & 0o170000;
		if (type === 0o120000) refuse(`The plugin has a link in it ("${shown(name)}"). A plugin may hold real files only.`);
		if (type !== 0 && type !== 0o100000 && type !== 0o040000) refuse(`The plugin has something that is not a file in it ("${shown(name)}").`);
		// Marked as a folder (the Unix way or the DOS way) under a file's name.
		if ((type === 0o040000 || attributes & 0x10) && !name.endsWith("/")) refuse(DAMAGED);
		if (names.has(name)) refuse(`The plugin lists "${shown(name)}" twice.`);
		names.add(name);
		entries.push({ name, folder: name.endsWith("/"), claimedSize: data.readUInt32LE(at + 24) });
		at = next;
	}
	if (at !== end) refuse(DAMAGED);
	return entries;
}

/** A name as written in the zip: nothing that could point outside the folder it is unpacked into. */
function checkWrittenName(name: string): void {
	const bad = (why: string) => refuse(`The plugin has a file that ${why} ("${shown(name)}").`);
	if (name.includes("\0")) bad("has a hidden break in its name");
	if (name.includes("\\")) bad('has a "\\" in its name');
	if (name.startsWith("/")) bad("is addressed from the top of the disk");
	if (/^[A-Za-z]:/.test(name)) bad("is addressed by a drive letter");
	const steps = (name.endsWith("/") ? name.slice(0, -1) : name).split("/");
	if (steps.includes("..")) bad('climbs out of the plugin with ".."');
	if (steps.includes("") || steps.includes(".")) bad("has an empty step in its path");
}

/** JSZip's own chunked reader (`ZipObject.internalStream`, not in its typings): needs no Node streams, so it also runs on Workers. */
interface ZipChunks {
	on(event: "data", fn: (chunk: Uint8Array) => void): ZipChunks;
	on(event: "end", fn: () => void): ZipChunks;
	on(event: "error", fn: (error: unknown) => void): ZipChunks;
	resume(): ZipChunks;
	pause(): ZipChunks;
}

/**
 * One entry's bytes, read until they are all there or one more than `room`
 * has come out. Read in chunks rather than whole, so a zip whose header
 * claims a small size cannot make the reader hold a huge file.
 */
function inflate(entry: JSZip.JSZipObject, room: number): Promise<Buffer | "too-large" | "damaged"> {
	return new Promise((resolve) => {
		const chunks: Uint8Array[] = [];
		let size = 0;
		let settled = false;
		let stream: ZipChunks;
		try {
			stream = (entry as unknown as { internalStream(type: "uint8array"): ZipChunks }).internalStream("uint8array");
		} catch {
			resolve("damaged");
			return;
		}
		const settle = (result: Buffer | "too-large" | "damaged") => {
			if (settled) return;
			settled = true;
			chunks.length = 0;
			resolve(result);
		};
		stream
			.on("data", (chunk) => {
				if (settled) return;
				size += chunk.length;
				if (size > room) {
					stream.pause();
					settle("too-large");
					return;
				}
				chunks.push(chunk);
			})
			.on("end", () => settle(Buffer.concat(chunks)))
			// A broken stream, or a size that is not the one the header gave.
			.on("error", () => settle("damaged"))
			.resume();
	});
}

interface PackageSink {
	/** Once the manifest has passed and before any file. */
	start?(manifest: PluginManifest): Promise<void>;
	file?(file: string, bytes: Buffer): Promise<void>;
}

async function readPackage(input: Uint8Array | string, options: PluginPackageOptions, sink: PackageSink): Promise<PluginContents> {
	const limits = { ...PLUGIN_PACKAGE_LIMITS, ...options.limits };
	const packedTooBig = pluginStatusFill("fileTooLarge", { size: megabytes(limits.maxPackedBytes) });
	let bytes: Uint8Array;
	if (typeof input === "string") {
		const stat = await fs.stat(input);
		if (!stat.isFile()) refuse(DAMAGED);
		if (stat.size > limits.maxPackedBytes) refuse(packedTooBig);
		bytes = await fs.readFile(input);
	} else bytes = input;
	if (bytes.byteLength > limits.maxPackedBytes) refuse(packedTooBig);

	const entries = readZipEntries(bytes);
	for (const entry of entries) checkWrittenName(entry.name);
	const kept = entries.filter((entry) => !entry.folder && !isLitter(entry.name));

	// The zip holds the folder's contents, or the folder itself.
	let prefix = "";
	if (!kept.some((entry) => entry.name === PLUGIN_MANIFEST_FILE)) {
		const top = kept[0]?.name.split("/")[0];
		prefix = `${top}/`;
		if (top === undefined || !kept.every((entry) => entry.name.startsWith(prefix)) || !kept.some((entry) => entry.name === prefix + PLUGIN_MANIFEST_FILE)) {
			refuse(pluginStatusFill("fileNotPlugin"));
		}
	}
	const files = kept.map((entry) => entry.name.slice(prefix.length)).sort();
	if (files.length > limits.maxFiles) refuse(tooMany(limits));
	for (const file of files) checkFilePath(file);
	checkCollisions(files);
	if (kept.reduce((sum, entry) => sum + entry.claimedSize, 0) > limits.maxUnpackedBytes) refuse(tooBig(limits));

	// The library reads the same bytes its own way. It must see the same
	// files under the same names, or one of the two readers has been fooled.
	let zip: JSZip;
	try {
		zip = await JSZip.loadAsync(bytes);
	} catch {
		return refuse(DAMAGED);
	}
	const found = Object.values(zip.files).filter((file) => !file.dir);
	if (found.length !== entries.filter((entry) => !entry.folder).length) refuse(DAMAGED);
	const entryFor = (file: string): JSZip.JSZipObject => {
		const name = prefix + file;
		const entry = Object.hasOwn(zip.files, name) ? zip.files[name] : undefined;
		if (!entry || entry.dir || entry.name !== name || entry.unsafeOriginalName !== name) refuse(DAMAGED);
		return entry;
	};
	const wanted = files.map((file) => ({ file, entry: entryFor(file) }));

	let unpackedBytes = 0;
	const read = async (entry: JSZip.JSZipObject, room: number, tooLarge: string): Promise<Buffer> => {
		const result = await inflate(entry, room);
		if (result === "too-large") refuse(tooLarge);
		if (result === "damaged") refuse(DAMAGED);
		unpackedBytes += result.length;
		return result;
	};

	const manifestBytes = await read(entryFor(PLUGIN_MANIFEST_FILE), PLUGIN_MANIFEST_MAX_BYTES, "plugin.json is too large to be a plugin's description.");
	if (unpackedBytes > limits.maxUnpackedBytes) refuse(tooBig(limits));
	const manifest = readManifest(manifestBytes);
	checkManifestFiles(manifest, files);
	await sink.start?.(manifest);

	const hash = new FolderHash();
	const sizes: PluginFile[] = [];
	for (const { file, entry } of wanted) {
		const content = file === PLUGIN_MANIFEST_FILE ? manifestBytes : await read(entry, limits.maxUnpackedBytes - unpackedBytes, tooBig(limits));
		hash.write(content);
		hash.endFile(file);
		sizes.push({ path: file, size: content.length });
		await sink.file?.(file, content);
	}
	return { manifest, files: sizes, unpackedBytes, hash: hash.digest() };
}

/**
 * Reads an `.aeplugin` and writes nothing. The answer is the manifest, the
 * files with their real sizes and the hash the unpacked folder will have, or
 * one sentence saying why the app will not take it.
 */
export function inspectPluginPackage(input: Uint8Array | string, options: PluginPackageOptions = {}): Promise<PluginPackageResult> {
	return answer(() => readPackage(input, options, {}));
}

const exists = (target: string) =>
	fs.lstat(target).then(
		() => true,
		() => false,
	);

/**
 * Unpacks an `.aeplugin` into `<destDir>/<id>/<version>/`. The files are
 * written to a folder beside that one and renamed into place when every one
 * of them has passed, so a package refused part-way leaves nothing behind. A
 * version that is already there is left alone unless `overwrite` is set.
 */
export function unpackPluginPackage(input: Uint8Array | string, destDir: string, options: PluginUnpackOptions = {}): Promise<PluginUnpackResult> {
	return answer(async () => {
		let home = "";
		let dir = "";
		let temp = "";
		let madeHome = false;
		try {
			const contents = await readPackage(input, options, {
				start: async (manifest) => {
					home = path.join(path.resolve(destDir), manifest.id);
					dir = path.join(home, manifest.version);
					if (!options.overwrite && (await exists(dir))) refuse(pluginStatusFill("versionInstalled", { version: manifest.version }));
					madeHome = !(await exists(home));
					// The name starts with a dot, which no version does.
					temp = path.join(home, `.${manifest.version}.${randomBytes(6).toString("hex")}.partial`);
					await fs.mkdir(temp, { recursive: true });
				},
				file: async (file, bytes) => {
					const target = path.join(temp, ...file.split("/"));
					if (!target.startsWith(temp + path.sep)) refuse(DAMAGED);
					await fs.mkdir(path.dirname(target), { recursive: true });
					await fs.writeFile(target, bytes, { flag: "wx", mode: 0o644 });
				},
			});
			if (await exists(dir)) {
				if (!options.overwrite) refuse(pluginStatusFill("versionInstalled", { version: contents.manifest.version }));
				const old = `${temp}.old`;
				await fs.rename(dir, old);
				try {
					await fs.rename(temp, dir);
				} catch (error) {
					await fs.rename(old, dir);
					throw error;
				}
				await fs.rm(old, { recursive: true, force: true }).catch(() => {});
			} else await fs.rename(temp, dir);
			return { ...contents, dir };
		} catch (error) {
			if (temp) await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
			// Only when it is empty: another version may live there.
			if (madeHome) await fs.rmdir(home).catch(() => {});
			throw error;
		}
	});
}

interface FolderFile {
	path: string;
	size: number;
	absolute: string;
}

/**
 * Every file under a folder, sorted, with nothing followed out of it: a link
 * is refused wherever it points, and so is anything that is neither a file
 * nor a folder. `developer` leaves out what a working folder has and a plugin
 * does not (hidden entries such as `.git`, and `node_modules`); those are
 * never listed, so never hashed or served.
 */
async function listFolder(root: string, limits: PluginPackageLimits, developer: boolean): Promise<FolderFile[]> {
	const files: FolderFile[] = [];
	let bytes = 0;
	const walk = async (absolute: string, relative: string, depth: number): Promise<void> => {
		const entries = await fs.readdir(absolute, { withFileTypes: true });
		for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const name = relative ? `${relative}/${entry.name}` : entry.name;
			if (LITTER.has(entry.name)) continue;
			if (developer && (entry.name.startsWith(".") || entry.name === "node_modules")) continue;
			const here = path.join(absolute, entry.name);
			if (entry.isSymbolicLink()) refuse(`The plugin has a link in it ("${shown(name)}"). A plugin may hold real files only.`);
			if (entry.isDirectory()) {
				if (depth >= 8) refuse(`The plugin's folders go too deep ("${shown(name)}").`);
				await walk(here, name, depth + 1);
			} else if (entry.isFile()) {
				const stat = await fs.lstat(here);
				if (!stat.isFile()) refuse(`The plugin has something that is not a file in it ("${shown(name)}").`);
				bytes += stat.size;
				files.push({ path: name, size: stat.size, absolute: here });
				if (files.length > limits.maxFiles) refuse(tooMany(limits));
				if (bytes > limits.maxUnpackedBytes) refuse(`The plugin is larger than ${megabytes(limits.maxUnpackedBytes)}.`);
			} else refuse(`The plugin has something that is not a file in it ("${shown(name)}").`);
		}
	};
	await walk(root, "", 1);
	return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The folder itself may be reached through a link (a developer's choice); nothing inside it may be one. */
async function folderRoot(dir: string): Promise<string> {
	const root = await fs.realpath(dir).catch(() => refuse("The plugin's folder is not there."));
	if (!(await fs.stat(root)).isDirectory()) refuse("The plugin's folder is not a folder.");
	return root;
}

/** Feeds one file to the hash without following a link put in its place after it was listed. */
async function hashFile(hash: FolderHash, file: FolderFile, room: number): Promise<number> {
	const handle = await fs.open(file.absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ELOOP" || error.code === "EMLINK") refuse(`The plugin has a link in it ("${shown(file.path)}"). A plugin may hold real files only.`);
		throw error;
	});
	try {
		if (!(await handle.stat()).isFile()) refuse(`The plugin has something that is not a file in it ("${shown(file.path)}").`);
		let size = 0;
		for await (const chunk of handle.createReadStream({ autoClose: false })) {
			size += (chunk as Buffer).length;
			if (size > room) refuse("The plugin's files grew while they were being read.");
			hash.write(chunk as Buffer);
		}
		hash.endFile(file.path);
		return size;
	} finally {
		await handle.close();
	}
}

async function manifestFile(root: string): Promise<FolderFile> {
	const absolute = path.join(root, PLUGIN_MANIFEST_FILE);
	const stat = await fs.lstat(absolute).catch(() => refuse("This folder is not a plugin: it has no plugin.json."));
	if (stat.isSymbolicLink()) refuse("The plugin's plugin.json is a link. A plugin may hold real files only.");
	if (!stat.isFile()) refuse("This folder is not a plugin: it has no plugin.json.");
	if (stat.size > PLUGIN_MANIFEST_MAX_BYTES) refuse("plugin.json is too large to be a plugin's description.");
	return { path: PLUGIN_MANIFEST_FILE, size: stat.size, absolute };
}

/**
 * The SHA-256 of a plugin's folder: every file's path and bytes, in path
 * order (see `FolderHash`). Any file added, removed, renamed or changed by a
 * byte gives another hash. `manifestOnly` covers `plugin.json` alone, for a
 * developer folder: editing code keeps the approval, changing what the plugin
 * asks for does not. Nothing is followed out of the folder: a link inside it
 * is an error, not a file.
 */
export function hashPluginFolder(dir: string, options: PluginPackageOptions & { manifestOnly?: boolean } = {}): Promise<PluginHashResult> {
	return answer(async () => {
		const limits = { ...PLUGIN_PACKAGE_LIMITS, ...options.limits };
		const root = await folderRoot(dir);
		const hash = new FolderHash(options.manifestOnly);
		if (options.manifestOnly) {
			await hashFile(hash, await manifestFile(root), PLUGIN_MANIFEST_MAX_BYTES);
			return { hash: hash.digest() };
		}
		let room = limits.maxUnpackedBytes;
		for (const file of await listFolder(root, limits, false)) room -= await hashFile(hash, file, room);
		return { hash: hash.digest() };
	});
}

/**
 * A developer's folder, used where it is: the same checks as a package
 * (names, file types, case, limits, no links), its manifest, the files the
 * app may serve from it, and the manifest-only hash.
 */
export function readPluginFolder(dir: string, options: PluginPackageOptions = {}): Promise<PluginPackageResult> {
	return answer(async () => {
		const limits = { ...PLUGIN_PACKAGE_LIMITS, ...options.limits };
		const root = await folderRoot(dir);
		const manifestAt = await manifestFile(root);
		const listed = await listFolder(root, limits, true);
		const files = listed.map((file) => file.path);
		for (const file of files) checkFilePath(file);
		checkCollisions(files);
		// Read once, so the manifest that is checked is the one that is hashed.
		const manifestBytes = await fs.readFile(manifestAt.absolute);
		if (manifestBytes.length > PLUGIN_MANIFEST_MAX_BYTES) refuse("plugin.json is too large to be a plugin's description.");
		const manifest = readManifest(manifestBytes);
		checkManifestFiles(manifest, files);
		const hash = new FolderHash(true);
		hash.write(manifestBytes);
		hash.endFile(PLUGIN_MANIFEST_FILE);
		return {
			manifest,
			files: listed.map((file) => ({ path: file.path, size: file.size })),
			unpackedBytes: listed.reduce((sum, file) => sum + file.size, 0),
			hash: hash.digest(),
		};
	});
}
