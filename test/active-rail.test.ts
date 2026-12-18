/**
 * The rail's remembered pipeline moved off keys named after the old Whop
 * experience id (2026-11-30). A value saved under the old key is moved, once.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readActiveRail, writeActiveRail } from "../lib/editor/active-rail";

function installStorage(): Map<string, string> {
	const data = new Map<string, string>();
	const storage = {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => void data.set(k, v),
		removeItem: (k: string) => void data.delete(k),
	};
	(globalThis as unknown as { window: unknown }).window = { localStorage: storage };
	return data;
}

test("an account's pipeline saved under the old id key is moved to the new key", () => {
	const data = installStorage();
	data.set("pipeline_active_exp_1TBjBWdmGMbjk4", "pc_old");
	assert.equal(readActiveRail("pipeline", "account"), "pc_old");
	assert.equal(data.get("pipeline_active_account"), "pc_old");
	assert.equal(data.has("pipeline_active_exp_1TBjBWdmGMbjk4"), false);
	assert.equal(readActiveRail("pipeline", "account"), "pc_old");
});

test("the new key wins, and a write clears the old one", () => {
	const data = installStorage();
	data.set("livestream_active_account", "ls_new");
	data.set("livestream_active_exp_1TBjBWdmGMbjk4", "ls_old");
	assert.equal(readActiveRail("livestream", "account"), "ls_new");
	writeActiveRail("livestream", "account", null);
	assert.equal(data.has("livestream_active_account"), false);
	assert.equal(data.has("livestream_active_exp_1TBjBWdmGMbjk4"), false);
});

test("a guest's rail keeps its own key and never reads the account's", () => {
	const data = installStorage();
	data.set("pipeline_active_exp_1TBjBWdmGMbjk4", "pc_account");
	assert.equal(readActiveRail("pipeline", "guest"), null);
	writeActiveRail("pipeline", "guest", "lpipe_1");
	assert.equal(data.get("pipeline_active_guest"), "lpipe_1");
	assert.equal(readActiveRail("pipeline", "guest"), "lpipe_1");
});
