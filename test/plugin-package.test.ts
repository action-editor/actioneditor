/**
 * A plugin as files (lib/desktop/node/plugin-package.ts): reading an
 * `.aeplugin`, every refusal, unpacking, and the hash an approval is tied to.
 * The archives are built in memory and then, where a zip tool would never
 * write such a thing, altered byte by byte.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import {
	hashPluginFolder,
	inspectPluginPackage,
	PLUGIN_FILE_EXTENSIONS,
	PLUGIN_PACKAGE_LIMITS,
	type PluginPackageOptions,
	readPluginFolder,
	unpackPluginPackage,
} from "../lib/desktop/node/plugin-package";

const manifest = (over: Record<string, unknown> = {}) =>
	JSON.stringify({
		id: "com.example.webhook-export",
		name: "Send to my webhook",
		version: "1.0.0",
		apiVersion: 1,
		author: "Example Co",
		main: "index.html",
		permissions: ["export.receive", "network:hooks.example.com"],
		contributes: { exportDestinations: [{ id: "webhook", label: "Send to my webhook" }] },
		...over,
	});

const plugin = (): Record<string, string | Uint8Array> => ({
	"plugin.json": manifest(),
	"index.html": '<script src="/sdk/v1.js"></script><script src="main.js"></script>',
	"main.js": "actionEditor.exports.onSend('webhook', async () => ({ ok: true }));",
	"img/icon.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
});

interface EntryOptions {
	unixPermissions?: number;
	store?: boolean;
}

async function pack(files: Record<string, string | Uint8Array>, options: Record<string, EntryOptions> = {}): Promise<Uint8Array> {
	const zip = new JSZip();
	for (const [name, content] of Object.entries(files)) {
		const entry = options[name] ?? {};
		zip.file(name, content, { createFolders: false, unixPermissions: entry.unixPermissions, compression: entry.store ? "STORE" : "DEFLATE" });
	}
	return zip.generateAsync({ type: "uint8array", platform: "UNIX" });
}

/** Where an entry's two headers sit: the one before its bytes, and its row in the zip's list. */
function headers(zip: Uint8Array, name: string): { view: DataView; local: number; central: number } {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const wanted = Buffer.from(name, "utf8");
	for (let at = 0; at + 46 <= zip.length; at++) {
		if (view.getUint32(at, true) !== 0x02014b50) continue;
		const length = view.getUint16(at + 28, true);
		if (length === wanted.length && Buffer.from(zip.subarray(at + 46, at + 46 + length)).equals(wanted)) {
			return { view, local: view.getUint32(at + 42, true), central: at };
		}
	}
	throw new Error(`no entry ${name}`);
}

/** Gives an entry another name of the same length, in both of its headers. */
function renamed(zip: Uint8Array, from: string, to: string): Uint8Array {
	const out = zip.slice();
	const bytes = Buffer.from(to, "utf8");
	assert.equal(bytes.length, Buffer.from(from, "utf8").length, "same length");
	const { local, central } = headers(out, from);
	out.set(bytes, local + 30);
	out.set(bytes, central + 46);
	return out;
}

function altered(zip: Uint8Array, name: string, change: (view: DataView, local: number, central: number) => void): Uint8Array {
	const out = zip.slice();
	const { view, local, central } = headers(out, name);
	change(view, local, central);
	return out;
}

