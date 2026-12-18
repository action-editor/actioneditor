/**
 * The recorder opens in its own window and picks where its own takes land.
 *
 * Three things make that real rather than decorative.
 *
 * It has to open without destroying the editor. Whop's `openExternalUrl` is
 * documented as closing the embedded app and navigating away, so reaching for it
 * first took the editor down with it; a popup is what keeps the editor alive and
 * keeps the `window.opener` channel the recording streams back over.
 *
 * It has to be able to browse at all: the tab can be Safari via the Whop iOS
 * pop-out, where the first-party cookie may not have survived, so the source
 * routes accept the signed recorder token the page already carries.
 *
 * And the choice has to survive the hand-off. There are two save paths — the
 * standalone tab uploads the take itself, while a popup streams to the editor and
 * the *editor* uploads. If only the first honoured the picker, the common desktop
 * case would quietly file every recording wherever the editor was last pointed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("the recorder opens in a window instead of replacing the app", () => {
	const panel = read("packages/actioneditor-editor/editor/MediaRecordPanel.tsx");

	// Minting the token is a fetch. A window.open after that await has lost the
	// user gesture and gets blocked, so the window is claimed on the click and
	// navigated once the URL exists.
	const start = panel.indexOf("const handleOpenRecorder");
	const handler = panel.slice(
		start,
		panel.indexOf("}, [enabledModes, isPopupOpen", start),
	);
	assert.ok(
		handler.indexOf("openRecorderPopup()") <
			handler.indexOf("await buildRecorderUrl"),
		"the window is opened before the token fetch, while the click still counts",
	);
	assert.ok(
		/win\.location\.replace\(url\)/.test(handler),
		"and navigated once the URL is known",
	);
	assert.ok(
		/window\.open\(\s*"about:blank"/.test(panel),
		"the placeholder is blank rather than the final URL",
	);

	// There is no Whop app to hand the URL to any more: a blocked popup is the end.
	assert.ok(!/tryOpenExternal\(/.test(handler), "no fallback that navigates the app away");
	assert.ok(
		/t\("popupBlocked"\)/.test(panel) &&
			/Allow pop-ups for this site/.test(read("lib/i18n/messages/en/pipelineSources.json")),
		"a total failure tells the user why",
	);
});

test("the recorder can browse every source without a cookie", () => {
	// One list, because a picker that offers a location it cannot open is worse
	// than one that never offered it.
	const routes = [
		"app/api/ghl/locations/mine/route.ts",
		"integrations/highlevel/routes/media/browse.ts",
		"integrations/highlevel/routes/media/browse-shared.ts",
		"integrations/highlevel/routes/media/create-folder.ts",
		"integrations/highlevel/routes/media/upload-target.ts",
	];
	for (const route of routes) {
		assert.ok(
			/resolveRecorderRequestUser\(request\)/.test(read(route)),
			`${route} resolves the recorder's user`,
		);
	}

	const folders = read("lib/library-media/folders.ts");
	assert.equal(
		folders.match(/resolveRecorderRequestUser\(request\)/g)?.length,
		2,
		"project folder list and create both do too",
	);
	assert.ok(
		folders.match(/ownsLibrary\(supabase, userId, projectId\)/g)?.length === 2,
		"listing and creating a folder are for the library's owner only",
	);

	// The token is only acceptable at all because it already yields a full session.
	assert.ok(
		/not a widening of authority/.test(read("lib/recorder/request-user.ts")),
		"the helper records why the token may stand in for the cookie",
	);
});

test("source browse/mutate routes use the recorder-aware helper", () => {
	assert.match(
		read("integrations/highlevel/routes/media/delete.ts"),
		/resolveRecorderRequestUser/,
	);
	assert.match(
		read("app/api/editor/shared-ghl-upload-target/route.ts"),
		/resolveRecorderRequestUser/,
	);
});

test("the picker offers sources and folders, not projects", () => {
	const picker = read("app/(embeds)/recorder/destination-picker.tsx");

	// Reusing the editor's browse helpers is the point: a folder made here is the
	// folder the editor shows, rather than a second parallel notion of location.
	for (const fn of [
		"loadLibrarySources",
		"listSourceItems",
		"createLibraryFolder",
	]) {
		assert.ok(
			new RegExp(`\\b${fn}\\b`).test(picker),
			`the picker browses through ${fn}`,
		);
	}
	assert.ok(
		!/api\/user\/projects/.test(picker),
		"and no longer lists projects, which only ever moved a catalogue row",
	);

	// The root id comes from the shared helper rather than being assumed empty.
	assert.ok(
		/rootFolderId\(src\.provider\)/.test(picker),
		"each source's root is asked for, not assumed",
	);

	// Creating a folder should leave you inside it — going to make one and then
	// having to find it is the friction this exists to remove.
	assert.ok(
		/setPath\(next\)/.test(picker) &&
			/const next = \[\.\.\.path, \{ id: made\.id, name: made\.name \}\]/.test(
				picker,
			),
		"a new folder is stepped into once created",
	);

	// The folder on screen is the save target. Waiting for a confirm click is
	// how a take still went to the previous root after the user had already
	// opened the folder they wanted.
	assert.equal(
		picker.match(/onChange\(destinationFrom\(/g)?.length,
		5,
		"opening a location, a folder, a crumb, a new folder, and Done all write the destination",
	);

	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/provider: "SharedStorage"[\s\S]{0,200}folderId: ""/.test(
			read("app/(embeds)/recorder/destination-picker.tsx"),
		),
		"the default is the App Storage root, where takes already went",
	);
	assert.ok(
		/\{!forClone && !guest && \(\s*<DestinationPicker/.test(page),
		"the picker is hidden for a voice-clone link, whose sample is never filed, and for a guest, who has no library",
	);
});

test("the token reaches the shared browse and upload helpers", () => {
	// Those helpers are the editor's, and fetch first-party routes. Threading a
	// token through all of them would touch a dozen signatures no other caller
	// needs, so the page registers it once.
	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/setApiAuthHeaders\(token \? \{ \[RECORDER_TOKEN_HEADER\]: token \} : \{\}\)/.test(
			page,
		),
		"the recorder registers its token on mount",
	);

	const browse = read("packages/actioneditor-editor/editor/library-source-browse.ts");
	assert.equal(
		browse.match(/apiAuthHeaders\(\)/g)?.length,
		2,
		"every browse fetch carries whatever was registered",
	);

	const upload = read(
		"packages/actioneditor-editor/services/pipeline-source-upload.ts",
	);
	for (const route of [
		"/api/editor/shared-ghl-upload-target",
		"/api/ghl/media/upload-target",
		"/api/ghl/media/create-folder",
	]) {
		const at = upload.indexOf(route);
		assert.ok(at > 0, `${route} is called from the uploader`);
		assert.ok(
			/apiAuthHeaders\(\)/.test(upload.slice(at, at + 260)),
			`${route} is called with the registered headers`,
		);
	}

	// Every other page registers nothing and authenticates by cookie as before.
	assert.ok(
		/let headers: Record<string, string> = \{\};/.test(
			read("lib/auth/api-headers.ts"),
		),
		"the default is empty, so no other caller changes behaviour",
	);
});

test("a My Files folder is uploaded to My Files, not a connected HighLevel location", () => {
	// The picker browses `/api/ghl/media/browse-shared`. The uploader must mint
	// that same location — otherwise parentId is a shared-location folder id
	// posted to the user's HighLevel account, and the take never shows.
	const upload = read(
		"packages/actioneditor-editor/services/pipeline-source-upload.ts",
	);
	const sharedAt = upload.indexOf('provider === "SharedStorage"');
	assert.ok(sharedAt > 0, "SharedStorage has its own upload path");
	assert.ok(
		upload
			.slice(sharedAt, sharedAt + 500)
			.includes("/api/editor/shared-ghl-upload-target"),
		"My Files uses the shared upload-target mint",
	);
	assert.ok(
		!/resolveUserGhlLocation/.test(
			read("app/api/editor/shared-ghl-upload-target/route.ts"),
		),
		"and that mint stays on the shared location",
	);
});

test("the standalone tab uploads into the chosen folder", () => {
	const page = read("app/(embeds)/recorder/page.tsx");

	// This is the part that was purely cosmetic before: the bytes went to the My
	// Files root no matter what the picker said.
	assert.ok(
		/uploadToSource\(\{\s*provider: dest\.provider,\s*sourceId: dest\.sourceId,\s*parentFolderId: dest\.folderId,/.test(
			page,
		),
		"the upload targets the picked source and folder",
	);
	assert.ok(
		!/uploadToAppStorage/.test(page),
		"and not App Storage unconditionally",
	);

	// The project row is a separate thing, from the signed link, and still written.
	assert.ok(
		/const filing = projectFilingRef\.current;/.test(page),
		"project filing comes from the link's claims",
	);
	assert.ok(
		!/destinationRef\.current[\s\S]{0,40}projectId/.test(page),
		"and is not confused with the save destination",
	);
});

test("the popup path hands the folder to the editor that uploads", () => {
	const page = read("app/(embeds)/recorder/page.tsx");
	assert.ok(
		/type: "stream-init",\s*destination: \{\s*provider: dest\.provider,\s*sourceId: dest\.sourceId,\s*folderId: dest\.folderId,/.test(
			page,
		),
		"the recorder announces the destination when recording starts",
	);

	const panel = read("packages/actioneditor-editor/editor/MediaRecordPanel.tsx");
	assert.ok(
		/dest\?\.provider && dest\.sourceId/.test(panel),
		"the editor captures it from stream-init",
	);
	assert.ok(
		/sourceDestination: destinationRef\.current,/.test(panel),
		"and passes it to the uploader",
	);

	const persist = read("packages/actioneditor-editor/services/recording-persist.ts");
	// The store's storage destinations are a standing "copy everything I record
	// to these accounts" preference. An explicit folder the user just picked has
	// to replace that, not add to it, or the take lands somewhere unasked-for.
	assert.ok(
		/const destinations = opts\.sourceDestination\s*\?\s*\[\]/.test(persist),
		"an explicit destination replaces the fan-out rather than joining it",
	);
});
