import assert from "node:assert/strict";
import { test } from "node:test";
import {
	canSaveToSite,
	canShareProject,
	chooseOpenVersion,
	editHash,
	fromSiteEdit,
	isUnchanged,
	localIdsInEdit,
	nextSaveStep,
	parseWpCachedMediaId,
	parseWpMediaRef,
	toSiteEdit,
	uploadFileName,
	type WpBinding,
	withOpenedBaseline,
	wpCachedMediaId,
	wpMediaRef,
	wpProjectIdOf,
	wpProjectTemplateId,
	wpRefsInEdit,
	wpSiteKey,
} from "../integrations/wordpress/host/project-refs";
import {
	createWpSiteClient,
	WpConflictError,
	WpSiteError,
	wpErrorFromBody,
	wpMediaQuery,
} from "../integrations/wordpress/host/site-client";

const REST = "https://site.example/wp-json/action-editor/v1";
const SITE = wpSiteKey(REST);

function binding(over: Partial<WpBinding> = {}): WpBinding {
	return {
		localId: "local_abc",
		projectId: 9,
		syncedModified: 1000,
		syncedAt: 5000,
		name: "Ad",
		access: "owner",
		owner: { id: 1, name: "admin" },
		...over,
	};
}

test("a Media Library ref names the attachment, its size and title, and parses back", () => {
	const src = wpMediaRef({ id: 6, size: 2379254, name: "Sample & video \"1\"" });
	assert.equal(src, "wpmedia://6?size=2379254&name=Sample%20%26%20video%20%221%22");
	assert.deepEqual(parseWpMediaRef(src), { id: 6, size: 2379254, name: 'Sample & video "1"' });
	assert.deepEqual(parseWpMediaRef("wpmedia://12"), { id: 12, size: 0 });
	assert.equal(parseWpMediaRef("wpmedia://0?size=3"), null);
	assert.equal(parseWpMediaRef("https://site.example/a.mp4"), null);
});

test("a cached blob id belongs to one site", () => {
	const id = wpCachedMediaId(SITE, { id: 6, size: 10 });
	assert.match(id, /^[A-Za-z0-9_-]+$/, "fits inside a local:// src");
	assert.deepEqual(parseWpCachedMediaId(id, SITE), { id: 6, size: 10 });
	assert.equal(parseWpCachedMediaId(id, wpSiteKey("https://other.example/wp-json/action-editor/v1")), null);
	assert.equal(parseWpCachedMediaId("6f0c-uuid", SITE), null);
});

test("local:// srcs become wpmedia refs for the site, everywhere in the edit; unknown blobs stay and are listed", () => {
	const ext = JSON.stringify({ layers: [{ src: "local://m1" }] });
	const edit = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "video", src: "local://m1" } }, { asset: { type: "image", src: "local://mine" } }] },
			],
		},
		merge: [{ find: "__OPENREEL_EXT__", replace: ext }],
	};
	assert.deepEqual(localIdsInEdit(edit), ["m1", "mine"]);
	const out = toSiteEdit(edit, (id) => (id === "m1" ? { id: 6, size: 100, name: "clip" } : null));
	assert.deepEqual(out.kept, ["mine"]);
	const text = JSON.stringify(out.edit);
	assert.equal(text.includes("local://m1"), false);
	assert.equal(text.match(/wpmedia:\/\/6\?size=100&name=clip/g)?.length, 2, "the src inside the serialized merge value too");
	assert.match(text, /local:\/\/mine/);
	// The nested JSON still parses.
	const merged = (out.edit.merge as { replace: string }[])[0].replace;
	assert.equal(JSON.parse(merged).layers[0].src, "wpmedia://6?size=100&name=clip");
});

test("wpmedia refs become local:// srcs on open, and the round trip keeps the reference", () => {
	const site = {
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "video", src: "wpmedia://6?size=100&name=Sample%20video" } },
						{ asset: { type: "video", src: "wpmedia://6?size=100&name=Sample%20video" } },
						{ asset: { type: "image", src: "wpmedia://5?size=7" } },
					],
				},
			],
		},
	};
	assert.deepEqual(wpRefsInEdit(site), [
		{ id: 6, size: 100, name: "Sample video" },
		{ id: 5, size: 7 },
	]);
	const opened = fromSiteEdit(site, (ref) => wpCachedMediaId(SITE, ref));
	const ids = localIdsInEdit(opened);
	assert.deepEqual(ids, [wpCachedMediaId(SITE, { id: 6, size: 100 }), wpCachedMediaId(SITE, { id: 5, size: 7 })]);
	// Saving again on another computer: the cached ids name the same attachments.
	const back = toSiteEdit(opened, (id) => parseWpCachedMediaId(id, SITE));
	assert.deepEqual(back.kept, []);
	assert.deepEqual(wpRefsInEdit(back.edit).map((r) => [r.id, r.size]), [
		[6, 100],
		[5, 7],
	]);
});