async function refused(zip: Uint8Array | string, pattern: RegExp, options?: PluginPackageOptions): Promise<string> {
	const result = await inspectPluginPackage(zip, options);
	if (result.ok) assert.fail(`accepted, expected ${pattern}`);
	assert.match(result.error, pattern);
	assert.ok(result.error.length < 320 && !result.error.includes("\n"), result.error);
	return result.error;
}

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	// The real path: a Mac's temporary folder is itself reached through a link.
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ae-plugin-")));
	try {
		return await fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function tree(dir: string, base = ""): string[] {
	return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((entry) => {
		const name = base ? `${base}/${entry.name}` : entry.name;
		return entry.isDirectory() ? [`${name}/`, ...tree(dir, name)] : [name];
	});
}

function writeFolder(dir: string, files: Record<string, string | Uint8Array>): void {
	for (const [name, content] of Object.entries(files)) {
		const target = path.join(dir, ...name.split("/"));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
	}
}

async function hashOf(dir: string, manifestOnly = false): Promise<string> {
	const result = await hashPluginFolder(dir, { manifestOnly });
	if (!result.ok) assert.fail(result.error);
	assert.match(result.hash, /^[0-9a-f]{64}$/);
	return result.hash;
}

test("the limits and the file types in the plan", () => {
	assert.deepEqual(PLUGIN_PACKAGE_LIMITS, { maxPackedBytes: 50 * 1024 * 1024, maxUnpackedBytes: 200 * 1024 * 1024, maxFiles: 2000 });
	for (const ext of ["exe", "dll", "sh", "bat", "cmd", "command", "app", "dmg", "msi", "ps1", "jar", "py", "php", "zip", "node", "scr", "lnk", "htm", ""]) {
		assert.equal(PLUGIN_FILE_EXTENSIONS.includes(ext), false, ext);
	}
});

test("a package is read without writing anything, as the folder's contents or as the folder", async () => {
	const flat = await inspectPluginPackage(await pack(plugin()));
	if (!flat.ok) assert.fail(flat.error);
	assert.equal(flat.manifest.id, "com.example.webhook-export");
	assert.deepEqual(flat.files.map((f) => f.path), ["img/icon.png", "index.html", "main.js", "plugin.json"]);
	assert.equal(flat.files[0].size, 8);
	assert.equal(flat.unpackedBytes, flat.files.reduce((sum, f) => sum + f.size, 0));
	assert.match(flat.hash, /^[0-9a-f]{64}$/);

	// The folder zipped whole, with a name that is not the id, and folder entries of its own.
	const zip = new JSZip();
	for (const [name, content] of Object.entries(plugin()).reverse()) zip.file(`Webhook export 2/${name}`, content, { compression: "STORE" });
	const nested = await inspectPluginPackage(await zip.generateAsync({ type: "uint8array" }));
	if (!nested.ok) assert.fail(nested.error);
	assert.deepEqual(nested.files, flat.files);
	assert.equal(nested.hash, flat.hash);

	// What a Mac's zip adds is left out, not refused.
	const mac = await inspectPluginPackage(
		await pack({
			...Object.fromEntries(Object.entries(plugin()).map(([name, content]) => [`webhook/${name}`, content])),
			"webhook/.DS_Store": "x",
			"webhook/img/.DS_Store": "x",
			"__MACOSX/webhook/._index.html": "x",
			"__MACOSX/._webhook": "x",
		}),
	);
	if (!mac.ok) assert.fail(mac.error);
	assert.deepEqual(mac.files, flat.files);
	assert.equal(mac.hash, flat.hash);

	await withTemp(async (dir) => {
		const file = path.join(dir, "webhook.aeplugin");
		fs.writeFileSync(file, await pack(plugin()));
		const fromFile = await inspectPluginPackage(file);
		if (!fromFile.ok) assert.fail(fromFile.error);
		assert.equal(fromFile.hash, flat.hash);
		assert.deepEqual(fs.readdirSync(dir), ["webhook.aeplugin"]);
		await refused(path.join(dir, "missing.aeplugin"), /could not be read or written \(ENOENT\)/);
		await refused(dir, /damaged, or is not a plugin/);
	});
});

test("not a zip, or a zip the app does not read", async () => {
	const good = await pack(plugin());
	await refused(new Uint8Array(0), /damaged, or is not a plugin/);
	await refused(new TextEncoder().encode("<html>not a zip</html>"), /damaged, or is not a plugin/);
	await refused(good.subarray(0, good.length - 30), /damaged, or is not a plugin/);
	await refused(good.subarray(0, good.length - 4), /damaged, or is not a plugin/);
	// Bytes in front, as a self-extracting program has.
	await refused(Buffer.concat([Buffer.from("MZ this program cannot be run"), good]), /damaged, or is not a plugin/);
	await refused(await pack({}), /no plugin\.json at its top/);
	await refused(altered(good, "main.js", (view, _local, central) => view.setUint16(central + 8, view.getUint16(central + 8, true) | 1, true)), /locked with a password/);
	await refused(altered(good, "main.js", (view, _local, central) => view.setUint16(central + 10, 99, true)), /zip format the app does not read/);
	// The 64-bit format marks its real numbers as "elsewhere".
	const end = good.length - 22;
	const zip64 = good.slice();
	new DataView(zip64.buffer).setUint32(end + 16, 0xffffffff, true);
	await refused(zip64, /zip format the app does not read/);
	const wrongCount = good.slice();
	new DataView(wrongCount.buffer).setUint16(end + 10, 3, true);
	await refused(wrongCount, /damaged, or is not a plugin/);
	// A name listed twice: a zip library keeps one of them and says nothing.
	await refused(renamed(await pack({ ...plugin(), "a.js": "1", "b.js": "2" }), "b.js", "a.js"), /lists "a\.js" twice/);
});

test("no plugin.json, or one the app will not have", async () => {
	const { "plugin.json": _gone, ...rest } = plugin();
	await refused(await pack(rest), /no plugin\.json at its top/);
	await refused(await pack({ "a/b/plugin.json": manifest(), "a/b/index.html": "x" }), /no plugin\.json at its top/);
	await refused(await pack({ "a/plugin.json": manifest(), "a/index.html": "x", "b/main.js": "x" }), /no plugin\.json at its top/);
	await refused(await pack({ "a/plugin.json": manifest(), "a/index.html": "x", "readme.md": "x" }), /no plugin\.json at its top/);
	await refused(await pack({ ...plugin(), "plugin.json": "{ nope" }), /plugin\.json is not valid JSON/);
	await refused(await pack({ ...plugin(), "plugin.json": new Uint8Array([0xff, 0xfe, 0x00]) }), /plugin\.json is not text/);
	await refused(await pack({ ...plugin(), "plugin.json": manifest({ description: "x".repeat(70_000) }) }), /plugin\.json is too large/);
	await refused(await pack({ ...plugin(), "plugin.json": manifest({ apiVersion: 2 }) }), /^This plugin needs a newer Action Editor\.$/);
	await refused(await pack({ ...plugin(), "plugin.json": manifest({ permissions: ["network:*.example.com"] }) }), /does not name one site/);
	await refused(await pack({ ...plugin(), "plugin.json": manifest({ main: "app.html" }) }), /page "app\.html" is not in the plugin/);
	await refused(await pack({ ...plugin(), "plugin.json": manifest({ icon: "icon.png" }) }), /icon "icon\.png" is not in the plugin/);
	const withIcon = await inspectPluginPackage(await pack({ ...plugin(), "plugin.json": manifest({ icon: "img/icon.png" }) }));
	assert.equal(withIcon.ok, true);
	// A tool server is a manifest and nothing else.
	const server = await inspectPluginPackage(
		await pack({ "plugin.json": manifest({ main: undefined, permissions: ["network:mcp.example.com"], contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp" }] } }) }),
	);
	assert.equal(server.ok && server.manifest.main, undefined);
});

test("limits: the packed file, the number of files, and the unpacked size as the header gives it", async () => {
	const good = await pack(plugin());
	await refused(good, /plugin file is larger than 0 MB/, { limits: { maxPackedBytes: good.length - 1 } });
	assert.equal((await inspectPluginPackage(good, { limits: { maxPackedBytes: good.length } })).ok, true);
	await withTemp(async (dir) => {
		const file = path.join(dir, "big.aeplugin");
		fs.writeFileSync(file, good);
		await refused(file, /plugin file is larger than/, { limits: { maxPackedBytes: 100 } });
	});

	await refused(good, /more than 3 files/, { limits: { maxFiles: 3 } });
	assert.equal((await inspectPluginPackage(good, { limits: { maxFiles: 4 } })).ok, true);
	const many: Record<string, string> = { "plugin.json": manifest(), "index.html": "x" };
	for (let i = 0; i < 2000; i++) many[`f/${i}.txt`] = "";
	await refused(await pack(many), /more than 2,000 files/);

	const total = Object.values(plugin()).reduce((sum, content) => sum + Buffer.from(content).length, 0);
	await refused(good, /larger than 0 MB once unpacked/, { limits: { maxUnpackedBytes: total - 1 } });
	assert.equal((await inspectPluginPackage(good, { limits: { maxUnpackedBytes: total } })).ok, true);
});

test("a header that lies about the size does not get past the limit", async () => {
	const limits = { maxUnpackedBytes: 100_000 };
	const bomb = await pack({ ...plugin(), "data.json": new Uint8Array(5_000_000) });
	assert.ok(bomb.length < 20_000, "five megabytes of nothing pack small");
	// Honest, it is refused from the header alone.
	await refused(bomb, /larger than 0 MB once unpacked/, { limits });
	// Claiming ten bytes in both headers, it is refused from what comes out.
	const lying = altered(bomb, "data.json", (view, local, central) => {
		view.setUint32(central + 24, 10, true);
		view.setUint32(local + 22, 10, true);
	});
	await refused(lying, /larger than 0 MB once unpacked/, { limits });
	// With room to spare it is still not the file it says it is.
	await refused(lying, /damaged, or is not a plugin/);
	await refused(
		altered(bomb, "data.json", (view, local, central) => {
			view.setUint32(central + 24, 6_000_000, true);
			view.setUint32(local + 22, 6_000_000, true);
		}),
		/damaged, or is not a plugin/,
	);
	// Stored, not compressed: the same.
	const stored = await pack({ ...plugin(), "data.json": new Uint8Array(150_000) }, { "data.json": { store: true } });
	const storedLying = altered(stored, "data.json", (view, local, central) => {
		view.setUint32(central + 24, 10, true);
		view.setUint32(local + 22, 10, true);
	});
	await refused(storedLying, /larger than 0 MB once unpacked/, { limits });
	// plugin.json itself.
	const fat = altered(await pack({ ...plugin(), "plugin.json": `${manifest()}${" ".repeat(200_000)}` }), "plugin.json", (view, local, central) => {
		view.setUint32(central + 24, 10, true);
		view.setUint32(local + 22, 10, true);
	});
	await refused(fat, /plugin\.json is too large/);

	await withTemp(async (dir) => {
		const result = await unpackPluginPackage(lying, dir, { limits });
		assert.equal(result.ok, false);
		assert.deepEqual(tree(dir), []);
	});
});

test("names that would land outside the plugin's folder", async () => {
	const base = { ...plugin(), "XX/evil.js": "x" };
	const cases: Array<[string, RegExp]> = [
		["../evil.js", /climbs out of the plugin with "\.\."/],
		["x/../e.js", /climbs out of the plugin with "\.\."/],
		["/tmp/x.js", /addressed from the top of the disk/],
		["C:/ev.js", /addressed by a drive letter/],
		["C:evil.js", /addressed by a drive letter/],
		["x\\evil.js", /has a "\\" in its name/],
		["..\\evi.js", /has a "\\" in its name/],
		["x/e\u0000l.js", /hidden break in its name/],
		["x//evl.js", /empty step in its path/],
		["./x/ev.js", /empty step in its path/],
	];
	for (const [name, pattern] of cases) {
		const zip = renamed(await pack(base), "XX/evil.js", name.padEnd(10, "s").slice(0, 10));
		await refused(zip, pattern);
		await withTemp(async (dir) => {
			const dest = path.join(dir, "plugins");
			assert.equal((await unpackPluginPackage(zip, dest)).ok, false, name);
			assert.deepEqual(tree(dir), [], name);
		});
	}
	// The same, when the folder was zipped whole and its name is the way out.
	const whole = await pack(Object.fromEntries(Object.entries(plugin()).map(([name, content]) => [`XX/${name}`, content])));
	let escaped = whole;
	for (const name of Object.keys(plugin())) escaped = renamed(escaped, `XX/${name}`, `../${name}`);
	await refused(escaped, /climbs out of the plugin/);
	// A folder entry is checked too, though nothing is unpacked from it.
	const zip = new JSZip();
	for (const [name, content] of Object.entries(plugin())) zip.file(name, content);
	zip.folder("XX");
	await refused(renamed(await zip.generateAsync({ type: "uint8array" }), "XX/", "../"), /climbs out of the plugin/);

	// Names the app will not unpack, though they stay inside.
	for (const name of [".env.json", ".git/config.json", "my file.js", "café.js", "ab:c.js", "a*.js", "aux.js", "con/x.js", "trailing./x.js", "x.js.", `${"d/".repeat(8)}x.js`, `${"n".repeat(101)}.js`]) {
		await refused(await pack({ ...plugin(), [name]: "x" }), /whose name the app will not unpack/);
	}
	await refused(renamed(await pack(base), "XX/evil.js", "x/\u00ff\u00fe".padEnd(10, "s").slice(0, 8)), /whose name the app will not unpack/);
	const notText = (await pack(base)).slice();
	notText[headers(notText, "XX/evil.js").central + 46] = 0xff;
	await refused(notText, /file name that is not plain text/);
});

test("links and device files are refused, whatever system the zip says it came from", async () => {
	const link = await pack({ ...plugin(), "passwd.txt": "/etc/passwd" }, { "passwd.txt": { unixPermissions: 0o120777 } });
	await refused(link, /has a link in it \("passwd\.txt"\)/);
	// Marked as made on Windows, where a reader might not look at the Unix half.
	await refused(altered(link, "passwd.txt", (view, _local, central) => view.setUint8(central + 5, 0)), /has a link in it/);
	await refused(await pack({ ...plugin(), "pipe.txt": "" }, { "pipe.txt": { unixPermissions: 0o010644 } }), /something that is not a file/);
	await refused(await pack({ ...plugin(), "dev.txt": "" }, { "dev.txt": { unixPermissions: 0o060644 } }), /something that is not a file/);
	// A file the zip calls a folder is not one of the two things it could be.
	const good = await pack(plugin());
	await refused(altered(good, "main.js", (view, _local, central) => view.setUint32(central + 38, (0o040755 << 16) >>> 0, true)), /damaged, or is not a plugin/);
	await refused(altered(good, "main.js", (view, _local, central) => view.setUint32(central + 38, 0x10, true)), /damaged, or is not a plugin/);
	assert.equal((await inspectPluginPackage(await pack(plugin(), { "main.js": { unixPermissions: 0o100755 } }))).ok, true);
	await withTemp(async (dir) => {
		assert.equal((await unpackPluginPackage(link, dir)).ok, false);
		assert.deepEqual(tree(dir), []);
	});
});

test("names that differ only by case", async () => {
	await refused(await pack({ ...plugin(), "Main.js": "x" }), /differ only by upper and lower case: "Main\.js" and "main\.js"/);
	await refused(await pack({ ...plugin(), "IMG/logo.png": "x" }), /differ only by upper and lower case: "IMG" and "img"/);
	await refused(await pack({ ...plugin(), "lib/a/x.js": "x", "lib/A/y.js": "y" }), /differ only by upper and lower case/);
	await refused(await pack({ ...plugin(), "PLUGIN.JSON": "{}" }), /differ only by upper and lower case/);
	await refused(await pack({ ...plugin(), "a.js": "x", "a.js/b.js": "y" }), /"a\.js" as a file and as a folder/);
	assert.equal((await inspectPluginPackage(await pack({ ...plugin(), "img/Logo.PNG": "x", "lib/a.js": "x", "lib/b.js": "y" }))).ok, true);
});

test("only web file types: no programs", async () => {
	for (const name of ["setup.exe", "run.sh", "run.bat", "helper.dll", "lib/native.node", "Tool.app/Contents/MacOS/tool", "install.command", "a.ps1", "more.zip", "x.php", "page.htm", "LICENSE", "main.js.exe", "trick.EXE", "x.html.lnk"]) {
		await refused(await pack({ ...plugin(), [name]: "MZ" }), /of a type that is not allowed: .*web files only/);
	}
	const every = Object.fromEntries(PLUGIN_FILE_EXTENSIONS.map((ext) => [`all/file.${ext}`, "x"]));
	const result = await inspectPluginPackage(await pack({ ...plugin(), ...every }));
	if (!result.ok) assert.fail(result.error);
	assert.equal(result.files.length, 4 + PLUGIN_FILE_EXTENSIONS.length);
});

test("unpacking lands in <id>/<version>, whole or not at all", async () => {
	await withTemp(async (root) => {
		const dest = path.join(root, "plugins");
		const zip = await pack(plugin());
		const first = await unpackPluginPackage(zip, dest);
		if (!first.ok) assert.fail(first.error);
		assert.equal(first.dir, path.join(dest, "com.example.webhook-export", "1.0.0"));
		assert.deepEqual(tree(dest), [
			"com.example.webhook-export/",
			"com.example.webhook-export/1.0.0/",
			"com.example.webhook-export/1.0.0/img/",
			"com.example.webhook-export/1.0.0/img/icon.png",
			"com.example.webhook-export/1.0.0/index.html",
			"com.example.webhook-export/1.0.0/main.js",
			"com.example.webhook-export/1.0.0/plugin.json",
		]);
		assert.equal(fs.readFileSync(path.join(first.dir, "main.js"), "utf8"), plugin()["main.js"]);
		assert.deepEqual([...fs.readFileSync(path.join(first.dir, "img", "icon.png"))], [...(plugin()["img/icon.png"] as Uint8Array)]);
		if (process.platform !== "win32") assert.equal(fs.statSync(path.join(first.dir, "main.js")).mode & 0o111, 0, "nothing unpacked can be run");

		// The hash the package gave is the hash of the folder on disk.
		const inspected = await inspectPluginPackage(zip);
		assert.equal(inspected.ok && inspected.hash, first.hash);
		assert.equal(await hashOf(first.dir), first.hash);

		// The same version again is refused and the first stays as it was.
		const changed = await pack({ ...plugin(), "main.js": "// changed" });
		const again = await unpackPluginPackage(changed, dest);
		assert.deepEqual(again, { ok: false, error: "Version 1.0.0 of this plugin is already installed." });
		assert.equal(await hashOf(first.dir), first.hash);
		assert.equal(tree(dest).length, 7);

		// Unless told to replace it.
		const replaced = await unpackPluginPackage(changed, dest, { overwrite: true });
		if (!replaced.ok) assert.fail(replaced.error);
		assert.equal(fs.readFileSync(path.join(replaced.dir, "main.js"), "utf8"), "// changed");
		assert.notEqual(replaced.hash, first.hash);
		assert.equal(await hashOf(replaced.dir), replaced.hash);
		assert.equal(tree(dest).length, 7);

		// A refused update leaves the installed version and nothing else.
		const bad = await unpackPluginPackage(await pack({ ...plugin(), "plugin.json": manifest({ version: "2.0.0" }), "setup.exe": "MZ" }), dest);
		assert.equal(bad.ok, false);
		const lying = altered(await pack({ ...plugin(), "plugin.json": manifest({ version: "2.0.0" }), "z.json": new Uint8Array(300_000) }), "z.json", (view, local, central) => {
			view.setUint32(central + 24, 10, true);
			view.setUint32(local + 22, 10, true);
		});
		// It fails on the last file, after the others were written beside the destination.
		const late = await unpackPluginPackage(lying, dest, { limits: { maxUnpackedBytes: 100_000 } });
		assert.equal(late.ok, false);
		assert.deepEqual(fs.readdirSync(path.join(dest, "com.example.webhook-export")), ["1.0.0"]);

		// A higher version sits beside the first.
		const next = await unpackPluginPackage(await pack({ ...plugin(), "plugin.json": manifest({ version: "2.0.0" }) }), dest);
		if (!next.ok) assert.fail(next.error);
		assert.deepEqual(fs.readdirSync(path.join(dest, "com.example.webhook-export")).sort(), ["1.0.0", "2.0.0"]);

		// From a file on disk, and a folder zipped whole.
		const file = path.join(root, "other.aeplugin");
		fs.writeFileSync(file, await pack({ "Other/plugin.json": manifest({ id: "com.example.other" }), "Other/index.html": "x" }));
		const other = await unpackPluginPackage(file, dest);
		if (!other.ok) assert.fail(other.error);
		assert.deepEqual(tree(other.dir), ["index.html", "plugin.json"]);
	});
});

test("a failed first install leaves no folder for the plugin at all", async () => {
	await withTemp(async (root) => {
		const dest = path.join(root, "plugins");
		fs.mkdirSync(dest);
		const lying = altered(await pack({ ...plugin(), "z.json": new Uint8Array(300_000) }), "z.json", (view, local, central) => {
			view.setUint32(central + 24, 10, true);
			view.setUint32(local + 22, 10, true);
		});
		const result = await unpackPluginPackage(lying, dest, { limits: { maxUnpackedBytes: 100_000 } });
		assert.equal(result.ok, false);
		assert.deepEqual(tree(dest), []);
	});
});

test("the hash: the same for the same files, another for any change", async () => {
	await withTemp(async (root) => {
		const a = path.join(root, "a");
		const b = path.join(root, "b");
		writeFolder(a, plugin());
		// Written in another order, at another time, in another place.
		writeFolder(b, Object.fromEntries(Object.entries(plugin()).reverse()));
		fs.utimesSync(path.join(b, "main.js"), new Date(2001, 0, 1), new Date(2001, 0, 1));
		if (process.platform !== "win32") fs.chmodSync(path.join(b, "main.js"), 0o755);
		const hash = await hashOf(a);
		assert.equal(await hashOf(a), hash);
		assert.equal(await hashOf(b), hash);
		// A fixed value: a change to how the hash is made would turn every installed plugin off.
		assert.equal(hash, "5f50e5007d6cbfc92e632aa20dd738cc9f208a4faba2a97cfd76492a24a57791");
		// What a computer leaves behind does not count.
		writeFolder(b, { ".DS_Store": "x", "img/Thumbs.db": "x", "desktop.ini": "x" });
		assert.equal(await hashOf(b), hash);

		const differs = async (change: () => void, why: string) => {
			change();
			assert.notEqual(await hashOf(b), hash, why);
			fs.rmSync(b, { recursive: true });
			writeFolder(b, plugin());
			assert.equal(await hashOf(b), hash, `${why}: restored`);
		};
		await differs(() => {
			const bytes = fs.readFileSync(path.join(b, "img/icon.png"));
			bytes[5] ^= 1;
			fs.writeFileSync(path.join(b, "img/icon.png"), bytes);
		}, "one bit");
		await differs(() => fs.appendFileSync(path.join(b, "main.js"), " "), "one byte more");
		await differs(() => fs.writeFileSync(path.join(b, "extra.js"), ""), "an empty file added");
		await differs(() => fs.writeFileSync(path.join(b, ".hidden.js"), ""), "a hidden file added");
		await differs(() => fs.rmSync(path.join(b, "img/icon.png")), "a file removed");
		await differs(() => fs.renameSync(path.join(b, "main.js"), path.join(b, "main2.js")), "a file renamed");
		await differs(() => fs.renameSync(path.join(b, "img"), path.join(b, "images")), "a folder renamed");
		await differs(() => {
			// The bytes of two files moved between them: the same bytes in the same order overall.
			fs.writeFileSync(path.join(b, "index.html"), `${plugin()["index.html"]}a`);
			fs.writeFileSync(path.join(b, "main.js"), String(plugin()["main.js"]).slice(1));
		}, "bytes moved from one file to the next");

		// The manifest-only hash: code may change, the manifest may not.
		const manifestHash = await hashOf(a, true);
		assert.notEqual(manifestHash, hash);
		fs.writeFileSync(path.join(a, "main.js"), "// edited while developing");
		fs.writeFileSync(path.join(a, "new.js"), "");
		assert.equal(await hashOf(a, true), manifestHash);
		assert.notEqual(await hashOf(a), hash);
		fs.writeFileSync(path.join(a, "plugin.json"), manifest({ permissions: ["export.receive", "network:hooks.example.com", "project.write"] }));
		assert.notEqual(await hashOf(a, true), manifestHash);
		// A folder holding only that manifest does not hash the same as the manifest alone.
		const only = path.join(root, "only");
		writeFolder(only, { "plugin.json": manifest() });
		assert.notEqual(await hashOf(only), await hashOf(only, true));

		assert.deepEqual(await hashPluginFolder(path.join(root, "missing")), { ok: false, error: "The plugin's folder is not there." });
		assert.deepEqual(await hashPluginFolder(path.join(a, "main.js")), { ok: false, error: "The plugin's folder is not a folder." });
		assert.deepEqual(await hashPluginFolder(path.join(root, "only", "img"), { manifestOnly: true }), { ok: false, error: "The plugin's folder is not there." });
		fs.mkdirSync(path.join(only, "img"));
		assert.deepEqual(await hashPluginFolder(path.join(only, "img"), { manifestOnly: true }), { ok: false, error: "This folder is not a plugin: it has no plugin.json." });
		const tooMany = await hashPluginFolder(b, { limits: { maxFiles: 3 } });
		assert.equal(!tooMany.ok && /more than 3 files/.test(tooMany.error), true);
		const tooBig = await hashPluginFolder(b, { limits: { maxUnpackedBytes: 20 } });
		assert.equal(!tooBig.ok && /larger than/.test(tooBig.error), true);
	});
});

test("the hash does not follow a link out of the folder", { skip: process.platform === "win32" }, async () => {
	await withTemp(async (root) => {
		const dir = path.join(root, "plugin");
		writeFolder(dir, plugin());
		fs.writeFileSync(path.join(root, "secret.txt"), "the user's own file");
		fs.mkdirSync(path.join(root, "elsewhere"));
		fs.writeFileSync(path.join(root, "elsewhere", "x.js"), "x");

		const refusedLink = async (make: () => string, manifestOnly = false) => {
			const link = make();
			const result = await hashPluginFolder(dir, { manifestOnly });
			assert.equal(!result.ok && /link/.test(result.error), true, link);
			const read = await readPluginFolder(dir);
			assert.equal(!read.ok && /link/.test(read.error), true, link);
			fs.rmSync(link);
		};
		const linkTo = (target: string, name: string) => () => {
			fs.symlinkSync(target, path.join(dir, name));
			return path.join(dir, name);
		};
		await refusedLink(linkTo(path.join(root, "secret.txt"), "notes.txt"));
		await refusedLink(linkTo("../secret.txt", "notes.txt"));
		await refusedLink(linkTo(path.join(root, "elsewhere"), "lib"));
		await refusedLink(linkTo("/etc", "img/etc"));
		// Even one that stays inside, or points nowhere.
		await refusedLink(linkTo("main.js", "copy.js"));
		await refusedLink(linkTo("nowhere.js", "broken.js"));
		// plugin.json itself, for a developer folder.
		fs.renameSync(path.join(dir, "plugin.json"), path.join(root, "real.json"));
		await refusedLink(linkTo(path.join(root, "real.json"), "plugin.json"), true);
		fs.renameSync(path.join(root, "real.json"), path.join(dir, "plugin.json"));

		// The folder itself may be reached through a link: that is the user's choice of folder.
		fs.symlinkSync(dir, path.join(root, "shortcut"));
		assert.equal(await hashOf(path.join(root, "shortcut")), await hashOf(dir));
		assert.equal((await readPluginFolder(path.join(root, "shortcut"))).ok, true);
	});
});

test("a developer folder is read in place, with the same checks", async () => {
	await withTemp(async (root) => {
		const dir = path.join(root, "webhook-export");
		writeFolder(dir, plugin());
		const before = tree(dir);
		const result = await readPluginFolder(dir);
		if (!result.ok) assert.fail(result.error);
		assert.equal(result.manifest.id, "com.example.webhook-export");
		assert.deepEqual(result.files, [
			{ path: "img/icon.png", size: 8 },
			{ path: "index.html", size: Buffer.byteLength(plugin()["index.html"] as string) },
			{ path: "main.js", size: Buffer.byteLength(plugin()["main.js"] as string) },
			{ path: "plugin.json", size: Buffer.byteLength(manifest()) },
		]);
		assert.equal(result.hash, await hashOf(dir, true));
		assert.deepEqual(tree(dir), before);

		// What a working folder has and a plugin does not is left out, never listed.
		writeFolder(dir, { ".git/HEAD": "ref", ".gitignore": "node_modules", ".DS_Store": "x", "node_modules/left-pad/index.js": "x", "node_modules/.bin/tool": "#!/bin/sh" });
		const working = await readPluginFolder(dir);
		if (!working.ok) assert.fail(working.error);
		assert.deepEqual(working.files, result.files);
		assert.equal(working.hash, result.hash);

		const fails = async (files: Record<string, string>, pattern: RegExp, options?: PluginPackageOptions) => {
			const other = path.join(root, `case-${Math.random().toString(36).slice(2)}`);
			writeFolder(other, { ...plugin(), ...files });
			const read = await readPluginFolder(other, options);
			assert.equal(read.ok, false);
			if (!read.ok) assert.match(read.error, pattern);
		};
		await fails({ "setup.exe": "MZ" }, /of a type that is not allowed/);
		await fails({ "src/main.ts": "x" }, /of a type that is not allowed/);
		await fails({ "my file.js": "x" }, /whose name the app will not unpack/);
		await fails({ "plugin.json": "{" }, /not valid JSON/);
		await fails({ "plugin.json": manifest({ main: "missing.html" }) }, /page "missing\.html" is not in the plugin/);
		await fails({ "plugin.json": manifest({ id: "Bad Id" }) }, /id .* is not usable/);
		await fails({ "plugin.json": `${manifest()}${" ".repeat(70_000)}` }, /plugin\.json is too large/);
		await fails({ [`${"d/".repeat(8)}x.js`]: "x" }, /folders go too deep/);
		await fails({}, /more than 3 files/, { limits: { maxFiles: 3 } });
		await fails({ "big.txt": "x".repeat(5000) }, /larger than 0 MB/, { limits: { maxUnpackedBytes: 4000 } });

		const empty = path.join(root, "empty");
		fs.mkdirSync(empty);
		assert.deepEqual(await readPluginFolder(empty), { ok: false, error: "This folder is not a plugin: it has no plugin.json." });
		assert.deepEqual(await readPluginFolder(path.join(root, "nope")), { ok: false, error: "The plugin's folder is not there." });
	});
});
