/**
 * The artifact's editor built by Vite (vite.artifact.config.mts,
 * src/artifact/main.tsx), for scripts/artifact/build.mjs.
 *
 * It builds browser code only and writes the page itself: the editor's HTML
 * is one line until its JavaScript runs.
 *
 * The rules build-web.mjs keeps are kept here: nothing from .env.local may
 * reach the output (an artifact is handed to the public). Every key named in
 * an env file is blank for the build, and the output is searched for every
 * value those files hold before the page is written.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** What the artifact's editor is built with: the desktop copy's public switches (build-web.mjs: DESKTOP_ENV). */
const ARTIFACT_ENV = {
	PUBLIC_DESKTOP: "1",
	PUBLIC_GUEST_EDITOR: "1",
	AE_ARTIFACT: "1",
	// Heavy files are asked for at the page's own address, where bridge.js
	// answers them (the helper's app copy, asset storage, files in parts). An
	// address on another host would pass all three by.
	PUBLIC_ASSET_ORIGIN: "",
};

function say(line) {
	console.log(`[artifact:build] ${line}`);
}

/** KEY=value pairs of an env file, comments and blanks skipped. Values keep no quotes. */
function readEnvFile(file) {
	const out = new Map();
	for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
		let value = line.slice(eq + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
		out.set(key, value);
	}
	return out;
}

