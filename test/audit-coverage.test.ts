/**
 * The MCP audit's findings, closed one by one.
 *
 * The audit walked every feature in the shipping editor and produced three
 * lists: features no MCP tool could reach, features whose PREVIEW was wrong, and
 * features that previewed correctly and then failed to reach the rendered file.
 * Those lists lived in a scratch JSON file and a chat, which is exactly how a
 * closed finding quietly reopens.
 *
 * So the lists live here instead, each entry pointing at the tool, op, or
 * parameter that now serves it — or at the reason it is deliberately out of
 * scope. Deleting an op or renaming a parameter that an audit finding depends on
 * fails this test with the finding's own wording.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_TOOLS } from "../lib/mcp/registry";
import {
	MOOD_TAGS,
	MUSIC_GENRES,
	SFX_CATEGORIES,
} from "../packages/actioneditor-core/src/types/sound-library";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();

/** How a finding is closed. */
type Closure =
	| { tool: string }
	| { tool: string; op: string }
	| { tool: string; arg: string }
	/** Nothing to mutate, or not a tool at all. */
	| { outOfScope: string };

const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));

function opsOf(name: string): string[] {
	const schema = byName.get(name)?.inputSchema as
		| { properties?: { op?: { enum?: string[] } } }
		| undefined;
	return schema?.properties?.op?.enum ?? [];
}

function argsOf(name: string): string[] {
	const schema = byName.get(name)?.inputSchema as
		| { properties?: Record<string, unknown> }
		| undefined;
	return Object.keys(schema?.properties ?? {});
}

/**
 * The audit's "not reachable over MCP" list, verbatim, with what closes each.
 *
 * The plan's exclusion list is exactly two entries; anything else appearing as
 * out-of-scope here is a finding being waved away.
 */
