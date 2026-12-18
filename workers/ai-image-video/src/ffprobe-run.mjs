/**
 * ffprobe for the box code. A box runs the real one. The desktop app's FFmpeg
 * is built without it, so its job host (desktop/src/comfy-jobs-host.ts) sets
 * EC_FFPROBE_SCRIPT to a stand-in that answers the same questions from
 * `ffmpeg -i` (lib/desktop/node/ffprobe-lite.cjs), run with the app's own
 * Node (Electron as Node).
 */
import { spawn } from "node:child_process";

/** spawn("ffprobe", args, opts), or the stand-in when one is set. */
export function spawnFfprobe(args, opts = {}) {
	const script = process.env.EC_FFPROBE_SCRIPT;
	if (!script) return spawn("ffprobe", args, opts);
	return spawn(process.env.EC_FFPROBE_NODE || process.execPath, [script, ...args], {
		...opts,
		env: { ...(opts.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" },
	});
}
