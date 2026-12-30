import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	clipFilesFromKit,
	directorMediaKind,
	formatDirectorClipFiles,
	mediaFilesFromKit,
} from "../lib/ai-director/clip-sources";
import {
	brandFromColors,
	brandFromFonts,
	brandFromLogo,
	directorAskForReply,
	stripFileDump,
} from "../lib/ai-director/choice-prompts";
import { sourceShowMe } from "../lib/ai-director/show-me-sources";
import { showMeTargets, type SearchableItem } from "../packages/actioneditor-editor/tour/SearchableRegistry";

test("a dumped file list becomes one choice per file", () => {
	const reply =
		"Which file?\n\nFiles: 1792348169548_Jordan Hale - ATE (V3).mp4, Jordan Hale - 1AH (V2).mp4";
	const ask = directorAskForReply(reply);
	assert.equal(ask?.kind, "file");
	assert.equal(stripFileDump(reply).includes("Files:"), false);
	assert.match(ask?.text ?? "", /Which file/);
	assert.doesNotMatch(ask?.text ?? "", /ATE \(V3\)/);
});

test("logo, colors, and fonts are controls, not a typed list", () => {
	assert.equal(directorAskForReply("Want a logo on the slides?")?.kind, "logo");
	assert.equal(directorAskForReply("Which colors should I use?")?.kind, "colors");
	assert.equal(directorAskForReply("Which fonts?")?.kind, "fonts");
	assert.equal(directorAskForReply("Should a voice read the slides or explain more?")?.kind, "voice");
	assert.equal(directorAskForReply("Highlight each spoken word with karaoke?")?.kind, "karaoke");
	assert.equal(directorAskForReply("Which shape, 9:16 or 16:9?")?.kind, "ratio");
	assert.equal(directorAskForReply("Here is the plan. Slide one is a title.")?.kind, undefined);
});

test("color and font answers become a brand guide", () => {
	const colors = brandFromColors("#0a2540", "#ffffff", "#4aa8ff");
	assert.equal(colors.colors?.primary, "#0a2540");
	assert.equal(colors.colors?.accent, "#4aa8ff");
	assert.equal(colors.fonts?.heading?.color, "#ffffff");
	const fonts = brandFromFonts("Montserrat", "Open Sans");
	assert.equal(fonts.fonts?.heading?.family, "Montserrat");
	assert.equal(fonts.fonts?.body?.family, "Open Sans");
	const logo = brandFromLogo({
		url: "https://example.com/logo.png",
		name: "logo.png",
		fileId: "logo1",
	});
	assert.equal(logo.logo?.url, "https://example.com/logo.png");
	assert.deepEqual(brandFromLogo({ name: "logo.png" }), {});
});

test("source buttons include video, audio, and images", () => {
	const raw = {
		a: { fileId: "v", provider: "SharedStorage", name: "talk.mp4", url: "https://cdn.example/talk.mp4" },
		b: { fileId: "i", provider: "SharedStorage", name: "logo.png", contentType: "image/png", url: "https://cdn.example/logo.png" },
		c: { fileId: "s", provider: "SharedStorage", name: "bed.mp3", url: "https://cdn.example/bed.mp3" },
		d: { fileId: "p", provider: "SharedStorage", name: "notes.pdf" },
		// A browser mic recording: a .webm name with an audio content type.
		e: { fileId: "m", provider: "SharedStorage", name: "1790780199502_mic-recording.webm", contentType: "audio/webm", url: "https://cdn.example/mic.webm" },
	};
	assert.equal(clipFilesFromKit(raw).length, 1);
	const media = mediaFilesFromKit(raw);
	assert.deepEqual(media.map((file) => directorMediaKind(file)), ["video", "image", "audio", "audio"]);
	assert.equal(directorMediaKind({ name: "screen-recording.webm" }), "video", "with no content type the extension decides");
	const note = formatDirectorClipFiles({ files: media, from: "pipeline", pipelineId: "p1" });
	assert.match(note, /each file as its own button/);
	assert.match(note, /fileId=i/);
});

function step(id: string, label: string, description: string): SearchableItem {
	const [tourId, step] = id.split(":");
	return {
		type: "tour-step",
		id,
		label,
		description,
		keywords: [],
		category: tourId ?? "",
		tourId,
		tourLabel: tourId,
		stepIndex: Number(step ?? 0),
	};
}

test("a reply can offer Show me for the matching part of the page", () => {
	const items = [
		step("captions:0", "Captions", "Generate captions from the timeline audio."),
		step("captions:1", "Caption Style", "Restyle the burned-in captions."),
		step("voices:0", "Voices", "Preview Kokoro voices and clones for this pipeline."),
		step("generate:1", "The Generate Tab", "Open Generate to render the slideshow."),
	];
	const captions = showMeTargets("how do I change caption style", items);
	assert.equal(captions.length, 1);
	assert.equal(captions[0]?.tourId, "captions");
	assert.equal(captions[0]?.label, "Caption Style");
	const both = showMeTargets("voices and captions", items);
	assert.deepEqual(both.map((item) => item.tourId).sort(), ["captions", "voices"]);
	assert.equal(showMeTargets("hello", items).length, 0);
	// "her" stands inside "Switcher", "his" inside "This" and "our" inside "Sources".
	const more = [...items, step("templates:0", "Template Switcher", "Change the template."), step("places:0", "This Location", ""), step("sources:0", "Add sources", "")];
	assert.deepEqual(showMeTargets("Does the title cover her face?", more), []);
	assert.deepEqual(showMeTargets("Is his face in the middle of our video?", more), []);
	assert.equal(showMeTargets("where do I switch the template", more)[0]?.tourId, "templates");
});

test("a website video offers Show me for that site in Sources", () => {
	const site = sourceShowMe(
		"can you make a video out of this website https://example.com/about",
	);
	assert.equal(site?.kind, "website");
	assert.equal(site?.label, "example.com");
	assert.match(site?.url ?? "", /example\.com\/about/);
	const feed = sourceShowMe("turn this rss feed https://example.com/rss.xml into clips");
	assert.equal(feed?.kind, "rss");
	assert.equal(sourceShowMe("clip this interview"), null);
	const section = readFileSync(
		"packages/actioneditor-editor/editor/WebsiteSourcesSection.tsx",
		"utf8",
	);
	assert.match(section, /data-tour="pipeline-websites"/);
	assert.match(section, /pipeline-website-highlight/);
	const chat = readFileSync("packages/actioneditor-editor/tour/TourHub.tsx", "utf8");
	assert.match(chat, /source_add_website/);
	assert.match(chat, /revealSource/);
});

test("the director is told the chat has pickers", () => {
	const prompt = readFileSync("lib/ai-director/agent-loop.ts", "utf8");
	assert.match(prompt, /color picker/);
	assert.match(prompt, /font dropdowns/);
	assert.match(prompt, /button per file/);
	const controls = readFileSync("packages/actioneditor-editor/tour/DirectorAskControls.tsx", "utf8");
	assert.match(controls, /type="color"/);
	assert.match(controls, /<select/);
	assert.match(controls, /Preview/);
});
