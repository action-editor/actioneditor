/**
 * verify-comfy-stack.mjs — fail closed on an incomplete Comfy bundle.
 *
 * A lone 14B unet is not "installed". Walk first-boot rows in stack-plan.mjs
 * and refuse any required bundle that is missing a companion (VAE, T5, CLIP,
 * Paint turbo, …) or still has a .aria2 sidecar.
 *
 *   node scripts/verify-comfy-stack.mjs
 *
 * Wan 14B warns when absent. A half-present bundle (orphan
 * unet) is always a failure. Set COMFY_STACK=all to require the large pairs.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
	STACK,
	bundleEntries,
	firstBootFiles,
	requiredBundles,
} from "../src/stack-plan.mjs";

const COMFY_MODELS =
	process.env.COMFY_MODELS_DIR ||
	join(process.env.COMFY_DIR || "/app/comfy/ComfyUI", "models");

function comfyPath(entry) {
	if (entry.absPath) return entry.absPath;
	if (entry.destFolder && entry.destName) {
		return join(COMFY_MODELS, entry.destFolder, entry.destName);
	}
	return null;
}

function dirSize(root) {
	let total = 0;
	for (const name of readdirSync(root, { withFileTypes: true })) {
		const p = join(root, name.name);
		if (name.isDirectory()) total += dirSize(p);
		else total += statSync(p).size;
	}
	return total;
}

function findNamed(root, name) {
	if (!existsSync(root)) return null;
	for (const ent of readdirSync(root, { withFileTypes: true })) {
		const p = join(root, ent.name);
		if (ent.isFile() && ent.name === name) return p;
		if (ent.isDirectory()) {
			const hit = findNamed(p, name);
			if (hit) return hit;
		}
	}
	return null;
}

function hasGpu() {
	return spawnSync("nvidia-smi", ["-L"], { encoding: "utf8" }).status === 0;
}

function checkImports(python, mods) {
	const code = mods.map((m) => `import ${m}`).join("; ");
	const r = spawnSync(python, ["-c", code], { encoding: "utf8" });
	if (r.status === 0) return null;
	return (r.stderr || r.stdout || "import failed").trim().split("\n").slice(-4).join(" ");
}

function present(entry) {
	if (entry.imports?.length) {
		if (entry.gpuOnly && !hasGpu()) {
			return { ok: true, skipped: true };
		}
		const py = entry.python || "python3";
		if (py !== "python3" && !existsSync(py)) {
			return { ok: false, reason: `missing ${py}` };
		}
		const err = checkImports(py, entry.imports);
		if (err) {
			return { ok: false, reason: `import ${entry.imports.join(",")}: ${err}` };
		}
	}
	if (entry.absDir && entry.matchFile) {
		const hit = findNamed(entry.absDir, entry.matchFile);
		if (!hit) {
			return { ok: false, reason: `${entry.absDir} has no ${entry.matchFile}` };
		}
		return { ok: true };
	}
	const dest = comfyPath(entry);
	if (dest) {
		if (existsSync(`${dest}.aria2`)) {
			return { ok: false, reason: `${dest} still has a .aria2 sidecar` };
		}
		if (!existsSync(dest)) return { ok: false, reason: `missing ${dest}` };
		const info = statSync(dest);
		const min = entry.minBytes ?? 1;
		const size = info.isDirectory() ? dirSize(dest) : info.size;
		if (size < min) return { ok: false, reason: `${dest} is ${size} bytes (need ${min})` };
		return { ok: true };
	}
	if (entry.match && entry.destFolder) {
		const folder = join(COMFY_MODELS, entry.destFolder);
		if (!existsSync(folder)) return { ok: false, reason: `missing folder ${folder}` };
		const names = readdirSync(folder);
		const needles = entry.match.map((s) => String(s).toLowerCase());
		const hit = names.find((n) => {
			const low = n.toLowerCase();
			return needles.every((need) => low.includes(need));
		});
		if (!hit) {
			return { ok: false, reason: `${folder} has no file matching ${needles.join("+")}` };
		}
		if (existsSync(join(folder, `${hit}.aria2`))) {
			return { ok: false, reason: `${hit} still has a .aria2 sidecar` };
		}
		return { ok: true };
	}
	return { ok: true, skipped: true };
}

function bundleIdsOf(entry) {
	if (Array.isArray(entry.bundles)) return entry.bundles;
	return entry.bundle ? [entry.bundle] : [];
}

function main() {
	const wantAll = (process.env.COMFY_STACK || "").trim().toLowerCase() === "all";
	const required = new Set(requiredBundles());
	const ids = new Set(firstBootFiles().flatMap(bundleIdsOf));

	const failures = [];
	const warnings = [];

	for (const id of ids) {
		const rows = bundleEntries(id).filter((e) => e.phase === "first-boot");
		const exclusive = rows.filter((e) => e.bundle === id);
		const missing = [];
		for (const row of rows) {
			const result = present(row);
			if (!result.ok) missing.push(`${row.id}: ${result.reason}`);
		}
		if (missing.length === 0) {
			console.log(`[verify-comfy-stack] ${id}: complete (${rows.length} files)`);
			continue;
		}
		const exclusivePresent = (exclusive.length > 0 ? exclusive : rows).some(
			(row) => present(row).ok,
		);
		const line = `${id} incomplete — ${missing.join("; ")}`;
		if (required.has(id) || wantAll || exclusivePresent) failures.push(line);
		else warnings.push(line);
	}

	for (const row of STACK.filter((e) => e.phase === "image-code" && !e.optional)) {
		if (row.absPath && !existsSync(row.absPath)) {
			failures.push(`image-code ${row.id}: missing ${row.absPath}`);
		}
		if (row.imports?.length) {
			const result = present(row);
			if (!result.ok) failures.push(`image-code ${row.id}: ${result.reason}`);
		}
	}
	if (existsSync("/opt/python311-path")) {
		const p = readFileSync("/opt/python311-path", "utf8").trim();
		if (!p || !existsSync(p)) {
			failures.push(`python311: /opt/python311-path points at missing ${p || "(empty)"}`);
		}
	}

	for (const w of warnings) console.warn(`[verify-comfy-stack] optional: ${w}`);
	if (failures.length > 0) {
		console.error(`[verify-comfy-stack] ${failures.length} required bundle(s) incomplete:`);
		for (const f of failures) console.error(`  - ${f}`);
		process.exit(1);
	}
	console.log("[verify-comfy-stack] required bundles complete.");
}

try {
	main();
} catch (e) {
	console.error("[verify-comfy-stack] FAILED:", e.message);
	process.exit(1);
}
