/**
 * Projects are gone: no tool or argument names one, an older agent's project
 * id is dropped on the way in, and no app code reads the dropped tables.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ALL_TOOLS, getTool } from "../lib/mcp/registry";
import { describeCorrections, validateToolArgs } from "../lib/mcp/validate-args";

const ROOT = process.cwd();

test("no tool is named after a project and none takes a project id", () => {
	for (const tool of ALL_TOOLS) {
		if (tool.name !== "editor_set_project") {
			assert.doesNotMatch(tool.name, /project/, tool.name);
		}
		const props = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
		for (const key of props) {
			assert.doesNotMatch(key, /^project_?ids?$/i, `${tool.name} takes ${key}`);
		}
	}
});

test("a project id from an older agent is dropped, or read as saveToLibrary where it meant that", () => {
	const browse = getTool("folder_browse");
	assert.ok(browse);
	const dropped = validateToolArgs(browse, { provider: "project", projectId: "p1" });
	assert.ok(dropped.ok);
	assert.equal(dropped.ok && "projectId" in dropped.args, false);
	assert.match(describeCorrections(dropped.ok ? dropped.corrections : []) ?? "", /projects were removed/);

	const generate = getTool("editor_generate_image");
	assert.ok(generate);
	const mapped = validateToolArgs(generate, { prompt: "a red door", project_id: "p1" });
	assert.ok(mapped.ok);
	assert.equal(mapped.ok && mapped.args.saveToLibrary, true);
	assert.equal(mapped.ok && "project_id" in mapped.args, false);

	// The id never lands on another id argument as a near miss.
	for (const tool of ALL_TOOLS) {
		const out = validateToolArgs(tool, { projectId: "p1" });
		if (!out.ok) continue;
		for (const [key, value] of Object.entries(out.args)) {
			if (key === "saveToLibrary") continue;
			assert.notEqual(value, "p1", `${tool.name} read projectId as ${key}`);
		}
	}
});

function sourceFiles(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(join(ROOT, dir))) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const rel = `${dir}/${name}`;
		if (statSync(join(ROOT, rel)).isDirectory()) sourceFiles(rel, out);
		else if (/\.(ts|tsx)$/.test(name)) out.push(rel);
	}
	return out;
}

test("no app code reads a dropped project table, column or function", () => {
	const gone =
		/from\("(projects|project_members|project_invites|project_source_videos|project_clip_queue|project_industries|project_platforms|project_monetization|project_member_credit_overrides|project_audit_log|shotstack_template_projects)"\)|default_project_id|source_project_id|origin_project_id|active_project_id:|get_project_storage_bytes|list_user_storage_files_by_project|project_shotstack_spent_this_month|claim_next_project_clip/;
	for (const dir of ["app", "lib", "packages/actioneditor-editor", "components", "scripts"]) {
		for (const file of sourceFiles(dir)) {
			const hit = gone.exec(readFileSync(join(ROOT, file), "utf8"));
			assert.equal(hit, null, `${file} names ${hit?.[0]}`);
		}
	}
});