const UNAVAILABLE: Record<string, Closure[]> = {
	"Masks (draw/rect/ellipse/polygon, feather, expand, invert)": [
		{ tool: "editor_set_mask", op: "add" },
		{ tool: "editor_set_mask", op: "update" },
	],
	"Interactive crop": [{ tool: "editor_set_crop", arg: "width" }],
	"Color grading / LUT / HSL": [
		{ tool: "editor_set_effects", arg: "colorWheels" },
		{ tool: "editor_set_effects", arg: "lut" },
		{ tool: "editor_set_effects", arg: "hsl" },
	],
	"Video effects pack (brightness/contrast/blur/vignette/grain/glow/etc.)": [
		{ tool: "editor_set_effects", arg: "effects" },
	],
	"Green screen / chroma key": [
		{ tool: "editor_set_effects", arg: "chromaKey" },
	],
	"AI background removal": [
		{ tool: "editor_set_effects", arg: "backgroundRemoval" },
	],
	"Auto reframe as editor tool": [
		{ tool: "editor_set_crop", arg: "autoReframe" },
	],
	"Clip/track delete, reorder, lock, hide, mute": [
		{ tool: "editor_edit_clip", op: "delete" },
		{ tool: "editor_edit_track", op: "reorder" },
		{ tool: "editor_edit_track", op: "lock" },
		{ tool: "editor_edit_track", op: "hide" },
		{ tool: "editor_edit_track", op: "mute" },
	],
	"Split / ripple / slip / slide / roll / separate audio": [
		{ tool: "editor_edit_clip", op: "split" },
		{ tool: "editor_edit_clip", op: "rippleDelete" },
		{ tool: "editor_edit_clip", op: "slip" },
		{ tool: "editor_edit_clip", op: "slide" },
		{ tool: "editor_edit_clip", op: "roll" },
		{ tool: "editor_edit_clip", op: "separateAudio" },
	],
	"Playback speed / reverse / speed ramping": [
		{ tool: "editor_set_speed", arg: "speed" },
		{ tool: "editor_set_speed", arg: "reversed" },
		{ tool: "editor_set_speed", arg: "keyframes" },
	],
	"Volume / pan": [
		{ tool: "editor_set_audio", arg: "volume" },
		{ tool: "editor_set_audio", arg: "pan" },
	],
	"Audio EQ/compressor/reverb/delay": [
		{ tool: "editor_set_audio", arg: "effects" },
	],
	"Audio ducking": [{ tool: "editor_set_audio", arg: "ducking" }],
	// The panel wrote a noiseReduction effect that no render path read, so the
	// tool had to wait on the chain builder learning to render it.
	"Noise reduction": [{ tool: "editor_set_audio", arg: "effects" }],
	"Shapes first-class add (no editor_add_shape)": [
		{ tool: "editor_add_shape", op: "add" },
	],
	"Stickers / emoji MCP add": [{ tool: "editor_add_shape", arg: "emoji" }],
	"SRT import/export": [
		{ tool: "editor_captions_io", op: "import" },
		{ tool: "editor_captions_io", op: "export" },
	],
	"Beat sync / audio-text sync": [
		{ tool: "editor_auto_edit", op: "analyzeBeats" },
		{ tool: "editor_auto_edit", op: "syncToBeats" },
		{ tool: "editor_captions_from_audio" },
	],
	"Auto-cut silence": [{ tool: "editor_auto_edit", op: "cutSilence" }],
	"Motion tracking": [
		{ tool: "editor_track_motion", op: "track" },
		{ tool: "editor_track_motion", op: "attach" },
	],
	"Nested sequences": [{ tool: "editor_edit_clip", op: "nest" }],
	"Adjustment layers": [
		{ tool: "editor_edit_track", op: "addAdjustmentLayer" },
	],
	"PiP presets tool": [{ tool: "editor_set_props", arg: "pipPreset" }],
	"In-app / screen / webcam recording": [
		{ tool: "account_record_link" },
		{ tool: "account_recordings" },
	],
	"Cloud sources import": [
		{ tool: "provider_browse" },
		{ tool: "source_add_folder" },
		{ tool: "source_add_from_url" },
		{ tool: "source_create_document" },
		{ tool: "source_list_documents" },
		{ tool: "source_get_document" },
		{ tool: "source_update_document" },
	],
	"RSS pipeline sources": [
		{ tool: "source_add_rss_feed" },
		{ tool: "source_list_rss_feeds" },
		{ tool: "source_update_rss_feed" },
		{ tool: "source_delete_rss_feed" },
		{ tool: "source_check_rss_feed" },
		{ tool: "source_get_rss_item" },
	],
	"Website pipeline sources": [
		{ tool: "source_add_website" },
		{ tool: "source_list_websites" },
		{ tool: "source_set_website_pages" },
		{ tool: "source_refresh_website" },
		{ tool: "source_delete_website" },
		{ tool: "source_get_website_page" },
	],
	// Replaced rather than wrapped: image generation is local now.
	"KieAI image generation": [{ tool: "editor_generate_image" }],
	"Local txt2img / I2V / talking-portrait MCP": [
		{ tool: "editor_generate_image" },
		{ tool: "editor_animate_image" },
		{ tool: "editor_generate_portrait" },
	],
	"Text restyle after add (font/color via editor_set_props)": [
		{ tool: "editor_set_text" },
	],
	"History / undo / redo": [
		{ tool: "editor_history", op: "undo" },
		{ tool: "editor_history", op: "redo" },
		{ tool: "editor_history", op: "snapshot" },
		{ tool: "editor_history", op: "restore" },
	],
	"Timeline markers": [{ tool: "editor_add_marker", op: "add" }],
	"Audio mixer": [
		{ tool: "editor_edit_track", op: "setVolume" },
		{ tool: "editor_edit_track", op: "setPan" },
	],
	"AI Director chat": [
		{ outOfScope: "an MCP client, not a tool — nothing to expose" },
	],
	"Export dialog UI presets": [
		{ tool: "template_render_video", arg: "outputQuality" },
	],
	"Music & SFX library": [
		{ tool: "editor_add_sound", op: "list" },
		{ tool: "editor_add_sound", op: "add" },
	],
	"Photo layers / retouch": [
		{ tool: "editor_photo", op: "addLayer" },
		{ tool: "editor_photo", op: "retouch" },
		{ tool: "editor_photo", op: "export" },
	],
	Scopes: [
		{ outOfScope: "a read-only visualization — there is nothing to mutate" },
	],
	"Clip copy/paste/duplicate": [
		{ tool: "editor_edit_clip", op: "copy" },
		{ tool: "editor_edit_clip", op: "paste" },
		{ tool: "editor_edit_clip", op: "duplicate" },
	],
	// No copy/paste verb needed: the chain is readable and re-appliable, which is
	// the same edit with fewer hidden clipboards.
	"Copy/paste effects": [
		{ tool: "editor_get_clip" },
		{ tool: "editor_set_effects", arg: "effects" },
	],
	"Project media folder management": [
		{ tool: "editor_set_project", op: "listMedia" },
		{ tool: "editor_set_project", op: "renameMedia" },
		{ tool: "editor_set_project", op: "deleteMedia" },
		{ tool: "folder_browse" },
	],
	// 2026-08-26 live audit: post-Aug-6 surfaces that a specific tool now reaches.
	"Storyline drafts / fork": [
		{ tool: "storyline_create" },
		{ tool: "storyline_set_scenes" },
		{ tool: "storyline_fork" },
	],
	"Avatar library": [{ tool: "avatar_create" }, { tool: "avatar_list" }],
	"Object library": [{ tool: "object_create" }, { tool: "object_list" }],
	"Upload and record handoff links": [
		{ tool: "account_upload_link" },
		{ tool: "account_record_link" },
	],
	"Auto-clip ideas for a transcribed source": [
		{ tool: "clip_list_ideas", arg: "provider" },
		{ tool: "clip_list_ideas", arg: "fileId" },
	],
	"Read or edit a source transcript": [
		{ tool: "source_get_transcript", arg: "provider" },
		{ tool: "source_get_transcript", arg: "fileId" },
		{ tool: "source_get_transcript", arg: "format" },
		{ tool: "source_edit_transcript", arg: "op" },
		{ tool: "source_edit_transcript", arg: "words" },
	],
};

