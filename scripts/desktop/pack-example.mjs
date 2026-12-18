#!/usr/bin/env node
/**
 * Zips a plugin's folder into the one file a user adds in Settings → Plugins
 * → Add plugin….
 *
 *   node scripts/desktop/pack-example.mjs                         the hello sample
 *   node scripts/desktop/pack-example.mjs desktop/examples/hello  one folder
 *   node scripts/desktop/pack-example.mjs <folder> <out.aeplugin> to a named file
 *
 * The file lands beside the folder as `<id>-<version>.aeplugin` unless a
 * second argument names it. `.aeplugin` files are not tracked.
 *
 * This only packs. The app checks the package when it is added
 * (lib/desktop/node/plugin-package.ts): the manifest, the file types, the sizes.
 * Files and folders whose name starts with a dot are left out, and so is a
 * `test-*.mjs` beside plugin.json (a sample's own test helper).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const folder = path.resolve(process.argv[2] ?? path.join(ROOT, "desktop/examples/hello"));

function fail(message) {
	console.error(`[pack-example] ${message}`);
	process.exit(1);
}

if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) fail(`no folder at ${folder}`);
let manifest;
try {
	manifest = JSON.parse(fs.readFileSync(path.join(folder, "plugin.json"), "utf8"));
} catch (err) {
	fail(`${path.join(folder, "plugin.json")} could not be read: ${err.message}`);
}
if (typeof manifest?.id !== "string" || typeof manifest?.version !== "string") fail("plugin.json needs an id and a version");

/** Every file under the folder, as paths with forward slashes, in a fixed order. */
function filesIn(dir, prefix = "") {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
		if (entry.name.startsWith(".") || entry.name.endsWith(".aeplugin")) continue;
		// A helper for trying a sample (webhook-export/test-receiver.mjs) is run with Node, not by the plugin.
		if (!prefix && /^test-.*\.mjs$/.test(entry.name)) continue;
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) out.push(...filesIn(path.join(dir, entry.name), relative));
		else if (entry.isFile()) out.push(relative);
		else fail(`${relative} is not a plain file: a plugin holds files and folders only`);
	}
	return out;
}

const files = filesIn(folder);
const zip = new JSZip();
// A fixed date and plain permissions: packing the same files twice gives the same package.
const date = new Date(Date.UTC(2020, 0, 1));
for (const file of files) {
	zip.file(file, fs.readFileSync(path.join(folder, ...file.split("/"))), { createFolders: false, unixPermissions: 0o644, date });
}
const bytes = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE" });

const out = path.resolve(process.argv[3] ?? path.join(path.dirname(folder), `${manifest.id}-${manifest.version}.aeplugin`));
if (!out.endsWith(".aeplugin")) fail("the output file's name must end in .aeplugin");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, bytes);
console.log(`[pack-example] ${files.length} files, ${bytes.length} bytes → ${path.relative(process.cwd(), out) || out}`);