/** The build's environment, and the values that must not appear in what it writes (value → variable name). */
function buildEnv(root) {
	const blanked = new Set();
	const secrets = new Map();
	for (const name of fs.readdirSync(root)) {
		if (name !== ".env" && !name.startsWith(".env.")) continue;
		for (const [key, value] of readEnvFile(path.join(root, name))) {
			blanked.add(key);
			// Short values are skipped: "1" or "true" is in every file.
			if (name !== ".env.example" && value.length >= 12) secrets.set(value, key);
		}
	}
	const env = { ...process.env };
	// vite.config.mts fills only variables that are not set, so a blank one stays blank.
	for (const key of blanked) env[key] = "";
	// A variable left in the shell (a host's, a developer's) is not this build's either.
	for (const key of Object.keys(env)) {
		if (key.startsWith("VERCEL") || key.startsWith("NITRO_") || (key.startsWith("PUBLIC_") && !blanked.has(key))) delete env[key];
	}
	Object.assign(env, ARTIFACT_ENV, { NODE_ENV: "production" });
	if (!/max-old-space-size/.test(env.NODE_OPTIONS ?? "")) env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --max-old-space-size=8192`.trim();
	return { env, blanked, secrets };
}

/** Fails when a value of an env file is in the build, unless tracked source writes the same value out (a default). */
function checkPrivate(root, dist, secrets) {
	const found = new Map();
	(function walk(dir) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (/\.(js|mjs|cjs|json|html|txt|css)$/.test(entry.name)) {
				const text = fs.readFileSync(file, "utf8");
				for (const secret of secrets.keys()) {
					if (!text.includes(secret)) continue;
					if (!found.has(secret)) found.set(secret, []);
					found.get(secret).push(path.relative(root, file));
				}
			}
		}
	})(dist);
	const problems = [];
	const defaults = [];
	for (const [value, files] of found) {
		const key = secrets.get(value);
		const tracked = spawnSync("git", ["grep", "-qF", "-e", value, "--", ".", ":!.env*"], { cwd: root }).status === 0;
		if (tracked) defaults.push(key);
		else problems.push(`${key}: its value is in ${files.length} file(s), first ${files[0]}`);
	}
	if (problems.length) {
		console.error("[artifact:build] the build holds private values and must not be published:");
		for (const line of problems.slice(0, 40)) console.error(`  ${line}`);
		process.exit(1);
	}
	if (defaults.length) say(`in the build as defaults written in source, not read from an env file: ${defaults.join(", ")}`);
	say(`${secrets.size} private values searched for in the build, none found`);
}

/**
 * Builds the editor's browser code into `dist` (ae/ and .vite/manifest.json).
 * `skipSync`: public/ assets are already in place.
 */
export function buildClient({ root, dist, skipSync }) {
	const { env, blanked, secrets } = buildEnv(root);
	const run = (cmd, args) => {
		say(`${cmd} ${args.join(" ")}`);
		const res = spawnSync(cmd, args, { cwd: root, env, stdio: "inherit", shell: process.platform === "win32" });
		if (res.status !== 0) {
			console.error(`[artifact:build] failed: ${cmd} ${args.join(" ")}${res.error ? ` (${res.error.message})` : ""}`);
			process.exit(res.status ?? 1);
		}
	};
	if (!skipSync) {
		// What `pnpm build` runs first: the files under public/ that are fetched or copied, not tracked.
		run("node", ["scripts/sync-extension-assets.mjs"]);
		run("node", ["scripts/sync-pdfjs-assets.mjs"]);
	}
	// public/generated/ is not tracked: Kokoro's pronunciation data and the
	// guest Director's tool list. (The worker runtime pack, which the Next
	// build needs for a server route, is not part of a browser build.)
	run("node", ["scripts/build-speech-g2p.mjs"]);
	run("pnpm", ["exec", "tsx", "scripts/build-director-browser-tools.ts"]);
	run("pnpm", ["exec", "vite", "build", "--config", "vite.artifact.config.mts", "--outDir", dist]);
	say(`${blanked.size} env keys blank for the build`);
	checkPrivate(root, dist, secrets);
}

/** The inline script that sets light or dark before first paint: the web app's own (app/theme-script.tsx). */
function themeScript(root) {
	const source = fs.readFileSync(path.join(root, "app/theme-script.tsx"), "utf8");
	const m = source.match(/const SCRIPT = `((?:[^`\\]|\\.)*)`;/);
	if (!m) throw new Error("app/theme-script.tsx: the SCRIPT text was not found");
	// The text of a template literal with no ${}: its escapes read as they do there.
	if (m[1].includes("${")) throw new Error("app/theme-script.tsx: SCRIPT is no longer plain text");
	return new Function(`return \`${m[1]}\`;`)();
}

/**
 * The page: what the web app's root route puts around every page
 * (src/routes/__root.tsx), with the built entry as its script. Addresses are
 * relative to the page, which sits at the artifact's root. `head` goes first
 * in <head>, before anything of the editor's (the manifest and bridge.js).
 */
export function pageHtml({ root, dist, head }) {
	const manifest = JSON.parse(fs.readFileSync(path.join(dist, ".vite", "manifest.json"), "utf8"));
	const entry = Object.values(manifest).find((item) => item.isEntry);
	if (!entry) throw new Error("the Vite build has no entry");
	// The chunks the entry imports as it loads, fetched alongside it.
	const eager = new Set();
	(function take(item) {
		for (const key of item.imports ?? []) {
			const dep = manifest[key];
			if (!dep || eager.has(dep.file)) continue;
			eager.add(dep.file);
			take(dep);
		}
	})(entry);
	const css = new Set(entry.css ?? []);
	// With one stylesheet for the whole build (cssCodeSplit: false) it is an item of its own.
	for (const item of Object.values(manifest)) {
		if (item.file.endsWith(".css")) css.add(item.file);
	}
	if (!css.size) throw new Error("the Vite build has no stylesheet");
	return [
		"<!DOCTYPE html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		head,
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		"<title>Action Editor</title>",
		'<meta name="description" content="Create, edit, and share.">',
		`<script>${themeScript(root)}</script>`,
		...[...css].map((file) => `<link rel="stylesheet" href="${file}">`),
		...[...eager].map((file) => `<link rel="modulepreload" href="${file}">`),
		`<script type="module" src="${entry.file}"></script>`,
		"</head>",
		'<body class="antialiased">',
		// React's own element: bridge.js adds its strip and dialogs to <body> beside it.
		'<div id="root" style="display:contents"></div>',
		"</body>",
		"</html>",
		"",
	].join("\n");
}

/** The built files (ae/…) into the artifact's folder. The manifest stays behind. */
export function copyBuilt({ dist, out }) {
	fs.cpSync(path.join(dist, "ae"), path.join(out, "ae"), { recursive: true, filter: (src) => !src.endsWith(".map") });
}
