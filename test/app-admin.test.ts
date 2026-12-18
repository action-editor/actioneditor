import assert from "node:assert/strict";
import test from "node:test";
import { adminEmails, isAppAdmin } from "../lib/auth/admin";

test("adminEmails splits, trims and lowercases", () => {
	const set = adminEmails(" Support@ActionEditor.com, ops@example.com ,, ");
	assert.deepEqual([...set].sort(), ["ops@example.com", "support@actioneditor.com"]);
	assert.equal(adminEmails(undefined).size, 0);
	assert.equal(adminEmails("").size, 0);
});

test("isAppAdmin: a listed email", () => {
	const emails = adminEmails("support@actioneditor.com");
	assert.equal(isAppAdmin({ email: "SUPPORT@actioneditor.com" }, emails), true);
	assert.equal(isAppAdmin({ email: "someone@example.com" }, emails), false);
	assert.equal(isAppAdmin({ email: null }, emails), false);
	assert.equal(isAppAdmin(null, emails), false);
	assert.equal(isAppAdmin({ email: "" }, new Set([""])), false);
});
