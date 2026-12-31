import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaIndex } from "./helpers/schema-sql";

/**
 * The mcp_jobs scan indexes, as supabase/schema.sql has them: each one's column
 * list and partial predicate, and the queries those predicates are there for.
 */

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const INDEXES = [
	{ name: "idx_mcp_jobs_pending_tool_order", on: `("tool", "queue_position", "created_at")`, where: `("status" = 'pending'::"text")` },
	{ name: "idx_mcp_jobs_pending_created", on: `("created_at")`, where: `("status" = 'pending'::"text")` },
	{ name: "idx_mcp_jobs_error_recent", on: `("updated_at")`, where: `("status" = 'error'::"text")` },
	{ name: "idx_mcp_jobs_running_tool", on: `("tool", "updated_at")`, where: `("status" = 'running'::"text")` },
	{ name: "idx_mcp_jobs_parent", on: `((("args" ->> '__parentJobId'::"text")))`, where: `(("args" ->> '__parentJobId'::"text") IS NOT NULL)` },
	{ name: "idx_mcp_jobs_batch", on: `((("args" ->> '__batchId'::"text")))`, where: `(("args" ->> '__batchId'::"text") IS NOT NULL)` },
] as const;

test("each scan index is on its column list, with its partial predicate", () => {
	for (const index of INDEXES) {
		assert.equal(
			schemaIndex(index.name),
			`CREATE INDEX "${index.name}" ON "public"."mcp_jobs" USING "btree" ${index.on} WHERE ${index.where};`,
			`missing or changed: ${index.name}`,
		);
	}
});

test("the served queries still have the shape the predicates rely on", () => {
	// is not null on args->>'__parentJobId' is proved by PostgREST's ->> equality.
	assert.match(read("app/api/worker/jobs/route.ts"), /\.eq\("args->>__parentJobId", body\.jobId\)/);
	assert.match(read("lib/mcp/job-cancel.ts"), /\.eq\("args->>__parentJobId", opts\.jobId\)/);
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /let rows = supabase\.from\("mcp_jobs"\)\.select\("[^"]+"\)\.eq\("status", "pending"\);/);
	assert.match(pending, /: rows\.order\("queue_position", \{ ascending: true, nullsFirst: false \}\)\.order\("created_at", \{ ascending: true \}\);/);
	assert.match(read("lib/mcp/job-staleness.ts"), /\.eq\("status", "error"\)\s*\.gte\("updated_at", errorSince\)/);
	assert.match(pending, /\.eq\("status", "running"\)\s*\.in\("tool", \[\.\.\.SALAD_TRANSCRIBE_TOOLS, \.\.\.SALAD_VISION_TOOLS\]\)/);
});
