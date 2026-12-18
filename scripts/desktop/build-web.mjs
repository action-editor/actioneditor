#!/usr/bin/env node
/**
 * Builds the copy of the editor that ships inside the desktop app: a
 * self-contained TanStack Start server (Nitro's `node-server` output) in
 * .output-desktop/, which is `server/index.mjs` with everything it imports
 * beside it and `public/` (the files under public/ and the browser's chunks),
 * that runs the guest editor on a loopback address with no network.
 *
 *   node scripts/desktop/build-web.mjs              the whole build chain
 *   node scripts/desktop/build-web.mjs --skip-sync  the build only (public/
 *                                                   assets already in place)
 *   node scripts/desktop/build-web.mjs --check      search an existing build
 *                                                   for private values, build nothing
 *
 * Nothing from .env.local may reach the output: this app is handed to the
 * public. Every key named in .env.example or .env.local is set to an empty
 * string before the build (a variable that is already set is left alone),
 * and the output is searched for every value those files hold before the
 * script reports success. A value that is also written out in tracked source
 * (a default such as an API host) is in the build whatever the env says: it
 * is listed by variable name and does not fail the build. Any other value
 * found does.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const START_OUT = ".output-desktop";
/** Nitro's working files for this build, so a web build in the same tree is left alone. */
const START_WORK = ".nitro-desktop";
/** The folder that ships: what the app copies in as resources/server, and what is searched. */
const STANDALONE = path.join(ROOT, START_OUT);
/**
 * Beside the Start server: the public switches it was built with. The browser's
 * chunks have them written in; the server reads its environment when it runs,
 * so the app hands it the same ones (desktop/src/server.ts) and a page is
 * rendered on the server as the browser will render it.
 */
const START_ENV_FILE = "desktop-env.json";
const skipSync = process.argv.includes("--skip-sync");
const checkOnly = process.argv.includes("--check");

/** What the desktop copy is built with. Public switches only; no address, key or id. */
const DESKTOP_ENV = {
	PUBLIC_DESKTOP: "1",
	// The guest editor is the whole app.
	PUBLIC_GUEST_EDITOR: "1",
};

/** KEY=value pairs of an env file, comments and blanks skipped. Values keep no quotes. */
function readEnvFile(file) {
	const out = new Map();
	if (!fs.existsSync(file)) return out;
	for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		out.set(key, value);
	}
	return out;
}

const envFiles = fs
	.readdirSync(ROOT)
	.filter((name) => name === ".env" || name.startsWith(".env."))
	.map((name) => path.join(ROOT, name));

const blanked = new Set();
/** Values that must not appear in the output. Short ones are skipped: "1" or "true" is in every file. */
const secrets = new Map();
for (const file of envFiles) {
	for (const [key, value] of readEnvFile(file)) {
		blanked.add(key);
		if (path.basename(file) !== ".env.example" && value.length >= 12) secrets.set(value, key);
	}
}

