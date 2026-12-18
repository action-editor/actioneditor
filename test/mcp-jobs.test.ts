import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	assertLipSync,
	blenderObjectOps,
	fleetJobResult,
	fleetKindForAccountJob,
	sceneAccountSummary,
	upscalePlan,
	upscaleSummary,
	lipSyncSource,
	lineToSpeak,
	mcpInputSchema,
	mcpInterview,
	mcpScalarInputs,
	mediaExtension,
	translationSlots,
	prepareSceneInputs,
	roomPhotosFromList,
	SCENE_MOTION_DEFAULT,
	sceneStillUrls,
	wantsReferenceClip,
} from "../workers/gpu-panel/mcp-jobs.mjs";
import { interviewJobArgs, interviewRedoArgs } from "../lib/interview/job";

test("a url keeps its own audio type", () => {
	assert.equal(mediaExtension("https://cdn.example.com/take.mp3?token=1", "audio/wav", ".wav"), ".mp3");
	assert.equal(mediaExtension("https://cdn.example.com/take.m4a", "", ".wav"), ".m4a");
	assert.equal(mediaExtension("https://cdn.example.com/download", "audio/mpeg", ".wav"), ".mp3");
	assert.equal(mediaExtension("https://cdn.example.com/download", "audio/wav; charset=binary", ".mp3"), ".wav");
	assert.equal(mediaExtension("https://cdn.example.com/still.jpeg", "image/png", ".png"), ".jpeg");
});

test("lip sync source is explicit or inferred from the files", () => {
	assert.equal(lipSyncSource({ source: "image_audio", imageUrl: "https://x/a.png" }), "image_audio");
	assert.equal(lipSyncSource({ imageUrl: "https://x/a.png", text: "Hello", prompt: "nods" }), "image_voice");
	assert.equal(lipSyncSource({ imageUrl: "https://x/a.png", audioUrl: "https://x/a.mp3", prompt: "nods" }), "image_audio");
	assert.equal(lipSyncSource({ videoUrl: "https://x/a.mp4", audioUrl: "https://x/a.mp3", text: "Hello" }), "video_audio");
	assert.equal(lipSyncSource({ videoUrl: "https://x/a.mp4", text: "Hello" }), "video_script");
	assert.equal(lipSyncSource({ videoUrl: "https://x/a.mp4", prompt: "Hello there" }), "video_script");
	assert.throws(() => lipSyncSource({ source: "both" }), /source must be/);
});

test("each lip sync start asks for the missing piece", () => {
	assert.throws(() => assertLipSync("video_audio", { audioUrl: "https://x/a.mp3" }), /videoUrl/);
	assert.throws(() => assertLipSync("video_script", { videoUrl: "https://x/a.mp4" }), /script/);
	assert.throws(() => assertLipSync("image_voice", { imageUrl: "https://x/a.png", prompt: "nods" }), /script/);
	assert.throws(() => assertLipSync("image_voice", { imageUrl: "https://x/a.png", text: "Hello" }), /prompt for the video/);
	assert.throws(() => assertLipSync("image_audio", { imageUrl: "https://x/a.png", prompt: "nods" }), /audioUrl/);
	assert.throws(() => assertLipSync("image_audio", { audioUrl: "https://x/a.mp3", prompt: "nods" }), /imageUrl/);
});

test("image narration does not speak the motion prompt", () => {
	const imageVoice = mcpScalarInputs("lip_sync", {
		imageUrl: "https://x/a.png",
		text: "Hello there",
		prompt: "a small nod",
		refAudioUrl: "https://x/voice.wav",
	});
	assert.equal(imageVoice.source, "image_voice");
	assert.equal(imageVoice.text, "Hello there");
	assert.equal(imageVoice.motionPrompt, "a small nod");
	assert.equal(imageVoice.summary, "Image, prompt, and narration");
	assert.equal(wantsReferenceClip("lip_sync", imageVoice.source), true);
	const promptIsScript = mcpScalarInputs("lip_sync", {
		imageUrl: "https://x/a.png",
		prompt: "Hello there",
		motionPrompt: "a small nod",
	});
	assert.equal(promptIsScript.text, "Hello there");
	assert.equal(promptIsScript.motionPrompt, "a small nod");
	assert.throws(() => mcpScalarInputs("lip_sync", { imageUrl: "https://x/a.png", prompt: "a small nod" }), /script/);

	const fromPrompt = mcpScalarInputs("lip_sync", { videoUrl: "https://x/a.mp4", prompt: "Hello there" });
	assert.equal(fromPrompt.source, "video_script");
	assert.equal(fromPrompt.text, "Hello there");
	assert.equal(wantsReferenceClip("lip_sync", "video_audio"), false);
	assert.equal(wantsReferenceClip("narrate", ""), true);
});

