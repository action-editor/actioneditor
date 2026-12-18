/**
 * A box's answer to the app's translate request (lib/translate-on-fleet.ts):
 * the fleet's /control/translate (rest.mjs) and the vision server's.
 *
 * An image built since translation moved to the app's browser models has
 * transformers.js and the opus-mt / M2M100 weights baked
 * (scripts/install-translate.sh) and translates with them (translate-local.mjs).
 * An older image gets this file through the runtime pack before it is rebuilt;
 * it still has Argos and scripts/translate-script.py, so it keeps answering
 * with those until its next build.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { localTranslateReady, translateText } from "./translate-local.mjs";

export const TRANSLATE_TEXT_MAX = 8000;

/** The request as the app sends it, trimmed to size. Null when a field is missing. */
export function translateRequest(body) {
	const text = String(body?.text ?? "").slice(0, TRANSLATE_TEXT_MAX);
	const source = String(body?.source ?? "").slice(0, 8);
	const target = String(body?.target ?? "").slice(0, 8);
	if (!text.trim() || !source || !target) return null;
	return { text, source, target };
}

/** The Argos script of an image built before the switch: its stdout is the translation. */
function runArgosScript(script, input, timeoutMs, spawnImpl) {
	return new Promise((resolve, reject) => {
		const child = spawnImpl("python3", [script], { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			const text = out.trim();
			if (code === 0 && text) resolve(text);
			else reject(new Error(err.trim().slice(-240) || "This machine cannot translate yet."));
		});
		child.stdin.end(JSON.stringify(input));
	});
}

/**
 * The translation, or a throw with a line the app can show.
 * `legacyScript` is the Argos script path an older image has.
 * @param {{ text: string, source: string, target: string }} input
 * @param {{ legacyScript?: string, env?: Record<string, string | undefined>, exists?: (path: string) => boolean, timeoutMs?: number, spawnImpl?: any, translate?: (input: any, env: any) => Promise<string>, ready?: (env: any, exists: any) => boolean }} [options]
 */
export async function translateOnBox(input, { legacyScript, env = process.env, exists = existsSync, timeoutMs = 120_000, spawnImpl = spawn, translate = translateText, ready = localTranslateReady } = {}) {
	if (ready(env, exists)) {
		return { text: (await translate(input, env)).trim(), engine: "transformers" };
	}
	if (legacyScript && exists(legacyScript)) {
		return { text: await runArgosScript(legacyScript, input, timeoutMs, spawnImpl), engine: "argos" };
	}
	throw new Error("This machine cannot translate yet.");
}