// ── every finding resolves to something that exists ──────────────────────────

for (const [finding, closures] of Object.entries(UNAVAILABLE)) {
	assert.ok(closures.length > 0, `"${finding}" has no closure recorded`);
	for (const closure of closures) {
		if ("outOfScope" in closure) continue;
		const tool = byName.get(closure.tool);
		assert.ok(
			tool,
			`"${finding}" points at ${closure.tool}, which is not declared`,
		);
		if ("op" in closure) {
			assert.ok(
				opsOf(closure.tool).includes(closure.op),
				`"${finding}" needs ${closure.tool} op:'${closure.op}', which is not in its op enum`,
			);
		}
		if ("arg" in closure) {
			assert.ok(
				argsOf(closure.tool).includes(closure.arg),
				`"${finding}" needs ${closure.tool}'s ${closure.arg} parameter, which is gone`,
			);
		}
	}
}

// ── the exclusion list is exactly the two the plan allows ────────────────────

{
	const excluded = Object.entries(UNAVAILABLE)
		.filter(([, closures]) => closures.some((c) => "outOfScope" in c))
		.map(([finding]) => finding)
		.sort();
	assert.deepEqual(
		excluded,
		["AI Director chat", "Scopes"],
		"only Scopes and AI Director chat may be out of scope; anything else is a finding being waved away",
	);
	assert.ok(
		Object.keys(UNAVAILABLE).length >= 39,
		`the audit's unavailable list had 39+ entries (recorded ${Object.keys(UNAVAILABLE).length})`,
	);
}