test("a provided translation is spoken and a missing one is translated here", () => {
	const given = lineToSpeak("Hola. Esta es una prueba corta de voz.", "Ciao. Questa è una prova breve.", "if_sara", false);
	assert.equal(given.speak, "Ciao. Questa è una prova breve.");
	assert.equal(given.pending, null);
	assert.ok(given.note);
	assert.equal(given.note.provided, true);
	const missing = translationSlots("narrate", { text: "Hola. Esta es una prueba corta de voz.", voice: "if_sara" });
	assert.equal(missing.length, 1);
	assert.equal(missing[0].source, "es");
	assert.equal(missing[0].target, "it");
	assert.equal(translationSlots("narrate", { text: "Hola. Esta es una prueba corta de voz.", translation: "Ciao. Questa è una prova breve.", voice: "if_sara" }).length, 0);
	const spoken = mcpScalarInputs("narrate", { text: "Hola. Esta es una prueba corta de voz.", translation: "Ciao. Questa è una prova breve.", voice: "if_sara" });
	assert.equal(spoken.text, "Ciao. Questa è una prova breve.");
	assert.ok(spoken.translations);
	assert.equal(spoken.translations[0].provided, true);
	assert.equal(translationSlots("narrate", { text: "Hola. Esta es una prueba corta de voz.", voice: "ef_dora" }).length, 0);
	assert.equal(translationSlots("narrate", { text: "Hola. Esta es una prueba corta de voz.", voice: "if_sara", refAudioUrl: "https://cdn.example/v.wav" }).length, 0);
});

test("an interview and extra scenes are mcp inputs", () => {
	const interview = mcpScalarInputs("interview", {
		leftPrompt: "A young woman in a denim jacket",
		rightPrompt: "A young man in a gray hoodie",
		leftVoice: "if_sara",
		rightEngine: "chatterbox",
		rightRefAudioUrl: "https://cdn.example/voice.wav",
		backgroundPrompt: "A city sidewalk in the afternoon",
		beats: [
			{ who: "left", text: "Hola. Esta es una prueba corta de voz." },
			{ who: "right", text: "I am just walking through.", start: "background", backgroundPrompt: "A quiet park path" },
			{ who: "left", text: "That sounds nice.", translation: "Che bello.", start: "previous" },
		],
	});
	assert.ok(interview.beats);
	assert.ok(interview.right);
	assert.equal(interview.beats.length, 3);
	assert.equal(interview.beats[0].start, "plate");
	assert.equal(interview.beats[1].start, "background");
	assert.equal(interview.beats[2].text, "Che bello.");
	assert.equal(interview.right.engine, "chatterbox");
	assert.equal(interview.summary, "Street Interview · 3 lines");
	const slots = translationSlots("interview", {
		leftPrompt: "A young woman in a denim jacket",
		rightPrompt: "A young man in a gray hoodie",
		leftVoice: "if_sara",
		rightEngine: "chatterbox",
		rightRefAudioUrl: "https://cdn.example/voice.wav",
		backgroundPrompt: "A city sidewalk in the afternoon",
		beats: [
			{ who: "left", text: "Hola. Esta es una prueba corta de voz." },
			{ who: "right", text: "I am just walking through.", start: "background", backgroundPrompt: "A quiet park path" },
			{ who: "left", text: "That sounds nice.", translation: "Che bello.", start: "previous" },
		],
	});
	assert.equal(slots.length, 1);
	assert.equal(slots[0].slot, "beat");
	assert.equal(slots[0].index, 0);
	assert.equal(slots[0].target, "it");
	const scenes = mcpScalarInputs("i2v", {
		imageUrl: "https://cdn.example/a.png",
		motionPrompt: "She smiles",
		segments: [
			{ text: "", motion: "She smiles and gives a small wave", durationSec: 3 },
			{ text: "", motion: "She turns in a slow half circle", durationSec: 3, imageUrl: "https://cdn.example/b.png" },
		],
	});
	assert.ok(scenes.segments);
	assert.equal(scenes.segments.length, 2);
	assert.equal(scenes.segments[1].imageUrl, "https://cdn.example/b.png");
	assert.equal(scenes.segments[1].start, "image");
	assert.equal(scenes.segments[0].durationSec, 3);
	assert.throws(() => mcpInterview({ leftPrompt: "A person" }), /Right needs/);
	assert.equal(fleetKindForAccountJob("editor_interview", interview), "interview");
});

