#!/usr/bin/env node
/**
 * Runs the unit tests several at a time.
 *
 *   node scripts/test-unit-lanes.mjs        one lane per processor (8 at most)
 *   node scripts/test-unit-lanes.mjs 4      four lanes
 *
 * `pnpm test:unit` runs the same steps one after another and stops at the
 * first that fails. In order they take longer than CI's time limit, so CI runs
 * this instead. It reads the steps from the `test:unit` script in package.json,
 * so the list of tests stays in one place.
 *
 * Every step runs, whatever fails. A step that failed is run once more alone
 * before it counts: two tests reaching for the same port or file at once is
 * not a failure of either. The output of each step that still fails is
 * printed, and the exit code is 1.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** How long one step may run before it is stopped and counted as failed. */
const STEP_TIMEOUT_MS = 10 * 60_000;
/** How much of a failed step's output is printed, from its end. */
const OUTPUT_TAIL_LINES = 60;

const chain = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["test:unit"];
const steps = chain.split(" && ").map((step) => step.trim());

// `export NAME=value` steps set the environment of every step after them; here, of every step.
const env = { ...process.env, PATH: `${path.join(ROOT, "node_modules", ".bin")}${path.delimiter}${process.env.PATH ?? ""}` };
const commands = [];
for (const step of steps) {
	const exported = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(step);
	if (exported) env[exported[1]] = exported[2];
	else commands.push(step);
}

const asked = Number.parseInt(process.argv[2] ?? "", 10);
const lanes = Math.max(1, Number.isFinite(asked) && asked > 0 ? asked : Math.min(availableParallelism(), 8));

/** Runs one step; resolves with its exit code, output and time taken. */
function run(command) {
	return new Promise((resolve) => {
		const started = Date.now();
		const chunks = [];
		const child = spawn(command, { cwd: ROOT, env, shell: true, stdio: ["ignore", "pipe", "pipe"] });
		const timer = setTimeout(() => {
			chunks.push(Buffer.from(`\nStopped: no result after ${STEP_TIMEOUT_MS / 60_000} minutes.\n`));
			child.kill("SIGKILL");
		}, STEP_TIMEOUT_MS);
		child.stdout.on("data", (chunk) => chunks.push(chunk));
		child.stderr.on("data", (chunk) => chunks.push(chunk));
		const done = (code) => {
			clearTimeout(timer);
			resolve({ command, code, output: Buffer.concat(chunks).toString("utf8"), seconds: (Date.now() - started) / 1000 });
		};
		child.on("error", (error) => {
			chunks.push(Buffer.from(String(error)));
			done(1);
		});
		child.on("close", (code) => done(code ?? 1));
	});
}

const started = Date.now();
console.log(`${commands.length} steps in ${lanes} lane${lanes === 1 ? "" : "s"}…`);

const results = [];
let next = 0;
await Promise.all(
	Array.from({ length: lanes }, async () => {
		while (next < commands.length) {
			const command = commands[next++];
			const result = await run(command);
			results.push(result);
			if (result.code !== 0) console.log(`failed beside others, to be run alone: ${command}`);
		}
	}),
);

const failed = [];
for (const first of results.filter((result) => result.code !== 0)) {
	const again = await run(first.command);
	if (again.code === 0) console.log(`passed alone: ${first.command}`);
	else failed.push(again);
}

for (const result of failed) {
	const lines = result.output.trimEnd().split("\n");
	console.log(`\n--- FAILED (exit ${result.code}): ${result.command}`);
	if (lines.length > OUTPUT_TAIL_LINES) console.log(`… ${lines.length - OUTPUT_TAIL_LINES} lines above …`);
	console.log(lines.slice(-OUTPUT_TAIL_LINES).join("\n"));
}

const slowest = [...results].sort((a, b) => b.seconds - a.seconds).slice(0, 5);
console.log(`\nSlowest: ${slowest.map((result) => `${result.command.split(" ").pop()} ${Math.round(result.seconds)}s`).join(", ")}`);
const seconds = Math.round((Date.now() - started) / 1000);
if (failed.length) {
	console.log(`${failed.length} of ${commands.length} steps failed (${seconds}s):`);
	for (const result of failed) console.log(`  ${result.command}`);
	process.exit(1);
}
console.log(`All ${commands.length} steps passed (${seconds}s).`);