// ── clip_list_ideas requires provider + fileId (do not make them optional) ──

{
	// Live audit 2026-08-26: calling {} failed with `"provider" (string) is
	// required`. That is the declared contract, not a schema bug.
	const tool = byName.get("clip_list_ideas");
	assert.ok(tool, "clip_list_ideas is declared");
	assert.deepEqual(
		tool?.inputSchema?.required,
		["provider", "fileId"],
		"clip_list_ideas must keep provider and fileId required",
	);
}

{
	const get = byName.get("source_get_transcript");
	const edit = byName.get("source_edit_transcript");
	assert.ok(get, "source_get_transcript is declared");
	assert.ok(edit, "source_edit_transcript is declared");
	assert.deepEqual(
		get?.inputSchema?.required,
		["provider", "fileId"],
		"source_get_transcript must keep provider and fileId required",
	);
	assert.deepEqual(
		edit?.inputSchema?.required,
		["provider", "fileId", "op"],
		"source_edit_transcript must keep provider, fileId, and op required",
	);
	assert.deepEqual(
		(get?.inputSchema?.properties as { format?: { enum?: string[] } })?.format
			?.enum,
		["text", "words"],
	);
	assert.deepEqual(
		(edit?.inputSchema?.properties as { op?: { enum?: string[] } })?.op?.enum,
		["save", "apply", "revert"],
	);
}

// ── the render findings have a pixel guard, not a screenshot ─────────────────

{
	// List 2 (preview wrong) and List 3 (rendered file wrong) were reported from
	// images. Each is now asserted on pixels in a real Chromium, so re-running the
	// audit is a command rather than an afternoon.
	const spec = join(ROOT, "test/browser/render-audit.spec.ts");
	assert.ok(existsSync(spec), "the render-audit browser spec exists");
	const source = readFileSync(spec, "utf8");

	const RENDER_FINDINGS: Record<string, RegExp> = {
		"Image/video preview came back black at 1920x1080 for a 9:16 project":
			/1080x1920 with the footage/,
		"multiply looked broken in preview (it was a #101010 fixture)":
			/multiply over a mid-tone plate darkens it/,
		"particles previewed and then were absent from the MP4":
			/particles reach the rendered frame/,
	};
	for (const [finding, pattern] of Object.entries(RENDER_FINDINGS)) {
		assert.ok(
			pattern.test(source),
			`"${finding}" has no test in render-audit.spec.ts`,
		);
	}

	// A spec Playwright never runs is a spec that proves nothing.
	const config = readFileSync(join(ROOT, "playwright.config.ts"), "utf8");
	assert.ok(
		/render-audit/.test(config),
		"render-audit.spec.ts is in the cpu project's testMatch",
	);
}

// ── the sound catalog tool, the last of the unavailable list ─────────────────