test("a place-only interview keeps the people, the place, and the lines", () => {
	const raw = {
		leftPrompt: "A woman in a denim jacket",
		rightImageUrl: "https://cdn.example/right.png",
		backgroundPrompt: "Put her in a blue room",
		beats: [{ who: "left", text: "Hello there." }],
	};
	const parsed = mcpInterview(raw);
	assert.equal(parsed.left.prompt, "A woman in a denim jacket");
	assert.equal(parsed.right.imageUrl, "https://cdn.example/right.png");
	assert.equal(parsed.background.prompt, "Put her in a blue room");
	assert.equal(parsed.beats.length, 1);
	assert.equal(parsed.beats[0].text, "Hello there.");
	assert.equal(parsed.beats[0].start, "plate");
	const args = interviewJobArgs(raw);
	assert.equal(args.backgroundPrompt, "Put her in a blue room");
	assert.equal(args.leftPrompt, "A woman in a denim jacket");
	assert.equal(args.rightImageUrl, "https://cdn.example/right.png");
	assert.equal(args.beats[0].text, "Hello there.");
	assert.equal(args.width, 832);
	assert.equal(args.height, 480);
	assert.equal(args.aspectRatio, "16:9");
	assert.throws(
		() =>
			interviewJobArgs({
				...raw,
				leftPrompt: "a child in a jacket",
			}),
		/Child-related prompts are not allowed for image generation/,
	);
});

test("an interview ratio alone picks Wan's frame for it, and pixels are capped to the canvas", () => {
	const raw = {
		leftPrompt: "A woman in a denim jacket",
		rightPrompt: "A man in a grey coat",
		backgroundPrompt: "A market street",
		beats: [{ who: "left", text: "Hello there." }],
	};
	const tall = interviewJobArgs({ ...raw, aspectRatio: "9:16" });
	assert.equal(tall.width, 480);
	assert.equal(tall.height, 832);
	assert.equal(tall.aspectRatio, "9:16");
	const square = interviewJobArgs({ ...raw, aspectRatio: "1:1" });
	assert.deepEqual([square.width, square.height], [480, 480]);
	const pixels = interviewJobArgs({ ...raw, width: 1080, height: 1920 });
	assert.ok(pixels.width <= 480 && pixels.height <= 832, `${pixels.width}x${pixels.height}`);
	assert.ok(Math.abs(pixels.width / pixels.height - 9 / 16) < 0.03);
	assert.equal(pixels.aspectRatio, `${pixels.width}:${pixels.height}`);
});

test("text to image keeps a requested size and ignores a blank one", () => {
	const sized = mcpScalarInputs("txt2img", { prompt: "A city", width: "768", height: 1280 });
	assert.equal(sized.width, 768);
	assert.equal(sized.height, 1280);
	const defaults = mcpScalarInputs("txt2img", { prompt: "A city", width: 0, height: "nope" });
	assert.equal(defaults.width, undefined);
	assert.equal(defaults.height, undefined);
});

test("tool schemas advertise only the inputs that job accepts", () => {
	assert.deepEqual(Object.keys(mcpInputSchema("txt2img").properties), ["prompt", "aspectRatio", "width", "height", "count", "removeBackground", "referenceUrl"]);
	assert.equal(mcpInputSchema("image_edit").properties.removeBackground.type, "boolean");
	assert.equal(mcpInputSchema("scene").properties.text.type, "string");
	assert.equal(mcpInputSchema("image_edit").properties.backgroundUrl.type, "string");
	assert.equal(mcpInputSchema("i2v").properties.aspectRatio.type, "string");
	assert.equal(mcpInputSchema("narrate").properties.refAudioUrl.type, "string");
	assert.deepEqual(mcpInputSchema("lip_sync").properties.source.enum, ["video_audio", "video_script", "image_voice", "image_audio"]);
	assert.equal(mcpInputSchema("svg").properties.width, undefined);
	assert.equal(mcpInputSchema("i2v").properties.audioUrl, undefined);
	assert.equal(mcpInputSchema("scene").properties.endImageUrl.type, "string");
	assert.equal(mcpInputSchema("narrate").properties.translation.type, "string");
	assert.equal(mcpInputSchema("interview").properties.beats.type, "array");
	assert.equal(mcpInputSchema("talk").properties.segments.type, "array");
	assert.equal(mcpInputSchema("i2v").properties.translation.type, "string");
	for (const removed of ["svg", "trellis", "character", "hunyuan3d", "room", "blender_object"]) {
		assert.deepEqual(Object.keys(mcpInputSchema(removed).properties), []);
	}
});

