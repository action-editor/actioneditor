/**
 * Salad-worker JS, locked workflow JSON, and the locked Comfy node that boxes
 * can pull without a Clore image rebuild. Torch / Wan / first-boot Comfy stay
 * in the image.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { readRepoFile, repoFileExists } from "@/lib/build/repo-files";
import { dirname, join } from "node:path";

export type WorkerRuntimeFile = {
	path: string;
	sha256: string;
	content: string;
};

export type WorkerRuntimePack = {
	rev: string;
	files: WorkerRuntimeFile[];
};

export const WORKER_RUNTIME_RELOAD_EXIT = 75;

const GENERATED_REL = join("lib", "fleet", "generated", "worker-runtime-pack.json");
// The same two files as the server reads them: from its bundle when it has no
// disk (lib/build/repo-files.ts).
const GENERATED_PACK_FILE = "lib/fleet/generated/worker-runtime-pack.json";
const GENERATED_REV_FILE = "lib/fleet/generated/worker-runtime-rev.json";
const GENERATED_REV_REL = join("lib", "fleet", "generated", "worker-runtime-rev.json");

let cachedPendingRev: { root: string; rev: string | null } | undefined;

// .github/workflows/build-ai-image-video.yml excludes these same paths from its
// image-rebuild trigger. Add a script here, add it there.
export function isAllowedWorkerRuntimePath(raw: string): boolean {
	const n = raw.replace(/\\/g, "/").replace(/^\/+/, "");
	if (!n || n.includes("..") || n.includes("\0")) return false;
	return (
		/^src\/[A-Za-z0-9._-]+\.mjs$/.test(n) ||
		/^comfy\/workflows\/[A-Za-z0-9._-]+\.json$/.test(n) ||
		/^comfy\/custom_nodes\/openreel_locked\/[A-Za-z0-9._-]+\.py$/.test(n) ||
		/^comfy\/custom_nodes\/0_openreel_compat\/[A-Za-z0-9._-]+\.py$/.test(n) ||
		/^scripts\/(face-box|mouth-state|subject-matte|tts-synth|tts-visemes|set-cuboid|object-bake|translate-script)\.py$/.test(n) ||
		/^scripts\/(load-after-boot|stage-nvidia-gl|clore-onstart)\.sh$/.test(n) ||
		n === "scripts/fetch-models.mjs"
	);
}

function sha256Text(s: string): string {
	return createHash("sha256").update(s, "utf8").digest("hex");
}

function saladWorkerRoot(repoRoot: string): string {
	return join(repoRoot, "workers", "ai-image-video");
}

function listPackPaths(workerRoot: string): string[] {
	const out: string[] = [];
	const srcDir = join(workerRoot, "src");
	if (existsSync(srcDir)) {
		for (const name of readdirSync(srcDir)) {
			const rel = `src/${name}`;
			if (isAllowedWorkerRuntimePath(rel)) out.push(rel);
		}
	}
	const wfDir = join(workerRoot, "comfy", "workflows");
	if (existsSync(wfDir)) {
		for (const name of readdirSync(wfDir)) {
			const rel = `comfy/workflows/${name}`;
			if (isAllowedWorkerRuntimePath(rel)) out.push(rel);
		}
	}
	const scriptsDir = join(workerRoot, "scripts");
	if (existsSync(scriptsDir)) {
		for (const name of readdirSync(scriptsDir)) {
			const rel = `scripts/${name}`;
			if (isAllowedWorkerRuntimePath(rel)) out.push(rel);
		}
	}
	// openreel_locked/*.py ships too, as of the fleet moving past clore-sha-9ecac22.
	// That hold was correct for 9ecac22, whose applyRuntimePackFiles threw on an
	// unknown path and so lost the whole apply. Both halves of that are gone on
	// the current image (clore-sha-aa60818): its allowlist already carries this
	// path, and applyRuntimePackFiles now *skips* unknown paths with a warning,
	// aborting only when a pack has no usable file at all.
	//
	// This matters beyond convenience. Wan sampler settings live in nodes.py while
	// their input mappings live in src/comfy-runtime.mjs, so holding nodes.py back
	// meant shipping one half of a paired change and leaving boxes running a node
	// that disagrees with the mapping feeding it. They now ride the same rev.
	for (const node of ["openreel_locked", "0_openreel_compat"]) {
		const nodesDir = join(workerRoot, "comfy", "custom_nodes", node);
		if (!existsSync(nodesDir)) continue;
		for (const name of readdirSync(nodesDir)) {
			const rel = `comfy/custom_nodes/${node}/${name}`;
			if (isAllowedWorkerRuntimePath(rel)) out.push(rel);
		}
	}
	return out.sort();
}

export function buildWorkerRuntimePack(repoRoot: string): WorkerRuntimePack {
	const workerRoot = saladWorkerRoot(repoRoot);
	const files: WorkerRuntimeFile[] = [];
	for (const rel of listPackPaths(workerRoot)) {
		const content = readFileSync(join(workerRoot, rel), "utf8");
		files.push({
			path: rel,
			sha256: sha256Text(content),
			content,
		});
	}
	if (files.length === 0) {
		throw new Error("worker runtime pack is empty — workers/ai-image-video/src missing?");
	}
	const rev = sha256Text(
		files.map((f) => `${f.path}:${f.sha256}`).join("\n"),
	).slice(0, 16);
	return { rev, files };
}

export function generatedWorkerRuntimePackPath(repoRoot = process.cwd()): string {
	return join(repoRoot, GENERATED_REL);
}

export function generatedWorkerRuntimeRevPath(repoRoot = process.cwd()): string {
	return join(repoRoot, GENERATED_REV_REL);
}

export function loadWorkerRuntimePack(repoRoot = process.cwd()): WorkerRuntimePack {
	const live = join(saladWorkerRoot(repoRoot), "src", "comfy-jobs.mjs");
	if (existsSync(live)) return buildWorkerRuntimePack(repoRoot);
	if (!repoFileExists(GENERATED_PACK_FILE, repoRoot)) {
		throw new Error(
			"worker runtime pack missing — run scripts/build-worker-runtime-pack.ts",
		);
	}
	const pack = JSON.parse(readRepoFile(GENERATED_PACK_FILE, repoRoot)) as WorkerRuntimePack;
	if (!pack?.rev || !Array.isArray(pack.files) || pack.files.length === 0) {
		throw new Error("generated worker runtime pack is empty");
	}
	return pack;
}

export function writeWorkerRuntimePack(repoRoot = process.cwd()): string {
	const pack = buildWorkerRuntimePack(repoRoot);
	const dest = generatedWorkerRuntimePackPath(repoRoot);
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, `${JSON.stringify(pack)}\n`, "utf8");
	writeFileSync(
		generatedWorkerRuntimeRevPath(repoRoot),
		`${JSON.stringify({ rev: pack.rev })}\n`,
		"utf8",
	);
	cachedPendingRev = { root: repoRoot, rev: pack.rev };
	return dest;
}

function readSidecarRev(repoRoot: string): string | null {
	if (!repoFileExists(GENERATED_REV_FILE, repoRoot)) return null;
	const parsed = JSON.parse(readRepoFile(GENERATED_REV_FILE, repoRoot)) as { rev?: unknown };
	return typeof parsed.rev === "string" && parsed.rev ? parsed.rev : null;
}

export function workerRuntimePendingFields(repoRoot = process.cwd()): {
	runtimeRev: string | null;
} {
	if (cachedPendingRev && cachedPendingRev.root === repoRoot) {
		return { runtimeRev: cachedPendingRev.rev };
	}
	try {
		const sidecar = readSidecarRev(repoRoot);
		if (sidecar) {
			cachedPendingRev = { root: repoRoot, rev: sidecar };
			return { runtimeRev: sidecar };
		}
		const rev = loadWorkerRuntimePack(repoRoot).rev;
		cachedPendingRev = { root: repoRoot, rev };
		return { runtimeRev: rev };
	} catch {
		cachedPendingRev = { root: repoRoot, rev: null };
		return { runtimeRev: null };
	}
}

export function verifyWorkerRuntimePack(pack: WorkerRuntimePack): string[] {
	const errors: string[] = [];
	if (!pack?.rev || !Array.isArray(pack.files)) {
		return ["pack missing rev/files"];
	}
	const seen = new Set<string>();
	for (const f of pack.files) {
		if (!f || typeof f.path !== "string" || typeof f.content !== "string") {
			errors.push("malformed file entry");
			continue;
		}
		if (!isAllowedWorkerRuntimePath(f.path)) {
			errors.push(`path not allowed: ${f.path}`);
			continue;
		}
		if (seen.has(f.path)) errors.push(`duplicate path: ${f.path}`);
		seen.add(f.path);
		const hash = sha256Text(f.content);
		if (f.sha256 !== hash) errors.push(`sha256 mismatch: ${f.path}`);
	}
	return errors;
}
