/**
 * verify-models.mjs — Prove the baked weights are reachable at the URLs the app
 * actually requests.
 *
 * fetch-models.mjs succeeding only proves that files were downloaded. It says
 * nothing about whether the runtime will find them, and those are different
 * questions: the talking-portrait pack was baked correctly for months while the
 * loader asked for `{origin}/models/browser-talking-portrait/<file>` and got
 * nothing, because the files sat under `joyvasa/` in the Hugging Face layout.
 * Every download reported success, so the build stayed green.
 *
 * This script resolves each required file the same way the runtime routes do —
 * through the same path mapping, not a second copy of the logic — and fails the
 * build listing anything that would 404. Run it right after the bake.
 *
 *   node scripts/verify-models.mjs
 *
 * A weight the tier leaves out (see src/model-plan.mjs) is held to the same
 * standard, against the mirror instead of the disk. That is the whole basis for
 * shipping a lean image: "the runtime will stream it" is a claim about a bucket, and
 * this is the one moment when checking it costs a HEAD instead of a customer's job.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";

import {
	hfPathForPackFile,
	packFileExists,
	resolvePackFile,
} from "../src/local-models.mjs";
import { mirrorBases, mirrorHas } from "../src/model-mirror.mjs";
import { bakeTier, bakesPack, bakesRepo } from "../src/model-plan.mjs";
import {
	bakesChatterbox,
	bakesQwen9b,
	bakesQwen4b,
	bakesWhisperSmall,
	chatterboxBakeModels,
	requiredHfGroups,
	requiredPackGroups,
} from "../src/stack-plan.mjs";

const MODELS_DIR = process.env.HF_MODELS_DIR || "/data/models";

const REQUIRED_HF = requiredHfGroups();
const REQUIRED_PACKS = requiredPackGroups();

async function hfFileExists(repo, revision, path) {
	// The same mapping hf-cache.mjs applies to an intercepted URL pathname.
	const local = join(MODELS_DIR, repo, "resolve", revision, path);
	try {
		const info = await stat(local);
		return info.isFile() && info.size > 0;
	} catch {
		return false;
	}
}

async function main() {
	const tier = bakeTier();
	const bases = mirrorBases();
	const failures = [];
	// Files this build could not check either way, because no mirror base was
	// configured. Reported at the end rather than failed: the runtime still has the
	// app's /api/model-proxy behind the bucket, which this script cannot reach from
	// a docker build. Loud, because it is the proof that makes a lean image safe.
	const unproven = [];
	let checked = 0;

	console.log(
		`[verify-models] MODEL_BAKE=${tier}; mirror bases checked: ${bases.length > 0 ? bases.join(", ") : "(none configured)"}`,
	);

	for (const group of REQUIRED_HF) {
		if (bakesWhisperSmall() && group.repo === "Xenova/whisper-tiny.en") {
			console.log(
				"[verify-models] skipping whisper tiny — this image bakes whisper-small.en_timestamped",
			);
			continue;
		}
		const baked =
			bakesRepo(group.repo, tier) ||
			(bakesQwen9b() && group.repo === "mlc-ai/Qwen3.5-9B-q4f16_1-MLC") ||
			(bakesQwen4b() && group.repo === "mlc-ai/Qwen3.5-4B-q4f16_1-MLC") ||
			(bakesWhisperSmall() &&
				group.repo === "onnx-community/whisper-small.en_timestamped");
		for (const file of group.files) {
			checked++;
			if (baked) {
				if (await hfFileExists(group.repo, group.revision, file)) continue;
				failures.push(
					`${group.label}: ${group.repo}@${group.revision}/${file} is missing from the bake — the runtime would fetch huggingface.co and hit a datacenter 403.`,
				);
				continue;
			}
			// Streamed at this tier. The bucket is now the only thing standing between
			// the feature and huggingface.co, so it has to actually hold the file.
			const pathname = `/${group.repo}/resolve/${group.revision}/${file}`;
			if (bases.length === 0) {
				unproven.push(`${group.label}: ${pathname}`);
				continue;
			}
			if (await mirrorHas(pathname)) continue;
			failures.push(
				`${group.label}: not baked at tier ${tier}, and no mirror serves ${pathname} — the runtime would fall through to huggingface.co and hit the datacenter 403. Run the mirror-models workflow, or build with MODEL_BAKE=all.`,
			);
		}
	}

	if (bakesChatterbox()) {
		for (const model of chatterboxBakeModels()) {
			for (const file of model.bigAllow ?? []) {
				checked++;
				if (await hfFileExists(model.repo, model.revision, file)) continue;
				failures.push(
					`Chatterbox: ${model.repo}@${model.revision}/${file} is missing from the bake.`,
				);
			}
		}
	}

	for (const group of REQUIRED_PACKS) {
		checked += group.files.length;

		if (bakesPack(group.pack, tier)) {
			const missing = [];
			for (const file of group.files) {
				if (!(await packFileExists(group.pack, file))) missing.push(file);
			}
			for (const file of missing) {
				failures.push(
					`${group.label}: this build bakes the pack, but ${resolvePackFile(group.pack, file)} is missing, so the app's probe of /models/${group.pack}/${file} would fall through to the network.`,
				);
			}
			if (missing.length === 0) {
				console.log(
					`[verify-models] ${group.label}: all ${group.files.length} files baked and reachable.`,
				);
			}
			continue;
		}

		// Streamed. Two things have to hold, and they fail differently: the manifest
		// has to turn each flat filename back into a Hugging Face path — flattening is
		// lossy, so nothing else can — and the mirror has to hold what it points at.
		const unresolvable = [];
		const absent = [];
		for (const file of group.files) {
			const pathname = await hfPathForPackFile(group.pack, file);
			if (!pathname) {
				unresolvable.push(file);
				continue;
			}
			if (bases.length === 0) {
				unproven.push(`${group.label}: ${pathname}`);
				continue;
			}
			if (!(await mirrorHas(pathname))) absent.push(`${file} -> ${pathname}`);
		}
		if (unresolvable.length > 0) {
			failures.push(
				`${group.label}: not baked, and _packs/manifest.json cannot resolve ${unresolvable.join(", ")} — the runtime has nowhere to fetch these from, so the feature would report no pack installed.`,
			);
		}
		if (absent.length > 0) {
			failures.push(
				`${group.label}: not baked, and the mirror does not hold ${absent.join("; ")} — run the mirror-models workflow before shipping an image that omits this pack.`,
			);
		}
		if (unresolvable.length === 0 && absent.length === 0) {
			console.log(
				`[verify-models] ${group.label}: not baked at tier ${tier} — all ${group.files.length} files served by the mirror.`,
			);
		}
	}

	if (unproven.length > 0) {
		console.warn(
			`[verify-models] ${unproven.length} streamed files could not be checked: no HF_MIRROR_BASE and no WORKER_APP_BASE_URL in this build.`,
		);
		for (const u of unproven) console.warn(`  ? ${u}`);
		console.warn(
			"[verify-models] pass HF_MIRROR_BASE as a build arg to prove these, or build with MODEL_BAKE=all to carry them in the image.",
		);
	}

	if (failures.length > 0) {
		console.error(
			`[verify-models] ${failures.length} of ${checked} required files are not reachable:`,
		);
		for (const f of failures) console.error(`  - ${f}`);
		process.exit(1);
	}

	if (unproven.length > 0) {
		// Deliberately not the word "OK": nothing here proved these are fetchable, and
		// a green line claiming otherwise is how an unreachable weight ships.
		console.log(
			`[verify-models] ${checked - unproven.length} of ${checked} required files verified; ${unproven.length} unproven (see above).`,
		);
		return;
	}

	console.log(`[verify-models] ${checked} required files reachable. OK.`);
}

main().catch((e) => {
	console.error("[verify-models] FAILED:", e.message);
	process.exit(1);
});
