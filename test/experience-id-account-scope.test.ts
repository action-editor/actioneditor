/**
 * Links, product lab, inspiration, livestream, AI Director chats and the
 * per-install settings take no experience id from a caller: rows are scoped
 * by owner or shares. The experience_id columns
 * were dropped 2026-11-30, and nothing writes them.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inspirationTools } from "../lib/mcp/tools/inspiration";
import { linkTools } from "../lib/mcp/tools/links";
import { livestreamTools } from "../lib/mcp/tools/livestream";
import { productLabTools } from "../lib/mcp/tools/product-lab";

const ROOT = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("per-install settings are retired: every account gets the full editor, with no campaign allowlist", () => {
	for (const gone of [
		"lib/experience-settings.ts",
		"app/api/experience-campaigns/route.ts",
		"app/(workspace)/workspace/settings/settings-client.tsx",
		"packages/actioneditor-editor/editor/settings/ExperiencePanel.tsx",
		// The read-only GET kept for old tabs (it answered isWhopAdmin) went with Whop.
		"app/api/experience-settings/route.ts",
	]) {
		assert.ok(!existsSync(join(ROOT, gone)), `${gone} is removed`);
	}
	assert.doesNotMatch(read("packages/actioneditor-editor/editor/settings/SettingsDialog.tsx"), /ExperiencePanel|settings-tab-experience/);
	assert.doesNotMatch(read("src/routes/workspace/settings/index.tsx"), /params|experienceId|getExperienceMode/);
	// The Available/Busy bar shows for every account, as it did in the full editor.
	const layout = read("src/routes/workspace/route.tsx");
	assert.doesNotMatch(layout, /getExperienceMode|experienceMode|params/);
	assert.match(layout, /^\s*<AutomationStatusBar userId=\{internalUserId\} \/>$/m, "rendered with no condition");
});

test("the minimal clipper surface is gone: no mode in the store, the editor or the tours", () => {
	for (const gone of [
		"packages/actioneditor-editor/editor/minimal/CampaignClipperView.tsx",
		"packages/actioneditor-editor/editor/minimal/CampaignDetail.tsx",
		"packages/actioneditor-editor/editor/minimal/CampaignEditForm.tsx",
		"packages/actioneditor-editor/editor/minimal/CampaignOverview.tsx",
		"packages/actioneditor-editor/editor/minimal/CampaignRail.tsx",
		"packages/actioneditor-editor/editor/minimal/CampaignSourcesPanel.tsx",
		"packages/actioneditor-editor/editor/minimal/ClipSpecFields.tsx",
		"packages/actioneditor-editor/editor/minimal/format.ts",
		"packages/actioneditor-editor/editor/minimal/uploadCampaignFile.ts",
		"packages/actioneditor-editor/editor/minimal/useMinimalCampaigns.ts",
		"packages/actioneditor-editor/editor/SubmissionsPanel.tsx",
		"packages/actioneditor-editor/tour/tour-hub-steps/minimal-clipper-steps.ts",
		"packages/actioneditor-editor/tour/tour-hub-steps/experience-mode-steps.ts",
	]) {
		assert.ok(!existsSync(join(ROOT, gone)), `${gone} is removed`);
	}
	const editor = read("packages/actioneditor-editor/editor/EditorInterface.tsx");
	assert.doesNotMatch(editor, /experienceMode|isWhopAdmin|\/api\/experience-settings|CampaignClipperView|\.\/minimal\//);
	assert.doesNotMatch(read("packages/actioneditor-editor/stores/ui-store.ts"), /experienceMode|ExperienceMode|isWhopAdmin|setIsWhopAdmin/);
	// Tours are filtered by route alone; none is kept for, or hidden from, a mode.
	assert.doesNotMatch(read("packages/actioneditor-editor/tour/createTour.ts"), /matchesTourMode|experienceMode|modes\??:/);
	assert.doesNotMatch(read("packages/actioneditor-editor/tour/TourHub.tsx"), /matchesTourMode|experienceMode/);
	assert.doesNotMatch(read("packages/actioneditor-editor/editor/EditorTourProvider.tsx"), /minimalClipperTour|experienceModeTour/);
});

test("the tools in this area neither list nor read an experience id", () => {
	for (const tool of [...inspirationTools, ...linkTools, ...livestreamTools, ...productLabTools]) {
		const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
		assert.ok(!("experienceId" in (schema.properties ?? {})), `${tool.name} lists experienceId`);
		assert.ok(!(schema.required ?? []).includes("experienceId"), `${tool.name} requires experienceId`);
		assert.doesNotMatch(String(tool.description ?? ""), /experienceId/, `${tool.name} describes experienceId`);
	}
	for (const file of ["inspiration", "links", "livestream", "product-lab"]) {
		const src = read(`lib/mcp/tools/${file}.ts`);
		assert.doesNotMatch(src, /args\.experienceId|optString\(args, "experienceId"\)|experience_campaigns|\.eq\("experience_id"/, file);
	}
});

test("AI Director chats belong to their owner; no experience column is written", () => {
	const route = read("app/api/ai-director-chats/route.ts");
	assert.doesNotMatch(route, /experienceId|experience_id/);
	assert.match(route, /\.eq\("owner_user_id", userId\)/, "the list is the caller's own chats");
	const access = read("lib/ai-director/chat-access.ts");
	assert.doesNotMatch(access, /experience_id|newChatRow/, "access checks neither read nor write the column");
	for (const client of ["lib/ai-director/chat-store.ts", "lib/ai-director/storyboard-draft.ts"]) {
		const src = read(client);
		assert.doesNotMatch(src, /new URLSearchParams\(\{ experienceId|experienceId: opts\.experienceId|body: JSON\.stringify\(params\)/, client);
	}
});
