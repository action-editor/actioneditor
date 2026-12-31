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
import { localTranslateReady, translateEnvNow, translateProgramInstalled, translateText } from "./translate-local.mjs";

export const TRANSLATE_TEXT_MAX = 8000;

/** The one tool a machine's loop runs as a translation: a HighLevel workflow's step (lib/fleet/machine-translate.ts). */
export const TRANSLATE_JOB_TOOL = "translate";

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

/** How long a job waits for the program that runs the models. A machine that has just started fetches it (scripts/load-after-boot.sh). */
const PROGRAM_WAIT = { forMs: 10 * 60_000, everyMs: 2_000 };

/**
 * A translation as a job of this machine: `args.text`, written in `args.source`, in each of
 * `args.languages`, one after another. Answers `{ results: [{ language, text }] }`, or throws when one
 * of them fails: a step that asked for three languages is not given two.
 *
 * A machine is often started for the job itself. The job then waits for the program alone and fetches the
 * models it needs, where /control/translate says that this machine cannot translate yet.
 *
 * `settingUp` is called while it waits, and `before` before each language and each of its sentences: `done` languages
 * out of `total`, and `part` of this one, from 0 to 1. Either stops the job by throwing (a cancelled one).
 * @param {{ text?: unknown, source?: unknown, languages?: unknown }} args
 * @param {{ settingUp?: () => unknown, before?: (at: { done: number, total: number, part: number }) => unknown, env?: Record<string, string | undefined>, exists?: (path: string) => boolean, translate?: (input: any, env: any, before?: (part: number) => unknown) => Promise<string>, wait?: { forMs: number, everyMs: number } }} [options]
 */
export async function runTranslateJob(args, { settingUp, before, env = process.env, exists = existsSync, translate = translateText, wait = PROGRAM_WAIT } = {}) {
	const languages = [...new Set(Array.isArray(args?.languages) ? args.languages.map(String) : [])];
	if (languages.length === 0) throw new Error("This translation names no language.");
	const inputs = languages.map((language) => translateRequest({ text: args.text, source: args.source, target: language }));
	if (inputs.includes(null)) throw new Error("This translation is missing its text or a language.");
	for (const until = Date.now() + wait.forMs; !translateProgramInstalled(env, exists); ) {
		if (Date.now() >= until) throw new Error("This machine cannot translate yet.");
		settingUp?.();
		await new Promise((next) => setTimeout(next, wait.everyMs));
	}
	const results = [];
	for (const input of inputs) {
		const at = (part) => before?.({ done: results.length, total: inputs.length, part });
		at(0);
		results.push({ language: input.target, text: (await translate(input, translateEnvNow(input, env, exists), at)).trim() });
	}
	return { results };
}