const env = { ...process.env };
for (const key of blanked) env[key] = "";
// A Vercel variable in the shell would mark this as a Vercel build.
for (const key of Object.keys(env)) {
	if (key.startsWith("VERCEL")) delete env[key];
}
Object.assign(env, DESKTOP_ENV, { NODE_ENV: "production" });
// Switches of the other Start builds (Workers, AI Studio) that a shell may carry.
for (const key of ["VIBE_SANDBOX", "SERVER_MINIFY", "ACTION_EDITOR_ANY_HOST"]) delete env[key];
Object.assign(env, {
	// A plain Node server that serves public/ itself: what the app can start
	// as a child with nothing else installed.
	NITRO_PRESET: "node-server",
	START_OUTPUT_DIR: START_OUT,
	START_BUILD_DIR: START_WORK,
	// Named here, not left to vite.config.mts, so it can be handed to the server too.
	PUBLIC_ASSET_VERSION: String(Date.now()),
});
// Node's default heap (about 2 GB on a hosted runner) is too small for this build.
if (!/max-old-space-size/.test(env.NODE_OPTIONS ?? "")) {
	env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --max-old-space-size=8192`.trim();
}

function run(cmd, args) {
	console.log(`\n[desktop:build:web] ${cmd} ${args.join(" ")}`);
	// On Windows pnpm is a .cmd file, which only a shell can start.
	const res = spawnSync(cmd, args, { cwd: ROOT, env, stdio: "inherit", shell: process.platform === "win32" });
	if (res.status !== 0) {
		console.error(`[desktop:build:web] failed: ${cmd} ${args.join(" ")}${res.error ? ` (${res.error.message})` : ""}`);
		process.exit(res.status ?? 1);
	}
}

if (!checkOnly) build();

function build() {
if (!skipSync) {
	// The same steps `pnpm build` runs before its own build.
	run("node", ["scripts/sync-extension-assets.mjs"]);
	run("node", ["scripts/sync-pdfjs-assets.mjs"]);
}
// public/generated/ is not tracked, so it is always built: Kokoro's
// pronunciation data for voices other than English (speech-g2p) and the guest
// Director's tool list.
run("node", ["scripts/build-speech-g2p.mjs"]);
run("pnpm", ["exec", "tsx", "scripts/build-worker-runtime-pack.ts"]);
run("pnpm", ["exec", "tsx", "scripts/build-director-browser-tools.ts"]);

buildStart();
}

/** The TanStack Start build: `vite build` into .output-desktop/, then what does not ship is taken out. */
function buildStart() {
	const out = STANDALONE;
	fs.rmSync(out, { recursive: true, force: true });
	fs.rmSync(path.join(ROOT, START_WORK), { recursive: true, force: true });
	// The same two steps as `pnpm build:start`.
	run("node", ["scripts/tanstack/generate-server-routes.mjs"]);
	run("pnpm", ["exec", "vite", "build"]);

	const entry = path.join(out, "server", "index.mjs");
	if (!fs.existsSync(entry)) {
		console.error(`[desktop:build:web] no server at ${entry}: the Start output is not where it is expected`);
		process.exit(1);
	}
	const nitro = JSON.parse(fs.readFileSync(path.join(out, "nitro.json"), "utf8"));
	if (nitro.preset !== "node-server") {
		console.error(`[desktop:build:web] built for "${nitro.preset}", not "node-server": the app could not start it`);
		process.exit(1);
	}
	fs.rmSync(path.join(ROOT, START_WORK), { recursive: true, force: true });

	// Nitro copies the native modules a server route imports (sharp, for this
	// system only) beside the server. No route the desktop copy answers needs
	// one (every /api path is a 404 before its file is loaded), and leaving
	// them out lets one machine build for every system.
	for (const name of ["sharp", "@img"]) {
		fs.rmSync(path.join(out, "server", "node_modules", name), { recursive: true, force: true });
	}
	const native = [];
	(function find(dir) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) find(file);
			else if (entry.name.endsWith(".node")) native.push(path.relative(ROOT, file));
		}
	})(path.join(out, "server"));
	if (native.length) {
		console.error(`[desktop:build:web] a native module is in the server, built for this system only:\n  ${native.join("\n  ")}`);
		process.exit(1);
	}

	// Vite copies all of public/ beside the server. Model weights someone
	// fetched into public/models for development stay out: the app ships its
	// own set. (The server still lists them and answers an error for one.)
	const KEEP_IN_MODELS = new Set(["README.md", "manifest.json"]);
	(function prune(dir) {
		if (!fs.existsSync(dir)) return;
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) prune(file);
			else if (!KEEP_IN_MODELS.has(entry.name)) fs.rmSync(file, { force: true });
		}
	})(path.join(out, "public", "models"));

	const publicEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (key.startsWith("PUBLIC_") && value) publicEnv[key] = value;
	}
	fs.writeFileSync(path.join(out, START_ENV_FILE), `${JSON.stringify(publicEnv, null, "\t")}\n`);
}

/** Whether a value is written out in a tracked file other than an env file. */
function inTrackedSource(value) {
	const res = spawnSync("git", ["grep", "-qF", "-e", value, "--", ".", ":!.env*"], { cwd: ROOT });
	return res.status === 0;
}

// Nothing private in what ships.
const problems = [];
/** Values found in the output: value → files holding it. */
const found = new Map();
const TEXT = /\.(js|mjs|cjs|json|html|txt|css|map|rsc|meta|body)$/;
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) continue;
		// The Start build's public/ is the files copied from public/, which hold
		// none of these values, and the browser's chunks (assets/), which might.
		if (dir === path.join(STANDALONE, "public") && entry.name !== "assets") continue;
		if (entry.isDirectory()) {
			// Packages from the registry hold none of this project's values.
			if (entry.name === "node_modules") continue;
			walk(file);
			continue;
		}
		if (entry.name === ".env" || entry.name.startsWith(".env.")) {
			problems.push(`${path.relative(ROOT, file)}: an env file`);
			continue;
		}
		if (!TEXT.test(entry.name)) continue;
		const text = fs.readFileSync(file, "utf8");
		for (const secret of secrets.keys()) {
			if (!text.includes(secret)) continue;
			if (!found.has(secret)) found.set(secret, []);
			found.get(secret).push(path.relative(ROOT, file));
		}
	}
})(STANDALONE);

const defaults = [];
for (const [value, files] of found) {
	const key = secrets.get(value);
	if (inTrackedSource(value)) {
		defaults.push(key);
		continue;
	}
	problems.push(`${key}: its value is in ${files.length} file(s), first ${files[0]}`);
}

if (problems.length) {
	console.error("\n[desktop:build:web] the build holds private values and must not ship:");
	for (const line of problems.slice(0, 40)) console.error(`  ${line}`);
	if (problems.length > 40) console.error(`  and ${problems.length - 40} more`);
	process.exit(1);
}

if (defaults.length) {
	console.log(
		`\n[desktop:build:web] in the build as defaults written in source, not read from an env file: ${defaults.join(", ")}`,
	);
}
console.log(
	`\n[desktop:build:web] ${checkOnly ? "checked" : "done"}: ${path.relative(ROOT, STANDALONE)} (${blanked.size} env keys blanked, ${secrets.size} values searched for, none private found)`,
);
