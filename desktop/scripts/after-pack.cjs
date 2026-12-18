/**
 * Puts the bundled copy of the editor into the packaged app as
 * resources/server: the TanStack Start server in ../.output-desktop
 * (scripts/desktop/build-web.mjs), which the app starts (src/server.ts).
 *
 * electron-builder's own `extraResources` leaves every node_modules folder
 * out, and the server cannot start without its own. So the folder is copied
 * here, after the app is laid out and before an installer is made from it.
 *
 * pnpm builds that node_modules from links. Mac and Linux installers keep
 * links, so they are copied as they are. A Windows installer does not, so
 * there each link is replaced by the files it points to.
 */
const fs = require("node:fs");
const path = require("node:path");

exports.default = async function afterPack(context) {
	const from = path.resolve(__dirname, "..", "..", ".output-desktop");
	if (!fs.existsSync(path.join(from, "server/index.mjs"))) {
		throw new Error(`no bundled editor at ${from}: run "pnpm desktop:build:web" first`);
	}
	const resources =
		context.electronPlatformName === "darwin"
			? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
			: path.join(context.appOutDir, "resources");
	const to = path.join(resources, "server");
	fs.rmSync(to, { recursive: true, force: true });
	const windows = context.electronPlatformName === "win32";
	fs.cpSync(from, to, { recursive: true, dereference: windows, verbatimSymlinks: !windows });
	// Links to packages the build left out on purpose (native modules no route
	// here loads) point at nothing, and the Windows installer step fails on them.
	let dropped = 0;
	(function prune(dir) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				if (!fs.existsSync(file)) {
					fs.rmSync(file, { recursive: true, force: true });
					dropped++;
				}
				continue;
			}
			if (entry.isDirectory()) prune(file);
		}
	})(to);
	if (dropped) console.log(`  • links to nothing removed  count=${dropped}`);
	for (const needed of ["server/index.mjs", "public/assets", "public/lib", "desktop-env.json"]) {
		if (!fs.existsSync(path.join(to, needed))) throw new Error(`the packaged server is missing ${needed}`);
	}
	console.log(`  • bundled editor copied  to=${path.relative(context.appOutDir, to)}`);

	// The native programs for this system and processor (scripts/desktop/fetch-binaries.mjs
	// and the build scripts beside it), as resources/bin/<name>/.
	const arch = { 1: "x64", 3: "arm64" }[context.arch];
	const programs = path.resolve(__dirname, "..", "resources", "bin", `${context.electronPlatformName}-${arch}`);
	const bin = path.join(resources, "bin");
	fs.rmSync(bin, { recursive: true, force: true });
	if (fs.existsSync(programs)) {
		// Finder's own notes about a folder (.DS_Store) are not programs.
		fs.cpSync(programs, bin, { recursive: true, verbatimSymlinks: true, filter: (file) => path.basename(file) !== ".DS_Store" });
		console.log(`  • native programs copied  ${fs.readdirSync(bin).join(", ")}`);
	} else {
		console.log(`  • no native programs for ${context.electronPlatformName}-${arch}: the app is packaged without them`);
	}
};
