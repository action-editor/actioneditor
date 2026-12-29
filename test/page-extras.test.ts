/**
 * Pages and blocks extras: video and embed
 * blocks, the homepage header and footer, visitors' blocks on member pages,
 * template previews and export thumbnails, view and copy counts, and the
 * shared feed of page kinds.
 */

process.env.GHL_SHARED_SECRET ||= "test-secret-for-page-extras";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaHasTable, schemaPrivileges } from "./helpers/schema-sql";
import { mediaToken, readMediaToken } from "../lib/pages/app-blocks";
import { seenWithinHour } from "../components/pages/page-view-beacon";
import { blockType } from "../lib/pages/blocks";
import { embedFor, videoFor } from "../lib/pages/embeds";
import { blueskySrc, embedHeight, embedMissing } from "../lib/pages/social-embeds";
import { memberVisitorsOn } from "../lib/pages/entries";
import { homepageSeed } from "../lib/pages/homepage-seed";
import { defaultKindSettings } from "../lib/pages/kind-settings";
import { HOMEPAGE_KIND, MEMBER_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { VISITOR_BLOCK_TYPES } from "../lib/pages/sections";
import { exportableSettings, mayApplyOnItsOwn, parseSharedFeed, payloadHash, SHARED_FEED_FORMAT } from "../lib/pages/shared-feed";
import { PageInputError } from "../lib/pages/types";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("social posts: each network's public link becomes its own embed address", () => {
	const src = (u: string) => embedFor(u)?.src;
	assert.equal(src("https://x.com/jack/status/20000?s=46"), "https://platform.twitter.com/embed/Tweet.html?id=20000&dnt=true");
	assert.equal(src("https://twitter.com/jack/status/20000/photo/1"), src("https://x.com/jack/status/20000"));
	assert.equal(src("https://www.tiktok.com/@a.b/video/7123456789012345678?lang=en"), "https://www.tiktok.com/player/v1/7123456789012345678");
	assert.equal(src("https://www.instagram.com/natgeo/reel/Cabc_-123/?igsh=x"), "https://www.instagram.com/reel/Cabc_-123/embed/captioned/");
	assert.equal(src("https://www.facebook.com/reel/1234567890"), "https://www.facebook.com/plugins/video.php?href=https%3A%2F%2Fwww.facebook.com%2Freel%2F1234567890&show_text=false");
	assert.match(src("https://m.facebook.com/zuck/posts/pfbid0AbC123?ref=x") ?? "", /plugins\/post\.php\?href=https%3A%2F%2Fwww\.facebook\.com%2Fzuck%2Fposts%2Fpfbid0AbC123&show_text=true$/);
	assert.equal(src("https://www.linkedin.com/posts/someone_a-title-activity-7123456789012345678-AbCd?utm=1"), "https://www.linkedin.com/embed/feed/update/urn:li:activity:7123456789012345678");
	assert.equal(src("https://www.linkedin.com/feed/update/urn:li:share:7123456789012345678/"), "https://www.linkedin.com/embed/feed/update/urn:li:share:7123456789012345678");
	assert.equal(src("https://www.threads.net/@zuck/post/Cabc_-123"), "https://www.threads.com/@zuck/post/Cabc_-123/embed");
	assert.equal(src("https://www.pinterest.com/pin/a-nice-thing--12345678901/"), "https://assets.pinterest.com/ext/embed.html?id=12345678901");
	assert.equal(src("https://www.reddit.com/r/videos/comments/abc123/a_title/?x=1"), "https://embed.reddit.com/r/videos/comments/abc123/");
	assert.equal(src("https://t.me/durov/123"), "https://t.me/durov/123?embed=1");
	assert.equal(src("https://mastodon.social/@Gargron/112233445566778899"), "https://mastodon.social/@Gargron/112233445566778899/embed");

	const did = "did:plc:z72i7hdynmk6r22z27h6tvur";
	const byHandle = embedFor("https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l");
	assert.ok(byHandle && "blueskyHandle" in byHandle && byHandle.blueskyHandle === "bsky.app" && byHandle.src === "", "a handle is looked up in the browser");
	assert.equal(src(`https://bsky.app/profile/${did}/post/3l6oveex3ii2l`), `https://embed.bsky.app/embed/${did}/app.bsky.feed.post/3l6oveex3ii2l`);
	assert.equal(blueskySrc("did:plc:../../evil", "https://bsky.app/profile/a.b/post/3l6"), null);

	for (const bad of [
		"https://x.com/jack",
		"https://vm.tiktok.com/ZMabc/",
		"https://fb.watch/abc/",
		"https://www.facebook.com/plugins/post.php?href=https://evil.example",
		"https://x.com.evil.example/jack/status/20000",
		"https://evil.example/@a/112233445566778899",
		"https://t.me/c/123/4",
		"https://discord.com/channels/1/2/3",
	]) assert.equal(embedFor(bad), null, bad);
	assert.equal(videoFor("https://x.com/jack/status/20000"), null, "a post is an embed, not a video");
});

test("social posts: the height each network's frame reports, and nothing else it says", () => {
	assert.equal(embedHeight("x", { "twttr.embed": { method: "twttr.private.resize", params: [{ width: 500, height: 611.2 }] } }), 612);
	assert.equal(embedHeight("x", { "twttr.embed": { method: "twttr.private.no_results", params: [] } }), null);
	assert.ok(embedMissing("x", { "twttr.embed": { method: "twttr.private.no_results" } }));
	assert.ok(embedMissing("tiktok", { type: "onPlayerError", value: { errorCode: 1001, errorType: "INVALID_VIDEO" } }));
	assert.ok(!embedMissing("tiktok", { type: "onPlayerError", value: { errorType: "OTHER" } }) && !embedMissing("tiktok", { type: "onPlayerReady" }));
	assert.ok(embedMissing("youtube", '{"event":"onError","info":150}') && embedMissing("youtube", '{"event":"onError","info":100}'));
	assert.ok(!embedMissing("youtube", '{"event":"onError","info":5}') && !embedMissing("youtube", '{"event":"onReady"}') && !embedMissing("youtube", "{no"));
	assert.ok(!embedMissing("x", { "twttr.embed": { method: "twttr.private.results" } }) && !embedMissing("threads", null));
	assert.equal(embedHeight("instagram", '{"type":"MEASURE","details":{"height":708}}'), 708);
	assert.equal(embedHeight("threads", 799), 799);
	assert.equal(embedHeight("bluesky", { height: 339.75, id: "a" }), 340);
	assert.equal(embedHeight("reddit", '{"type":"resize.embed","data":316}'), 316);
	assert.equal(embedHeight("telegram", '{"event":"resize","height":622}'), 622);
	assert.equal(embedHeight("mastodon", { type: "setHeight", id: 1, height: 284 }), 284);
	assert.equal(embedHeight("mastodon", { type: "setHeight", id: 1 }), null);
	assert.equal(embedHeight("threads", 9_999_999), 2500, "a frame cannot take over the page");
	for (const junk of [null, "", "{bad", {}, -5, "1e9"]) assert.equal(embedHeight("threads", junk), null);
});

test("embeds: only the listed services, turned into their own players", () => {
	assert.equal(embedFor("https://www.youtube.com/watch?v=dQw4w9WgXcQ")?.src, "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
	assert.equal(embedFor("https://youtube.com/shorts/dQw4w9WgXcQ")?.aspect, 9 / 16);
	assert.equal(embedFor("https://youtu.be/dQw4w9WgXcQ")?.provider, "youtube");
	assert.equal(embedFor("https://vimeo.com/123456789")?.src, "https://player.vimeo.com/video/123456789");
	assert.equal(embedFor("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC")?.height, 152);
	assert.equal(embedFor("https://www.google.com/maps/place/Paris"), null, "only a map's own embed link");
	assert.equal(embedFor("http://www.youtube.com/watch?v=dQw4w9WgXcQ"), null, "https only");
	assert.equal(embedFor("https://evil.example/embed/dQw4w9WgXcQ"), null);
	assert.equal(embedFor("javascript:alert(1)"), null);
	assert.equal(embedFor("https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ"), null);
});

test("video block: a video file or a YouTube, Vimeo or Loom player", () => {
	assert.deepEqual(videoFor("/landing/demo.mp4"), { kind: "file", src: "/landing/demo.mp4" });
	assert.equal(videoFor("https://cdn.example.com/a.webm")?.kind, "file");
	assert.equal(videoFor("https://vimeo.com/123456789")?.kind, "player");
	assert.equal(videoFor("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"), null, "Spotify is not a video");
	assert.equal(videoFor("//evil.example/a.mp4"), null);
	assert.equal(videoFor("https://cdn.example.com/a.exe"), null);
	const video = blockType("video");
	assert.ok(video);
	assert.throws(() => video.sanitize({ src: "https://evil.example/page" }), PageInputError);
	const embed = blockType("embed");
	assert.ok(embed);
	assert.throws(() => embed.sanitize({ url: "https://evil.example/page" }), PageInputError);
	assert.equal(embed.sanitize({ url: "https://youtu.be/dQw4w9WgXcQ" }).url, "https://youtu.be/dQw4w9WgXcQ");
	assert.ok(MEMBER_KIND.blockTypes.includes("video") && MEMBER_KIND.blockTypes.includes("embed"));
	assert.ok(VISITOR_BLOCK_TYPES.includes("video") && VISITOR_BLOCK_TYPES.includes("embed"));
	assert.match(src("components/pages/frame.tsx"), /sandbox=\{EMBED_SANDBOX\}/);
});

test("homepage: the seed starts with a header and ends with a footer, one of each at most", () => {
	const seed = homepageSeed((k) => k, { name: "Example Video", supportEmail: null });
	assert.equal(seed[0].type, "header");
	assert.equal(seed.at(-1)?.type, "footer");
	assert.deepEqual(sanitizePageBlocks(HOMEPAGE_KIND, seed).length, seed.length);
	const twice = [...seed, { ...seed[0], id: "header-2" }];
	assert.throws(() => sanitizePageBlocks(HOMEPAGE_KIND, twice), /at most one/);
	const without = seed.filter((b) => b.type !== "header" && b.type !== "footer");
	assert.equal(sanitizePageBlocks(HOMEPAGE_KIND, without).length, without.length, "a saved page without them still saves (the seed's are drawn)");
	assert.ok(!MEMBER_KIND.blockTypes.includes("header"), "header and footer are the homepage's alone");
	const landing = src("components/guest-editor/guest-landing.tsx");
	assert.match(landing, /HomepageChrome type="header"/);
	assert.match(landing, /HomepageChrome type="footer"/);
});

test("member pages: visitors' blocks only where the member switched them on", () => {
	assert.equal(memberVisitorsOn(null), false);
	assert.equal(memberVisitorsOn({ visitors: { blocks: "yes" } }), false);
	assert.equal(memberVisitorsOn({ visitors: { blocks: true } }), true);
	const entries = src("lib/pages/entries.ts");
	assert.match(entries, /signInNeeded/);
	assert.match(src("app/api/pages/mine/route.ts"), /setMemberVisitors/);
	assert.match(src("lib/pages/member.ts"), /NO_VISITORS/);
});

test("template previews and export thumbnails: links only for what the page chose", () => {
	for (const kind of ["render-thumb", "template-render"] as const) {
		const token = mediaToken("owner-1", kind, "a", "b", false);
		assert.equal(readMediaToken(token)?.m, kind);
	}
	const app = src("lib/pages/app-blocks.ts");
	assert.match(app, /exportById\(db, t\.u, t\.r\)\)\?\.templateId !== t\.i/, "a thumbnail only for the export's own template");
	assert.match(app, /found\?\.templateId === t\.r/, "a preview only of the chosen template's export");
	assert.equal(blockType("template")?.empty().preview, "render");
});

test("counts: page views and template copies, never the member's own", () => {
	const view = src("app/api/pages/view/route.ts");
	assert.match(view, /viewer === ownerId/);
	assert.match(view, /status === "published"/);
	assert.match(src("app/api/pages/copy/route.ts"), /ownerId !== session\.internalUserId/);
	const grants = schemaPrivileges("bump_page_count");
	assert.match(grants, /^GRANT ALL ON FUNCTION "public"\."bump_page_count"\("p_page" "uuid", "p_block" "text", "p_kind" "text"\) TO "service_role";$/m);
	assert.doesNotMatch(grants, /TO "(anon|authenticated)"/, "the server's alone");
});

test("shared feed: checked like an owner's save, products left out", () => {
	const settings = defaultKindSettings(MEMBER_KIND);
	const withProducts = { ...settings, permissions: { ...settings.permissions, create: "products" as const, products: ["00000000-0000-0000-0000-000000000001"] } };
	const out = exportableSettings(withProducts);
	assert.equal(out.permissions.create, "signed-in");
	assert.deepEqual(out.permissions.products, []);
	const feed = {
		format: SHARED_FEED_FORMAT,
		version: 1,
		site: "a.example.com",
		items: [
			{ type: "page-kind", key: "member", class: "security", settings: withProducts },
			{ type: "page-kind", key: "homepage", class: "feature", settings },
			{ type: "page-kind", key: "nope", class: "feature", settings },
			{ type: "page-kind", key: "member", class: "feature", settings: { layout: "bad" } },
		],
	};
	const parsed = parseSharedFeed(feed);
	assert.equal(parsed.items.length, 1, "the homepage is never shared; unknown kinds and bad settings are dropped");
	assert.equal(parsed.dropped, 3);
	assert.equal(parsed.items[0].class, "security");
	assert.deepEqual(parsed.items[0].settings.permissions.products, []);
	assert.throws(() => parseSharedFeed({ format: "other" }), PageInputError);
	assert.equal(payloadHash(settings), payloadHash(JSON.parse(JSON.stringify(settings))));
	assert.equal(mayApplyOnItsOwn(parsed.items[0]), true);
	const opening = { ...parsed.items[0], settings: { ...parsed.items[0].settings, permissions: { ...parsed.items[0].settings.permissions, create: "anyone" as const } } };
	assert.equal(mayApplyOnItsOwn(opening), false, "opening page-making to guests always waits");
	assert.equal(mayApplyOnItsOwn({ ...parsed.items[0], class: "feature" }), false);
});

test("shared feed settings: follow www.actioneditor.com by default, a host or none", () => {
	assert.equal(SITE_SETTING_DEFAULTS.followSite, null);
	assert.equal(SITE_SETTING_DEFAULTS.sharePageKinds, true);
	assert.equal(parseSiteSetting("followSite", "None"), "none");
	assert.equal(parseSiteSetting("followSite", "pages.example.com"), "pages.example.com");
	assert.equal(parseSiteSetting("followSite", "https://x.example.com"), undefined);
	assert.equal(parseSiteSetting("followSite", ""), null);
	assert.deepEqual(parseSiteSetting("securityPageKinds", ["member", "homepage", "member"]), ["member"]);
	assert.ok(schemaHasTable("shared_items"));
});

test("live-test fixes (2026-12-15)", () => {
	// Views: the browser remembers its own last view for an hour.
	const mem = new Map<string, string>();
	const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
	const t0 = 1_800_000_000_000;
	assert.equal(seenWithinHour(store, "ann", t0), false);
	assert.equal(seenWithinHour(store, "ann", t0 + 60_000), true);
	assert.equal(seenWithinHour(store, "bob", t0 + 60_000), false, "per page");
	assert.equal(seenWithinHour(store, "ann", t0 + 61 * 60_000), false, "an hour later counts again");
	assert.equal(seenWithinHour(null, "ann", t0), false);
	// A template's exports: those saved to the member's files count, marked with their template.
	assert.match(src("packages/actioneditor-editor/services/recording-persist.ts"), /export_of_template: opts\.exportOfTemplate/);
	assert.match(src("packages/actioneditor-editor/editor/Toolbar.tsx"), /exportOfTemplate:\s*useMergeDataStore\.getState\(\)\.templateId \?\?\s*getOpenTemplateLineage\(\)\.templateId/);
	const app = src("lib/pages/app-blocks.ts");
	assert.match(app, /source_meta->>export_of_template/);
	assert.match(app, /found\?\.templateId === t\.r/);
	// Spotify keeps its full height (no border eating 2 px).
	assert.match(src("components/guest-editor/guest-landing-css.ts"), /\.ael-frame-fixed\{border:0/);
	// /admin reads the site settings afresh; the Follow box shows the setting.
	assert.match(src("app/api/pages/admin/route.ts"), /refreshSiteSettings\(\{ force: true \}\)/);
	assert.match(src("src/screens/admin-pages.tsx"), /next\.followSetting \?\? ""/);
	// A missing page says so before anything else; names never come from email addresses.
	const entries = src("lib/pages/entries.ts");
	assert.ok(entries.indexOf("This page isn't available.") < entries.indexOf("does not let visitors add"));
	assert.doesNotMatch(src("app/api/pages/entries/route.ts"), /split\("@"\)/);
});

test("live-test leftovers (2026-12-17): a locked key vault doesn't stop an export; a portrait template picture keeps its height", async () => {
	const { isKeyVaultLockedReason } = await import("../packages/actioneditor-editor/services/export-source-prepare");
	assert.equal(isKeyVaultLockedReason("Unlock your key vault to use your Hugging Face (Settings → My GPU → Connections)."), true);
	assert.equal(isKeyVaultLockedReason("Hugging Face: the inputs did not upload (500)."), false);
	const prepare = src("packages/actioneditor-editor/services/export-source-prepare.ts");
	assert.match(prepare, /upscaler\?\.where === "huggingface" && \(locked \|\| isSpaceWithoutGpuReason\(reason\)\)/);
	assert.match(prepare, /pickSourceUpscaler\(\{ passHuggingFace: true \}\)/);
	assert.match(prepare, /return \{ ok: true, prepared, failed, skipped \};\n\t\t\t\}\n\t\t\tfailed\.push/);
	assert.match(src("components/guest-editor/guest-landing-css.ts"), /\.ael-sec\.ael-template \.ael-shot,[^{]*\{[^}]*max-height:min\(70vh,640px\)/);
});

test("sharpening on a Hugging Face Space with no GPU (2026-12-17): the CPU takes pictures and short clips; the editor passes longer ones on", async () => {
	const { isSpaceWithoutGpuReason } = await import("../packages/actioneditor-editor/services/export-source-prepare");
	const app = src("workers/zerogpu-studio/app.py");
	const said = app.match(/say\("(This Space has no GPU[^"]*\{max\}[^"]*)"/)?.[1] ?? "";
	assert.ok(said, "the Space refuses a long clip on its CPU in words the editor reads");
	assert.equal(isSpaceWithoutGpuReason(`Hugging Face: ${said.replace("{max}", "5")}`), true);
	assert.equal(isSpaceWithoutGpuReason("The video is longer than 60 seconds."), false);
	// The model runs where torch finds a card, else on the CPU, in full precision there.
	const fn = app.slice(app.indexOf("def gpu_upscale("), app.indexOf("def _video_rate("));
	assert.match(fn, /dev = "cuda" if torch\.cuda\.is_available\(\) else "cpu"/);
	assert.doesNotMatch(fn, /\.cuda\(\)/);
	assert.match(fn, /half = dev == "cuda" and/);
	// A ZeroGPU Space counts as a GPU even though torch sees no card outside a @spaces.GPU call.
	assert.match(app, /def _space_has_gpu\(\):[\s\S]*?SPACES_ZERO_GPU/);
	assert.match(app, /def upscale_on_gpu\(\):[\s\S]*?return HAS_GPU/);
	const messages = JSON.parse(src("workers/zerogpu-studio/messages.json")) as Record<string, Record<string, string>>;
	for (const [lang, table] of Object.entries(messages)) assert.ok(table[said]?.includes("{max}"), `${lang} has the no-GPU message`);
});

test("a Hugging Face Space with no GPU starts without the models (2026-12-17): ~131 GB would not fit its 50 GB disk; it only sharpens", () => {
	const app = src("workers/zerogpu-studio/app.py");
	// The model downloads, the ZeroGPU patch and ComfyUI's GPU-only switch all wait on HAS_GPU.
	assert.match(app, /for repo, rev, path, folder, name in MODELS if HAS_GPU else \[\]:/);
	assert.match(app, /if HAS_GPU:\n {4}_patch_device_properties\(\)/);
	assert.match(app, /"--gpu-only" if HAS_GPU else "--cpu"/);
	// Every other job is refused, from the page (start, click) and from the API (an answer, not an error).
	// Blender's room and object_bake run on the CPU too (test/space-blender.test.ts).
	assert.match(app, /CPU_KINDS = \{"upscale", "room", "object_bake"\}/);
	const refused = app.match(/def no_gpu_for\(kind\):[\s\S]*?say\("([^"]+)"\)/)?.[1] ?? "";
	assert.ok(refused.startsWith("This Space has no GPU"));
	assert.equal(app.match(/if no_gpu_for\(kind\):\n {12}raise gr\.Error\(no_gpu_for\(kind\)\)/g)?.length, 2);
	assert.match(app, /def api_start\([\s\S]*?if no_gpu_for\(kind\):[\s\S]*?"refused": True/);
	const messages = JSON.parse(src("workers/zerogpu-studio/messages.json")) as Record<string, Record<string, string>>;
	for (const [lang, table] of Object.entries(messages)) assert.ok(table[refused], `${lang} has the refusal`);
});

test("a CPU Space says CPU time, and a failed job shows why in its status (2026-12-17)", () => {
	const app = src("workers/zerogpu-studio/app.py");
	const summary = app.slice(app.indexOf("    def summary(self):"), app.indexOf("def files(prefix"));
	assert.match(summary, /if HAS_GPU else "CPU time: \{secs\} s \(\{mins\} min\) in \{calls\} calls"/);
	assert.match(app, /say\("GPU used: \{secs\} s" if HAS_GPU else "CPU time: \{secs\} s"/);
	// The page's step puts the reason in the status line (and a pop-up) instead of raising, which left "Starting…".
	const step = app.slice(app.indexOf("def stepper(n_out):"), app.indexOf('step.__name__ = f"step{n_out}"'));
	assert.match(step, /gr\.Warning\(why\)\n\s+return \(\*_with_status\(job\["last"\], why\), gr\.update\(\)\)/);
	assert.doesNotMatch(step, /raise gr\.Error/);
	const messages = JSON.parse(src("workers/zerogpu-studio/messages.json")) as Record<string, Record<string, string>>;
	for (const [lang, table] of Object.entries(messages)) {
		assert.ok(table["CPU time: {secs} s ({mins} min) in {calls} calls"]?.includes("{calls}"), `${lang} has CPU time`);
		assert.ok(table["CPU time: {secs} s"]?.includes("{secs}"), `${lang} has the short CPU time`);
	}
});
