import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaColumn } from "./helpers/schema-sql";
import { readSource } from "./helpers/read-source";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("actioneditor.com/ opens the guest editor, and PUBLIC_GUEST_EDITOR=0 puts the card back", async () => {
	const { frontDoorPath, guestEditorEnabled } = await import("../sites/action-editor/host");
	delete process.env.PUBLIC_GUEST_EDITOR;
	assert.equal(guestEditorEnabled(), true);
	assert.equal(frontDoorPath(), "/guest");
	process.env.PUBLIC_GUEST_EDITOR = "0";
	assert.equal(guestEditorEnabled(), false);
	assert.equal(frontDoorPath(), "/login");
	delete process.env.PUBLIC_GUEST_EDITOR;
	const proxy = src("proxy.ts");
	assert.match(proxy, /new URL\(frontDoorPath\(\), request\.url\)/);
	// The sign-up card is still served at /login, and links back to the guest editor.
	assert.match(src("src/screens/login.tsx"), /href="\/guest"/);
	const layout = src("src/routes/workspace/route.tsx");
	assert.match(layout, /redirect\(\{\s*href: isActionEditorHost\(host\) && guestEditorEnabled\(\)\s*\? "\/guest"/);
});

test("the guest page needs no session and sends a signed-in account to its own editor", () => {
	// The screen holds the page and what it reads on the server; the route only calls it.
	const page = src("src/screens/guest.tsx");
	for (const file of [page, src("src/routes/guest.{-$templateId}.tsx")]) {
		assert.doesNotMatch(file, /requireExperienceContext|loadEditorBilling|getServiceSupabase/);
	}
	assert.match(page, /internalUserHasEditorAccess\(sessionUserId/);
	assert.match(page, /redirect\(\{ href: "\/app" \}\)/);
	assert.match(page, /notFound\(\)/);
	const client = src("components/guest-editor/guest-editor.tsx");
	assert.match(client, /capabilities=\{\{ features: \[\], enforced: true \}\}/);
	assert.match(client, /guest\n/);
	assert.match(src("components/guest-editor/guest-editor-page.tsx"), /installGuestFetchGuard\(\)/);
	// Media page keeps `from=guest&project=` through its redirect.
	const media = src("src/routes/workspace/media/index.tsx");
	assert.equal(media.match(/\$\{data\.search\}` \}\)/g)?.length, 2);
	assert.match(media, /loader: \(\{ deps \}\) => openEditor\(\{ data: deps \}\)/);
});

test("the fetch guard allows the guest routes, blocks the rest, and can be removed", async () => {
	const { isGuestBlockedUrl } = await import("../components/action-editor-backdrop/guest-fetch-guard");
	const origin = "https://actioneditor.com";
	assert.equal(isGuestBlockedUrl("/api/guest/events", origin), false);
	assert.equal(isGuestBlockedUrl("/api/guest/anything", origin), false);
	assert.equal(isGuestBlockedUrl("/api/entitlements/trial", origin), true);
	assert.equal(isGuestBlockedUrl("/api/source-transcribe/offload", origin), true);
	const guard = src("components/action-editor-backdrop/guest-fetch-guard.ts");
	assert.match(guard, /guest: true/);
	assert.match(guard, /window\.fetch = realFetch;/);
});

test("a guest is asked to sign up, not to upgrade", async () => {
	const { guestFromBody, upgradeFromBody, SIGNUP_COPY } = await import("../lib/plan/upgrade-offers");
	assert.equal(guestFromBody({ error: "x", guest: true }), true);
	assert.equal(guestFromBody({ error: "x" }), false);
	assert.deepEqual(
		upgradeFromBody({ upgrade: { feature: "comfy", signup: { reason: "cloud" } } }),
		{ feature: "comfy", signup: { reason: "cloud" } },
	);
	assert.equal(upgradeFromBody({ upgrade: { feature: "comfy", signup: { reason: "nope" } } })?.signup, undefined);
	for (const reason of ["cloud", "device", "save", "storage", "social", "mobile"] as const) {
		assert.ok(SIGNUP_COPY[reason].length > 20, reason);
	}
	const lock = src("packages/actioneditor-editor/editor/feature-lock.tsx");
	assert.match(lock, /const locked = guest \|\| \(planLocked/);
	assert.match(lock, /if \(guest\) requestSignup\(feature, signupReason\)/);
	assert.match(lock, /\{guest \? "Sign up" : "Upgrade"\}/);
	const listener = src("components/upgrade-required-listener.tsx");
	assert.match(listener, /guestFromBody\(body\)/);
	const dialog = src("components/feature-upgrade-dialog.tsx");
	assert.match(dialog, /t\("signupTitle", \{ title: copy\.title \}\)/);
	assert.match(dialog, /t\("keepEditingAsGuest"\)/);
	const planCopy = src("lib/i18n/messages/en/plans.json");
	assert.match(planCopy, /"signupTitle": "Sign up free for \{title\}"/);
	assert.match(planCopy, /"keepEditingAsGuest": "Keep editing as a guest"/);
	// Transcription never falls back to the cloud for a guest: the reason is shown, with
	// sign-up as a button after it (offerCloudToGuest), not the sign-up prompt.
	assert.match(readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts"), /if \(!getEditorHost\(\)\.compute\.cloud\) \{[\s\S]{0,300}offerCloudToGuest\(deviceFitText\("captionsNotOnDevice"\)\)/);
	assert.match(src("components/transcribe-button.tsx"), /handoff && getEditorHost\(\)\.compute\.cloud \? await beginLocalTranscribeHandoff/);
	assert.match(src("components/transcribe-button.tsx"), /offerCloudToGuest\(t\("couldNotRunOnDevice"\)\);/);
	assert.match(src("lib/i18n/messages/en/pipelineSources.json"), /"couldNotRunOnDevice": "Transcription could not run on this device\."/);
	assert.match(src("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"), /if \(isGuest\) \{\s*offerCloudToGuest\(tp\("transcribeButton\.couldNotRunOnDevice"\)\);/);
	assert.match(src("lib/browser-ai/device-refused.ts"), /if \(getEditorHost\(\)\.identity\.promptForAccount\) return offerCloudToGuest\(detail\);/);
	// A guest's host has no plan, so the trial meter asks no server (packages/editor-host).
	assert.match(src("lib/plan/trial-meter.ts"), /if \(!getEditorHost\(\)\.billing\.hasPlan\) return Promise\.resolve\(\);/);
	// A guest's Director is a key kept on this device when the guest chose one, else the browser model; never Built In AI.
	assert.match(src("lib/ai-director/model-choice.ts"), /if \(!getEditorHost\(\)\.director\.accountTools\) \{\s*if \(raw === OWN_KEY_DIRECTOR_ID && ownKeyDirectorChoice\(\)\) return OWN_KEY_DIRECTOR_ID;\s*return guestBrowserDirectorModel\(\);/);
	assert.match(src("lib/ai-director/model-choice.ts"), /export function guestBrowserDirectorModel\(\): string \{[\s\S]{0,500}BROWSER_DIRECTOR_MODEL_ID/);
});

test("the editor session module and the local stores are browser-safe", async () => {
	const session = await import("../lib/editor/session");
	assert.equal(session.isLocalTemplateId("local_abc"), true);
	assert.equal(session.isLocalTemplateId("tpl_abc"), false);
	assert.equal(session.localMediaIdOf("local://m1"), "m1");
	assert.equal(session.localMediaIdOf("https://x/y.mp4"), null);
	assert.equal(session.localMediaUrl("m1"), "local://m1");
	assert.equal(session.signInNextPath("local_a"), "/app?from=guest&project=local_a");
	assert.match(session.guestSignInHref({ localProjectId: "local_a" }), /^\/login\?next=%2Fapp%3Ffrom%3Dguest%26project%3Dlocal_a&site=action-editor$/);
	assert.equal(session.GUEST_EDITOR_CONTEXT.editorUrlPrefix, "/guest");
	assert.ok(session.GUEST_BENEFITS.some((b) => /Upload-Post/.test(b)));
	assert.ok(!session.GUEST_BENEFITS.some((b) => /500 MB/.test(b)));
	for (const p of [
		"lib/editor/session.ts",
		"lib/guest/events.ts",
		"packages/actioneditor-editor/services/local-projects.ts",
		"packages/actioneditor-editor/services/local-sources.ts",
		"packages/actioneditor-editor/editor/AccountHub.tsx",
		"components/guest-editor/handoff-banner.tsx",
	]) {
		const s = src(p);
		assert.doesNotMatch(s, /from "@\/lib\/(entitlements|supabase|whop-sdk|fleet|mcp\/relay)/, p);
		assert.doesNotMatch(s, /from "(fs|node:fs|child_process|sharp)"/, p);
	}
});

test("local projects: saved edits name their blobs with local:// and the sweep keeps them", async () => {
	const { localMediaIdsIn } = await import("../packages/actioneditor-editor/services/local-projects");
	assert.deepEqual(
		localMediaIdsIn([{ originalUrl: "local://a" }, { originalUrl: "https://x" }, {}, { originalUrl: "local://b" }]),
		["a", "b"],
	);
	const host = src("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(host, /assignLocalMediaUrls\(currentProject\.id, libraryItems\)/);
	assert.match(host, /attachLocalMediaBlobs\(orProject\.mediaLibrary\.items\)/);
	assert.match(host, /if \(!guest\) \{\s*void migrateAssetUrlsInBackground\(/);
	assert.match(host, /setSessionMode\(guest \? "guest" : "account"\)/);
	assert.match(host, /useGuestDestinations\(\)/);
	assert.match(host, /\{savesLocally \? t\("savedOnDevice"\) : t\("saved"\)\}/);
	assert.match(src("lib/i18n/messages/en/editorMisc.json"), /"savedOnDevice": "Saved on this device"/);
	assert.match(readSource("packages/actioneditor-editor/stores/project-store.ts"), /\.\.\.localMediaIdsIn\(project\.mediaLibrary\.items\),/);
	const switcher = src("packages/actioneditor-editor/editor/ProjectSwitcher.tsx");
	assert.match(switcher, /if \(tpl\.local\) return true;/);
	assert.match(switcher, /t\("onDevice"\)/);
	assert.match(src("lib/i18n/messages/en/editorPanelsB.json"), /"onDevice": "On this device"/);
});

test("a reopened local file gets its measured length back: a saved edit does not carry it", async () => {
	const { restoredMetadata } = await import("../packages/actioneditor-editor/services/local-projects");
	const fromEdit = { duration: 0, width: 1280, height: 720, frameRate: 25, codec: "", sampleRate: 44100, channels: 2, fileSize: 0 };
	const saved = { duration: 6, width: 1280, height: 720, frameRate: 30, codec: "avc", sampleRate: 48000, channels: 1, fileSize: 2379254 };
	// The gaps are filled; what the edit does say (the project's frame rate, its audio layout) stays.
	assert.deepEqual(restoredMetadata(fromEdit, saved), {
		duration: 6,
		width: 1280,
		height: 720,
		frameRate: 25,
		codec: "avc",
		sampleRate: 44100,
		channels: 2,
		fileSize: 2379254,
	});
	assert.deepEqual(restoredMetadata(fromEdit, null), fromEdit);
	assert.match(src("packages/actioneditor-editor/services/local-projects.ts"), /metadata: restoredMetadata\(item\.metadata, record\.metadata\)/);
});

test("the handoff rewrites local:// srcs to the uploaded URLs", async () => {
	const { rewriteLocalSrcs, guestHandoffFromSearch } = await import("../components/guest-editor/handoff-banner");
	const edit = { timeline: { tracks: [{ clips: [{ asset: { src: "local://m1" } }, { asset: { src: "https://cdn/x.mp4" } }] }] } };
	const out = rewriteLocalSrcs(edit, new Map([["m1", "https://files/a b.mp4"]])) as typeof edit;
	assert.equal(out.timeline.tracks[0].clips[0].asset.src, "https://files/a b.mp4");
	assert.equal(out.timeline.tracks[0].clips[1].asset.src, "https://cdn/x.mp4");
	assert.equal(guestHandoffFromSearch("?from=guest&project=local_x"), "local_x");
	assert.equal(guestHandoffFromSearch("?from=guest&project=tpl_x"), null);
	assert.equal(guestHandoffFromSearch("?project=local_x"), null);
});

test("Sources has This computer, export can save to this computer, and the chrome has the logo and account panel", async () => {
	const sources = src("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(sources, /provider: "Local"/);
	assert.match(sources, /if \(isGuest\) return \[LOCAL_SOURCE\];/);
	assert.match(sources, /if \(provider === "Local"\) \{\s*const rows = await listLocalSources\(\)/);
	assert.match(sources, /\{t\("addFiles"\)\}/);
	assert.match(src("lib/i18n/messages/en/pipelineSources.json"), /"addFiles": "Add files"/);
	assert.match(src("packages/actioneditor-editor/services/pipeline-source-upload.ts"), /"SharedStorage" \| "Local"/);
	const { cloudDestinations, localDestinationEnabled, THIS_COMPUTER_DESTINATION } = await import(
		"../packages/actioneditor-editor/stores/project-media-store"
	);
	const list = [
		{ id: "app-storage", type: "app-storage" as const, label: "My Files", enabled: true },
		{ ...THIS_COMPUTER_DESTINATION, enabled: true },
	];
	assert.deepEqual(cloudDestinations(list).map((d) => d.id), ["app-storage"]);
	assert.equal(localDestinationEnabled(list), true);
	const toolbar = src("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.doesNotMatch(toolbar, /error: "Pick an upload destination"/);
	assert.match(toolbar, /if \(local\) downloadBlob\(blob, filename\);/);
	assert.match(toolbar, /<BrandMark compact=\{headerTight\} \/>/);
	assert.ok(existsSync(new URL("../public/action-editor-mark.png", import.meta.url)));
	assert.match(src("packages/actioneditor-editor/editor/ExportCompleteModal.tsx"), /t\("savedToComputer"\)/);
	for (const p of ["packages/actioneditor-editor/editor/EditorTourProvider.tsx", "app/(workspace)/workspace/tour-provider.tsx"]) {
		assert.match(src(p), /<AccountHub \/>/, p);
	}
	const hub = src("packages/actioneditor-editor/editor/AccountHub.tsx");
	assert.match(hub, /min-\[640px\]:right-20/);
	assert.match(hub, /requestCloseHelp\(\)/);
	assert.match(hub, /guestPanelDismissed\(\)/);
	assert.match(hub, /surface !== "embedded" &&/);
});

test("guest events are anonymous and go to the one route the guard allows", async () => {
	const { GUEST_EVENTS, GUEST_EVENTS_PATH } = await import("../lib/guest/events");
	assert.equal(GUEST_EVENTS_PATH, "/api/guest/events");
	assert.ok(GUEST_EVENTS.includes("signup_prompt_shown"));
	const route = src("app/api/guest/events/route.ts");
	assert.doesNotMatch(route, /getCookieUserId/);
	assert.match(route, /user_id: null/);
	assert.match(route, /guest_id: guestId/);
	assert.equal(schemaColumn("upgrade_events", "guest_id"), '"guest_id" "text"');
});

test("local pipelines: guests get them from this browser, merges match the server, hand-off strips what cannot leave", async () => {
	const { mergeGenerationSettings, accountPipelineBody } = await import("../packages/actioneditor-editor/services/local-pipelines");
	const { isLocalPipelineId } = await import("../lib/editor/session");
	assert.equal(isLocalPipelineId("lpipe_abc"), true);
	assert.equal(isLocalPipelineId("pipe_abc"), false);
	const merged = mergeGenerationSettings(
		{ minClipLength: 5, bulkGenerate: { groups: [1], selectedGroupId: "a" } },
		{ maxClipLength: 30, bulkGenerate: { selectedGroupId: "b" } },
	);
	assert.deepEqual(merged, { minClipLength: 5, maxClipLength: 30, bulkGenerate: { groups: [1], selectedGroupId: "b" } });
	const { body, leftBehind } = accountPipelineBody(
		{
			name: "Mine",
			generation_settings: {
				selectedFiles: {
					"__local__::f1": { provider: "Local", name: "clip.mp4" },
					"loc-1::f2": { provider: "HighLevel", name: "b.mp4" },
				},
				bulkGenerate: {
					groups: [{ name: "Idea", templatesByRatio: { "9:16": "local_x", "16:9": "tpl_y" } }],
				},
			},
		},
	);
	assert.ok(!("experienceId" in body), "the account pipeline is created without an experience id");
	assert.deepEqual(Object.keys(body.generationSettings.selectedFiles as object), ["loc-1::f2"]);
	assert.deepEqual(
		(body.generationSettings.bulkGenerate as { groups: { templatesByRatio: object }[] }).groups[0].templatesByRatio,
		{ "16:9": "tpl_y" },
	);
	assert.deepEqual(leftBehind, { files: ["clip.mp4"], templates: ["Idea (9:16)"] });
	const sidebar = src("packages/actioneditor-editor/editor/PipelineSidebar.tsx");
	assert.match(sidebar, /const localOnly = guest;/);
	assert.match(sidebar, /if \(localOnly\) \{\s*const row = await createLocalPipeline\(\)/);
	assert.match(sidebar, /\{t\("onThisDevice"\)\}/);
	assert.match(src("lib/i18n/messages/en/toolbar.json"), /"onThisDevice": "on this device"/);
	const drawer = src("packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx");
	assert.match(drawer, /async function patchPipelineConfig\(/);
	// The only PATCH to the server lives inside the helper; the autosave and the name save go through it.
	assert.equal(drawer.match(/fetch\("\/api\/pipeline-configs", \{\s*method: "PATCH"/g)?.length, 1);
	assert.match(drawer, /await patchPipelineConfig\(\{\s*id: pipelineId,\s*generationSettings: \{/);
	assert.match(drawer, /await patchPipelineConfig\(\{ id: pipelineId, name: trimmed \}\);/);
	assert.match(drawer, /<LocalPipelineHandoff pipelineId=\{pipelineId\}/);
	assert.match(drawer, /const localIds = byProvider\.get\("Local"\);/);
	assert.match(src("packages/actioneditor-editor/editor/EditorInterface.tsx"), /const railScope = guestSession \? "guest" : "account";/);
	assert.match(src("packages/actioneditor-editor/editor/assign-saved-template-pipeline.ts"), /if \(isLocalPipelineId\(pipelineId\)\) \{/);
});

test("clip ideas and social copy run in this browser for a guest", () => {
	const panel = src("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx");
	assert.match(panel, /else if \(!getEditorHost\(\)\.compute\.cloud\) runHeuristicFallback\(/);
	assert.match(panel, /if \(file\.provider === "Local"\) \{[\s\S]{0,300}setLocalSourceClipIdeas\(file\.id, clipSegments\)/);
	assert.match(panel, /if \(file\.provider === "Local"\) \{\s*const \{ readLocalSource \}/);
	const modal = src("packages/actioneditor-editor/editor/ExportCompleteModal.tsx");
	assert.match(modal, /kind === "video" && !uploadedUrl && \(/);
	assert.match(modal, /generateSocialMeta\(\{\s*transcript,/);
	assert.match(modal, /navigator\.clipboard\.writeText/);
	// Nothing is queued for a local-only export.
	const local = modal.slice(modal.indexOf("const handleWriteLocalCopy"), modal.indexOf("const copyPlatform"));
	assert.doesNotMatch(local, /\/api\//);
	assert.match(src("packages/actioneditor-editor/services/local-sources.ts"), /export async function setLocalSourceClipIdeas/);
});

test("what a guest makes can be put on this computer: renders, library items and local stills", async () => {
	const { fileNameFor, extensionForType } = await import("../packages/actioneditor-editor/services/save-to-computer");
	assert.equal(extensionForType("image/png"), "png");
	assert.equal(extensionForType("video/mp4; codecs=avc1"), "mp4");
	assert.equal(fileNameFor("clip", new Blob([], { type: "video/mp4" })), "clip.mp4");
	assert.equal(fileNameFor("clip.webm", new Blob([], { type: "video/mp4" })), "clip.webm");
	assert.match(src("packages/actioneditor-editor/editor/Toolbar.tsx"), /void saveBlobToComputer\(blob, filename\);/);
	assert.match(src("packages/actioneditor-editor/editor/ExportCompleteModal.tsx"), /saveBlobToComputer\(blob, filename, \{ ask: true \}\)/);
	const assets = src("packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx");
	assert.match(assets, /title=\{t\("saveToComputer"\)\}/);
	assert.match(src("lib/i18n/messages/en/inspector.json"), /"saveToComputer": "Save to this computer"/);
	assert.match(assets, /onDownload=\{\s*item\.blob && !item\.isPending/);
	const gen = src("packages/actioneditor-editor/editor/GenerateImagePanel.tsx");
	assert.match(gen, /const keepsOnDevice = useUIStore\(\(s\) => s\.sessionMode === "guest"\);/);
	// No still is drawn in the tab any more (SD-Turbo was removed 2026-11-21), so none is filed from it.
	assert.doesNotMatch(gen, /localStillName|importMedia\(file\)/);
	assert.match(gen, /\{keepsOnDevice \? null : \(/);
	assert.match(gen, /saveStillsToComputer\(stills, prompt\)/);
});

test("a guest's recordings and imports never start an upload", () => {
	const persist = src("packages/actioneditor-editor/services/recording-persist.ts");
	assert.match(persist, /if \(!getEditorHost\(\)\.storage\.account\) return null;/);
	assert.match(persist, /storageDestinations\.every\(\(d\) => !d\.enabled \|\| d\.type === "local"\)/);
});

test("recordings can be saved to this computer, from the recorder and from the Record panel", () => {
	const recorder = src("app/(embeds)/recorder/page.tsx");
	assert.match(recorder, /setGuest\(params\.get\("guest"\) === "1"\);/);
	assert.match(recorder, /\{!forClone && !guest && \(\s*<DestinationPicker/);
	assert.match(recorder, /\} else if \(guest\) \{[\s\S]{0,200}setPhase\("done"\);/);
	assert.equal(recorder.match(/<TakesToSave takes=\{takes\}/g)?.length, 2);
	assert.match(recorder, /saveBlobToComputer\(take\.blob, take\.filename, \{ ask: true \}\)/);
	const panel = src("packages/actioneditor-editor/editor/MediaRecordPanel.tsx");
	assert.match(panel, /if \(!getEditorHost\(\)\.storage\.account\) return `\/recorder\?modes=\$\{modesParam\}&guest=1`;/);
	assert.match(panel, /setLastTakes\(takes\);/);
	assert.match(panel, /title=\{t\("saveToComputer"\)\}/);
	assert.match(src("lib/i18n/messages/en/pipelineSources.json"), /"saveToComputer": "Save to this computer"/);
});

test("the guard opens the sign-up prompt for a click, stays quiet for background calls, and a guest's boot makes no server calls", async () => {
	const { promptForBlockedCall } = await import("../components/action-editor-backdrop/guest-fetch-guard");
	const post = { method: "POST" };
	assert.equal(promptForBlockedCall("/api/x", { ...post, headers: { "x-ec-background": "1" } }, 10_000), false);
	// A read is a panel loading its lists, never something a guest clicked for.
	assert.equal(promptForBlockedCall("/api/x", undefined, 10_000), false);
	assert.equal(promptForBlockedCall("/api/x", { method: "get" }, 10_000), false);
	assert.equal(promptForBlockedCall("/api/x", post, 10_000), true);
	// One prompt per burst.
	assert.equal(promptForBlockedCall("/api/y", post, 10_500), false);
	assert.equal(promptForBlockedCall("/api/y", post, 20_000), true);
	assert.match(src("components/action-editor-backdrop/guest-editor.tsx"), /installGuestFetchGuard\(\{ quiet: true \}\)/);
	// The calls effects make on their own are skipped for a guest, so the prompt never opens unasked.
	assert.equal(src("packages/actioneditor-editor/stores/settings-store.ts").match(/if \(!getEditorHost\(\)\.storage\.account\) return/g)?.length, 2);
	assert.match(src("packages/actioneditor-editor/stores/editor-tabs-store.ts"), /if \(!getEditorHost\(\)\.sync\.account\) return;/);
	assert.equal(src("packages/actioneditor-editor/services/editor-tabs.ts").match(/if \(!getEditorHost\(\)\.sync\.account\) return/g)?.length, 3);
	assert.match(src("packages/actioneditor-editor/services/editor-session-idle.ts"), /if \(!getEditorHost\(\)\.sync\.account\) return[ ;]/);
	assert.match(src("packages/actioneditor-editor/editor/EditorTabBar.tsx"), /if \(!getEditorHost\(\)\.sync\.account\) return;\s*void refresh\(\);/);
	const boot = src("packages/actioneditor-editor/components/browser-ai/BrowserAiBoot.tsx");
	assert.match(boot, /telemetry\.setTelemetryEnabled\(!guest\);/);
	assert.match(boot, /if \(!guest && !probe\.isMobile/);
	assert.match(src("src/screens/guest.tsx"), /<BrowserAiBoot guest \/>/);
	assert.match(src("packages/actioneditor-editor/services/export-source-prepare.ts"), /if \(!getEditorHost\(\)\.compute\.cloud\) return false;/);
	// A guest's sets and objects come from this browser (services/local-library.ts): its list answers
	// before any fetch when there is no account.
	assert.match(src("packages/actioneditor-editor/stores/objects-store.ts"), /libraryFetch\("\/api\/objects"/);
	assert.match(src("packages/actioneditor-editor/stores/sets-store.ts"), /libraryFetch\("\/api\/sets"/);
	assert.match(
		src("packages/actioneditor-editor/services/local-library.ts"),
		/const local = await listLocalObjects\(\);\s*if \(!account\) return json\(\{ objects: local, count: local\.length \}\);/,
	);
	// A guest's avatars come from this browser (services/local-avatars.ts), never the server.
	const guestAvatars = /if \(!getEditorHost\(\)\.libraries\.account\) \{([\s\S]*?)\n\t\t\}/.exec(src("packages/actioneditor-editor/stores/avatars-store.ts"))?.[1] ?? "";
	assert.match(guestAvatars, /listLocalAvatars\(\)/);
	assert.match(guestAvatars, /return;/);
	assert.doesNotMatch(guestAvatars, /fetch\(/);
	assert.match(src("packages/actioneditor-editor/services/background-track-ops.ts"), /if \(!getEditorHost\(\)\.storage\.account\) return clipId;/);
	assert.match(src("packages/actioneditor-editor/editor/VoicesPanel.tsx"), /if \(isLocalPipelineId\(pipelineId\)\) \{/);
});

test("transcripts made here are reused: the person's edits, captions on the timeline, and the export's social copy", async () => {
	const { transcriptEditSourceType } = await import("../lib/transcript/edits-client");
	assert.equal(transcriptEditSourceType("Local"), "local");
	assert.equal(transcriptEditSourceType("HighLevel"), "external");
	const { localTranscriptWords, localTranscriptText } = await import("../packages/actioneditor-editor/services/local-sources");
	const heard = { transcript: { text: "hi there", words: [{ word: "hi", start: 0, end: 0.4 }, { text: "there", start: 0.5, end: 1 }, { text: "", start: 1, end: 2 }] } };
	assert.deepEqual(localTranscriptWords(heard), [{ text: "hi", start: 0, end: 0.4 }, { text: "there", start: 0.5, end: 1 }]);
	assert.equal(localTranscriptText(heard), "hi there");
	const edited = { ...heard, transcriptEdits: [{ text: "hey", start: 0, end: 0.4 }] };
	assert.deepEqual(localTranscriptWords(edited), [{ text: "hey", start: 0, end: 0.4 }]);
	assert.equal(localTranscriptText({ transcript: { text: "only text" } }), "only text");
	assert.equal(localTranscriptText(null), "");
	for (const p of ["components/transcribe-button.tsx", "packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx", "packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"]) {
		assert.doesNotMatch(src(p), /\/api\/transcript-edits/, p);
	}
	assert.match(src("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx"), /if \(file\.provider === "Local"\) \{[\s\S]{0,200}setLocalSourceTranscript\(persistId, transcript\)/);
	assert.match(readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts"), /const reused = await captionsFromLocalTranscript\(/);
	assert.match(src("packages/actioneditor-editor/services/caption-generation.ts"), /const kept = await wordsFromLocalTranscript\(entry\.clip, entry\.media, from, to\);/);
	const modal = src("packages/actioneditor-editor/editor/ExportCompleteModal.tsx");
	assert.match(modal, /const known = await transcriptAlreadyInProject\(\);/);
	assert.match(modal, /project\.timeline\.subtitles/);
});

test("translation runs in this tab for a guest, and the server falls back to it for an account", async () => {
	const { translateText } = await import("../lib/translate/text");
	const { setEditorSessionMode } = await import("../lib/editor/session");
	setEditorSessionMode("guest");
	try {
		// Same language in and out: nothing to load, nothing to ask.
		assert.deepEqual(await translateText({ text: " hello there ", target: "en" }), { text: "hello there", where: "tab" });
		assert.deepEqual(await translateText({ text: "", target: "ja" }), { text: "", where: "tab" });
	} finally {
		setEditorSessionMode("account");
	}
	// A guest's order has no cloud (workPlan leaves it out): this tab, then their Spaces; nowhere is the no-model line.
	const translate = src("lib/translate/text.ts");
	assert.match(translate, /workPlan\("translation", \{ deviceCan: tabCan, cloud \}\)/);
	assert.match(translate, /if \(step\.place === "device"\) return await inTab\(req\);/);
	assert.match(translate, /if \(!steps\.length\) \{\s*if \(!cloud\) throw noModel\(\);/);
	assert.match(src("lib/speech/spoken-script.ts"), /await translateText\(\{ text: original, source: pair\.source, target: pair\.target \}\)/);
	const box = src("packages/actioneditor-editor/editor/inspector/ScriptTranslationBox.tsx");
	assert.doesNotMatch(box, /\/api\/ai-content\/translate/);
	assert.match(box, /void translateText\(\{/);
	const flow = src("lib/ai-director/storyboard-flow.ts");
	assert.match(flow, /if \(!getEditorHost\(\)\.director\.accountTools\) \{[\s\S]{0,400}KOKORO_VOICES\.find\(\(v\) => kokoroVoiceLang\(v\.id\) === code\)/);
	assert.match(flow, /translateText: translateHere/);
});

test("the Director has tools for a guest: the tab's own, plus what this browser holds", async () => {
	const { catalogTextFor, schemaTextFor } = await import("../lib/ai-director/catalog-format");
	assert.equal(catalogTextFor(["editor_open", "editor_state", "clip_list_ideas"]), "editor: editor_open, editor_state\nclip: clip_list_ideas");
	assert.equal(
		schemaTextFor({ name: "t", description: "Does a thing. More.", inputSchema: { properties: { a: { description: "first" }, b: {} }, required: ["a"] } }),
		"t: Does a thing.\na* — first\nb",
	);
	const { buildDirectorBrowserTools, DIRECTOR_BROWSER_TOOLS_PATH } = await import("../lib/ai-director/browser-tools-build");
	const built = buildDirectorBrowserTools();
	const names = built.tools.map((t) => t.name);
	assert.ok(names.includes("editor_open"));
	assert.ok(names.includes("clip_generate_ideas"));
	assert.ok(!names.includes("pipeline_list"), "server tools stay out");
	assert.ok(built.tools.every((t) => t.inputSchema && typeof t.description === "string"));
	assert.equal(DIRECTOR_BROWSER_TOOLS_PATH, "/generated/director-browser-tools.json");
	const { GUEST_LOCAL_TOOLS, GUEST_UNAVAILABLE_TOOLS, guestLocalTool, guestToolUnavailable } = await import("../lib/ai-director/guest-tools");
	const localNames = GUEST_LOCAL_TOOLS.map((t) => t.name);
	assert.equal(new Set(localNames).size, localNames.length);
	assert.ok(guestLocalTool("translate"));
	assert.ok(guestLocalTool("source_get_transcript"));
	// The videos kept on this device are a guest's to list; approving one for posting is an account's.
	assert.ok(guestLocalTool("queue_list"));
	assert.equal(guestLocalTool("queue_approve"), undefined);
	assert.match(guestToolUnavailable("queue_approve"), /free account/);
	const { GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	for (const tool of GUEST_TOOL_ALLOW_LIST) {
		assert.ok(localNames.includes(tool) || (names.includes(tool) && !GUEST_UNAVAILABLE_TOOLS.has(tool)), tool);
	}
	const { GUEST_ENTITLEMENTS, gateNeed } = await import("../lib/ai-director/entitlement-gate");
	assert.ok(gateNeed(GUEST_ENTITLEMENTS, "cloud"), "a guest is gated off the cloud");
	assert.ok(gateNeed(GUEST_ENTITLEMENTS, "ai_video"));
	assert.match(src("lib/ai-director/director-complete.ts"), /!getEditorHost\(\)\.director\.accountTools\s*\? import\("\.\/guest-tools"\)\.then\(\(m\) => m\.guestToolCatalogText\(\)\)/);
	const run = src("lib/ai-director/run-mcp-tool.ts");
	// The fourth: a guest's tool with no handler here is answered with why, never sent to the server.
	assert.equal(run.match(/guestToolUnavailable\(tool\)/g)?.length, 4);
	// The decoder is held to the list this person was offered, whatever its length.
	assert.match(src("lib/ai-director/agent-loop.ts"), /schema: pickSchemaOf\(allow\),\s*validate: validateToolPickFor\(allow\),/);
	const pkg = src("package.json");
	const scripts = JSON.parse(pkg).scripts as Record<string, string>;
	assert.match(scripts.assets, /scripts\/build-director-browser-tools\.ts/);
	for (const name of ["dev", "build"]) assert.match(scripts[name], /^pnpm assets && /, `built with ${name}`);
	assert.match(src(".gitignore"), /^\/public\/generated\/$/m);
});

test("the vision index of a file on This computer stays in this browser", async () => {
	const { labelsFromObjects, clusterFilesByPeople, localVisionStatus } = await import("../packages/actioneditor-editor/services/local-vision");
	const box = { x: 0, y: 0, width: 10, height: 10 };
	assert.deepEqual(
		labelsFromObjects([
			{ tSec: 0, label: "person", score: 0.9, box },
			{ tSec: 1, label: "dog", score: 0.8, box },
			{ tSec: 2, label: "person", score: 0.7, box },
			{ tSec: 3, label: "cat", score: 0.3, box },
			{ tSec: 4, label: "unicorn", score: 0.9, box },
		]),
		["person", "dog"],
	);
	const same = [1, 0, 0];
	const other = [0, 1, 0];
	const ids = clusterFilesByPeople([
		{ id: "a", people: [same] },
		{ id: "b", people: [same, other] },
		{ id: "c", people: [[0, 0, 1]] },
		{ id: "d", people: [] },
	]);
	assert.ok(ids.get("a") && ids.get("a") === ids.get("b"), "a and b show the same person");
	assert.equal(ids.get("c"), null, "a cluster of one is no grouping");
	assert.equal(ids.get("d"), null);
	const status = localVisionStatus("f1", { status: "done", updatedAt: 1, labels: ["dog"], clusterId: "local-a" });
	assert.deepEqual(status, { provider: "Local", fileId: "f1", status: "done", segmentStatus: "done", labels: ["dog"], clusterId: "local-a", error: null, passes: { index: "done", segments: "done", captions: "none" } });
	assert.equal(localVisionStatus("f2", null).status, "none");
	assert.equal(localVisionStatus("f3", { status: "failed", updatedAt: 1, error: "no" }).segmentStatus, "error");
	const hook = src("packages/actioneditor-editor/editor/use-source-vision.ts");
	assert.match(hook, /indexLocalSourceVision\(f\.fileId, \{ reindex: opts\.reindex === true \}\)/);
	assert.match(hook, /if \(!cloud\.length \|\| !getEditorHost\(\)\.compute\.cloud\) return \{\};/);
	assert.match(hook, /subscribeLocalVision\(read\)/);
	assert.match(src("lib/source/vision/reframe-text.ts"), /if \(opts\.provider === "Local"\) \{[\s\S]{0,200}localTextRegions\(/);
	assert.match(src("packages/actioneditor-editor/editor/VisionIndexControl.tsx"), /!running && !busy && !isLocal \? <FeatureLockBadge/);
	assert.equal(src("packages/actioneditor-editor/editor/AppearsInSourcesList.tsx").match(/!getEditorHost\(\)\.libraries\.account/g)?.length, 3);
	assert.match(src("packages/actioneditor-editor/services/browser-vision-index/client.ts"), /persistChunk\?: \(chunk: VisionIndexChunk, reach\?: IndexReach\) => Promise<boolean>;/);
});

test("a guest's clones, scenes and clips stay on this device, and a picture asks for an account", async () => {
	assert.match(src("lib/tts/upload-clone-sample.ts"), /if \(!getEditorHost\(\)\.storage\.account\) \{[\s\S]{0,300}return keepLocalVoiceBlob\(blob\);/);
	assert.match(src("packages/actioneditor-editor/stores/cloned-voices-store.ts"), /next = await listLocalVoices\(\);/);
	const section = src("packages/actioneditor-editor/editor/inspector/ClonedVoicesSection.tsx");
	assert.match(section, /voice = await createLocalVoice\(\{/);
	assert.match(section, /await deleteLocalVoice\(v\.uuid\);/);
	assert.match(section, /const next = await patchLocalVoice\(v\.uuid/);
	assert.equal(section.match(/\{!v\.shared && !localVoices \? \(/g)?.length, 2, "no sharing for a guest");
	assert.match(src("packages/actioneditor-editor/editor/ensure-clone-previews.ts"), /await patchLocalVoice\(voice\.uuid, \{ previewUrl \}\)/);
	assert.match(src("lib/editor/service-bridge.ts"), /const voice = await readLocalVoice\(uuid\);/);
	// A picture is the exception: it is drawn on a cloud box, so a guest is asked to sign up before any request.
	const aiImage = src("packages/actioneditor-editor/editor/inspector/AiImageInspectorSection.tsx");
	assert.match(aiImage, /if \(!getEditorHost\(\)\.compute\.cloud\) \{\s*requestSignup\("comfy", "cloud", t\("signupDetail"\)\);\s*return;\s*\}/);
	assert.match(src("lib/i18n/messages/en/inspectorSections.json"), /"signupDetail": "AI pictures render on our servers, which needs an account\."/);
	assert.ok(aiImage.indexOf('requestSignup("comfy", "cloud"') < aiImage.indexOf('fetch("/api/ai-content/generate-image"'), "the sign-up prompt comes before the request");
	assert.doesNotMatch(aiImage, /generateLocally/);
	assert.match(src("packages/actioneditor-editor/services/ai-scene-actions.ts"), /!getEditorHost\(\)\.compute\.cloud \? "local" : firstStart \? "i2v" : "t2v"/);
	assert.match(src("packages/actioneditor-editor/stores/generate-video-store.ts"), /!getEditorHost\(\)\.compute\.cloud \? \(machineForJobs\(\) \? "machine" : "local"\) : "storyline"/);
	const panel = src("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx");
	assert.match(panel, /const \{ buildLocalClips \} = await import\("@\/packages\/actioneditor-editor\/services\/local-clip-build"\);/);
	assert.match(panel, /if \(!getEditorHost\(\)\.storage\.account\) \{\s*try \{\s*await generateClipsLocally\(\[index\]\);/);
	assert.match(panel, /const indices = selectedClipIndices\.size > 0 \? \[\.\.\.selectedClipIndices\] : clips\.map\(\(_, i\) => i\);/);
	assert.match(panel, /t\("localSaved", \{ count: localMade\.made\.length,/);
	assert.match(src("lib/i18n/messages/en/clipIdeas.json"), /"localSaved": "Saved \{count, plural, one \{# clip\}/);
	const localOnly = [
		"packages/actioneditor-editor/services/local-voices.ts",
		"packages/actioneditor-editor/services/local-vision.ts",
		"packages/actioneditor-editor/services/local-clip-build.ts",
		"lib/ai-director/guest-tools.ts",
		"lib/ai-director/catalog-format.ts",
	];
	// These two serve accounts too, so they name the API; the guest branch never reaches it.
	for (const p of [...localOnly, "lib/transcript/edits-client.ts", "lib/translate/text.ts"]) {
		const s = src(p);
		assert.doesNotMatch(s, /from "@\/lib\/(entitlements|supabase|whop-sdk|fleet|mcp\/relay|mcp\/registry)/, p);
		assert.doesNotMatch(s, /from "(fs|node:fs|child_process|sharp)"/, p);
	}
	for (const p of localOnly) assert.doesNotMatch(src(p), /\/api\//, p);
});

test("a file on This computer can be searched in this browser: words said, things seen, text on screen", async () => {
	const { searchTerms, searchVisionRows } = await import("../packages/actioneditor-editor/services/local-vision");
	assert.deepEqual(searchTerms("Two dogs and a Phone"), ["two", "dog", "and", "cell phone"]);
	assert.deepEqual(searchTerms("people"), ["person"]);
	const box = { x: 0, y: 0, width: 10, height: 10 };
	const rows = {
		words: [
			{ text: "the", start: 0, end: 0.2 },
			{ text: "dog", start: 0.3, end: 0.6 },
			{ text: "ran", start: 0.7, end: 1 },
			{ text: "home", start: 1.1, end: 1.5 },
			{ text: "and", start: 10, end: 10.2 },
			{ text: "the", start: 10.3, end: 10.4 },
			{ text: "dogs", start: 10.5, end: 11 },
			{ text: "slept", start: 11.1, end: 11.5 },
		],
		objects: [
			{ tSec: 2, label: "dog", score: 0.9, box },
			{ tSec: 2.5, label: "dog", score: 0.7, box },
			{ tSec: 3, label: "dog", score: 0.8, box },
			{ tSec: 20, label: "dog", score: 0.6, box },
			{ tSec: 21, label: "dog", score: 0.3, box },
			{ tSec: 5, label: "cat", score: 0.9, box },
		],
		text: [
			{ tSec: 30, tEndSec: 45, score: 0.9, box, frameWidth: 100, frameHeight: 100, text: "Adopt a dog today" },
			{ tSec: 50, score: 0.9, box, frameWidth: 100, frameHeight: 100, text: "Cats only" },
		],
		indexed: true,
	};
	const found = searchVisionRows(rows, "dogs");
	assert.deepEqual(
		found.spoken.map((h) => [h.t0, h.t1, h.text]),
		[
			[0, 1.1, "the dog ran home and the dogs"],
			[10, 11.5, "dog ran home and the dogs slept"],
		],
	);
	assert.deepEqual(
		found.visual.map((h) => [h.t0, h.t1, h.text, h.kind]),
		[
			[2, 3.5, "dog (0.90)", "vision"],
			[20, 20.5, "dog (0.60)", "vision"],
			[30, 45, "“Adopt a dog today”", "vision"],
		],
	);
	assert.equal(found.note, undefined);
	// A phrase on screen, and an everyday word for a label.
	assert.equal(searchVisionRows(rows, "adopt a dog").visual.length, 1 + 2);
	assert.equal(searchVisionRows({ ...rows, words: [] }, "cats").note, "Transcribe the file to search what is said too.");
	assert.match(searchVisionRows({ ...rows, indexed: false }, "dog").note ?? "", /Vision Index/);
	assert.equal(searchVisionRows({ ...rows, indexed: false }, "dog").visual.length, 0);
	assert.deepEqual(searchVisionRows(rows, "   "), { spoken: [], visual: [] });
	// Captions count as seen footage, ranked by how much of the query they cover,
	// and an ask row or an unindexed file adds nothing.
	const moments = [
		{ tSec: 40, tEndSec: 44, kind: "caption", caption: "A factory floor with workers.", setting: "Large building" },
		{ tSec: 44, kind: "ask", caption: "The factory is mentioned here too." },
	];
	const seen = searchVisionRows({ ...rows, words: [], moments }, "factory tour").visual;
	assert.deepEqual(
		seen.map((h) => [h.t0, h.t1, h.source, h.score]),
		[[40, 44, "caption", 0.5]],
	);
	assert.equal(searchVisionRows({ ...rows, words: [], moments, indexed: false }, "factory").visual.length, 0);
	const sources = src("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(sources, /if \(provider === "Local"\) \{\s*void import\("\.\.\/services\/local-vision"\)\s*\.then\(\(\{ searchLocalVision \}\) => searchLocalVision\(fileId, q\)\)/);
	const { guestLocalTool } = await import("../lib/ai-director/guest-tools");
	assert.ok(guestLocalTool("source_search_vision"));
});

test("a local search can match what a still looks like: CLIP vectors kept with the index", async () => {
	const { rankClipMoments, CLIP_STILL_SEC, CLIP_MIN_SCORE } = await import("../packages/actioneditor-editor/services/local-vision");
	// Four stills in a 3-d space, scored the way the tab's CLIP scores (0.2 to
	// 0.28): the first two and the last look like the query, the third does not.
	const dim = 3;
	const times = [0, 1.5, 3, 30];
	const embeddings = new Float32Array([0.28, 0, 0, 0.275, 0, 0, 0.21, 0, 0, 0.27, 0, 0]);
	const query = new Float32Array([1, 0, 0]);
	const moments = rankClipMoments({ dim, times, embeddings }, query);
	assert.deepEqual(
		moments.map((m) => [m.t0, m.t1, Number(m.score.toFixed(2))]),
		[
			[0, 1.5 + CLIP_STILL_SEC, 0.28],
			[30, 30 + CLIP_STILL_SEC, 0.27],
		],
	);
	// Three shots of four seconds, as measured in Chrome on 2026-11-21 for
	// "an island coast at dusk": every still is over the floor, and only the
	// shot that shows it comes back, where the whole file did.
	const shots = [0.239, 0.239, 0.239, 0.248, 0.248, 0.248, 0.273, 0.273];
	const shotIndex = { dim: 1, times: shots.map((_, i) => i * 1.5), embeddings: new Float32Array(shots) };
	assert.deepEqual(
		rankClipMoments(shotIndex, new Float32Array([1])).map((m) => [m.t0, m.t1]),
		[[9, 10.5 + CLIP_STILL_SEC]],
	);
	// One shot throughout: the file comes back whole.
	const oneShot = { dim: 1, times: [0, 1.5, 3, 4.5], embeddings: new Float32Array([0.27, 0.275, 0.268, 0.272]) };
	assert.deepEqual(rankClipMoments(oneShot, new Float32Array([1])).map((m) => [m.t0, m.t1]), [[0, 4.5 + CLIP_STILL_SEC]]);
	// Nothing looks like the words: no moment, rather than the least bad still.
	assert.ok(0.2 < CLIP_MIN_SCORE);
	assert.deepEqual(rankClipMoments({ dim, times, embeddings }, new Float32Array([0, 0, 1])), []);
	assert.deepEqual(rankClipMoments({ dim, times, embeddings }, new Float32Array([0, 0])), []);
	assert.match(src("lib/browser-ai/families/index.ts"), /if \(!hasFamily\("clip"\)\) registerFamily\(clipFamily\);/);
	const vision = src("packages/actioneditor-editor/services/local-vision.ts");
	assert.match(vision, /const clip = haveLooks \? null : await clipPass\(file, row\.type, passOpts\);/);
	// "Not now" to the faces-and-objects model still leaves the looks pass, which asks about CLIP on its own.
	assert.match(vision, /if \(downloadConsentDeclined\(err\) === true\) await looksAfterDecline\(fileId, row\.type, passOpts\);/);
	assert.match(vision, /segments: status !== "running" && status !== "done" && hasLooks\(vision\) \? "done" : status,/);
	assert.match(vision, /const kept = hasLooks\(row\.vision\) \? row\.vision\?\.clip : null;/);
	assert.match(vision, /acquire\("clip", \{\s*reason: "local vision search",\s*priority: "background"/);
	assert.match(vision, /rankClipMoments\(clip, vector\)/);
	assert.match(src("packages/actioneditor-editor/services/browser-clip/client.ts"), /CLIP_MODEL = "Xenova\/clip-vit-base-patch32"/);
	const worker = src("packages/actioneditor-editor/services/browser-clip/clip.worker.ts");
	assert.match(worker, /CLIPTextModelWithProjection\.from_pretrained\(model, \{ revision, dtype: "q8", device: "wasm"/);
	assert.match(worker, /CLIPVisionModelWithProjection\.from_pretrained\(model, \{ revision, dtype: "q8", device: "wasm"/);
	assert.doesNotMatch(worker, /\/api\//);
});

test("clip ideas on this device read the word timings and the local vision index, in the panel and through the Director", async () => {
	const { sceneFramesFromIndex } = await import("../packages/actioneditor-editor/services/local-vision");
	const box = { x: 0, y: 0, width: 20, height: 20 };
	const emb = Array.from({ length: 512 }, () => 0);
	const frames = sceneFramesFromIndex({
		durationSec: 12,
		objects: [
			{ tSec: 0.5, label: "dog", score: 0.9, box },
			{ tSec: 1, label: "person", score: 0.9, box },
			{ tSec: 4.5, label: "car", score: 0.8, box },
			{ tSec: 5, label: "car", score: 0.7, box },
			{ tSec: 5, label: "bus", score: 0.3, box },
		],
		faces: [
			{ tSec: 0.5, box, embedding: emb, frameWidth: 640, frameHeight: 360 },
			{ tSec: 0.5, box: { ...box, x: 100 }, embedding: emb, frameWidth: 640, frameHeight: 360 },
		],
		text: [{ tSec: 4, tEndSec: 9, score: 0.9, box, frameWidth: 640, frameHeight: 360, text: "SALE" }],
	});
	assert.deepEqual(frames, [
		{ t: 0, description: "2 people; dog" },
		{ t: 4, description: "car; text on screen: “SALE”" },
		{ t: 6, description: "text on screen: “SALE”" },
		{ t: 8, description: "text on screen: “SALE”" },
	]);
	assert.deepEqual(sceneFramesFromIndex(null), []);
	const { ideasFromSceneLines } = await import("../lib/vision/clip-fallback");
	assert.ok(ideasFromSceneLines(frames, { minDurationSec: 2, maxDurationSec: 10, durationSec: 12 }).length >= 1, "scene lines make clips");
	const panel = src("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx");
	assert.match(panel, /if \(file\.provider === "Local"\) \{\s*const \{ localSceneFrames \}/);
	assert.match(panel, /if \(file\.provider === "Local"\) return undefined;/);
	assert.match(panel, /void addLocalVisualIdeas\(left\)\.then\(\(added\) =>/);
	assert.match(panel, /if \(!getEditorHost\(\)\.libraries\.account\) void addLocalVisualIdeas\(Math\.max\(1, ideasPerRun \?\? 5\)\);/);
	const handlers = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /if \(provider === "Local"\) return clipGenerateIdeasLocal\(fileId, args, onProgress\);/);
	const local = handlers.slice(handlers.indexOf("async function clipGenerateIdeasLocal"), handlers.indexOf("const clipGenerateIdeas: McpRelayHandler"));
	assert.doesNotMatch(local, /\/api\//);
	assert.match(local, /visionFrames: frames,/);
	assert.match(local, /ideasFromSceneLines\(frames,/);
	assert.match(local, /await setLocalSourceClipIdeas\(fileId, tagged\);/);
});

test("captions and social copy can be made in a chosen language, in the tab and on the boxes", async () => {
	const { splitTranslatedLines, OUTPUT_LANGUAGES, languageName } = await import("../lib/translate/text");
	assert.deepEqual(splitTranslatedLines("Hola\n\nMundo \n", 2), ["Hola", "Mundo"]);
	assert.equal(splitTranslatedLines("Hola mundo", 2), null, "a merged batch is redone line by line");
	assert.deepEqual(OUTPUT_LANGUAGES.map((l) => l.code), ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]);
	assert.equal(languageName("es-MX"), "Spanish");
	const { captionsNeedTranslation, translateSubtitles } = await import("../packages/actioneditor-editor/services/caption-translate");
	assert.equal(captionsNeedTranslation(["hello there my friend"], ""), false);
	assert.equal(captionsNeedTranslation(["hello there my friend"], "en"), false, "already the spoken language");
	assert.equal(captionsNeedTranslation(["hello there my friend"], "es"), true);
	// Nothing to do: the cues come back as they are, no model loaded.
	const cues = [{ id: "a", text: "hello there my friend", words: [{ text: "hello" }] }];
	assert.deepEqual(await translateSubtitles(cues, "en"), cues);
	assert.deepEqual(await translateSubtitles(cues, undefined), cues);
	const { languageDirectiveFor } = await import("../lib/social/meta-llm");
	assert.equal(languageDirectiveFor("ja"), "Write everything in Japanese, including the hashtags. ");
	assert.equal(languageDirectiveFor(""), "");
	assert.equal(languageDirectiveFor(undefined), "");
	const writer = src("lib/social/meta-llm.ts");
	assert.match(writer, /const language = resolveSetting\(aiSettings\?\.language, platformOverride\?\.language, accountOverride\?\.language\);/);
	assert.ok((writer.match(/\$\{languageDirective\}/g) ?? []).length >= 6, "every field prompt carries the language");
	assert.match(src("packages/actioneditor-editor/services/caption-generation.ts"), /subtitles = await translateSubtitles\(subtitles, language/);
	for (const p of ["packages/actioneditor-editor/editor/inspector/CaptionGeneratePanel.tsx"]) {
		assert.match(src(p), /t\("sameAsSpoken"\)/, p);
		assert.match(src(p), /OUTPUT_LANGUAGES\.map/, p);
	}
	assert.match(src("lib/i18n/messages/en/inspector.json"), /"sameAsSpoken": "Same as spoken"/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.equal((ops.match(/await translateSubtitles\(/g) ?? []).length, 3, "add, from audio, from the Sources transcript");
	const tools = readSource("lib/mcp/tools/editor.ts");
	assert.equal((tools.match(/language: \{\s*type: "string",\s*description: "ISO 639-1 code/g) ?? []).length, 2);
	assert.match(src("lib/mcp/tools/pipelines.ts"), /if \(language !== undefined\) patch\.language = language;/);
	assert.match(src("lib/ai-director/pipeline-settings-schema.ts"), /"aiSettings\.language": \{/);
	assert.match(src("packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx"), /onUpdateAiCopy\("language", e\.target\.value \|\| undefined\)/);
	assert.equal((src("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx").match(/language: aiSettings\.language,/g) ?? []).length, 4);
	assert.match(src("packages/actioneditor-editor/editor/ExportCompleteModal.tsx"), /aiSettings: \{ language: localLanguage \}/);
});

test("auto-save saves the project where it lives, once a minute by default, under the Settings → General switch", async () => {
	const { autoSaveManager } = await import("../packages/actioneditor-editor/services/auto-save");
	const project = {
		id: "p1",
		name: "First",
		modifiedAt: 1,
		timeline: { tracks: [], subtitles: [] },
		mediaLibrary: { items: [] },
		settings: {},
	} as unknown as import("@actioneditor/core").Project;
	let saves = 0;
	autoSaveManager.setProjectSaver(async () => {
		saves += 1;
	});
	autoSaveManager.configure({ enabled: true, interval: 3_600_000 });
	autoSaveManager.start(() => project);
	try {
		await autoSaveManager.runTick();
		assert.equal(saves, 1, "a project never saved this session is saved on the first tick");
		await autoSaveManager.runTick();
		assert.equal(saves, 1, "nothing changed: nothing saved");
		(project as { name: string }).name = "Second";
		await autoSaveManager.runTick();
		assert.equal(saves, 2, "a change the counts cannot see still saves");
		(project as { name: string }).name = "Third";
		autoSaveManager.markProjectSaved();
		await autoSaveManager.runTick();
		assert.equal(saves, 2, "a save by hand leaves nothing for the tick");
		autoSaveManager.pause();
		(project as { name: string }).name = "Fourth";
		await autoSaveManager.runTick();
		assert.equal(saves, 2, "paused during a generation run");
		autoSaveManager.resume();
		autoSaveManager.configure({ enabled: false });
		await autoSaveManager.runTick();
		assert.equal(saves, 2, "switched off in Settings");
		assert.ok(autoSaveManager.getLastProjectSavedAt());
	} finally {
		autoSaveManager.configure({ enabled: false });
		autoSaveManager.stop();
		autoSaveManager.setProjectSaver(null);
	}
	assert.match(src("packages/actioneditor-editor/stores/settings-store.ts"), /autoSaveInterval: 1,/);
	assert.match(readSource("packages/actioneditor-editor/stores/project-store.ts"), /interval: Math\.max\(1, s\.autoSaveInterval\) \* 60_000,/);
	const host = src("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(host, /const canAutoSave = savesLocally \|\| \(activeOwned && !activeBuiltin\);/);
	// rethrow: a failed save must reach the tick, which then keeps the old hash and retries.
	assert.match(host, /autoSaveManager\.setProjectSaver\(\(\) => handleSave\(\{ attach: false, rethrow: true \}\)\);/);
	assert.equal((host.match(/autoSaveManager\.markProjectSaved\((savedProjectHash)?\);/g) ?? []).length, 2, "both the local and the account save mark it");
	const panel = src("packages/actioneditor-editor/editor/settings/GeneralPanel.tsx");
	assert.match(panel, /data-autosave-last/);
	assert.match(panel, /guest \? t\("autoSaveHintGuest"\)/);
	assert.match(src("lib/i18n/messages/en/editorSettings.json"), /"autoSaveHintGuest": "Saves your project on this device/);
});

test("the guest fetch guard lets sign-in calls through: the login dialog posts from under it", async () => {
	const { isGuestBlockedUrl } = await import("../components/action-editor-backdrop/guest-fetch-guard");
	const origin = "https://www.actioneditor.com";
	assert.equal(isGuestBlockedUrl("/api/auth/otp/send", origin), false);
	assert.equal(isGuestBlockedUrl("/api/auth/password", origin), false);
	assert.equal(isGuestBlockedUrl("/api/guest/templates", origin), false);
	assert.equal(isGuestBlockedUrl("/api/projects", origin), true);
	assert.equal(isGuestBlockedUrl("/api/authors", origin), true);
});

test("a guest reads the courses, boards and sales pages any visitor sees, and writes none", async () => {
	const { isGuestBlockedUrl } = await import("../components/action-editor-backdrop/guest-fetch-guard");
	const origin = "https://www.actioneditor.com";
	const id = "11111111-1111-4111-8111-111111111111";
	for (const path of ["training", `training/lessons/${id}`, "training/search?q=a", "community", `community/boards/${id}?sort=new`, `community/threads/${id}`, `access/offers?for=board:${id}`]) {
		assert.equal(isGuestBlockedUrl(`/api/${path}`, origin), false, path);
		assert.equal(isGuestBlockedUrl(`/api/ae/${path}`, origin), false, `ae/${path}`);
		assert.equal(isGuestBlockedUrl(`/api/${path}`, origin, "POST"), true, `POST ${path}`);
	}
	for (const path of ["training/admin", "training/progress", "community/admin", "access/admin", "community/unsubscribe", "ae/link"]) {
		assert.equal(isGuestBlockedUrl(`/api/${path}`, origin), true, path);
	}
});

test("a guest sees what this computer is doing, in order, and can cancel it", () => {
	// The bar in the corner an account's job queue uses, fed by the work gate
	// and the clip-keyed registries instead of mcp_jobs rows.
	const page = src("components/guest-editor/guest-editor-page.tsx");
	assert.match(page, /const GuestWorkBar = dynamic\(\(\) => import\("\.\/guest-work-bar"\), \{ ssr: false \}\)/);
	assert.match(page, /<GuestEditor templateId=\{templateId\} \/>\s*<GuestWorkBar \/>/);
	const bar = src("components/guest-editor/guest-work-bar.tsx");
	// Every tab's work of this browser (services/browser-work.ts wraps local-work.ts).
	assert.match(bar, /useBrowserWork\(\)/);
	assert.match(bar, /HELP_PANEL_EVENT/, "shares the corner with the help panel like the account bar");
	assert.doesNotMatch(bar, /setMcpAvailability|\/api\/mcp\/jobs/, "nothing is relayed to a guest: no Busy toggle, no job API");
	assert.match(bar, /<LocalWorkList items=\{items\} \/>/, "the list is the account bar's On this computer list");
	assert.match(src("app/(workspace)/workspace/job-queue-panel.tsx"), /disabled=\{!item\.cancellable\}/);
	const work = src("packages/actioneditor-editor/services/local-work.ts");
	for (const name of ["listWork", "cancelWork", "subscribeWorkList", "listVoiceoverJobs", "listTalkingPortraitJobs", "listLocalSceneHopJobs"]) {
		assert.match(work, new RegExp(`\\b${name}\\b`), name);
	}
	// Every heavy guest tool call takes the gate, so it is listed and runs one at a time.
	const run = src("lib/ai-director/run-mcp-tool.ts");
	assert.equal((run.match(/runExclusive\(workClass, \{ priority: "interactive", label: tool \}, \(signal\) => local\.run\(args, signal\)\)/g) ?? []).length, 2);
});

test("the X on a running picture-model job stops it: the gate's signal reaches the model load, the frames and the generation", () => {
	const run = src("lib/ai-director/run-mcp-tool.ts");
	assert.equal((run.match(/\(signal\) => local\.run\(args, signal\)/g) ?? []).length, 2);
	const tools = src("lib/ai-director/guest-tools.ts");
	assert.match(tools, /return understandInTab\(args, \(\) => \{\}, signal\)/);
	assert.match(tools, /return compareMediaInTab\(args, \(\) => \{\}, signal\)/);
	const understand = src("packages/actioneditor-editor/services/browser-understand.ts");
	assert.match(understand, /lease = await acquire\("vlm", \{[\s\S]{0,120}signal,/, "the model load takes the signal");
	assert.match(understand, /temperature: a\.temperature \?\? VISION_TEMPERATURE,\s*signal,/, "every ask takes the signal");
	assert.match(src("lib/browser-ai/families/vlm.ts"), /next\.initialize\(id, \(pct, message\) => onProgress\(\{ pct, message \}\), signal\)/);
	const backend = src("lib/llm/backends/wllama-backend.ts");
	assert.match(backend, /worker\.postMessage\(\{ type: "abort", requestId \}\)/);
	assert.match(backend, /this\.worker\?\.terminate\(\);\s*this\.worker = null;\s*reject\(new Error\("Stopped"\)\)/, "a cancelled load ends the worker and its download");
	const worker = src("public/wllama/llm-worker.js");
	assert.match(worker, /if \(data\?\.type === "abort"\) \{\s*aborts\.get\(data\.requestId\)\?\.abort\(\);\s*return;/, "abort is handled outside the serial queue");
	assert.match(worker, /request\.abortSignal = signalThatTells\(aborts\.get\(data\.requestId\)\.signal, data\.requestId, [^;]+\);\s*await readBeginning\(request, options\?\.beginning\);\s*const response = await answer\(request\);/);
	assert.match(worker, /const \{ response_format: _format, \.\.\.rest \} = request;\s*try \{\s*await answer\(\{ \.\.\.rest,/, "what it reads first ends with it too");
	assert.match(worker, /await instance\.createChatCompletion\(request\)/);
	assert.match(src("lib/ai-director/director-complete.ts"), /\(signal\) =>\s*withLlm\(/);
});

test("a guest's paperclip in the Director picks a picture or video from this computer, not a library", () => {
	const hub = src("packages/actioneditor-editor/tour/TourHub.tsx");
	assert.match(hub, /import \{ addLocalFiles, LOCAL_SOURCE_ID, listLocalSources \} from "\.\.\/services\/local-sources";/);
	// In the Claude artifact, with no file picked, the Director is told the files on this computer.
	assert.match(hub, /if \(!files\.length && tabDirector\(\)\) \{\s*const local = await listLocalSources\(\)/);
	assert.match(hub, /onClick=\{\(\) => \(!getEditorHost\(\)\.libraries\.account \? localPickRef\.current\?\.click\(\) : setPickingFiles\(true\)\)\}/);
	assert.match(hub, /ref=\{localPickRef\}\s*type="file"\s*accept="image\/\*,video\/\*"\s*multiple/);
	// The picked file lands in This computer and is attached by id with provider Local,
	// which lib/ai-director/look.ts hands to the local media_understand by fileId.
	assert.match(hub, /const \{ added, skipped \} = await addLocalFiles\(Array\.from\(list\)\);/);
	assert.match(hub, /next\.push\(\{ fileId: file\.id, provider: "Local", name: file\.name, contentType: file\.type \}\);/);
	assert.match(hub, /canned\("couldNotAttach", \{ files: skipped\.join\("; "\) \}\)/);
	assert.match(src("lib/i18n/messages/en/tourHub.json"), /"couldNotAttach": "I couldn't attach \{files\}\."/);
	// An account's picker offers pictures too, since a look can take either.
	assert.match(hub, /title=\{t\("pickerTitle"\)\}\s*accept=\{\["video", "image"\]\}/);
	assert.match(src("lib/i18n/messages/en/tourHub.json"), /"pickerTitle": "Choose videos or pictures"/);
});

// ── What a guest's tools make stays on this device, with no account request ──

/**
 * Just enough IndexedDB for local-projects.ts and the media store (actioneditor-core
 * StorageEngine), and for local-sources.ts to open and list its files: a guest's
 * sweep reads them before it frees a blob.
 */
function installMemoryIndexedDb(): void {
	const g = globalThis as Record<string, unknown>;
	if (g.indexedDB) return;
	// The key path is a field name, or "" for a store whose keys come with each put (unused here).
	type Store = { keyPath: string; rows: Map<unknown, unknown>; indexes: Map<string, string> };
	const dbs = new Map<string, Map<string, Store>>();
	const request = <T,>(run: () => T) => {
		const req: { result?: T; error: unknown; onsuccess: null | (() => void); onerror: null | (() => void) } = {
			error: null,
			onsuccess: null,
			onerror: null,
		};
		setTimeout(() => {
			try {
				req.result = run();
				req.onsuccess?.();
			} catch (e) {
				req.error = e;
				req.onerror?.();
			}
		}, 0);
		return req;
	};
	const rowsWhere = (store: Store, key: string | null, query: unknown) =>
		[...store.rows.values()].filter((r) => query === undefined || (key ? (r as Record<string, unknown>)[key] : r) === query);
	const objectStore = (store: Store) => ({
		get: (key: unknown) => request(() => store.rows.get(key)),
		put: (value: Record<string, unknown>) =>
			request(() => {
				store.rows.set(value[store.keyPath], value);
				return value[store.keyPath];
			}),
		delete: (key: unknown) => request(() => void store.rows.delete(key)),
		getAll: (query?: unknown) => request(() => rowsWhere(store, null, query)),
		createIndex: (name: string, keyPath: string) => void store.indexes.set(name, keyPath),
		index: (name: string) => ({ getAll: (query?: unknown) => request(() => rowsWhere(store, store.indexes.get(name) ?? "", query)) }),
	});
	g.indexedDB = {
		open(name: string) {
			const req: Record<string, unknown> = { error: null };
			setTimeout(() => {
				const known = dbs.get(name);
				const stores = known ?? new Map<string, Store>();
				dbs.set(name, stores);
				req.result = {
					objectStoreNames: { contains: (n: string) => stores.has(n) },
					createObjectStore: (n: string, opts?: { keyPath?: string }) => {
						const store: Store = { keyPath: opts?.keyPath ?? "", rows: new Map(), indexes: new Map() };
						stores.set(n, store);
						return objectStore(store);
					},
					transaction: () => ({
						objectStore: (n: string) => {
							const store = stores.get(n);
							if (!store) throw new Error(`no object store ${n}`);
							return objectStore(store);
						},
						onabort: null,
						error: null,
					}),
					close() {},
				};
				if (!known) (req.onupgradeneeded as ((e: unknown) => void) | undefined)?.({ target: req });
				(req.onsuccess as (() => void) | undefined)?.();
			}, 0);
			return req;
		},
	};
}

/** Every request a test makes, but a file: one (a wasm the engines read when imported). */
function recordRequests() {
	const realFetch = globalThis.fetch;
	const sent: string[] = [];
	globalThis.fetch = (async (input: unknown) => {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.startsWith("file:")) sent.push(url);
		return new Response("", { status: 404 });
	}) as typeof fetch;
	return {
		sent,
		restore: () => {
			globalThis.fetch = realFetch;
		},
	};
}

async function asGuest<T>(run: () => Promise<T>): Promise<T> {
	const session = await import("../lib/editor/session");
	session.setEditorSessionMode("guest");
	try {
		return await run();
	} finally {
		session.setEditorSessionMode("account");
	}
}

/** The loader and the save narrate every step; the assertions are what matter here. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const kept = { log: console.log, info: console.info, warn: console.warn, error: console.error };
	console.log = console.info = console.warn = console.error = () => {};
	try {
		return await run();
	} finally {
		Object.assign(console, kept);
	}
}

const textAndAudioEdit = (text: string, audioSrc: string) => ({
	timeline: {
		tracks: [
			{ clips: [{ start: 0, length: 3, asset: { type: "text", text } }] },
			{ clips: [{ start: 0, length: 2, asset: { type: "audio", src: audioSrc } }] },
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
});

test("a guest's uploadMediaBlob keeps the blob in this tab: a blob: URL, and no request", async () => {
	const { GUEST_EDITOR_CONTEXT } = await import("../lib/editor/session");
	const { uploadMediaBlob, uploadCaptionSrtsForEdit } = await import("../lib/editor/export-bridge");
	const { uploadNarrationForEdit } = await import("../lib/narration/sync");
	const net = recordRequests();
	try {
		await asGuest(async () => {
			// An account's upload routes in the context too (the presenter builds one): still nothing leaves.
			const withRoutes = {
				...GUEST_EDITOR_CONTEXT,
				imageUploadUrl: "/api/editor/shotstack-templates/upload-image",
				videoUploadUrl: "/api/editor/shotstack-templates/upload-video",
			};
			for (const context of [GUEST_EDITOR_CONTEXT, withRoutes]) {
				const url = await uploadMediaBlob({
					blob: new Blob(["png"], { type: "image/png" }),
					filename: "still.png",
					contentType: "image/png",
					templateId: "editor-generate-image",
					context,
				});
				assert.match(url, /^blob:/);
				URL.revokeObjectURL(url);
			}
			// The account save's narration and caption hosting leave a guest's edit as it is:
			// the URLs they write would be blob: ones that die with the tab.
			const edit = {
				timeline: {
					tracks: [
						{ clips: [{ start: 0, length: 2, asset: { type: "text-to-speech", text: "Hello there", voice: "Amy" } }] },
						{ clips: [{ start: 0, length: 2, asset: { type: "rich-caption", words: [{ text: "Hello", start: 0, end: 1 }] } }] },
					],
				},
			};
			const before = JSON.stringify(edit);
			await uploadNarrationForEdit(edit, "local_aaaa000000000001", GUEST_EDITOR_CONTEXT);
			await uploadCaptionSrtsForEdit(edit, "local_aaaa000000000001", GUEST_EDITOR_CONTEXT);
			assert.equal(JSON.stringify(edit), before);
		});
	} finally {
		net.restore();
	}
	assert.deepEqual(net.sent, []);
});

test("a guest's editor_open reads this device and editor_save_template writes it, media as local://, with no request", async () => {
	installMemoryIndexedDb();
	const { GUEST_EDITOR_CONTEXT } = await import("../lib/editor/session");
	const local = await import("../packages/actioneditor-editor/services/local-projects");
	const media = await import("../packages/actioneditor-editor/services/media-storage");
	const { loadTemplateIntoStore } = await import("../lib/ai-director/load-template-into-store");
	const { saveProjectAsTemplate } = await import("../lib/editor/automation");
	const { uploadMediaBlob } = await import("../lib/editor/export-bridge");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const ID = "local_aaaa000000000001";
	const meta = { duration: 2, width: 0, height: 0, frameRate: 0, codec: "pcm", sampleRate: 48000, channels: 1, fileSize: 4 };
	await media.saveMediaBlob(ID, "m-voice", new Blob(["RIFF"], { type: "audio/wav" }), meta);
	await local.writeLocalTemplate({ id: ID, name: "Beach day", edit: textAndAudioEdit("Hello beach", "local://m-voice") });
	const open = (templateId: string) =>
		loadTemplateIntoStore({ templateId, context: GUEST_EDITOR_CONTEXT, hydrateMedia: false });
	const net = recordRequests();
	try {
		await asGuest(() =>
			quietly(async () => {
				await open(ID);
				let project = useProjectStore.getState().project;
				assert.equal(project.id, ID);
				assert.equal(project.name, "Beach day");
				const audio = project.mediaLibrary.items.find((i) => i.type === "audio");
				assert.ok(audio?.blob, "the file's blob is back from this browser");
				assert.equal(audio.originalUrl, "local://m-voice");

				// What a tool made in the tab: the blob on the item, its URL the tab's blob: one.
				const made = new Blob(["RIFFmade"], { type: "audio/wav" });
				const tabUrl = await uploadMediaBlob({
					blob: made,
					filename: "voiceover.wav",
					contentType: "audio/wav",
					templateId: "editor-voiceover",
					context: GUEST_EDITOR_CONTEXT,
				});
				const items = project.mediaLibrary.items.map((i) => (i.id === audio.id ? { ...i, blob: made, originalUrl: tabUrl } : i));
				useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } });

				assert.equal(await saveProjectAsTemplate(GUEST_EDITOR_CONTEXT, "Beach day 2", { templateId: ID }), ID);
				const row = await local.readLocalTemplate(ID);
				assert.equal(row?.name, "Beach day 2");
				const saved = JSON.stringify(row?.edit);
				assert.deepEqual(saved.match(/local:\/\/[^"]+/g), [`local://${audio.id}`], "the saved edit names the blob kept here");
				assert.doesNotMatch(saved, /blob:/, "not the tab's blob: URL");
				assert.equal(await (await media.loadMediaBlob(audio.id))?.text(), "RIFFmade", "and the blob is in this browser");
				const live = useProjectStore.getState().project.mediaLibrary.items.find((i) => i.id === audio.id);
				assert.equal(live?.originalUrl, `local://${audio.id}`, "the store keeps the src the edit has");

				// A reload: the same project, with the file the tool made.
				await open(ID);
				project = useProjectStore.getState().project;
				assert.equal(project.name, "Beach day 2");
				const back = project.mediaLibrary.items.find((i) => i.type === "audio");
				assert.equal(back?.originalUrl, `local://${audio.id}`);
				assert.equal(await back?.blob?.text(), "RIFFmade");

				// No templateId: a new project on this device.
				const copy = await saveProjectAsTemplate(GUEST_EDITOR_CONTEXT, "Beach copy", {});
				assert.match(copy, /^local_/);
				assert.notEqual(copy, ID);
				assert.equal((await local.readLocalTemplate(copy))?.name, "Beach copy");

				// An account's template, or a project not kept here, is refused before any request.
				await assert.rejects(open("tpl_account_row"), /Template tpl_account_row is not on this device/);
				await assert.rejects(open("local_ffff000000000009"), /No project local_ffff000000000009 is saved on this device/);
				await assert.rejects(
					saveProjectAsTemplate(GUEST_EDITOR_CONTEXT, "x", { templateId: "tpl_account_row" }),
					/Template tpl_account_row is not on this device/,
				);
			}),
		);
	} finally {
		net.restore();
	}
	assert.deepEqual(net.sent, [], "nothing went to /api/guest/templates, or anywhere else");
});

test("a guest's editor_open tells the editor on screen in the same step, so its next save goes to that project", async () => {
	installMemoryIndexedDb();
	const { GUEST_EDITOR_CONTEXT } = await import("../lib/editor/session");
	const local = await import("../packages/actioneditor-editor/services/local-projects");
	const { loadTemplateIntoStore } = await import("../lib/ai-director/load-template-into-store");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const OPEN = "local_aaaa000000000011";
	const OTHER = "local_bbbb000000000012";
	await local.writeLocalTemplate({ id: OTHER, name: "Second", edit: textAndAudioEdit("two", "local://none") });
	const adopted: Array<{ id: string; name: string; inStore: string }> = [];
	const g = globalThis as Record<string, unknown>;
	g.window = {
		__mediaEditorLocalTemplate: {
			id: () => OPEN,
			adopt: (m: { id: string; name: string }) => adopted.push({ ...m, inStore: useProjectStore.getState().project.id }),
		},
	};
	let atLoad = "";
	try {
		await asGuest(() =>
			quietly(() =>
				loadTemplateIntoStore({
					templateId: OTHER,
					context: GUEST_EDITOR_CONTEXT,
					hydrateMedia: false,
					onProjectLoaded: () => {
						atLoad = useProjectStore.getState().project.id;
					},
				}),
			),
		);
	} finally {
		delete g.window;
	}
	assert.equal(atLoad, OTHER);
	assert.deepEqual(adopted, [{ id: OTHER, name: "Second", inStore: OTHER }], "told as the store takes the project");
	// The host's side: it saves to the project it was told, under that name, and the address names it;
	// a save of a project that belongs to another one of this device's projects is refused, as an account's is.
	const host = src("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(
		host,
		/w\.__mediaEditorLocalTemplate = \{\s*id: \(\) => activeTemplateIdRef\.current,\s*adopt: \(meta: \{ id: string; name: string \}\) => \{\s*if \(!isLocalTemplateId\(meta\.id\)\) return;\s*applyOpenMeta\(\{ id: meta\.id, name: meta\.name, isBuiltin: false, isOwned: true \}\);\s*const href = editorHref\(context, meta\.id\);/,
	);
	assert.match(host, /if \(!opts\?\.targetTemplateId\) \{\s*assertSaveTarget\(currentProject\.id, activeTemplateId, "OpenReelEditorHost"\);/);
});

test("a guest's editor_save_template saves the open project, refuses another one, and tells the editor on screen", async () => {
	const { saveGuestTemplate } = await import("../packages/actioneditor-editor/services/guest-local-template");
	const rows = new Map<string, { id: string; name: string }>([["local_open", { id: "local_open", name: "Trip" }]]);
	const saves: Array<{ name: string; templateId?: string; preserveName: boolean }> = [];
	const adopted: Array<{ id: string; name: string }> = [];
	let projectName = "Trip";
	const deps = {
		project: () => ({ id: "local_open", name: projectName }),
		boundTemplateFor: () => "local_open",
		host: () => ({ id: () => "local_open", adopt: (m: { id: string; name: string }) => void adopted.push(m) }),
		readRow: async (id: string) => (rows.get(id) ?? null) as never,
		save: async (name: string, opts: { templateId?: string; preserveName: boolean }) => {
			saves.push({ name, ...opts });
			const id = opts.templateId ?? `local_new${saves.length}`;
			rows.set(id, { id, name: opts.preserveName ? (rows.get(id)?.name ?? name) : name });
			return id;
		},
	};
	const out = await saveGuestTemplate({ name: "Trip cut" }, deps);
	assert.equal(out.templateId, "local_open");
	assert.equal(out.saved, "overwrote");
	assert.equal(out.savedTo, "this device");
	assert.deepEqual(adopted.at(-1), { id: "local_open", name: "Trip cut" }, "the editor on screen saves there, under that name");
	// The empty-project placeholder never renames a saved project.
	projectName = "Untitled";
	await saveGuestTemplate({}, deps);
	// Saved where the editor saves, so it counts as saved; a copy (below) does not.
	assert.deepEqual(saves.at(-1), { name: "Untitled Template", templateId: "local_open", preserveName: true, markSaved: true });
	assert.equal(rows.get("local_open")?.name, "Trip cut");
	// A copy is a new project; the editor stays on the one it has open.
	const told = adopted.length;
	const copy = await saveGuestTemplate({ asNew: true, name: "Trip copy" }, deps);
	assert.equal(copy.saved, "created");
	assert.notEqual(copy.templateId, "local_open");
	assert.equal((saves.at(-1) as { markSaved?: boolean }).markSaved, false);
	assert.match(copy.note, /the editor stays on local_open/);
	assert.equal(adopted.length, told);
	// Another project's id, or an account's, is refused before anything is written.
	const written = saves.length;
	await assert.rejects(saveGuestTemplate({ templateId: "local_other" }, deps), /local_other is not the project open in this editor \(local_open\)/);
	await assert.rejects(saveGuestTemplate({ templateId: "tpl_1" }, deps), /Template tpl_1 is not on this device/);
	assert.equal(saves.length, written);
	// editor_save_template goes here for a guest, before any account step.
	assert.match(
		readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts"),
		/if \(!getEditorHost\(\)\.storage\.account\) \{\s*const \{ guestSaveDeps, saveGuestTemplate \} = await import\("\.\.\/guest-local-template"\);\s*const out = await saveGuestTemplate\(args, await guestSaveDeps\(context\)\);/,
	);
});

test("a guest's editor_begin keeps the open project and gives the new one its own place on this device", async () => {
	const { keepGuestProjectBeforeBegin, startGuestProjectOnThisDevice } = await import("../packages/actioneditor-editor/services/guest-local-template");
	const rows = new Map<string, { id: string; name: string }>([["local_open", { id: "local_open", name: "Summer Sale promo" }]]);
	const saves: Array<{ name: string; templateId?: string; preserveName: boolean; markSaved?: boolean }> = [];
	let openId: string | null = "local_open";
	let projectName = "Summer Sale promo";
	let clips = true;
	let unsaved = true;
	const deps = {
		project: () => ({ id: "p1", name: projectName }),
		boundTemplateFor: () => null,
		host: () => ({
			id: () => openId,
			adopt: (m: { id: string; name: string }) => {
				openId = m.id;
			},
		}),
		readRow: async (id: string) => (rows.get(id) ?? null) as never,
		save: async (name: string, opts: { templateId?: string; preserveName: boolean; markSaved?: boolean }) => {
			saves.push({ name, ...opts });
			const id = opts.templateId ?? `local_new${saves.length}`;
			rows.set(id, { id, name: opts.preserveName ? (rows.get(id)?.name ?? name) : name });
			return id;
		},
		hasClips: () => clips,
		mayHaveUnsavedEdits: () => unsaved,
	};
	// The open project's last edits are saved onto its own row first.
	assert.equal(await keepGuestProjectBeforeBegin(deps), "local_open");
	assert.deepEqual(saves.at(-1), { name: "Summer Sale promo", templateId: "local_open", preserveName: true, markSaved: true });
	// editor_begin has replaced the project: it gets a row of its own, and the editor saves there from now on.
	projectName = "Winter promo";
	const fresh = await startGuestProjectOnThisDevice(deps);
	assert.equal(fresh, "local_new2");
	assert.equal(openId, "local_new2", "the next save, the agent's or autosave, no longer lands on the old project");
	assert.equal(rows.get("local_open")?.name, "Summer Sale promo");
	assert.equal(rows.get("local_new2")?.name, "Winter promo");
	// Nothing to keep: already saved, or an empty project that never had a row.
	unsaved = false;
	const before = saves.length;
	assert.equal(await keepGuestProjectBeforeBegin(deps), null);
	unsaved = true;
	clips = false;
	openId = "local_never_saved";
	assert.equal(await keepGuestProjectBeforeBegin(deps), null);
	assert.equal(saves.length, before);
	// No editor on screen: nothing to point anywhere.
	assert.equal(await startGuestProjectOnThisDevice({ ...deps, host: () => null }), null);
	// The begin handler does both, for a guest only.
	assert.match(
		src("packages/actioneditor-editor/services/mcp-relay-handlers.ts"),
		/if \(getEditorHost\(\)\.storage\.account\) return ops\.editorBegin\(next, onProgress\);[\s\S]{0,400}const keptTemplateId = await keepGuestProjectBeforeBegin\(deps\);\s*const out = await ops\.editorBegin\(next, onProgress\);\s*const templateId = await startGuestProjectOnThisDevice\(deps\);/,
	);
});

test("a guest's saved template joins a pipeline kept in this browser, and the answer says when it is on none", async () => {
	const { attachGuestTemplateToPipeline } = await import("../packages/actioneditor-editor/services/guest-local-template");
	const pipelines = new Map([["local_pipeline_a", { id: "local_pipeline_a", name: "Promos" }]]);
	const assigned: Array<{ templateId: string; pipelineId: string | null; ratioId: string }> = [];
	let selected: string | null = null;
	const deps = {
		readPipeline: async (id: string) => pipelines.get(id) ?? null,
		ratioId: () => "9:16",
		assign: async (o: { templateId: string; name: string; ratioId: string; pipelineId: string | null }) => {
			const pipelineId = o.pipelineId ?? selected;
			if (!pipelineId) return { action: "skipped", pipelineId: null };
			assigned.push({ templateId: o.templateId, pipelineId, ratioId: o.ratioId });
			return { action: "new-group", pipelineId };
		},
	};
	const saved = { templateId: "local_t1", name: "Summer Sale promo" };
	// No pipeline named and none open in the editor: saved, and the AI is told it is on no pipeline and what to do.
	const loose = await attachGuestTemplateToPipeline(saved, {}, null, deps);
	assert.equal(loose.pipelineId, undefined);
	assert.match(loose.pipeline, /^Not on a pipeline: .*pipeline_list.*pipeline_create.*editor_save_template \{ pipelineId \}/);
	// The pipeline named on the call, or remembered from editor_begin.
	const named = await attachGuestTemplateToPipeline(saved, { pipelineId: "local_pipeline_a" }, null, deps);
	assert.deepEqual([named.pipelineId, named.pipeline], ["local_pipeline_a", 'On the pipeline "Promos", saved in this browser.']);
	assert.equal((await attachGuestTemplateToPipeline(saved, {}, "local_pipeline_a", deps)).pipelineId, "local_pipeline_a");
	assert.deepEqual(assigned.at(-1), { templateId: "local_t1", pipelineId: "local_pipeline_a", ratioId: "9:16" });
	// With none named, the pipeline open in the editor; a copy joins one only when named.
	selected = "local_pipeline_a";
	assert.equal((await attachGuestTemplateToPipeline(saved, {}, null, deps)).pipelineId, "local_pipeline_a");
	assert.equal((await attachGuestTemplateToPipeline(saved, { asNew: true }, null, deps)).pipelineId, undefined);
	// A pipeline that is not in this browser (an account's id, a typo) is said, and nothing is assigned.
	const before = assigned.length;
	const missing = await attachGuestTemplateToPipeline(saved, { pipelineId: "pipe_account_1" }, null, deps);
	assert.match(missing.pipeline, /no pipeline pipe_account_1 is saved in this browser/);
	assert.equal(assigned.length, before);
	// The guest save runs it, and a guest's agent can make a pipeline.
	assert.match(
		readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts"),
		/return \{ \.\.\.out, \.\.\.\(await attachGuestTemplateToPipeline\(out, args, await rememberDestinationPipeline\(args\)\)\) \};/,
	);
	const { guestToolDescriptors } = await import("../lib/ai-director/guest-tools");
	const names = (await guestToolDescriptors()).map((t) => t.name);
	assert.ok(names.includes("pipeline_create") && names.includes("pipeline_list"));
	const { GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	assert.ok((GUEST_TOOL_ALLOW_LIST as readonly string[]).includes("pipeline_create"));
});

test("a new video never turns into a clip job on a made-up file, and a guest's clip tool asks no server", async () => {
	const { inventedClipSource } = await import("../lib/ai-director/agent-loop");
	const shown = "Create a new video about Action Editor. Make it 30 seconds. Use a voiceover.\nFILES: (none)";
	// What Qwen 4B did on 2026-11-21: a clip tool with a provider and file it invented.
	assert.match(inventedClipSource("clip_generate_ideas", { provider: "YouTube", fileId: "abc123" }, shown) ?? "", /was not run: no file abc123 is listed.*slide_plan/);
	assert.match(inventedClipSource("clip_generate_ideas", { provider: "Local" }, shown) ?? "", /no file was named/);
	assert.match(inventedClipSource("clip_list_ideas", { fileId: "abc123" }, shown) ?? "", /was not run/);
	// A file the model was shown, a schema question, a list by pipeline and every other tool run as before.
	assert.equal(inventedClipSource("clip_generate_ideas", { provider: "Local", fileId: "lf_1" }, `${shown}\nFILES: Local lf_1 demo.mp4`), null);
	assert.equal(inventedClipSource("clip_generate_ideas", { __schema: true }, shown), null);
	assert.equal(inventedClipSource("clip_list_ideas", { pipelineId: "p1" }, shown), null);
	assert.equal(inventedClipSource("slide_plan", {}, shown), null);
	assert.match(src("lib/ai-director/agent-loop.ts"), /const invented = inventedClipSource\(tool, args, `\$\{shown\}\\n\$\{transcript\}`\);\s*if \(invented\) \{\s*lines\.push\(invented\);\s*continue;/);
	// The one-tool turn a small model uses: told what a new video starts with, and a made-up file is answered, not run.
	const loop = src("lib/ai-director/agent-loop.ts");
	// The Claude artifact adds what each tool does and its slideshow rule; elsewhere both are empty.
	assert.match(loop, /TOOLS: \$\{allow\.join\(", "\)\}\\n\$\{tab \? await artifactToolLines\(allow\) : ""\}\$\{NEW_VIDEO_RULE\}\$\{tab \? `\$\{ARTIFACT_SLIDESHOW_RULE\}\$\{VOICE_CLONE_RULE\}` : ""\}\$\{pageTools \? `\$\{LOOK_AT_CANVAS_RULE\}\$\{DECK_RULE\}` : ""\}\\nPick the one tool/);
	assert.match(loop, /NEW_VIDEO_RULE =\s*"[^"]*clip_generate_ideas and clip_list_ideas are only for a video file named in NOTES; never for a new video\. A new video with a voiceover and no source file: editor_add_voiceover/);
	assert.match(loop, /if \(inventedClipSource\(tool, args, [^)]*\)\) \{\s*return \{ reply: NO_CLIP_SOURCE_REPLY, transcript: opts\.transcript, waiting: true, slideDraft: null \};/);
	// The guest check sits before the transcript request, so nothing is asked of a server.
	const handlers = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	const guard = handlers.indexOf("if (!getEditorHost().libraries.account) throw new Error(GUEST_CLIP_SOURCE_MESSAGE);");
	const request = handlers.indexOf("fetch(`/api/external-transcripts?${transcriptQs}`");
	assert.ok(guard > 0 && request > guard, "refused before the request");
	assert.match(handlers, /GUEST_CLIP_SOURCE_MESSAGE =\s*'Clip ideas come from a video file the person added: provider "Local" and a fileId from source_list_files\./);
});

test("a guest's merge-row add is refused before a row is made, and nothing reads a pipeline", async () => {
	const { runEditorPreviewMergeRow } = await import("../packages/actioneditor-editor/editor/merge-row-actions");
	const { useMergeDataStore } = await import("../packages/actioneditor-editor/stores/merge-data-store");
	const rowCount = () => useMergeDataStore.getState().data.rows.length;
	const before = rowCount();
	const net = recordRequests();
	try {
		await asGuest(async () => {
			await assert.rejects(
				runEditorPreviewMergeRow({ add: true, pipelineId: "pipe-1", groupId: "group-1", values: { title: "Hi" } }),
				/Adding a merge row needs a free account: a merge row is saved on a pipeline in the account\./,
			);
			assert.equal(rowCount(), before, "no row is left in this tab's table");
			assert.deepEqual(await runEditorPreviewMergeRow({ pipelineId: "pipe-1", templateId: "local_x" }), { ok: true, rows: [] });
		});
	} finally {
		net.restore();
	}
	assert.deepEqual(net.sent, []);
});

test("a guest's refusals say why: the portrait is held back, it does not run on our servers", async () => {
	const { GUEST_UNAVAILABLE_TOOLS, guestToolUnavailable } = await import("../lib/ai-director/guest-tools");
	assert.ok(GUEST_UNAVAILABLE_TOOLS.has("editor_generate_portrait"), "still closed to guests");
	const portrait = guestToolUnavailable("editor_generate_portrait");
	assert.match(portrait, /^editor_generate_portrait needs a free account: it is not open to guests yet, although it runs in this browser\./);
	assert.doesNotMatch(portrait, /our servers/);
	assert.match(
		guestToolUnavailable("template_render_video"),
		/^template_render_video needs a free account: it runs on our servers\. editor_export_video renders the open project in this browser instead/,
	);
});

test("a guest's export is sharpened only on their own machines: with neither, prepare skips with a plain note, and nothing is uploaded or asked of a server", async () => {
	const { guestSharpenNote } = await import("../packages/actioneditor-editor/services/mcp-export-ops");
	assert.equal(
		guestSharpenNote(2, 1920, 1080),
		"2 source(s) are smaller than 1920x1080. Sharpening them needs the desktop app's Local AI Upscale, a connected Hugging Face, or a free account (our servers), so the export scales this footage to size on this device instead. Nothing was uploaded.",
	);
	const ops = src("packages/actioneditor-editor/services/mcp-export-ops.ts");
	const prepare = ops.slice(ops.indexOf("export async function prepareExportSourcesOp"), ops.indexOf("export async function maybePrepare"));
	const skip = prepare.indexOf("if (!upscaler && !getEditorHost().compute.cloud) {");
	assert.ok(skip > 0 && skip < prepare.indexOf("await runPrepare("), "editor_prepare_export_sources skips before any upload or job");
	assert.match(prepare, /note: guestSharpenNote\(scan\.needs\.length, width, height\),/);
	const inline = ops.slice(ops.indexOf("export async function maybePrepare"));
	const inlineSkip = inline.indexOf("if (!upscaler && !getEditorHost().compute.cloud) {");
	assert.ok(inlineSkip > 0 && inlineSkip < inline.indexOf("await runPrepare("), "an export's own prepare too");
	assert.match(inline, /return \{ prepared: 0, skippedReason: guestSharpenNote\(scan\.needs\.length, width, height\) \};/);
	assert.match(ops, /: !getEditorHost\(\)\.compute\.cloud\s*\? guestSharpenNote\(scan\.needs\.length, width, height\)/, "and the list says so");
	// Where it runs: this computer, then the person's Hugging Face, then our boxes, which a guest never asks.
	const prep = src("packages/actioneditor-editor/services/export-source-prepare.ts");
	const pick = prep.slice(prep.indexOf("export async function pickSourceUpscaler"), prep.indexOf("export async function isSourceUpscaleAvailable"));
	assert.ok(pick.indexOf('localMachineFor("upscale")') < pick.indexOf("hfStudioReady()"), "Local AI before Hugging Face");
	assert.ok(pick.indexOf("hfStudioReady()") < pick.indexOf("cloudUpscaleReady()"), "Hugging Face before our boxes");
	const cloud = prep.slice(prep.indexOf("async function cloudUpscaleReady"));
	assert.ok(cloud.indexOf("if (!getEditorHost().compute.cloud) return false;") < cloud.indexOf("fetch("), "a guest's check asks no server");
	// A guest's result stays in this browser: only an account uploads it.
	assert.match(prep, /\} else if \(account && \(upscaledPieces\.length > 1 \|\| onMachine\)\) \{/);
	// And a guest's Hugging Face check reads this browser's connection, not our server.
	const runner = src("packages/actioneditor-editor/services/hf-studio-runner.ts");
	const way = runner.slice(runner.indexOf("export function hfStudioWay"));
	assert.ok(way.indexOf("if (!getEditorHost().storage.account) return deviceConnection()") < way.indexOf("/api/user/compute-connections"));
	// Rebuilding a sharpened slice's wider window is the same upscaler: refused before any upload.
	const { runClipExtendTrim } = await import("../packages/actioneditor-editor/services/extend-trim");
	let uploads = 0;
	const run = await asGuest(() =>
		runClipExtendTrim(
			{ need: {} as never, availableSec: 2, extendedSec: 4, parentName: "Interview" },
			{
				uploadBlob: async () => {
					uploads++;
					return "https://files.test/x.mp4";
				},
			},
		),
	);
	assert.equal(run.ok, false);
	assert.match(run.reason ?? "", /sharpens it on our servers, which needs a free account/);
	assert.equal(uploads, 0);
	// editor_generate_image draws nothing in a tab now, so there is no still to check and no server is asked.
	const editor = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(editor, /export async function editorGenerateImage\([^)]*\): Promise<Record<string, unknown>> \{\s*throw new Error\(IMAGE_GENERATION_NOT_IN_TAB\);\s*\}/);
	assert.doesNotMatch(editor, /gateChromeStill|\/api\/editor\/gate-image/);
});

// The livestream drawer keeps one empty list while its playlist loads: a new
// array per render re-ran the ratio probe, whose state write rendered again,
// and the tab hung on a real click of the rail button.
test("the livestream drawer does not re-run its ratio probe while loading", () => {
	const drawer = src("packages/actioneditor-editor/editor/LivestreamDetailDrawer.tsx");
	assert.match(drawer, /const items = data\?\.items \?\? NO_ITEMS;/);
	assert.ok(!/data\?\.items \?\? \[\]/.test(drawer), "no new empty list per render");
	assert.match(drawer, /if \(sourcesToProbe\.length === 0\) return;/);
});

// A local look-alike hit's snippet carries no quotation marks of its own (the
// row puts it in quotes), and a file searched by its looks is not told that
// what is on screen was not searched.
test("local look-alike wording", () => {
	const vision = src("packages/actioneditor-editor/services/local-vision.ts");
	assert.match(vision, /rawHit\(id, "visual", m\.t0, m\.t1, m\.score \/ CLIP_FULL_MATCH, browserAiText\("vision\.looksLikeQuery", \{ query: q \}\)\)/);
	assert.match(vision, /if \(!indexed && kept\?\.times\.length\) \{\s*found\.note = localTranscriptWords\(row\)\.length\s*\? browserAiText\("vision\.noteFinishToo"\)/);
});

test("a guest's Director imports a deck on This computer by its id, then opens it", async () => {
	const { GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	assert.ok((GUEST_TOOL_ALLOW_LIST as readonly string[]).includes("editor_import_pptx"));
	const { chooseDeck, deckFieldsNote, deckImportReply, deckNamedIn, localDecksOf, NO_DECK_REPLY } = await import("../lib/ai-director/deck-import");
	const decks = localDecksOf([
		{ id: "lf_r", name: "Rutland SlidesCarnival.pptx" },
		{ id: "lf_v", name: "clip.mp4", type: "video/mp4" },
		{ id: "lf_t", name: "AE Live Test Deck", type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
		{ id: "lf_old", name: "old.ppt" },
	]);
	assert.deepEqual(decks.map((d) => d.fileId), ["lf_r", "lf_t"], "only .pptx decks");
	assert.match(deckFieldsNote(decks), /Rutland SlidesCarnival\.pptx: localFileId lf_r/);
	assert.equal(deckFieldsNote([]), "");
	// No deck: nothing runs, and the reply says where to add one.
	assert.deepEqual(chooseDeck({}, "import my deck", []), { reply: NO_DECK_REPLY });
	// The model's id stands when it is a deck; a url or provider file it wrote is dropped.
	assert.deepEqual(chooseDeck({ localFileId: "lf_t", url: "https://x/y.pptx", slideSeconds: 8 }, "import it", decks), {
		args: { localFileId: "lf_t", slideSeconds: 8 },
	});
	// Left out or made up: the deck the message names, else the only one, else a question.
	assert.deepEqual(chooseDeck({ localFileId: "made_up" }, "make a video from the Rutland deck", decks), { args: { localFileId: "lf_r" } });
	assert.deepEqual(chooseDeck({}, "import my deck", [decks[0]]), { args: { localFileId: "lf_r" } });
	const ask = chooseDeck({}, "import my deck", decks);
	assert.ok("reply" in ask && /Which deck.*Rutland SlidesCarnival\.pptx.*AE Live Test Deck/.test(ask.reply));
	assert.equal(deckNamedIn("the deck", decks), null, "a word both share picks neither");
	const reply = deckImportReply(
		{ name: "Rutland", scenes: [{ items: [1, 2] }, { items: [3] }], report: { notes: [], fontsReplaced: ["A", "B"] } },
		true,
	);
	assert.match(reply, /“Rutland” into a video: 2 scenes, one per slide, with 3 clips\. 2 fonts were swapped/);
	assert.match(reply, /open in the editor now/);
	assert.match(deckImportReply({ scenes: [] }, false), /open it from the template menu/);
	// Asked before the storyboard can read it as a new video to plan (live on 2026-12-04 it asked for a length).
	const { asksForDeckImport } = await import("../lib/ai-director/deck-import");
	assert.ok(asksForDeckImport("Make a video from my Rutland deck"));
	assert.ok(asksForDeckImport("import the pptx"));
	assert.ok(asksForDeckImport("turn this PowerPoint into a video"));
	assert.ok(asksForDeckImport("video from the Rutland slides", decks), "a deck named by its file");
	assert.ok(!asksForDeckImport("video from the Rutland slides"), "no such deck here");
	assert.ok(!asksForDeckImport("Slideshow from my notes"));
	assert.ok(!asksForDeckImport("make a slide deck from my notes"));
	assert.ok(!asksForDeckImport("write a presentation about coffee"));
	assert.match(src("lib/ai-director/director-runtime.ts"), /if \(asksForDeckImport\(request, decks\)\) \{[\s\S]{0,400}tool: "editor_import_pptx",/);
	// The import runs here and the result opens in place: editor_open, never a page load.
	const loop = src("lib/ai-director/agent-loop.ts");
	assert.match(loop, /const deckImport = !host\.storage\.account && tool === "editor_import_pptx";/);
	assert.match(loop, /runDirectorMcpTool\("editor_open", \{/);
});

test("the tab Director (the Claude artifact's, a website guest's) offers the tab's editing tools, never one it refuses", async () => {
	const { ARTIFACT_EXTRA_TOOLS, ARTIFACT_UNAVAILABLE_TOOLS, ARTIFACT_MAX_STEPS } = await import("../lib/ai-director/artifact-tools");
	const guest = src("lib/ai-director/guest-tools.ts");
	const unavailable = guest.slice(guest.indexOf("GUEST_UNAVAILABLE_TOOLS"), guest.indexOf("]);", guest.indexOf("GUEST_UNAVAILABLE_TOOLS")));
	for (const name of ARTIFACT_EXTRA_TOOLS) {
		assert.ok(!ARTIFACT_UNAVAILABLE_TOOLS.has(name), `${name} is both offered and refused in the artifact`);
		assert.ok(!unavailable.includes(`"${name}"`), `${name} needs an account`);
	}
	assert.ok(ARTIFACT_MAX_STEPS >= 2);
	// Website guests get it too: the switch is the artifact or nobody signed in.
	assert.match(src("lib/ai-director/artifact-tools.ts"), /return isClaudeArtifact\(\) \|\| !getEditorHost\(\)\.director\.accountTools;/);
	const loop = src("lib/ai-director/agent-loop.ts");
	// The refused tools leave the list, the tab's others join it, and each step reads the timeline.
	assert.match(loop, /const fixed = tabDirector\(\)\s*\? \[\.\.\.listed\.filter\(\(name\) => !artifactLeavesOut\(name\)\), \.\.\.ARTIFACT_EXTRA_TOOLS/);
	assert.match(loop, /const read = tab \|\| videoOpen \? await lookAtTimeline\(\) : NO_TIMELINE;/);
	assert.match(src("lib/ai-director/director-runtime.ts"), /const storyboard = tabDirector\(\) \? null : await runStoryboardTurn\(/);
});

test("between two steps the tab Director sees the timeline its message was written for", async () => {
	const { sameProject, timelineSince } = await import("../lib/ai-director/timeline-since");
	type Clip = { id: string; start: number };
	const state = (...clips: Clip[]) => ({ name: "Talk", tracks: [{ id: "v", type: "video", clips }] });
	const shown = (asked: ReturnType<typeof state>, now: ReturnType<typeof state>) =>
		timelineSince(asked, now).state.tracks?.[0].clips?.map((c) => [c.id, (c as { status?: string }).status]);
	const asked = state({ id: "a", start: 0 }, { id: "b", start: 6 }, { id: "c", start: 12 });

	const withoutB = state({ id: "a", start: 0 }, { id: "c", start: 6 });
	assert.deepEqual(shown(asked, withoutB), [["a", undefined], ["b", "already deleted"], ["c", "already moved from 12 s"]]);
	assert.deepEqual([...timelineSince(asked, withoutB).gone], ["b"]);
	assert.deepEqual(shown(asked, state({ id: "c", start: 0 }))?.map(([id]) => id), ["a", "b", "c"], "two gone, both in their places");
	const split = state({ id: "a", start: 0 }, { id: "a2", start: 3 }, { id: "b", start: 6 }, { id: "c", start: 12.001 });
	assert.deepEqual(shown(asked, split), [["a", undefined], ["a2", "already added"], ["b", undefined], ["c", undefined]]);
	// "Remove the captions": hundreds of marks would push the rest of the project out of the prompt.
	const captions = state(...Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, start: i })));
	assert.deepEqual(shown(captions, state()), []);
	// A track that is gone keeps its place as well, and a title is marked in both lists it is in.
	const titled = { ...asked, tracks: [{ id: "t", clips: [{ id: "x", start: 0 }] }, ...asked.tracks], textClips: [{ id: "x", start: 0 }] };
	const untitled = timelineSince(titled, { ...asked, textClips: [] }).state;
	assert.deepEqual(untitled.tracks?.map((t) => [t.id, (t as { status?: string }).status]), [["t", "already deleted"], ["v", undefined]]);
	assert.deepEqual(untitled.textClips, [{ id: "x", start: 0, status: "already deleted" }]);

	// Another project is what "the second clip" means once a step has opened it.
	assert.equal(sameProject(asked, withoutB), true);
	assert.equal(sameProject(asked, { ...withoutB, name: "Summer" }), false);
	assert.equal(sameProject(asked, { name: "Talk", tracks: [{ id: "other" }] }), false);
	assert.equal(sameProject({ name: "Talk", tracks: [] }, asked), true, "an empty project that a step added to");
});

test("the clips a message names by their place are read in every language of the app", async () => {
	const { readPlaces } = await import("../lib/ai-director/place-words");
	const read = (message: string) => readPlaces(message).named.map(({ kind, places }) => [kind, ...places].join(" ")).join(", ");
	const messages: Record<string, string[]> = {
		"clip 1 3": [
			"Delete the first and the third clip",
			"Delete the 1st and 3rd clips",
			"Delete clips 1 and 3.",
			"Borra el primer y el tercer clip",
			"Supprime le premier et le troisième clip",
			"Elimina il primo e il terzo clip",
			"Apague o primeiro e o terceiro clipe",
			"पहली और तीसरी क्लिप हटाओ",
			"最初と3番目のクリップを削除して",
			"删除第一个和第三个片段",
		],
		"clip 1 2": ["Remove the first two clips", "Borra los dos primeros clips", "Supprime les 2 premiers clips", "Apague os dois primeiros clipes", "पहली दो क्लिप हटाओ", "最初の2つのクリップを削除して", "删除前两个片段"],
		"clip -1": ["Delete the last clip", "Delete the last clip of the video", "Delete all clips but the last", "Elimina el último clip", "Ajoute un titre avant le dernier clip", "आख़िरी क्लिप हटा दो", "最後のクリップを削除して", "删除最后一个片段"],
		"clip -2": ["Delete the second to last clip", "Delete the next to last clip", "Supprime l'avant-dernier clip", "最後から2番目のクリップを消して", "删除倒数第二个片段"],
		"clip -2 -1": ["mute the last 2 clips", "Elimina gli ultimi due clip"],
		// A range, and a list as it is spoken.
		"clip 2 3 4": [
			"Delete clips 2 to 4",
			"Delete clips 2-4",
			"Delete the second through the fourth clip",
			"Borra del segundo al cuarto clip",
			"Supprime les clips 2 à 4",
			"Elimina dalla seconda alla quarta clip",
			"Apague do segundo ao quarto clipe",
			"दूसरी से चौथी क्लिप हटा दो",
			"2番目から4番目のクリップを削除",
			"删除第二到第四个片段",
		],
		"clip 1 2 3": ["Delete the first second and third clip"],
		"clip 1": ["Remove every clip except the first one", "Delete all the clips and keep the first one", "Borra todos los clips menos el primero", "Apague o primeiro dos clipes"],
		"clip 2": ["Can you delete the second clip?", "Delete clip number 2 please", "Borra el clip 2 por favor", "Supprime le clip n° 2"],
		"video 1 3": ["Delete the first and the third video clip"],
		"video 2": ["Supprime le deuxième clip vidéo", "2番目の動画クリップを消して", "删除第二个视频"],
		"picture 2": ["Delete the 2nd photo", "Apague a segunda foto", "दूसरी वाली फ़ोटो हटाओ", "２番目の画像を削除して"],
		"title -1, clip 1": ["Put the last title over the first clip"],
		// Other things than clips, lengths of time, a new clip, words of the video, and files.
		"": [
			"Delete the second slide",
			"Make the first word of the title red",
			"Cut the first 5 seconds of the clip",
			"Make the title last 3 seconds",
			"Move the clip 2 seconds later",
			"Make the title 3 times bigger",
			"Scale the clip 50%",
			"Make the video 16:9",
			"Make the clip 2.5 seconds long",
			"Make the text 48",
			"Make a 5 second clip",
			"Remove the last second of the clip",
			"Trim the first second of the clips",
			"In the clip, remove the first second and make it red",
			"Make the clip 2 to 4 seconds long",
			"Quita el último segundo del clip",
			"Enlève la première seconde des clips",
			"Mute every second clip",
			"Use a third of the clip",
			"Put the title on the first one",
			"First, delete the clip",
			"Add a second title",
			"Render the second clip idea",
			"Añade un segundo título",
			"Mueve el clip 2 segundos",
			"Ajoute une deuxième photo",
			"Aggiungi un titolo prima del clip",
			"क्लिप से पहले टाइटल जोड़ो",
			"最初の5秒をカットして",
			"删除前5秒",
			'Add a title that says "The last clip"',
			"Put video 2.mp4 at the end",
		],
	};
	for (const [right, asked] of Object.entries(messages)) for (const message of asked) assert.equal(read(message), right, message);
});

test("those clips are counted in the order they play, whichever track each is on", async () => {
	const { clipsByPlace, onTheOthers, whatStayed } = await import("../lib/ai-director/clip-places");
	const clip = (id: string, start: number, duration = 5) => ({ id, start, duration });
	const track = (type: string, ...clips: Array<ReturnType<typeof clip>>) => ({ id: `${type}-${clips[0]?.id}`, type, clips });
	const [a, b, c, d] = [clip("a", 0), clip("b", 5), clip("c", 10), clip("d", 15)];
	const music = track("audio", clip("music", 0, 20));
	const says = (message: string, ...tracks: Array<ReturnType<typeof track>>) => clipsByPlace(message, { tracks: [...tracks, music] }).line;

	// Pictures from the library: a track each, the newest on top. Live, "the first and the third" took d and c (2026-12-30).
	const library = [d, c, b, a].map((picture) => track("image", picture));
	assert.equal(says("Delete the first and the third clip", ...library), "Counted in the order they play: the first clip is a, the third clip is c.\n");
	assert.equal(says("Delete the last 2 photos", ...library), "Counted in the order they play: the second to last picture is c, the last picture is d.\n");
	assert.equal(says("Delete the fifth clip", ...library), "Counted in the order they play: there are only 4 clips.\n");
	assert.equal(says("Delete the last 9 clips", ...library.slice(3)), "Counted in the order they play: the last clip is a, there is only 1 clip.\n");
	assert.equal(says("Make the clip 30", ...library), "", "a number that is no place");
	// By turns on two tracks, and a crossfade.
	assert.match(says("Delete clip 2 and the last clip", track("video", clip("b", 4.5), clip("d", 14)), track("video", a, clip("c", 9))), /second clip is b, the last clip is d\./);
	// Over the footage: a logo all the time, a cutaway in the middle. The pictures have an order of their own.
	const footage = track("video", a, b, c);
	const over = [track("image", clip("logo", 0, 15)), track("image", clip("cutaway", 6, 2)), footage];
	assert.match(says("Delete the second and the last clip", ...over), /second clip is b, the last clip is c\./);
	assert.match(says("Delete the second picture", track("image", clip("cutaway", 6, 2), clip("map", 11, 2)), footage), /second picture is map\./);
	// Titles in the order they are seen, not as they were made. Two at once have none.
	const titles = (...textClips: Array<ReturnType<typeof clip>>) => clipsByPlace("Make the first title red", { tracks: [footage], textClips }).line;
	assert.equal(titles(clip("bye", 12, 3), clip("hello", 0, 3)), "Counted in the order they play: the first title is hello.\n");
	assert.equal(titles(clip("name", 2, 3), clip("role", 2, 3)), "");
	// Nothing is said where nothing is counted.
	assert.equal(says("Make the title red", ...library), "");
	assert.equal(says("Delete the first video", ...library), "");
	assert.deepEqual(clipsByPlace("Delete the first clip", {}), { line: "" });

	// "Every clip except the first": the model deleted all four, so the others are named too. What is kept stays out of the step.
	assert.equal(says("Delete every clip except the first one", ...library), "Counted in the order they play: the first clip is a, the other clips are b and c and d.\n");
	assert.equal(says("Keep only the last two clips", ...library.slice(1)), "Counted in the order they play: the second to last clip is b, the last clip is c, the other clip is a.\n");
	const four = { tracks: library, textClips: [clip("hello", 0, 3), clip("bye", 16, 3)] };
	const rest = (message: string) => (clipsByPlace(message, four).rest ?? []).map(({ others, kept }) => `${others.join("")}/${kept.join("")}`).join(" ");
	const meant: Record<string, string[]> = {
		"bcd/a": [
			"Remove all clips but the first",
			"Keep the first clip and delete the others",
			"Leave only the first clip",
			"Delete all the clips and keep the first one",
			"Elimina todos los clips menos el primero",
			"Ne garde que le premier clip",
			"Tieni la prima clip ed elimina le altre",
			"Apague todos os clipes exceto o primeiro",
			"पहली क्लिप को छोड़कर सभी क्लिप हटा दो",
			"最初のクリップだけ残して",
			"删除除了第一个片段以外的所有片段",
			"Just keep the first clip",
			"Keep the first clip and nothing else",
			"Garde le premier clip et rien d'autre",
			"पहली क्लिप रहने दो और बाकी हटा दो",
		],
		"cd/ab": ["Keep the first clip and the second clip, delete the others"],
		"bc/a": ["Keep the first clip, mute the last clip and delete the others"],
		"bcd/": ["Mute the first clip and delete everything else"],
		"bcd/a hello/": ["Keep the first clip, delete the others and make the last title red"],
		// The others stay as they are, or are not spoken of.
		"": [
			"Delete the first clip and keep the rest",
			"Delete the first clip and leave the others as they are",
			"Keep the first clip and delete the second clip",
			"Leave the first clip as it is",
			"Delete all the titles and keep the first clip",
			"Make the first title red and delete the other clips",
			"Cut the rest of the first clip",
			"Just leave the first clip as it is",
			"Delete the first clip and nothing else",
			"Borra el primer clip sin tocar los demás",
			"Haz el primer clip menos brillante",
			"Haz que el primer clip dure 3 segundos",
			"Keep the first clip and remove all the silence",
			"Keep the first clip and delete the other slides",
			"Supprime le premier clip et garde les autres",
			"पहली क्लिप हटा दो और बाकी रखो",
			"最初のクリップを削除して、残りは残して",
			"最初のクリップを削除して、他はそのままで",
			"删除了第一个片段",
			"删除第一个片段，保留其他片段",
			"删除第一个片段，其他不变",
		],
	};
	for (const [right, messages] of Object.entries(meant)) for (const message of messages) assert.equal(rest(message), right, message);

	// Live it left one of the others out, and for "leave only the first" it deleted the first.
	const step = (message: string, args: Record<string, unknown>) => onTheOthers(args, clipsByPlace(message, four).rest);
	const keep = "Keep the first clip and delete the others";
	assert.deepEqual(step(keep, { op: "rippleDelete", clipIds: ["c", "d"] }), { op: "rippleDelete", clipIds: ["b", "c", "d"] });
	assert.deepEqual(step("Leave only the first clip", { op: "delete", clipId: "a" }), { op: "delete", clipIds: ["b", "c", "d"] });
	assert.deepEqual(step(keep, { op: "delete", clipIds: ["a", "b", "c", "d", "hello"] }), { op: "delete", clipIds: ["b", "c", "d", "hello"] });
	assert.deepEqual(step("Mute every clip but the last", { op: "setVolume", clipIds: ["a", "d"], volume: 0 }), { op: "setVolume", clipIds: ["a", "b", "c"], volume: 0 });
	const asGiven: Array<[string, Record<string, unknown>]> = [
		["Delete the first clip and keep the rest", { op: "delete", clipIds: ["a"] }],
		["Mute the first clip and delete the others", { op: "delete", clipIds: ["a"] }],
		["Delete the first clip, the others are fine", { op: "delete", clipIds: ["a", "b"] }],
		["Keep the first clip at half volume and mute the others", { op: "setVolume", clipId: "a", volume: 0.5 }],
		["Delete the last two clips", { op: "delete", clipIds: ["c", "d"] }],
		[keep, { op: "delete", clipIds: ["hello"] }],
		[keep, { op: "split", clipId: "b", time: 7 }],
		[keep, { op: "rippleDeleteRange", start: 5, end: 20 }],
	];
	for (const [message, args] of asGiven) assert.equal(step(message, args), args, message);

	// And in words for the reply: live it said that the first was gone.
	const told = (message: string, args: Record<string, unknown>, ok = true) => whatStayed([{ tool: "editor_edit_clip", ok, args: step(message, args) }], clipsByPlace(message, four).rest);
	assert.equal(told("Leave only the first clip", { op: "delete", clipId: "a" }), "So the first clip is still there, and the 3 other clips are deleted.");
	assert.equal(told("Keep only the last two clips", { op: "rippleDelete", clipIds: ["a"] }), "So the second to last clip and the last clip are still there, and the 2 other clips are deleted.");
	assert.equal(told("Delete every title except the last", { op: "delete", clipId: "hello" }), "So the last title is still there, and the other title is deleted.");
	assert.equal(told("Leave only the first clip", { op: "delete", clipId: "a" }, false), "");
	assert.equal(told("Mute every clip but the last", { op: "setVolume", clipIds: ["a"], volume: 0 }), "");
	assert.equal(told("Mute the first clip and delete the others", { op: "delete", clipIds: ["b", "c", "d"] }), "");
	assert.equal(told("Delete the first clip", { op: "delete", clipIds: ["a"] }), "");

	// "The fifth" of four is missing. What an earlier part of the message makes is looked for once it is there.
	assert.deepEqual(clipsByPlace("Delete the fifth clip", four).missing, { kind: "clip", count: 4, later: false });
	assert.deepEqual(clipsByPlace("Split the fifth clip at 12 seconds", four).missing, { kind: "clip", count: 4, later: false });
	assert.deepEqual(clipsByPlace("Delete clip 5", four).missing, { kind: "clip", count: 4, later: false });
	for (const name of ["Make the title Clip 5", "Add a card that says Clip 5", "Make the clip 30"]) assert.equal(clipsByPlace(name, four).missing, undefined, `${name}: a number may be something else`);
	const [whole, halves] = [{ tracks: [track("video", clip("a", 0, 10))] }, { tracks: [track("video", a, clip("a2", 5))] }];
	const both = "Split the clip at 5 seconds and delete the second clip";
	assert.deepEqual(clipsByPlace(both, whole), { line: "", missing: { kind: "clip", count: 1, later: true } });
	assert.deepEqual(clipsByPlace(both, whole, halves), { line: "Counted in the order they play: the second clip is a2.\n" });
	assert.equal(clipsByPlace("Delete the last clip", four, { tracks: library.slice(1) }).line, "Counted in the order they play: the last clip is d.\n", "deleted since");
});

test("asked to delete one clip, the tab Director deletes one, whatever its model says is left to do", async () => {
	const kept = new Map<string, string>();
	const claude = { complete: async (_input: unknown): Promise<{ text: string }> => ({ text: "" }) };
	const page: Record<string, unknown> = {
		window: globalThis,
		addEventListener: () => {},
		removeEventListener: () => {},
		localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) },
		fetch: async (url: unknown) => new Response(src(`public${String(url).replace(/\?.*$/, "")}`)),
		actionEditorClaude: claude,
	};
	const real = Object.keys(page).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	const { getEditorSessionMode, setEditorSessionMode } = await import("../lib/editor/session");
	const mode = getEditorSessionMode();
	try {
		setEditorSessionMode("guest");
		const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
		const { runConstrainedTurn } = await import("../lib/ai-director/agent-loop");
		const clip = (id: string, startTime: number) => ({ id, mediaId: "m", trackId: "v", startTime, duration: 6, inPoint: 0, outPoint: 6, effects: [], audioEffects: [], transform: {}, volume: 1, keyframes: [] });

		/** What is left of three clips when the model deletes the clip in each of these places of the timeline it is shown. */
		const after = async (request: string, ...places: number[]) => {
			const { project } = useProjectStore.getState();
			const track = { id: "v", type: "video", name: "Video", clips: [clip("one", 0), clip("two", 6), clip("three", 12)], transitions: [], locked: false, hidden: false, muted: false, solo: false };
			useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: [track] } } as never });
			let step = 0;
			claude.complete = async (input) => {
				const text = JSON.stringify(input).includes("TOOL") ? (typeof input === "string" ? input : (input as Array<{ content: string }>).map((t) => t.content).join("\n")) : "";
				const say = (answer: unknown) => ({ text: JSON.stringify(answer) });
				if (text.includes("Write the arguments")) {
					const timeline = JSON.parse(text.match(/^TIMELINE.*\n(.*)$/m)?.[1] ?? "{}") as { tracks?: Array<{ clips: Array<{ id: string }> }> };
					return say({ op: "rippleDelete", clipId: timeline.tracks?.[0].clips[places[step++]]?.id });
				}
				if (text.includes('In "remaining"')) {
					// Small models see that something is left only after they wrote every part out.
					assert.match(text, /"properties":\{"parts":.*"remaining":.*"tool":/);
					return say(step < places.length ? { parts: [{ part: request, done: false }], remaining: request, tool: "editor_edit_clip" } : { parts: [{ part: request, done: true }], remaining: null, tool: null });
				}
				return text ? say({ tool: "editor_edit_clip", question: null }) : { text: "Done." };
			};
			await runConstrainedTurn({ message: request, request, transcript: "" });
			return useProjectStore.getState().project.timeline.tracks[0].clips.map((c) => [c.id, c.startTime]);
		};

		// Qwen 3.5 9B, Gemma 4 and both Granites went on with "the second clip" until the track was empty.
		assert.deepEqual(await after("Delete the second clip and close the gap.", 1, 1, 1), [["one", 0], ["three", 6]]);
		// The third clip is still the third once the first is gone.
		assert.deepEqual(await after("Delete the first and the third clip.", 0, 2), [["two", 0]]);
	} finally {
		setEditorSessionMode(mode);
		for (const [key, was] of real) {
			if (was) Object.defineProperty(globalThis, key, was);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});

test("the tab Director clones a voice in this browser and lists the clones", () => {
	const tools = src("lib/ai-director/guest-tools.ts");
	const unavailable = tools.slice(tools.indexOf("GUEST_UNAVAILABLE_TOOLS"), tools.indexOf("function leftOut"));
	assert.doesNotMatch(unavailable, /"ai_create_cloned_voice"/);
	assert.match(tools, /name: "ai_create_cloned_voice"[\s\S]*createLocalClonedVoice/);
	assert.match(tools, /listLocalVoices\(\)\)\.map/);
	assert.match(src("lib/ai-director/artifact-tools.ts"), /"ai_create_cloned_voice",\n\];/);
	assert.match(src("lib/ai-director/agent-loop.ts"), /ARTIFACT_SLIDESHOW_RULE\}\$\{VOICE_CLONE_RULE\}/);
	assert.match(src("lib/tts/local-clone.ts"), /createLocalVoice\(/);
	// Narration takes clone:<uuid>; a bare uuid was read as an unknown Kokoro voice (2026-12-20).
	assert.match(src("lib/tts/local-clone.ts"), /voiceId: toCloneVoiceId\(voice\.uuid\)/);
	assert.match(tools, /id: toCloneVoiceId\(v\.uuid\)/);
	// Adding a file in the artifact's "needs a file" panel keeps the dialog that asked for it.
	assert.match(src("packages/actioneditor-ui/src/components/dialog.tsx"), /closest\?\.\("action-editor-files"\)/);
});

test("the artifact's file panel keeps the waiter of a file asked for while its group was being listed", () => {
	const src = readFileSync("desktop/src/artifact/added-files.ts", "utf8");
	const loop = src.slice(src.indexOf("for (const f of together)"), src.indexOf("render();", src.indexOf("for (const f of together)")));
	// Checked again after the await: the file's own request may have made its entry meanwhile.
	assert.match(loop, /if \(await addedResponse\(k\)\) continue;\s*(\/\/[^\n]*\n\s*)*if \(needed\.has\(k\)\)/);
	const prefetch = readFileSync("lib/browser-ai/voice-models-prefetch.ts", "utf8");
	assert.match(prefetch, /void res\.body\.cancel\(\)/, "a clone's cancel is never awaited");
});

test("the artifact's file panel asks for a model's files in one round and keeps one copy of each", () => {
	const src = readFileSync("desktop/src/artifact/added-files.ts", "utf8");
	// A model's runtime is listed beside its files with no request waiting on it yet: it stays until it is added,
	// where the panel used to close on the last model file and come back for the runtime at the first search.
	assert.match(src, /waiters: \[\], \.\.\.\(f\.app \? \{ stays: true as const \} : \{\}\) \}/);
	assert.match(src, /if \(!\[\.\.\.needed\.values\(\)\]\.some\(\(e\) => e\.waiters\.length \|\| e\.stays\)\) needed\.clear\(\);/);
	// The Vision Index's nine files and its runtime are listed at the first one asked for (they were nine rounds).
	assert.match(src, /import \{ VISION_INDEX_FILES \} from "\.\.\/\.\.\/\.\.\/lib\/source\/vision\/shared\/models";/);
	assert.match(src, /if \(VISION_FILES\.has\(key\)\) \{[\s\S]*?for \(const \[k, bytes\] of VISION_FILES\)[\s\S]*?leftOutSource\(RUNTIME\.path\)[\s\S]*?stays: true \}\);/);
	// Kept where the index's own worker keeps them, so not a second time in the hub cache (305 MB);
	// a copy from before is still read, and dropped once the worker's own is there.
	assert.match(src, /if \(VISION_FILES\.has\(key\)\) return VISION_CACHE;/);
	assert.match(readFileSync("packages/actioneditor-editor/services/browser-vision-index/index.worker.ts", "utf8"), /const CACHE_NAME = "openreel-browser-ai-v1-vision-index";/);
	assert.match(src, /const VISION_CACHE = "openreel-browser-ai-v1-vision-index";/);
	assert.match(src, /if \(plain !== own\) void caches\.open\(plain\)\.then\(\(c\) => c\.delete\(key\)\)/);
	assert.match(src, /const before = plain === own \? null : /);
	// Two listed files of one name (yolos and dino are both model_quantized.onnx): told apart by size.
	assert.match(src, /const sized = entries\.filter\(\(e\) => e\.bytes === file\.size\);\s*if \(sized\.length !== 1\) ambiguous\.push\(name\);/);
});

test("cancelling a request the artifact's file panel waits on stops the wait and closes an empty panel", () => {
	const src = readFileSync("desktop/src/artifact/added-files.ts", "utf8");
	assert.match(src, /export function askForFile\(url: string, appPath\?: string, signal\?: AbortSignal \| null\)/);
	assert.match(src, /signal\?\.addEventListener\(\s*"abort"[\s\S]*?needed\.clear\(\)/);
	assert.match(readFileSync("desktop/src/artifact/page-bridge.ts", "utf8"), /askForFile\(req\.url, undefined, req\.signal\)/);
});

test("the artifact carries the free fonts an imported PowerPoint's Office fonts are drawn with", () => {
	// Calibri is drawn as Carlito: the export reported "Carlito couldn't load" in the artifact (2026-12-20).
	assert.match(readFileSync("lib/fonts/office-stand-ins.ts", "utf8"), /\["calibri", "Carlito"\]/);
	assert.match(readFileSync("lib/template/pptx-to-template.ts", "utf8"), /import \{ FONT_STAND_INS \} from "@\/lib\/fonts\/office-stand-ins"/);
	assert.match(readFileSync("lib/fonts/web-fonts.ts", "utf8"), /\.\.\.FONT_STAND_INS\.values\(\)/);
	assert.match(readFileSync("scripts/artifact/build.mjs", "utf8"), /"lib", "fonts", "office-stand-ins\.ts"/);
});

test("the tab Director looks at the moments its canvas steps changed", async () => {
	const { lookTimes, lookVerdict } = await import("../lib/ai-director/look-check");
	// The lower third placed at 0 for 5 s is looked at in its middle; a step with no time, one second in.
	const lower = { tool: "editor_add_text", ok: true, args: { text: "Alex Rivera, Coach" }, detail: 'editor_add_text: {"ok":true,"start":0,"duration":5}' };
	assert.deepEqual(lookTimes([lower]), [2.5]);
	assert.deepEqual(lookTimes([{ tool: "editor_set_project", ok: true, args: {}, detail: "{}" }]), [1]);
	// Steps that change nothing on the canvas, or failed, are not looked at.
	assert.deepEqual(lookTimes([{ tool: "editor_export_video", ok: true, args: {}, detail: "{}" }, { ...lower, ok: false }]), []);
	// At most two moments, the latest first.
	const at = (start: number) => ({ ...lower, detail: `{"start":${start},"duration":2}` });
	assert.deepEqual(lookTimes([at(0), at(4), at(8)]), [9, 5]);
	assert.equal(lookVerdict('{"ok":true,"problems":null}'), null);
	assert.equal(lookVerdict('{"ok":false,"problems":"the name is too small"}'), "the name is too small");
	assert.equal(lookVerdict("not json"), null, "a look that cannot be read never blocks the turn");
	const loop = readFileSync("lib/ai-director/agent-loop.ts", "utf8");
	assert.match(loop, /last\.ok && isClaudeArtifact\(\) \? lookTimes\(ran\) : \[\]/);
	assert.match(loop, /lookAtResult\(opts\.message, done\.join\("\\n"\), times, opts\.signal\)/);
	assert.match(loop, /step < LOOK_FIX_STEPS/);
	// After a fix it looks once more, and says what is still wrong instead of passing it off as done.
	assert.match(loop, /look < LOOK_ROUNDS/);
	assert.match(loop, /still needs fixing/);
	assert.match(loop, /Checking the fix…/);
});

test("a website or feed the browser could not read is a failed Director step with the desktop app as the way", () => {
	const tools = readFileSync("lib/ai-director/guest-tools.ts", "utf8");
	assert.match(tools, /const added = await createLocalFeed\([\s\S]*?if \(added\.error\) throw new Error\(added\.error\)/);
	assert.match(tools, /const added = await createLocalSite\([\s\S]*?added\.result\.ingested === 0 && added\.result\.unchanged === 0\) throw new Error\(added\.error\)/);
	assert.match(readFileSync("lib/local-web-sources/core.ts", "utf8"), /Use the Action Editor desktop app, which can read any public/);
	assert.match(readFileSync("lib/ai-director/agent-loop.ts", "utf8"), /If a step FAILED, say plainly what could not be done and why/);
});
