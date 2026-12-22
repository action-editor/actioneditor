import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	ghlContextQs,
	ghlLocationAccessDecision,
} from "../lib/ghl/ext-helpers";
import { isPlaceholderGhlToken } from "../lib/ghl/location-activation";
import { serializeSessionCookie } from "../lib/ghl/sso";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

test("canConnectSocialAccounts is the plan's social limit — never has_upgraded or a trial", () => {
	const entitlement = read("lib/posting/connect-entitlement.ts");
	assert.match(entitlement, /checkSocialConnectQuota/);
	assert.equal(entitlement.includes("has_upgraded:"), false);
	assert.doesNotMatch(entitlement, /trial/i);
	// The connect route checks the plan's social limit itself (lib/posting/connect-quota.ts).
	assert.match(read("app/api/social-connections/route.ts"), /checkSocialConnectQuota/);
	assert.match(read("src/routes/connect/$userId/route.tsx"), /canConnectSocialAccounts/);
	assert.match(
		read("packages/actioneditor-editor/editor/SocialAccountsPanel.tsx"),
		/canConnectSocial/,
	);
});

test("GHL session gate: cookie + access; location only when rows exist", () => {
	assert.equal(
		ghlLocationAccessDecision({
			hasContextIds: true,
			connectionCount: 0,
			userHasAccess: false,
		}),
		"ok",
	);
	assert.equal(
		ghlLocationAccessDecision({
			hasContextIds: true,
			connectionCount: 2,
			userHasAccess: false,
		}),
		"forbidden_location",
	);
	assert.equal(
		ghlLocationAccessDecision({
			hasContextIds: true,
			connectionCount: 2,
			userHasAccess: true,
		}),
		"ok",
	);
	const media = read("src/routes/ext/media/index.tsx");
	const editor = read("src/routes/ext/media/editor/$templateId.tsx");
	const settings = read("app/(embeds)/ext/settings/page.tsx");
	assert.match(media, /requireGhlEditorSession/);
	assert.match(editor, /requireGhlEditorSession/);
	assert.equal(settings.includes("requireGhlEditorSession"), false);
});

test("the editor asks the guest check, not an id, whether someone is signed in", () => {
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineSidebar.tsx"),
		/sessionMode === "guest"/,
	);
	// Inspiration libraries belong to accounts: the panel sends no experience id.
	assert.doesNotMatch(
		read("packages/actioneditor-editor/editor/InspirationPanel.tsx"),
		/experienceId/,
	);
	// The hook form follows an in-place template switch.
	assert.match(
		read("packages/actioneditor-editor/editor/useEditorPipelineScope.ts"),
		/useEditorTemplateId\(\)/,
	);
	assert.doesNotMatch(
		read("src/routes/ext/media/editor/$templateId.tsx"),
		/experienceId/i,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/inspector/presenter-context.ts"),
		/!getEditorHost\(\)\.storage\.account/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/generate/controls.tsx"),
		/\/api\/ghl\/shotstack-templates/,
	);
	// A cookie plus an experienceId is never enough to list a community's
	// members: the search is the caller's own collaborators, or one account by
	// its complete email (test/share-people-search.test.ts), and a named
	// pipeline or offer must be one the caller edits.
	const members = read("app/api/user/experience-members/route.ts");
	assert.doesNotMatch(members, /searchParams\.get\("experienceId"\)/);
	assert.match(members, /assertPipelineAccess\(supabase, pipelineId, userId, "editor"\)/);
	assert.match(members, /searchShareablePeople\(supabase, userId, q\)/);
	assert.match(
		read("packages/actioneditor-editor/editor/ProjectSwitcher.tsx"),
		/__mediaEditorCreateBlankTemplate/,
	);
});

test("scheduled-posts requires the cookie and ignores query userId", () => {
	const src = read("app/api/ghl/scheduled-posts/route.ts");
	assert.match(src, /readSessionCookie/);
	assert.match(src, /Unauthorized/);
	assert.equal(src.includes("searchParams.get(\"userId\")"), false);
});

test("Pulse following APIs are cookie-auth and icons open externally", () => {
	assert.match(read("app/api/following/route.ts"), /readSessionCookie/);
	assert.match(read("app/api/following/[id]/route.ts"), /readSessionCookie/);
	assert.match(
		read("packages/actioneditor-editor/editor/PulseSocialIcons.tsx"),
		/openExternalUrl/,
	);
	assert.equal(
		read("packages/actioneditor-editor/editor/PulseSocialIcons.tsx").includes(
			'target="_blank"',
		),
		false,
	);
});

test("HighLevel chrome, media entry, MCP, and planner wiring", () => {
	assert.match(read("src/routes/ext/route.tsx"), /GhlChrome/);
	assert.match(read("app/(embeds)/ext/ghl-chrome.tsx"), /inspiration: "1"/);
	assert.match(read("src/routes/ext/media/index.tsx"), /Untitled template/);
	assert.match(
		read("src/routes/ext/media/editor/$templateId.tsx"),
		/projectMediaUrl: "\/api\/library\/media"/,
	);
	assert.match(
		read("src/routes/ext/media/editor/$templateId.tsx"),
		/McpRelayMount/,
	);
	assert.match(read("app/(embeds)/ext/settings/page.tsx"), /GhlMcpCard/);
	// The Social tab is gone: an old HighLevel menu link lands in the editor with its location.
	assert.match(read("src/routes/ext/social.tsx"), /redirect\(\{ href: `\/ext\/media/);
	const firstParty = serializeSessionCookie("signed");
	assert.equal(firstParty.includes("Partitioned"), false);
	assert.match(
		serializeSessionCookie("signed", { partitioned: true }),
		/Partitioned/,
	);
	assert.match(read("app/(embeds)/ext/settings/page.tsx"), /set-active-user/);
	assert.match(read("app/api/ghl/set-active-user/route.ts"), /partitioned: true/);
	assert.equal(isPlaceholderGhlToken("pending-link"), true);
	assert.equal(isPlaceholderGhlToken("tok_live"), false);
});

test("HighLevel context query string keeps the location", () => {
	assert.equal(
		ghlContextQs({ location_id: "L1", company_id: "C1", inspiration: "1" }).includes(
			"location_id=L1",
		),
		true,
	);
});
