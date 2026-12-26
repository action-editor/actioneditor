/**
 * Progress lines from boxes, the server and lib arrive in English and are
 * translated at display by lib/i18n/status-messages.ts. Every template must
 * give its own English back (source line → key + values → English message),
 * so a line that matches is never shown changed in English, and each key it
 * names must exist. Also: the email hints' English in statusText matches
 * lib/email/hints.ts, which the tests and other callers still read.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTranslator } from "use-intl";
import { EMAIL_PROBLEM_TEXT, emailFieldProblem, emailFieldProblemCode } from "../lib/email/hints";
import {
	STATUS_MESSAGE_TEMPLATES,
	statusMessageLine,
	translateStatusLine,
	VISION_PROGRESS_TEMPLATES,
	visionProgressLine,
} from "../lib/i18n/status-messages";

const read = (area: string) =>
	JSON.parse(readFileSync(path.join(process.cwd(), "lib/i18n/messages/en", `${area}.json`), "utf8")) as Record<string, unknown>;

const statusText = createTranslator({ locale: "en", messages: { statusText: read("statusText") } as never, namespace: "statusText.messages" as never });
const workProgress = createTranslator({
	locale: "en",
	messages: { workProgress: read("workProgress") } as never,
	namespace: "workProgress.vision.progress" as never,
});

/** The English the UI would show for a line: the same path as useWorkLabels().message. */
const english = (line: string) =>
	translateStatusLine(line, (piece) => {
		const status = statusMessageLine(piece);
		if (status) return (statusText as (k: string, v: unknown) => string)(status.key, status.values);
		const vision = visionProgressLine(piece);
		return vision ? (workProgress as (k: string, v: unknown) => string)(vision.key, vision.values) : null;
	});

test("every status template matches its example and formats back to it", () => {
	const keys = new Set<string>();
	for (const { key, example } of STATUS_MESSAGE_TEMPLATES) {
		assert.ok(!keys.has(key), `duplicate key ${key}`);
		keys.add(key);
		const line = statusMessageLine(example);
		assert.equal(line?.key, key, `"${example}" should match ${key}, got ${line?.key}`);
		assert.equal(english(example), example);
	}
	const messages = (read("statusText") as { messages: Record<string, string> }).messages;
	assert.deepEqual(Object.keys(messages).sort(), [...keys].sort(), "statusText.messages keys match the templates");
});

test("every line a clip-ideas run shows has a template", () => {
	const run = readFileSync("packages/actioneditor-editor/services/clip-ideas-browser-run.ts", "utf8");
	const lines = [...run.matchAll(/say\(\s*"[a-z]+",\s*(?:speechless \? )?("[^"]+"|`[^`]+`)(?: : ("[^"]+"))?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean);
	assert.ok(lines.length >= 12, `found ${lines.length}`);
	const bridge = readFileSync("app/(embeds)/worker/worker-bridge.ts", "utf8");
	lines.push(...[...bridge.matchAll(/report\(\{ phase: "model", message: ("[^"]+") \}\)/g)].map((m) => m[1]));
	for (const quoted of lines) {
		// A number stands where the code puts one.
		const line = quoted.slice(1, -1).replace(/\$\{[^}]+\}/g, "3");
		assert.ok(statusMessageLine(line), `no template for "${line}"`);
		assert.equal(english(line), line);
	}
});

test("every vision progress template matches its example and formats back to it", () => {
	for (const { key, example } of VISION_PROGRESS_TEMPLATES) {
		assert.equal(statusMessageLine(example), null, `"${example}" is taken by a status template first`);
		assert.equal(visionProgressLine(example)?.key, key);
		assert.equal(english(example), example);
	}
});

test("lines are read part by part around ·, and unknown parts are kept", () => {
	for (const line of [
		"Cloud · Chunk 2 of 5",
		"Local Browser · Captions added from the transcript",
		"Reading on-screen text · still working (4)",
		"clip.mp4 · Indexing still 3 of 40",
		"Counting the people (2m 05s)",
		"Something no template knows",
	]) {
		assert.equal(english(line), line);
	}
	assert.equal(translateStatusLine("Cloud · Chunk 2 of 5", (p) => (p === "Cloud" ? "Nube" : null)), "Nube · Chunk 2 of 5");
});

test("email hints: codes, and the English matches statusText.emailHints", () => {
	assert.equal(emailFieldProblemCode("jane.gmail.com"), "missingAt");
	assert.equal(emailFieldProblemCode("jane@gmail.com"), null);
	assert.equal(emailFieldProblem("ja ne@gmail.com"), EMAIL_PROBLEM_TEXT.spaces);
	assert.deepEqual((read("statusText") as { emailHints: Record<string, string> }).emailHints, EMAIL_PROBLEM_TEXT);
});
