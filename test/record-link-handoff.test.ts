/**
 * A record link is the one handoff that produces something the agent then has to
 * *use*: a take it never sees. Two things make that loop work rather than
 * dead-end — the finished file gets bound to the pipeline/project the link was
 * minted for, and there is a read path back to its URL.
 *
 * The voice-clone variant adds a third: a sample that is too short doesn't fail
 * at record time, it fails inside the clone minutes later. So the page refuses
 * the short take instead of accepting it politely.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handoffTools } from "../lib/mcp/tools/handoff";
import { mintRecorderToken, verifyRecorderToken } from "../lib/recorder/auth";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const recordLink = handoffTools.find((t) => t.name === "account_record_link");
const recordings = handoffTools.find((t) => t.name === "account_recordings");

/** The tools sign with this; tests need it set to mint anything. */
function withSecret<T>(fn: () => T): T {
	const prev = process.env.WORKER_TOKEN_SECRET;
	process.env.WORKER_TOKEN_SECRET = "test-secret";
	try {
		return fn();
	} finally {
		if (prev === undefined) delete process.env.WORKER_TOKEN_SECRET;
		else process.env.WORKER_TOKEN_SECRET = prev;
	}
}

test("where the take lands is signed, not passed in the URL", () => {
	// The link goes to a person, who can edit it. If the pipeline id rode in the
	// query string, anyone holding a link could write into any pipeline.
	const claims = withSecret(() => {
		const token = mintRecorderToken({
			userId: "user-1",
			projectId: "proj-1",
			pipelineId: "pipe-1",
			folderId: "folder-1",
			voiceClone: true,
		});
		return verifyRecorderToken(token);
	});
	assert.ok(claims);
	assert.equal(claims?.pipelineId, "pipe-1");
	assert.equal(claims?.voiceClone, true);
	assert.equal(
		claims?.purpose,
		"recorder",
		"still only valid on the recorder route",
	);

	const complete = read("app/api/recorder/complete/route.ts");
	assert.ok(
		/verifyRecorderToken\(/.test(complete),
		"the completion call verifies before it writes",
	);
	assert.ok(
		/claims\.pipelineId/.test(complete) && !/body\.pipelineId/.test(complete),
		"and takes the destination from the claims, never the body",
	);
	assert.ok(
		/pipeline\.user_id === claims\.userId/.test(complete),
		"a pipeline that isn't the token holder's is left alone",
	);
	assert.ok(
		/normalizeSelectedFileSource\("HighLevel", "HighLevel"/.test(complete),
		"selection uses the canonical SharedStorage key the Sources tab matches",
	);
});

test("a pipeline the caller cannot edit cannot be a recording destination", () => {
	const tools = read("lib/mcp/tools/handoff.ts");
	const recordSection = tools.slice(
		tools.indexOf('name: "account_record_link"'),
		tools.indexOf('name: "account_upload_links"'),
	);
	assert.ok(
		/assertPipelineEditable\(ctx, pipelineId\)/.test(recordSection),
		"the record link checks access the way the upload link does",
	);
	const props = recordLink?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.ok(props.pipelineId, "pipelineId is declared");
	assert.match(String(props.pipelineId.description), /editor access/i);
});

test("the voice-clone constraint is applied by the server, not requested of the page", () => {
	const authorize = read("app/(embeds)/recorder/authorize/route.ts");
	assert.ok(
		/if \(claims\.voiceClone\) \{[\s\S]{0,220}set\("purpose", "voice-clone"\)[\s\S]{0,120}set\("modes", "mic"\)/.test(
			authorize,
		),
		"the flag and the mic-only narrowing both come from the signed claims",
	);
	assert.ok(
		authorize.indexOf('params.get("modes")') <
			authorize.indexOf('set("modes", "mic")'),
		"so a modes= in the link cannot widen a clone link into a screen capture",
	);

	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/params\.get\("purpose"\) === "voice-clone"/.test(page),
		"the page reads the purpose the authorize route set",
	);
	assert.ok(
		/if \(forClone\) return;/.test(page),
		"and the mode toggles are inert in clone mode",
	);
	assert.ok(
		/if \(forClone && mode !== "mic"\) return null;/.test(page),
		"with the other sources not even offered",
	);
});

test("a take too short to clone from is refused while they can still fix it", () => {
	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/MIN_CLONE_TAKE_MS = 12_000/.test(page),
		"the minimum is a named constant with the reason attached",
	);
	assert.ok(
		/it fails\s+\* inside the clone/.test(page),
		"and the comment says where the failure lands otherwise",
	);
	// Two guards: the button is disabled, and stopRecording re-checks — an
	// onended from a dropped track must not slip a 3-second sample through.
	assert.ok(
		/disabled=\{forClone && elapsed < MIN_CLONE_TAKE_MS\}/.test(page),
		"the stop button is disabled until the take is long enough",
	);
	assert.ok(
		/if \(forClone && Date\.now\(\) - startTimeRef\.current < MIN_CLONE_TAKE_MS\) return;/.test(
			page,
		),
		"and stopRecording enforces it independently of the button",
	);
	assert.ok(
		/t\("keepTalking", \{ seconds: Math\.ceil\(\(MIN_CLONE_TAKE_MS - elapsed\) \/ 1000\) \}\)/.test(
			page,
		) &&
			/"keepTalking": "Keep talking — \{seconds\}s to go"/.test(
				read("lib/i18n/messages/en/publicPages.json"),
			),
		"the user is told how much longer, not just blocked",
	);
	// And the tool says the same number, so the agent's instructions match the UI.
	assert.match(String(recordLink?.description), /12 seconds/);
});

test("a saved take is reported back so it can be attached", () => {
	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/reportCompletion\(\s*meta\.filename,/.test(page),
		"the page reports each saved take",
	);
	assert.ok(
		/await persistToProject\([\s\S]{0,200}await reportCompletion\(/.test(page),
		"after the library and project writes, so the URL exists to report",
	);
	assert.ok(
		/console\.warn\("\[Recorder\] Completion report failed:/.test(page),
		"and a failed report doesn't lose the recording",
	);
});

test("the recording can be found again, which is what closes the clone loop", async () => {
	assert.ok(recordings, "account_recordings exists");
	assert.equal(recordings?.runtime, "server");
	const props = recordings?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.deepEqual(props.kind.enum, ["recording", "voice-clone-sample", "any"]);
	assert.match(
		String(recordings?.description),
		/ai_create_cloned_voice/,
		"the description names what the URL is for",
	);
	assert.match(
		String(recordings?.description),
		/haven't finished/i,
		"and says an empty list is 'not yet', not 'failed'",
	);

	// The clone kind exists because the completion call stamps it.
	const complete = read("app/api/recorder/complete/route.ts");
	assert.ok(
		/kind: claims\.voiceClone \? "voice-clone-sample" : "recording"/.test(
			complete,
		),
		"so a clone sample is findable without trawling every recording",
	);

	// Deleted objects are not offered as somewhere to read audio from.
	const filters: string[] = [];
	const query: Record<string, unknown> = {};
	for (const m of ["select", "eq", "is", "in", "gte", "order"]) {
		query[m] = (...args: unknown[]) => {
			filters.push(`${m}:${JSON.stringify(args[0])}`);
			return query;
		};
	}
	query.limit = () => Promise.resolve({ data: [], error: null });
	const out = (await recordings?.handler?.({ kind: "voice-clone-sample" }, {
		userId: "user-1",
		supabase: { from: () => query } as never,
	} as never)) as Record<string, unknown>;
	assert.deepEqual(out.recordings, []);
	assert.match(String(out.note), /Nothing recorded yet/);
	assert.ok(
		filters.includes('is:"deleted_at"'),
		"deleted objects are excluded",
	);
	assert.ok(filters.includes('eq:"user_id"'), "and it is scoped to the caller");
});