{
	const tool = byName.get("editor_add_sound");
	assert.ok(tool, "editor_add_sound is declared");
	assert.equal(
		(tool as { runtime?: string }).runtime,
		"browser",
		"the catalog is synthesized in the tab, so the tool runs there",
	);
	assert.deepEqual(
		tool?.inputSchema?.required,
		["op"],
		"only op is required, so each op validates its own fields",
	);

	const handlers = readFileSync(
		join(ROOT, "packages/actioneditor-editor/services/mcp-relay-handlers.ts"),
		"utf8",
	);
	assert.ok(
		/editor_add_sound: editorAddSound/.test(handlers),
		"editor_add_sound has a relay handler",
	);
	assert.ok(
		/const editorAddSound[\s\S]{0,400}buildImageRenderContext/.test(handlers),
		"its handler builds the render context, because adding a sound uploads it",
	);

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const start = ops.indexOf("export async function editorAddSound");
	assert.ok(start > 0, "editorAddSound is implemented");
	const body = ops.slice(
		start,
		ops.indexOf("\nexport async function", start + 10),
	);

	const chosen = body.indexOf("const soundId = sound?.id ?? named");
	assert.ok(chosen > 0, "one sound is chosen: the one named, or the one that fits what is said");
	assert.ok(
		/await engine\.getSoundBlob\(soundId\)/.test(body.slice(chosen)) && !/getSoundBlob\(/.test(body.slice(0, chosen)),
		"only the sound being added is synthesized, and it is waited for",
	);
	assert.ok(
		/uploadMediaBlob/.test(body) && /setMediaOriginalUrl/.test(body),
		"the WAV is uploaded and recorded on the media item, or a saved template plays silence in another tab",
	);
	assert.ok(
		/beginGroup\(/.test(body) && /endGroup\(\)/.test(body),
		"track + clip + timing + level is one undo step",
	);
	assert.ok(
		/num\(args\.duration, sound\.duration\)/.test(body),
		"the clip takes the sound's own length by default, so a 0.5s hit is not a 5s clip of silence",
	);

	// The facets an agent is told about have to be the ones the catalog uses. The
	// tool describes them in prose, so drift here is invisible until a filter
	// silently matches nothing.
	const properties = tool?.inputSchema?.properties as Record<
		string,
		{ description?: string }
	>;
	const mentions = (text: string, id: string) =>
		new RegExp(`(^|[^a-z-])${id}([^a-z-]|$)`).test(text);
	for (const genre of MUSIC_GENRES) {
		assert.ok(
			mentions(properties.subcategory?.description ?? "", genre.id),
			`the subcategory description lists the ${genre.id} genre`,
		);
	}
	for (const category of SFX_CATEGORIES) {
		assert.ok(
			mentions(properties.subcategory?.description ?? "", category.id),
			`the subcategory description lists the ${category.id} SFX category`,
		);
	}
	for (const mood of MOOD_TAGS) {
		assert.ok(
			mentions(properties.mood?.description ?? "", mood.id),
			`the mood description lists ${mood.id}`,
		);
	}
}

// ── the audit's documented limitations are either fixed or still documented ──

{
	const reference = readFileSync(
		join(ROOT, "docs/mcp/tool-reference.md"),
		"utf8",
	);
	const props = byName.get("editor_set_props");
	const propsDescription = props?.description ?? "";

	// "perspective accepted but no visual effect" — it renders now, and the
	// description says what it does and does not do.
	assert.ok(
		/perspective/.test(propsDescription) &&
			/camera distance/.test(propsDescription),
		"editor_set_props explains what perspective actually does",
	);

	// "Presenter WebM drops alpha (opaque card)" — the alpha is packed into the
	// frames now, and the tool says so rather than a caller discovering a card.
	const presenter = byName.get("editor_add_presenter")?.description ?? "";
	assert.ok(
		/transparent/.test(presenter) &&
			/alpha is carried in the frames/.test(presenter),
		"editor_add_presenter documents the packed-alpha behaviour",
	);

	// "SVG/graphics ignore keyframes/motion_path" — both accept graphics now.
	// The tool description is what an agent reads (tool-reference.md is
	// generated from it), so the claim is asserted at the source.
	for (const name of ["editor_set_keyframes", "editor_set_motion_path"]) {
		assert.ok(
			/graphics|svg\/shape\/sticker/i.test(byName.get(name)?.description ?? ""),
			`${name} is documented as covering graphics clips`,
		);
		assert.ok(
			reference.includes(`\`${name}\``),
			`${name} is listed in docs/mcp/tool-reference.md`,
		);
	}

	// "Particles runtime-only may not persist" — they ride in the extensions blob.
	const extensions = readFileSync(
		join(ROOT, "lib/editor/extensions.ts"),
		"utf8",
	);
	assert.ok(
		/particles\?:/.test(extensions),
		"particles are part of the saved extensions payload",
	);
}

console.log("audit-coverage: all assertions passed");