test("draft or site on open", () => {
	const b = binding();
	assert.equal(chooseOpenVersion({ draftUpdatedAt: null, binding: b, siteModified: 1000 }), "site");
	assert.equal(chooseOpenVersion({ draftUpdatedAt: 9000, binding: null, siteModified: 1000 }), "site");
	// Nothing unsent here: the site's copy (newer or the same).
	assert.equal(chooseOpenVersion({ draftUpdatedAt: 4000, binding: b, siteModified: 2000 }), "site");
	// Unsent changes, site unchanged: the draft is the newer one.
	assert.equal(chooseOpenVersion({ draftUpdatedAt: 6000, binding: b, siteModified: 1000 }), "draft");
	// Both changed: ask.
	assert.equal(chooseOpenVersion({ draftUpdatedAt: 6000, binding: b, siteModified: 1500 }), "ask");
});

test("where a save goes: create, update with ifModified, or nothing", () => {
	assert.deepEqual(nextSaveStep({ binding: null, conflict: false, ended: false }), { kind: "skip", reason: "not-site" });
	assert.deepEqual(nextSaveStep({ binding: binding({ projectId: null }), conflict: false, ended: false }), {
		kind: "create",
	});
	assert.deepEqual(nextSaveStep({ binding: binding(), conflict: false, ended: false }), {
		kind: "update",
		projectId: 9,
		ifModified: 1000,
	});
	assert.deepEqual(nextSaveStep({ binding: binding({ access: "editor" }), conflict: false, ended: false }).kind, "update");
	// A viewer never sends; a conflict waits for the person; an ended session sends nothing.
	assert.deepEqual(nextSaveStep({ binding: binding({ access: "viewer" }), conflict: false, ended: false }), {
		kind: "skip",
		reason: "view-only",
	});
	assert.deepEqual(nextSaveStep({ binding: binding(), conflict: true, ended: false }), { kind: "skip", reason: "conflict" });
	assert.deepEqual(nextSaveStep({ binding: binding(), conflict: false, ended: true }), { kind: "skip", reason: "ended" });
});

test("read-only for viewers; share is the owner's with the capability", () => {
	assert.equal(canSaveToSite("owner"), true);
	assert.equal(canSaveToSite("editor"), true);
	assert.equal(canSaveToSite("viewer"), false);
	assert.equal(canSaveToSite(null), false);
	assert.equal(canShareProject("owner", true), true);
	assert.equal(canShareProject("owner", false), false);
	assert.equal(canShareProject("editor", true), false);
});

test("an unchanged edit and name is not sent again", () => {
	const edit = { timeline: { tracks: [] }, output: { fps: 25 } };
	const b = binding({ syncedHash: editHash(edit) });
	assert.equal(isUnchanged(b, { timeline: { tracks: [] }, output: { fps: 25 } }, "Ad"), true);
	assert.equal(isUnchanged(b, edit, "Renamed"), false);
	assert.equal(isUnchanged(b, { ...edit, output: { fps: 30 } }, "Ad"), false);
	assert.equal(isUnchanged(binding(), edit, "Ad"), false, "no hash yet: send");
});

test("a site copy the editor only opened is not sent back: its own form of the edit is the baseline", () => {
	// What the site had (project 7 in Playground) and what the editor's save of it, untouched, sends.
	const site = { version: 1, timeline: { tracks: [] }, output: { width: 1080, height: 1920 } };
	const editorForm = {
		timeline: { tracks: [] },
		output: { width: 1080, height: 1920, size: { width: 1920, height: 1080 }, fps: 25 },
		merge: [{ find: "__OPENREEL_EXT__", replace: "" }],
	};
	const opened = binding({ syncedHash: editHash(site) });
	assert.equal(isUnchanged(opened, editorForm, "Ad"), false, "the bug: the hash of the site's JSON never matches the editor's");
	const settled = withOpenedBaseline(opened, editorForm, 7000);
	assert.equal(isUnchanged(settled, editorForm, "Ad"), true, "a save with nothing changed sends nothing");
	assert.equal(settled.syncedModified, opened.syncedModified, "the sync point stays as read, so a newer site copy still conflicts");
	assert.equal(settled.syncedAt, 7000, "the draft written by that save is not an unsent change");
	assert.equal(chooseOpenVersion({ draftUpdatedAt: 6999, binding: settled, siteModified: 1000 }), "site");
	const changed = { ...editorForm, timeline: { tracks: [{ clips: [{ asset: { type: "text", text: "Hi" } }] }] } };
	assert.equal(isUnchanged(settled, changed, "Ad"), false, "a real change is still sent");
	assert.equal(isUnchanged(settled, editorForm, "Renamed"), false, "a rename is still sent");
	assert.deepEqual(nextSaveStep({ binding: settled, conflict: false, ended: false }), {
		kind: "update",
		projectId: 9,
		ifModified: 1000,
	});
});

