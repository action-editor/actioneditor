/**
 * Re-install the pip packages a long-lived box can be missing.
 *
 * install-comfy.sh runs once, at first boot. A box rented before a package was
 * added to that script never gets it, and the runtime pack cannot carry the fix
 * because the allowlist has no .sh. Both packages here fail *soft* at runtime —
 * visemes drop to the energy guess, attention drops to sdpa — so a box missing
 * them looks healthy while quietly producing worse output. This is the narrow
 * repair: the same pip lines install-comfy.sh would run, and nothing else. It
 * deliberately does not re-pin torch or touch custom nodes.
 *
 * Keep GROUPS in step with install-comfy.sh — test/clore-image-features.test.ts
 * fails if a package is in one and not the other.
 */

import { spawn } from "node:child_process";
import { join } from "node:path";

export const DEP_GROUPS = {
	// scripts/tts-visemes.py. Must land in the system python3, which is what
	// tts-synth.py is spawned as — not a sidecar venv.
	visemes: {
		packages: ["faster-whisper", "g2p_en"],
		pipArgs: [],
		prefetch: true,
	},
	// Wan INT8 attention. --no-deps so it cannot pull a different torch/triton
	// over the pinned trio; v1.0.6 is the Triton path a 3090 (sm_86) takes.
	sageattn: {
		packages: ["sageattention==1.0.6"],
		pipArgs: ["--no-deps"],
		prefetch: false,
	},
};

const PREFETCH_PY = `
import os
try:
    import nltk
    for pkg in ("averaged_perceptron_tagger_eng", "averaged_perceptron_tagger", "cmudict"):
        try:
            nltk.download(pkg, quiet=True)
        except Exception as e:
            print(f"[deps-repair] nltk {pkg}: {e}")
except Exception as e:
    print(f"[deps-repair] nltk unavailable: {e}")
try:
    from faster_whisper import WhisperModel
    root = os.environ.get("WORKER_VISEME_WHISPER_DIR") or "/opt/viseme-align"
    name = os.environ.get("WORKER_VISEME_WHISPER_MODEL") or "base.en"
    os.makedirs(root, exist_ok=True)
    WhisperModel(name, device="cpu", compute_type="int8", download_root=root)
    print(f"[deps-repair] viseme aligner ready ({name})")
except Exception as e:
    print(f"[deps-repair] faster-whisper prefetch: {e}")
`;

function run(cmd, args, { input = null, timeoutMs = 900000 } = {}) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		const add = (c) => {
			out += String(c);
			if (out.length > 40000) out = out.slice(-40000);
		};
		child.stdout?.on("data", add);
		child.stderr?.on("data", add);
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ ok: false, log: `${out}\n${e.message}`.trim() });
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({ ok: code === 0, log: out.trim().slice(-4000) });
		});
		if (input != null) child.stdin?.end(input);
		else child.stdin?.end();
	});
}

const PY = () => process.env.COMFY_PYTHON || "python3";

/** Is the import actually resolvable by the interpreter tts-synth.py runs as? */
export async function depStatus() {
	const r = await run(
		PY(),
		[
			"-c",
			"import importlib.util as u,json;print(json.dumps({m:u.find_spec(m) is not None for m in ['faster_whisper','g2p_en','sageattention']}))",
		],
		{ timeoutMs: 60000 },
	);
	try {
		return JSON.parse(r.log.trim().split("\n").pop());
	} catch {
		return { error: r.log.slice(-400) };
	}
}

export async function repairComfyDeps(groups) {
	const wanted = (groups?.length ? groups : Object.keys(DEP_GROUPS)).filter(
		(g) => g in DEP_GROUPS,
	);
	if (!wanted.length) throw new Error("no known dep group requested");
	const steps = [];
	for (const name of wanted) {
		const g = DEP_GROUPS[name];
		if (g.script) {
			const r = await run("bash", [join(process.cwd(), "scripts", g.script)]);
			steps.push({ group: name, step: "script", ...r });
			continue;
		}
		const r = await run(PY(), [
			"-m",
			"pip",
			"install",
			"--break-system-packages",
			"--no-cache-dir",
			...g.pipArgs,
			...g.packages,
		]);
		steps.push({ group: name, step: "pip", ...r });
		// A failed pip makes the prefetch pointless, and its import error is
		// noisier than the pip error we already have.
		if (r.ok && g.prefetch) {
			steps.push({
				group: name,
				step: "prefetch",
				...(await run(PY(), ["-"], { input: PREFETCH_PY })),
			});
		}
	}
	return { ok: steps.every((s) => s.ok), steps, deps: await depStatus() };
}
