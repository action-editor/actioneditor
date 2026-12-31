/**
 * The money rules of paid runs live in database functions, which no unit test can run. test/sql/run.sh runs them on a
 * throwaway Postgres and keeps a mark of what passed. A function or a table that was changed since has to pass there again.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECKED, marks } from "./sql/checked.mjs";

test("the database functions and tables of paid runs are the ones test/sql/run.sh saw pass", () => {
	assert.deepEqual(marks(), JSON.parse(readFileSync(CHECKED, "utf8")), "something changed: run test/sql/run.sh, which checks them and writes test/sql/checked.json");
});