test("project ids in the address, and upload names", () => {
	assert.equal(wpProjectIdOf(wpProjectTemplateId(12)), 12);
	assert.equal(wpProjectIdOf("wpp_x"), null);
	assert.equal(wpProjectIdOf("local_abc"), null);
	assert.equal(uploadFileName("Interview take 2", "video/mp4", "clip"), "Interview take 2.mp4");
	assert.equal(uploadFileName("a.mov", "video/quicktime", "clip"), "a.mov");
	assert.equal(uploadFileName("", "image/png", "clip-1234"), "clip-1234.png");
	assert.equal(uploadFileName("x/y:z", "audio/mpeg", "c"), "x y z.mp3");
});

test("media query: only what differs from the site's defaults", () => {
	assert.deepEqual(wpMediaQuery(), {});
	assert.deepEqual(wpMediaQuery({ search: "  beach ", type: "video", page: 3, perPage: 500 }), {
		search: "beach",
		type: "video",
		page: 3,
		per_page: 100,
	});
	assert.deepEqual(wpMediaQuery({ page: 1, perPage: 0, type: "" }), {});
});

test("a stale save is a typed conflict with the site's modified", () => {
	const err = wpErrorFromBody(409, {
		code: "actioneditor_conflict",
		message: "Someone saved this project after you opened it.",
		modified: 1794926349798,
		data: { status: 409, modified: 1794926349798 },
	});
	assert.ok(err instanceof WpConflictError);
	assert.equal((err as WpConflictError).modified, 1794926349798);
	const forbidden = wpErrorFromBody(403, { code: "actioneditor_forbidden", message: "View only." });
	assert.ok(forbidden instanceof WpSiteError && !(forbidden instanceof WpConflictError));
	assert.equal(forbidden.code, "actioneditor_forbidden");
	assert.equal(wpErrorFromBody(500, "oops").message, "The site answered 500.");
});

test("the client builds the routes and maps 409 on PUT /projects", async () => {
	const calls: { url: string; method: string; body: string | null; token: string | null }[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const url = String(input);
		const headers = new Headers(init.headers);
		calls.push({
			url,
			method: init.method ?? "GET",
			body: typeof init.body === "string" ? init.body : null,
			token: headers.get("X-ActionEditor-Token"),
		});
		if (url.includes("/projects/9") && init.method === "PUT") {
			return new Response(
				JSON.stringify({ code: "actioneditor_conflict", message: "Stale", modified: 77, data: { status: 409, modified: 77 } }),
				{ status: 409 },
			);
		}
		if (url.includes("/media")) return new Response(JSON.stringify({ items: [], total: 0, pages: 0, page: 2, perPage: 24 }));
		return new Response(JSON.stringify({ items: [], total: 0 }));
	}) as typeof fetch;
	try {
		const token = "a".repeat(64);
		const client = createWpSiteClient({ rest: REST, token, attachment: 0, site: "S" });
		const page = await client.mediaPage({ search: "dog", type: "image", page: 2, perPage: 24 });
		assert.equal(page.pages, 1, "at least one page");
		assert.equal(calls[0].url, `${REST}/media?search=dog&type=image&page=2&per_page=24`);
		assert.equal(calls[0].token, token);
		await client.projects("shared");
		assert.equal(calls[1].url, `${REST}/projects?scope=shared`);
		await client.projects();
		assert.equal(calls[2].url, `${REST}/projects`);
		await assert.rejects(
			client.updateProject(9, { edit: {}, ifModified: 5 }),
			(e: unknown) => e instanceof WpConflictError && e.modified === 77,
		);
		assert.deepEqual(JSON.parse(calls[3].body ?? ""), { edit: {}, ifModified: 5 });
		// A site without pretty permalinks carries the route in the query.
		const plain = createWpSiteClient({ rest: "https://p.example/?rest_route=/action-editor/v1", token, attachment: 0, site: "P" });
		await plain.projects("mine");
		assert.equal(calls[4].url, "https://p.example/?rest_route=%2Faction-editor%2Fv1%2Fprojects&scope=mine");
	} finally {
		globalThis.fetch = realFetch;
	}
});