test("two stills are a scene and a room maps the same faces as a Set", () => {
	const start = "https://cdn.example/living-a.jpg";
	const end = "https://cdn.example/living-b.jpg";
	const sceneArgs = { image: start, endImage: end, motionPrompt: "" };
	assert.equal(fleetKindForAccountJob("editor_animate_scene", sceneArgs), "fleet_scene");
	assert.equal(fleetKindForAccountJob("editor_animate_scene", { image: start }), "fleet_scene");
	assert.equal(fleetKindForAccountJob("editor_animate_scene", { prompt: "a street at night", backend: "t2v" }), "fleet_scene");
	assert.equal(fleetKindForAccountJob("editor_animate_scene", { image: start, backend: "hunyuan15" }), "fleet_scene");
	assert.equal(
		fleetKindForAccountJob("editor_animate_scene", { image: start, backend: "s2v", script: "Hello" }),
		"fleet_scene",
	);
	assert.equal(sceneAccountSummary({ prompt: "rain", backend: "t2v" }), "Text to video");
	assert.equal(sceneAccountSummary({ image: start, backend: "hunyuan15" }), "Scene from a still");
	assert.equal(sceneAccountSummary({ image: start, backend: "s2v", script: "Hello" }), "Talking video");
	assert.equal(sceneAccountSummary({ image: start, script: "Hello" }), "Walk and lip sync");
	assert.equal(sceneAccountSummary({ image: start, quality: "draft" }), "Scene from a still · draft");
	assert.equal(sceneAccountSummary(sceneArgs), "Scene from two stills");
	assert.equal(fleetKindForAccountJob("editor_compare_media", { images: [start] }), "compare");
	assert.equal(fleetKindForAccountJob("editor_animate_image", { image: start, script: "Hello" }), "fleet_scene");
	assert.equal(fleetKindForAccountJob("editor_animate_image", { image: start, images: [start, end] }), "fleet_scene");
	assert.equal(fleetKindForAccountJob("editor_generate_image", { prompt: "a rocket", count: 4 }), "fleet_still");
	assert.equal(fleetKindForAccountJob("editor_compose_image", { images: [start, end], keepScene: true }), "fleet_still");
	assert.equal(fleetKindForAccountJob("editor_generate_product_mesh", { image: start, clearGlass: true }), null);
	assert.equal(fleetKindForAccountJob("set_generate_room", {}), null);
	assert.equal(fleetKindForAccountJob("object_bake_blender", {}), null);
	assert.equal(fleetKindForAccountJob("object_edit_mesh", {}), null);
	assert.equal(fleetKindForAccountJob("editor_upscale_video", {}), "upscale");
	assert.equal(fleetKindForAccountJob("editor_generate_mesh", { image: "https://cdn.example/a.jpg" }), null);
	assert.equal(fleetKindForAccountJob("editor_generate_product_mesh", { image: start }), null);
	const twice = upscalePlan({ sourceWidth: 832, sourceHeight: 480, scale: 2, video: true });
	assert.equal(twice.width, 1664);
	assert.equal(twice.height, 960);
	assert.equal(twice.nativeScale, 2);
	assert.equal(upscaleSummary(twice), "Upscale 2× · 1664×960");
	const oneAndAHalf = upscalePlan({ sourceWidth: 832, sourceHeight: 480, scale: "1.5", video: true });
	assert.equal(oneAndAHalf.width, 1248);
	assert.equal(oneAndAHalf.height, 720);
	assert.equal(oneAndAHalf.nativeScale, 2);
	const byWidth = upscalePlan({ sourceWidth: 832, sourceHeight: 480, width: 1920, scale: 4, video: true });
	assert.equal(byWidth.width, 1920);
	assert.equal(byWidth.height, 1108);
	assert.equal(upscaleSummary(byWidth, { byWidth: true }), "Upscale 1920×1108");
	assert.throws(() => upscalePlan({ sourceWidth: 832, sourceHeight: 480, scale: 5 }), /up to 4/);
	assert.throws(() => upscalePlan({ sourceWidth: 1920, sourceHeight: 1080, width: 1280 }), /larger than the source/);
	const stills = sceneStillUrls(sceneArgs);
	assert.equal(stills.start, start);
	assert.equal(stills.end, end);
	const prepared = prepareSceneInputs(
		{ imagePath: "/tmp/a.png", endImagePath: "/tmp/b.png", motionPrompt: "" },
		["/tmp/a.png", "/tmp/b.png"],
	);
	assert.equal(prepared.motionPrompt, SCENE_MOTION_DEFAULT);
	assert.equal(prepared.durationSec, 5);
	assert.deepEqual(prepared.imagePaths, ["/tmp/a.png"]);
	assert.equal(prepared.endImagePath, "/tmp/b.png");
	const photos = roomPhotosFromList([start, { url: end }]);
	assert.equal(photos[0].face, "PosZ");
	assert.equal(photos[1].face, "NegX");
	assert.deepEqual(blenderObjectOps(["nope", "flipY", "flipY"]), ["flipY"]);
	const filed = fleetJobResult(
		{ kind: "room", fleet: { tool: "set_generate_room" }, outputName: "room.glb" },
		"https://cdn.example/room.glb",
	);
	assert.equal(filed.usedBlender, true);
	assert.equal(filed.glbUrl, "https://cdn.example/room.glb");
	assert.equal(filed.provider, "blender");
	const character = fleetJobResult(
		{
			kind: "character",
			fleet: { tool: "editor_generate_mesh" },
			outputName: "character.glb",
			rigged: true,
			visemeMorphs: ["aa"],
		},
		"https://cdn.example/character.glb",
	);
	assert.equal(character.usedBlender, false);
	assert.equal(character.provider, "comfy");
	assert.equal(character.rigged, true);
	assert.equal(character.glbUrl, "https://cdn.example/character.glb");
	assert.deepEqual(character.visemeMorphs, ["aa"]);
	const product = fleetJobResult(
		{ kind: "trellis", outputName: "product.glb" },
		"https://cdn.example/product.glb",
	);
	assert.equal(product.usedBlender, false);
	assert.equal(product.provider, "comfy");
	assert.equal(product.rigged, undefined);
	const scored = fleetJobResult(
		{
			kind: "compare",
			fleet: { tool: "editor_compare_media" },
			kept: [{ url: start, face: 0.9 }],
			discarded: [],
		},
		null,
	);
	assert.equal(scored.provider, "auraface");
	assert.ok(scored.kept);
	assert.equal(scored.kept[0].face, 0.9);
	assert.equal(scored.url, null);
	const drawnStill = fleetJobResult(
		{
			kind: "fleet_still",
			mode: "txt2img",
			fleet: { tool: "editor_generate_image" },
			kept: [{ url: start, face: 0.8, nsfw: false }],
			discarded: [{ reason: "nudity" }],
			backgroundRemoved: false,
			generationRecipe: { seed: 3, prompt: "a rocket" },
		},
		start,
	);
	assert.equal(drawnStill.provider, "comfy");
	assert.equal(drawnStill.mode, "txt2img");
	assert.equal(drawnStill.ok, true);
	assert.ok(drawnStill.kept);
	assert.ok(drawnStill.discarded);
	assert.equal(drawnStill.kept[0].url, start);
	assert.equal(drawnStill.discarded[0].reason, "nudity");
	assert.equal(drawnStill.seed, 3);
	const pack = fleetJobResult(
		{
			kind: "fleet_product",
			fleet: { tool: "editor_generate_product_mesh" },
			outputName: "packshot.glb",
			glassStandIn: true,
			inputs: {},
		},
		start,
	);
	assert.equal(pack.provider, "comfy");
	assert.equal(pack.glbUrl, start);
	assert.equal(pack.glassStandIn, true);
});

