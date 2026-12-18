import assert from "node:assert/strict";
import { parseShotstackTemplateList } from "../lib/template/list";

// Generate-tab list parser: the ShotStack routes return a raw array.
// `{ templates }` / `{ data }` wrappers must also work so a shape mismatch
// cannot empty the picker.
{
	const rows = [
		{ id: "tpl_a", name: "New Pipeline — 9:16" },
		{ id: "tpl_b", name: "" },
		{ name: "no-id" },
	];
	assert.deepEqual(parseShotstackTemplateList(rows), [
		{ id: "tpl_a", name: "New Pipeline — 9:16" },
		{ id: "tpl_b", name: "Untitled template" },
	]);
	assert.deepEqual(parseShotstackTemplateList({ templates: rows }), [
		{ id: "tpl_a", name: "New Pipeline — 9:16" },
		{ id: "tpl_b", name: "Untitled template" },
	]);
	assert.deepEqual(parseShotstackTemplateList({ data: [rows[0]] }), [
		{ id: "tpl_a", name: "New Pipeline — 9:16" },
	]);
	assert.deepEqual(parseShotstackTemplateList({ templates: undefined }), []);
	assert.deepEqual(parseShotstackTemplateList(null), []);
	assert.deepEqual(
		parseShotstackTemplateList([
			{ id: "tpl_c", name: "Mine", is_builtin: false, user_id: "user-1" },
			{ id: "tpl_d", name: "Starter", is_builtin: true, user_id: null },
		]),
		[
			{ id: "tpl_c", name: "Mine", is_builtin: false, user_id: "user-1" },
			{ id: "tpl_d", name: "Starter", is_builtin: true, user_id: null },
		],
	);
}

console.log("shotstack-template-list.test.ts ok");
