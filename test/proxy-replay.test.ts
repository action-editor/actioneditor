import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ReplayRow, replay } from "./proxy-replay-table";

test("proxy.ts answers every host and path in the table as recorded", async () => {
	const recorded = JSON.parse(readFileSync(new URL("./fixtures/proxy-replay.json", import.meta.url), "utf8")) as ReplayRow[];
	const now = await replay();
	assert.equal(now.length, recorded.length, "same table");
	const byKey = new Map(recorded.map((r) => [r.key, r]));
	const changed = now.filter((r) => JSON.stringify(r) !== JSON.stringify(byKey.get(r.key)));
	assert.deepEqual(changed, [], "no answer changed");
});