test("the lightning studio does not offer mesh, SVG, or Blender jobs", () => {
	const panel = readFileSync(new URL("../workers/gpu-panel/gpu-panel.mjs", import.meta.url), "utf8");
	const html = readFileSync(new URL("../workers/gpu-panel/gpu-panel.html", import.meta.url), "utf8");
	const jobs = panel.slice(panel.indexOf("const JOBS = {"), panel.indexOf("mkdirSync(join(DATA, \"jobs\")"));
	for (const kind of ["svg:", "trellis:", "character:", "hunyuan3d:", "room:", "blender_object:", "fleet_product:"]) {
		assert.equal(jobs.includes(`\n\t${kind}`), false, kind);
	}
	assert.equal(panel.includes("blender_python"), false);
	assert.equal(panel.includes("blender_reset"), false);
	assert.match(panel, /HIDDEN_WORKFLOWS = new Set\(\["trellis_product"\]\)/);
	assert.match(panel, /function jobResultPrompt/);
	assert.match(panel, /function jobSources/);
	assert.match(panel, /function applyReuse/);
	assert.match(html, /Prompt \$\{esc\(job\.prompt\)\}/);
	assert.match(html, /id="f-seed"/);
	assert.match(html, /Set Seed Value \(Optional\) - If set, it keeps regenerations more consistent\./);
	assert.match(html, /id="f-seed-on" type="checkbox"/);
	assert.match(html, /id="seed-field" class="hidden"/);
	assert.match(html, /\$\("f-seed-on"\)\.checked = true/);
	assert.match(html, /<h2>Generate Content<\/h2>/);
	assert.match(html, /id="reset-job"/);
	assert.match(html, /function resetJobForm/);
	assert.equal(html.includes("<h2>Start a job</h2>"), false);
	assert.match(panel, /\["jf_alpha", "Alpha", "Japanese"\]/);
	assert.match(panel, /\["ff_siwis", "Siwis", "French"\]/);
	assert.match(panel, /if \(inputs\.refAudio\) args\.push\("--ref-audio", inputs\.refAudio\);\s*else args\.push\("--voice"/);
	assert.match(html, /function voiceOptions/);
	assert.match(html, /<optgroup label="\$\{label\}">/);
	assert.match(html, /\["Image", \["txt2img", "image_edit", "cutout"\]\]/);
	assert.match(html, /\["Audio", \["narrate"\]\]/);
	assert.match(html, /\["Video", \["i2v", "interview"\]\]/);
	assert.match(html, /function renderImageVideo/);
	assert.match(html, /function clampCount/);
	assert.match(html, /id="f-count" type="number" min="1" max="16" step="1"/);
	const keyAt = html.indexOf('for="account-key"');
	const directAt = html.indexOf("<h2>Direct access</h2>");
	const workflowsAt = html.indexOf(">Workflows</h2>");
	const passwordAt = html.indexOf("<h2>Password</h2>");
	assert.ok(keyAt > 0 && keyAt < directAt && directAt < workflowsAt && workflowsAt < passwordAt);
	assert.doesNotMatch(html, /id="f-lips"/, "the lip-sync box went with MuseTalk: a line on a still always runs S2V");
	assert.match(panel, /label: "Image to Video"/);
	assert.match(panel, /label: "Text to Image"/);
	assert.match(panel, /label: "Edit Image"/);
	assert.equal(panel.includes("The same compose as a 3090"), false);
	assert.match(panel, /A reference face keeps matches, required words are burned in, and Clear background saves a transparent PNG\./);
	assert.equal(panel.includes("The same stills as a 3090"), false);
	assert.match(html, /const defaultRatio = \$\("kind"\)\.value === "txt2img" \? "16:9" : ""/);
	assert.match(panel, /label: "Transparent Background"/);
	assert.match(panel, /Turn an image into a transparent PNG\./);
	assert.match(html, /option value="ai">AI Voice<\/option><option value="clone">Voice Clone<\/option>/);
	assert.match(html, /option value="kokoro">AI Voice<\/option><option value="chatterbox">Voice Clone<\/option>/);
	assert.match(panel, /AI Voice or Voice Clone speaks/);
	assert.equal(html.includes("Voice Cloning"), false);
	assert.match(html, /Reference Audio File/);
	assert.match(html, /Upload a short voice recording\./);
	assert.equal(html.includes("Kokoro speech on this GPU"), false);
	assert.match(html, /\$\{label\} photo/);
	assert.match(html, /Background photo/);
	assert.match(html, /input\.insertAdjacentHTML\("beforebegin", sourcePreview\(source\)\)/);
	assert.match(html, /function showChosenFile/);
	assert.match(html, /URL\.createObjectURL\(file\)/);
	assert.match(html, /<audio src="\$\{url\}" controls>/);
	assert.match(html, /data-regenerate=/);
	assert.match(html, /sourcesHtml\(job\.sources\)/);
	assert.equal(html.includes("Run in Blender"), false);
	assert.equal(html.includes(">Blender<"), false);
	assert.match(html, /function renderScriptSegments/);
	assert.match(html, /Different starting frame/);
	assert.match(html, /End on the next starting frame/);
	assert.match(html, /id="add-segment"/);
	assert.match(html, /function refreshMainTranslation/);
	assert.match(html, /\/api\/translate/);
	assert.match(panel, /path === "\/api\/translate"/);
	assert.match(panel, /name === "translate"/);
	assert.match(panel, /loadedWorkflow !== workflow/);
	assert.match(panel, /async function restartComfyForNextModel/);
	assert.match(panel, /async function killComfyProcess/);
	assert.equal(panel.includes("api.mymemory"), false);
	assert.equal(html.includes("api.mymemory"), false);
	assert.match(html, /data-seg-motion/);
	assert.match(html, /data-seg-seconds/);
	assert.match(html, /Add a segment to make it longer/);
	assert.match(html, /id="f-duration" type="number" min="1" max="5"/);
	assert.equal(html.includes('id="f-duration" type="number" min="1" max="8"'), false);
	assert.match(panel, /segment\.motion/);
	assert.match(html, /const WORDS_PER_SEGMENT = 12/);
	assert.match(panel, /function runScriptSegments/);
	assert.match(panel, /parseScriptSegments/);
});

test("a long image-to-video script splits on the same 12-word hops as a 3090 scene", async () => {
	const { splitScriptForScenes: productSplit } = await import("../lib/avatar/script-words");
	const { parseScriptSegments, segmentSeconds, splitScriptForScenes } = await import(
		"../workers/gpu-panel/script-segments.mjs"
	);
	const script = "One two three four five six seven. Eight nine ten eleven twelve thirteen fourteen fifteen sixteen.";
	assert.deepEqual(splitScriptForScenes(script), productSplit(script));
	assert.equal(splitScriptForScenes("short line").length, 1);
	const segments = parseScriptSegments("", script);
	assert.equal(segments.length, 2);
	assert.equal(segments[1].start, "previous");
	assert.ok(segmentSeconds(segments[0].text) <= 5);
	assert.equal(segmentSeconds("one two three four five", 9), 2);
	assert.equal(segmentSeconds("", 9), 5);
	assert.equal(segmentSeconds("", 2.24), 2.2);
	const { detectScriptLang, voiceIdLang, voiceLangCode } = await import("../workers/gpu-panel/script-lang.mjs");
	assert.equal(voiceLangCode("Japanese"), "ja");
	assert.equal(voiceLangCode("American English"), "en");
	assert.equal(detectScriptLang("Hello. This is a short voice test."), "en");
	assert.equal(detectScriptLang("こんにちは。これは短い音声のテストです。"), "ja");
	assert.equal(detectScriptLang("Hola. Esta es una prueba corta de voz."), "es");
	assert.equal(detectScriptLang("Hello there."), voiceLangCode("British English") ? "en" : "");
	assert.equal(voiceIdLang("if_sara"), "it");
	assert.equal(voiceIdLang("ef_dora"), "es");
	assert.equal(parseScriptSegments(JSON.stringify([{ text: "Hello there.", start: "previous" }]), script).length, 0);
	const chosen = parseScriptSegments(
		JSON.stringify([
			{ text: "First sentence stays here.", start: "previous" },
			{ text: "Second sentence starts fresh.", start: "image" },
		]),
		script,
	);
	assert.equal(chosen[1].start, "image");
	const motion = parseScriptSegments(
		JSON.stringify([
			{ text: "Hello there.", start: "previous", endOnNext: true, motion: "a small nod" },
			{ text: "", start: "image", motion: "waves once", durationSec: 9 },
		]),
		"",
	);
	assert.equal(motion.length, 2);
	assert.equal(motion[0].endOnNext, true);
	assert.equal(motion[0].motion, "a small nod");
	assert.equal(motion[0].durationSec, segmentSeconds("Hello there."));
	assert.equal(motion[1].text, "");
	assert.equal(motion[1].motion, "waves once");
	assert.equal(motion[1].durationSec, 5);
	assert.equal(motion[1].start, "image");
	assert.throws(() => parseScriptSegments(JSON.stringify(Array.from({ length: 13 }, () => ({ text: "Hello there friend." }))), ""), /12 segments/);
});

test("a redo keeps the finished interview's plate, stills and other lines and renders the lines named", async () => {
	const previous = {
		leftPrompt: "A woman in a denim jacket",
		rightPrompt: "A man in a grey coat",
		backgroundPrompt: "A market street",
		aspectRatio: "16:9",
		width: 832,
		height: 480,
		openingSec: 1.5,
		beats: [
			{ who: "left", text: "What brings you here?" },
			{ who: "right", text: "Lunch with a friend." },
			{ who: "left", text: "Enjoy it." },
		],
		__instanceId: "clore-1",
		__parallelBoxes: 2,
	};
	const result = {
		url: "https://cdn/x.mp4",
		stills: { left: "https://cdn/left.png", right: "https://cdn/right.png", background: "https://cdn/bg.png", plate: "https://cdn/plate.png" },
		openingUrl: "https://cdn/opening.mp4",
		lines: [
			{ index: 0, clips: [{ url: "https://cdn/l0.mp4", kind: "speech", text: "What brings you here?" }] },
			{ index: 1, clips: [{ url: "https://cdn/l1.mp4" }] },
			{ index: 2, clips: [{ url: "https://cdn/l2.mp4" }] },
		],
	};
	const rows: Record<string, { id: string; tool: string; status: string; args: Record<string, unknown>; result: Record<string, unknown> }> = {
		j1: { id: "j1", tool: "editor_interview", status: "done", args: previous, result },
		j2: { id: "j2", tool: "editor_interview", status: "running", args: previous, result: {} },
		j3: { id: "j3", tool: "editor_animate_scene", status: "done", args: {}, result: {} },
		j4: { id: "j4", tool: "editor_interview", status: "done", args: previous, result: { url: "https://cdn/old.mp4" } },
	};
	const load = async (id: string) => rows[id] ?? null;
	const args = interviewRedoArgs(
		{ fromJobId: "j1", lines: ["3"], beats: [...previous.beats.slice(0, 2), { who: "left", text: "Have a good one." }] },
		load,
	);
	const built = await args;
	assert.deepEqual(built.lines, [3]);
	assert.equal(built.plateUrl, "https://cdn/plate.png");
	assert.equal(built.openingUrl, "https://cdn/opening.mp4");
	assert.equal(built.leftImageUrl, "https://cdn/left.png");
	assert.equal(built.rightImageUrl, "https://cdn/right.png");
	assert.equal(built.backgroundUrl, "https://cdn/bg.png");
	assert.equal((built.priorLines as unknown[]).length, 3);
	assert.equal(built.beats[2].text, "Have a good one.");
	assert.equal(built.beats[0].text, "What brings you here?");
	assert.equal(built.width, 832);
	assert.equal(built.openingSec, 1.5);
	assert.equal("__instanceId" in built, false);
	assert.equal("__parallelBoxes" in built, false);
	// Without new beats the earlier words stand.
	const same = await interviewRedoArgs({ fromJobId: "j1", lines: [2] }, load);
	assert.equal(same.beats[1].text, "Lunch with a friend.");
	await assert.rejects(interviewRedoArgs({ fromJobId: "j1" }, load), /lines names which lines/);
	await assert.rejects(interviewRedoArgs({ fromJobId: "j1", lines: [4] }, load), /past the end/);
	await assert.rejects(interviewRedoArgs({ fromJobId: "j1", lines: [1], beats: previous.beats.slice(0, 2) }, load), /same number of beats/);
	await assert.rejects(interviewRedoArgs({ fromJobId: "j2", lines: [1] }, load), /not finished/);
	await assert.rejects(interviewRedoArgs({ fromJobId: "j3", lines: [1] }, load), /not a Street Interview/);
	await assert.rejects(interviewRedoArgs({ fromJobId: "j4", lines: [1] }, load), /before lines could be kept/);
	await assert.rejects(interviewRedoArgs({ fromJobId: "nope", lines: [1] }, load), /not found/);
	// The plain builder passes a redo's keys through and drops blanks.
	const plain = interviewJobArgs({ ...previous, plateUrl: "https://cdn/plate.png", lines: [2, 2], priorLines: result.lines });
	assert.equal(plain.plateUrl, "https://cdn/plate.png");
	assert.deepEqual(plain.lines, [2]);
	assert.equal(interviewJobArgs(previous).plateUrl, undefined);
	assert.equal(interviewJobArgs(previous).lines, undefined);
});
