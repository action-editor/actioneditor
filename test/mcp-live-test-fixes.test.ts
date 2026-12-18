/**
 * The bugs a live pass over every MCP tool found: one call running three times,
 * sessions parked without their template, and documents nobody could find again.
 *
 *   pnpm exec tsx test/mcp-live-test-fixes.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { answerWithinClientWindow } from "../lib/mcp/client-window";
import {
	createDocumentSource,
	documentRefFromHostedRow,
	findDocumentRef,
	isAllowedDocumentUrl,
} from "../lib/mcp/create-document";

async function main() {
	// The window answers with a handle and the work keeps running.
	{
		let kept: Promise<unknown> | null = null;
		let finish: (v: unknown) => void = () => {};
		const out = await answerWithinClientWindow({
			windowMs: 5,
			start: (announce) => {
				announce("job-1");
				return new Promise((resolve) => {
					finish = resolve;
				});
			},
			keepRunning: (work) => {
				kept = work;
			},
			handle: (jobId) => ({ status: "running", jobId }),
		});
		assert.deepEqual(out, { status: "running", jobId: "job-1" });
		assert.ok(kept, "the function stays open for the work");
		finish("done");
		assert.equal(await kept, "done");
	}
	// A fast call returns its result; a fast failure throws; neither gets a handle.
	{
		const noKeep = () => assert.fail("nothing to keep running");
		const handle = () => assert.fail("no handle for a fast call");
		assert.equal(
			await answerWithinClientWindow({ start: async () => "result", keepRunning: noKeep, handle }),
			"result",
		);
		await assert.rejects(
			answerWithinClientWindow({
				start: async () => {
					throw new Error("boom");
				},
				keepRunning: noKeep,
				handle,
			}),
			/boom/,
		);
	}
	// Past the window with no job row yet: it waits for the id, then answers.
	{
		const out = await answerWithinClientWindow({
			windowMs: 1,
			start: (announce) => {
				setTimeout(() => announce("late-job"), 15);
				return new Promise(() => {});
			},
			keepRunning: () => {},
			handle: (jobId) => jobId,
		});
		assert.equal(out, "late-job");
	}

	// Every retry path claims the job, so one failure cannot run three times.
	{
		const drain = readFileSync("app/api/worker/pending/route.ts", "utf8");
		assert.match(drain, /\.eq\("updated_at", j\.updated_at\)/, "the drain's retry claim is atomic");
		const relay = readFileSync("lib/mcp/relay.ts", "utf8");
		assert.match(relay, /async function claimRetry\(/);
		assert.equal(relay.match(/claimRetry\(supabase, jobId\)/g)?.length, 2, "both relay retries claim first");
	}
	// A parked session names the template it saved, or the next edit finds nothing.
	{
		const idle = readFileSync("packages/actioneditor-editor/services/editor-session-idle.ts", "utf8");
		assert.match(idle, /hibernate\(held\.sessionId, \{\s*templateId: held\.templateId/);
		const client = readFileSync("packages/actioneditor-editor/services/mcp-relay-client.ts", "utf8");
		assert.match(client, /boxSessionPage\s*\? BOX_SESSION_POLL_MS/, "a box session page does not wait 120 s");
	}

	// A document on Supabase has a real id and can be found again.
	{
		process.env.PUBLIC_SUPABASE_URL = "https://api.actioneditor.com";
		const path = "u1/my-files/1-doc.md";
		const url = `https://api.actioneditor.com/storage/v1/object/public/post-media/${path}`;
		const created = await createDocumentSource({
			userId: "u1",
			title: "Doc",
			markdown: "# hi",
			upload: async () => ({ url, supabase: { bucket: "post-media", path } }),
		});
		assert.equal(created.fileId, path);

		assert.ok(isAllowedDocumentUrl(url));
		assert.ok(isAllowedDocumentUrl(url.replace("api.actioneditor.com", "abc.supabase.co")));
		assert.ok(!isAllowedDocumentUrl(`https://evil.example/storage/v1/object/public/post-media/${path}`));
		assert.ok(!isAllowedDocumentUrl("https://api.actioneditor.com/storage/v1/object/public/post-media/u1/secret.md"));
		assert.ok(!isAllowedDocumentUrl(`${url.replace("1-doc.md", "..%2f..%2fx/y")}`));

		const ref = documentRefFromHostedRow({
			url,
			filename: "doc.md",
			content_type: "text/markdown",
			supabase_path: path,
		});
		assert.ok(ref);
		assert.equal(findDocumentRef([ref], { fileId: path })?.url, url);
		assert.equal(findDocumentRef([ref], { fileId: "doc.md" })?.url, url, "an id given out before the fix");
		assert.equal(
			documentRefFromHostedRow({ url, filename: "clip.mp4", content_type: "video/mp4", supabase_path: path }),
			null,
			"only documents",
		);
	}
	console.log("mcp-live-test-fixes: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
