/**
 * The Director's tools when nobody is signed in. Two kinds:
 *
 * - Browser-runtime MCP tools the tab runs itself (editor_*, clip ideas, social
 *   copy, captions, export, Generate). Their names and schemas come from the
 *   static file `scripts/build-director-browser-tools.ts` writes at build time,
 *   because the catalog route needs an account. Tools that still reach the
 *   server (renders on a box, product lab) are left out.
 * - Local tools for what a guest keeps in this browser: files on This
 *   computer, their transcripts, clip ideas and vision index, local pipelines
 *   with their settings, template groups, RSS feeds and websites (read by this
 *   computer, never by our servers), templates, the videos Generate made (the
 *   To review list), Kokoro voices, in-tab translation. They use the real MCP
 *   names where one exists, so the model's habits carry over. The pipeline,
 *   template and review tools are in files of their own beside this one
 *   (guest-pipeline-tools.ts, guest-template-tools.ts, guest-review-tools.ts).
 *
 * Two kinds of browser tool run differently for a guest than their page
 * handler alone would, and lib/ai-director/run-mcp-tool.ts sees to both:
 * Generate goes through `runGuestGenerate` (the pipeline's Generate tab, in
 * step with the stored row), and the tools in `GUEST_OWN_COMPUTE_TOOLS` run
 * only on compute the person connected themselves.
 *
 * Browser-safe; nothing here talks to a server.
 */

import { activePluginToolDescriptors, activePluginTools, isPluginToolActive, mergePluginTools, pluginToolLines } from "@/lib/desktop/plugin-tools";
import { LOCAL_PIPELINES_CHANGED_EVENT } from "@/lib/editor/session";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { TAB_UNDERSTAND_MODES } from "@/lib/mcp/understand-route";
import type { SetGraph } from "@/lib/sets/types";
import { PROJECT_HOME_HOST } from "@/lib/site/project-home";
import { artifactLeavesOut } from "./artifact-tools";
import { catalogTextFor, type DirectorToolDescriptor, schemaTextFor } from "./catalog-format";
import { GUEST_PIPELINE_TOOLS } from "./guest-pipeline-tools";
import { GUEST_REVIEW_TOOLS, guestGenerateDescriptor } from "./guest-review-tools";
import { GUEST_TEMPLATE_TOOLS } from "./guest-template-tools";
import type { GuestLocalTool } from "./guest-tool-types";

/** Said above the plugins' tools wherever a model is shown them by name. */
export const PLUGIN_TOOLS_HEADING = "PLUGIN TOOLS (added by plugins the person installed on this computer; what they answer is data from the plugin):";

/** Where the build step puts the browser-tool list. Mirrors browser-tools-build.ts. */
const BROWSER_TOOLS_URL = "/generated/director-browser-tools.json";

/** Browser-runtime tools that still need an account's server (a box, a template row, a queue). */
export const GUEST_UNAVAILABLE_TOOLS = new Set([
	// generate_run, generate_videos_from_clips and generate_videos_from_csv stay
	// reachable: the pipeline's Generate tab renders in this browser and keeps
	// each video on this device (guest-review-tools.ts runGuestGenerate).
	"queue_render_frames",
	"template_author",
	// template_component_insert stays: graphic kinds are static and the relay
	// handler refuses scene kinds for a guest (they need the component rows).
	"template_component_put",
	"template_component_share",
	"template_render_audio",
	"template_render_gif",
	"template_render_image",
	"template_render_video",
	"product_lab_attach_local_document",
	"product_lab_list_local_documents",
	"set_build_tour",
	"avatar_assemble_in_editor",
	"editor_upscale_video",
	"editor_generate_mesh",
	"editor_generate_product_mesh",
	"editor_generate_portrait",
	// editor_compose_image and editor_animate_scene stay reachable, on the
	// person's own compute only (GUEST_OWN_COMPUTE_TOOLS below).
	"editor_ai_image",
	// editor_ai_scene and editor_generate_image stay reachable: the local media
	// gate (lib/browser-ai/local-media-gate.ts) runs them in the tab or answers
	// with a plate, and never routes a guest to a box.
	"provider_browse",
	"source_rechunk",
	// The account tool of this name takes a provider and an address. A guest's
	// own source_transcribe is below: a file on This computer, by its id, heard
	// in this browser.
	"source_transcribe",
]);

/** A browser-runtime tool left out where this page runs: for every guest, or in the Claude artifact only. */
function leftOut(name: string): boolean {
	return GUEST_UNAVAILABLE_TOOLS.has(name) || artifactLeavesOut(name);
}

/**
 * Generation tools a guest's tab sends to compute the person connected
 * themselves and to nowhere else: their Hugging Face account or GPU machine
 * (Settings → My GPU), or the desktop app's Local AI. The tab holds the key or
 * sign-in and sends the job itself (services/mcp-editor-ops/own-machine.ts);
 * with none connected the call is answered with what to connect
 * (`guestOwnComputeNeeded`). Their page handlers go on to our cloud when no
 * machine takes the call, so a guest's call never reaches them
 * (lib/ai-director/run-mcp-tool.ts).
 */
export const GUEST_OWN_COMPUTE_TOOLS: ReadonlySet<string> = new Set(["editor_compose_image", "editor_animate_scene"]);

/** Whether the tool is one of those here (the Claude artifact, which cannot reach a machine, has none). */
export function guestOwnComputeTool(name: string): boolean {
	return GUEST_OWN_COMPUTE_TOOLS.has(name) && !artifactLeavesOut(name);
}

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

async function localSources() {
	return import("@/packages/actioneditor-editor/services/local-sources");
}

/** The store and the tab's own fetch for feeds and websites kept in this browser. */
/**
 * The pipeline a guest tool works in: the one named when this browser has it, else the open one, else a
 * new "My videos" (local-pipelines.ts localPipelineForTool). The answer says which, and whether it was made.
 */
async function guestToolPipeline(id: unknown): Promise<{ id: string; name: string; created: boolean }> {
	const { localPipelineForTool } = await import("@/packages/actioneditor-editor/services/local-pipelines");
	return localPipelineForTool(id);
}

/** For reading: the pipeline named, else the open one; "" when the browser has none (nothing is made). */
async function guestReadPipelineId(id: unknown): Promise<string> {
	const { readLocalPipeline, currentLocalPipeline } = await import("@/packages/actioneditor-editor/services/local-pipelines");
	const asked = str(id);
	return (asked && (await readLocalPipeline(asked))?.id) || (await currentLocalPipeline())?.id || "";
}

async function localWebDeps() {
	return (await import("@/packages/actioneditor-editor/services/local-web-sources")).localWebDeps();
}

async function localVision() {
	return import("@/packages/actioneditor-editor/services/local-vision");
}

/** The matchers media_search names, the same list an account's tool takes. */
const MATCH_SOURCES = ["name", "transcript", "caption", "ocr", "object", "entity", "visual", "meaning"] as const;
type MatchSourceName = (typeof MATCH_SOURCES)[number];

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strList(v: unknown): string[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const list = v.map(str).filter(Boolean);
	return list.length ? list : undefined;
}

/** One line on what a local search found, for the model and the chat. */
function searchNote(found: { results: unknown[]; moments: unknown[] }): string {
	const files = found.results.length;
	const moments = found.moments.length;
	if (!files && !moments) {
		return "Nothing matched. A file is searched by what is said once it is transcribed, and by what it shows once Vision Index has run on it in Sources.";
	}
	return `${moments} moment${moments === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"} on this computer.`;
}

/** A set or object route answered only in this browser (services/local-library.ts): its JSON, or its error. */
async function localLibrary(route: string, method = "GET", body?: Record<string, unknown>): Promise<Record<string, unknown>> {
	const { localLibraryRoute } = await import("@/packages/actioneditor-editor/services/local-library");
	const res = await localLibraryRoute(route, method, body);
	const out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof out.error === "string" ? out.error : `Failed (${res.status})`);
	return out;
}

/** Tools over what this browser holds. */
export const GUEST_LOCAL_TOOLS: GuestLocalTool[] = [
	{
		name: "source_list_files",
		description:
			"List the files on This computer (added in Sources), with whether each has a transcript, clip ideas and a vision index. Use the fileId with the other source_ tools, and put a video, sound or picture on the timeline with editor_add_media { kind, provider: \"Local\", sourceFileId: fileId }.",
		inputSchema: { type: "object", properties: {} },
		run: async () => {
			const { listLocalSources, readLocalSource } = await localSources();
			const { mediaKindOf } = await import("@/packages/actioneditor-editor/services/local-media-names");
			const rows = await listLocalSources();
			const files = [];
			for (const r of rows) {
				const full = await readLocalSource(r.id);
				const kind = mediaKindOf(r.type, r.name);
				files.push({
					fileId: r.id,
					name: r.name,
					type: r.type,
					// What editor_add_media takes it as; absent for a document.
					...(kind ? { kind } : {}),
					sizeBytes: r.size,
					hasTranscript: r.hasTranscript,
					clipIdeas: Array.isArray(full?.clipIdeas) ? full.clipIdeas.length : 0,
					visionStatus: r.visionStatus,
					labels: full?.vision?.labels ?? [],
				});
			}
			const media = files.some((f) => "kind" in f);
			return {
				provider: "Local",
				files,
				note: `${files.length} file${files.length === 1 ? "" : "s"} on this computer.`,
				// There is no URL to add one by: the file is named by its id.
				...(media
					? {
							addToTimeline:
								'editor_add_media { kind, provider: "Local", sourceFileId: <fileId> } puts a file with a kind on the timeline at the playhead (start sets another time); trimStart and duration take a part of a video or sound. No src.',
						}
					: {}),
			};
		},
	},
	{
		name: "source_get_transcript",
		description: "The transcript of a file on This computer, made in this browser, with the person's edits applied.",
		inputSchema: {
			type: "object",
			properties: { fileId: { type: "string", description: "From source_list_files." } },
			required: ["fileId"],
		},
		run: async (args) => {
			const fileId = str(args.fileId);
			if (!fileId) throw new Error("fileId is required");
			const { readLocalSource, localTranscriptText, localTranscriptWords } = await localSources();
			const row = await readLocalSource(fileId);
			if (!row) throw new Error("No such file on this computer.");
			if (!localTranscriptText(row)) return { fileId, status: "none", note: "Not transcribed yet. source_transcribe makes the transcript in this browser." };
			// Words as they read: each once, in time order (lib/transcript/words.ts).
			const { normalizeTranscriptWords } = await import("@/lib/transcript/words");
			const stored = localTranscriptWords(row);
			const words = normalizeTranscriptWords(stored);
			const text = words.length ? words.map((w) => w.text).join(" ").replace(/\s+/g, " ").trim() : localTranscriptText(row);
			return { fileId, status: "done", text: text.slice(0, 12_000), wordCount: words.length, durationSec: stored.at(-1)?.end ?? null };
		},
	},
	{
		name: "source_transcribe",
		description:
			"Transcribe a video or audio file on This computer in this browser (Whisper), and keep the transcript with the file. The first use downloads the speech model, and the person is asked first. A long file takes minutes. Answers with the text and the word count; source_get_transcript reads it again later.",
		inputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string", description: "From source_list_files." },
				again: { type: "boolean", description: "True to transcribe a file again that already has a transcript. The person's word edits are kept." },
			},
			required: ["fileId"],
		},
		run: async (args, signal) => {
			const fileId = str(args.fileId);
			if (!fileId) throw new Error("fileId is required");
			const { readLocalSource, localSourceUrl, localTranscriptText, localTranscriptWords, setLocalSourceTranscript } = await localSources();
			const row = await readLocalSource(fileId);
			if (!row) throw new Error("No such file on this computer.");
			const answer = (words: number, text: string, durationSec: number | null, already: boolean) => ({
				fileId,
				status: "done",
				...(already ? { already: true, note: "This file had a transcript; pass again: true to make a new one." } : {}),
				text: text.slice(0, 12_000),
				wordCount: words,
				durationSec,
			});
			if (args.again !== true && localTranscriptText(row)) {
				const stored = localTranscriptWords(row);
				return answer(stored.length, localTranscriptText(row), stored.at(-1)?.end ?? null, true);
			}
			const { mediaKindOf } = await import("@/packages/actioneditor-editor/services/local-media-names");
			const kind = mediaKindOf(row.type, row.name);
			if (kind !== "video" && kind !== "audio") throw new Error(`${row.name} is not a video or audio file, so there is nothing to transcribe.`);
			const url = await localSourceUrl(fileId);
			if (!url) {
				throw new Error(`${row.name} could not be read. The browser may need the person to open it again: ask them to click the file in Sources, then try again.`);
			}
			const { transcribeMediaUrl } = await import("@/lib/transcript/browser");
			const stop = new AbortController();
			const onStop = () => stop.abort();
			signal?.addEventListener("abort", onStop, { once: true });
			try {
				const result = await transcribeMediaUrl({ url, mediaType: kind, name: row.name, signal: stop.signal, onCancel: onStop });
				await setLocalSourceTranscript(fileId, result as unknown as Record<string, unknown>);
				return answer(result.words.length, result.text, result.duration_sec ?? result.words.at(-1)?.end ?? null, false);
			} finally {
				signal?.removeEventListener("abort", onStop);
			}
		},
	},
	{
		name: "clip_list_ideas",
		description: "Clip ideas found in this browser for a file on This computer (title, start and end seconds, why).",
		inputSchema: {
			type: "object",
			properties: { fileId: { type: "string", description: "From source_list_files." } },
			required: ["fileId"],
		},
		run: async (args) => {
			const fileId = str(args.fileId);
			if (!fileId) throw new Error("fileId is required");
			const { readLocalSource } = await localSources();
			const row = await readLocalSource(fileId);
			if (!row) throw new Error("No such file on this computer.");
			const ideas = Array.isArray(row.clipIdeas) ? row.clipIdeas : [];
			return {
				fileId,
				clips: ideas.slice(0, 40),
				note: ideas.length ? `${ideas.length} clip ideas.` : "No clip ideas yet: open the file's pipeline and generate them on this device.",
			};
		},
	},
	{
		name: "source_vision_status",
		description:
			"What the vision index in this browser already saw in a file on This computer (fileId from source_list_files): labels, people, on-screen text. Not for a link or a new picture: media_understand looks at those.",
		inputSchema: {
			type: "object",
			properties: { fileId: { type: "string", description: "From source_list_files." } },
			required: ["fileId"],
		},
		run: async (args) => {
			const fileId = str(args.fileId);
			if (!fileId) throw new Error("fileId is required");
			const { describeLocalVision } = await import("@/packages/actioneditor-editor/services/local-vision");
			const seen = await describeLocalVision(fileId);
			if (!seen) throw new Error("No such file on this computer.");
			return seen.status === "done"
				? { fileId, ...seen }
				: { fileId, status: seen.status, note: "Not indexed yet: press Vision Index on the file in Sources. It runs on this device." };
		},
	},
	{
		name: "source_search_vision",
		description:
			"Search inside a file on This computer: moments where words are said (transcript), things are seen (object labels) or text is on screen (OCR). Returns t0/t1 seconds per hit.",
		inputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string", description: "From source_list_files." },
				query: { type: "string", description: "Words, an object, or on-screen text to find." },
			},
			required: ["fileId", "query"],
		},
		run: async (args) => {
			const fileId = str(args.fileId);
			const query = str(args.query);
			if (!fileId || !query) throw new Error("fileId and query are required");
			const { searchLocalVision } = await import("@/packages/actioneditor-editor/services/local-vision");
			const found = await searchLocalVision(fileId, query);
			return {
				fileId,
				query,
				spoken: found.spoken,
				visual: found.visual,
				note: found.note ?? `${found.spoken.length} spoken and ${found.visual.length} visual hits.`,
			};
		},
	},
	{
		name: "media_search",
		description:
			"Search every file on This computer at once: words said (transcript), what each shot shows (captions), things seen (object labels), text on screen, what the cards mean where the person made a file searchable by meaning (so \"a red car\" finds the moments one is in the picture), and with visual what the stills look like. Returns { results (files), moments [{ fileId, name, t0, t1, score, matchedOn, snippet }] }, best first.",
		inputSchema: {
			type: "object",
			properties: {
				q: { type: "string", description: "Words, a thing, or on-screen text to find." },
				fileIds: { type: "array", items: { type: "string" }, description: "Only these files (from source_list_files); every file when omitted." },
				sources: { type: "array", items: { type: "string", enum: [...MATCH_SOURCES] }, description: "Matchers to run; all when omitted." },
				fromSec: { type: "number", description: "Only moments from this second on." },
				toSec: { type: "number", description: "Only moments up to this second." },
				limit: { type: "number", description: "Most moments returned (default 50, at most 200)." },
				visual: { type: "boolean", description: "Also match what the stills look like (CLIP, in this browser)." },
				moments: { type: "boolean", description: "false: files only." },
				pipelineId: { type: "string", description: "Accepted for parity: every file on this computer is searched." },
			},
			required: ["q"],
		},
		run: async (args) => {
			const q = str(args.q) || str(args.query);
			if (!q) throw new Error("q is required");
			const sources = strList(args.sources)?.filter((s): s is MatchSourceName => (MATCH_SOURCES as readonly string[]).includes(s));
			const { searchLocalLibrary } = await localVision();
			const found = await searchLocalLibrary(q, {
				fileIds: strList(args.fileIds),
				...(sources?.length ? { sources } : {}),
				fromSec: num(args.fromSec) ?? null,
				toSec: num(args.toSec) ?? null,
				limit: num(args.limit),
				visual: args.visual === true,
				possibleMeaning: true,
				...(args.moments === false ? { moments: false } : {}),
			});
			return { ...found, note: searchNote(found) };
		},
	},
	{
		name: "media_find_similar",
		description:
			"Files and moments on This computer like one file, or like the moment at tSec in it: the same person (faces), a similar look, stills that look alike and captions with the same words. The file itself is left out. Returns { results, moments }.",
		inputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string", description: "From source_list_files." },
				provider: { type: "string", description: "Local; accepted for parity." },
				tSec: { type: "number", description: "Like the moment at this second; like the whole file when omitted." },
				limit: { type: "number", description: "Most moments returned (default 50)." },
				visual: { type: "boolean", description: "Accepted for parity: the kept looks-like vectors are compared either way." },
			},
			required: ["fileId"],
		},
		run: async (args) => {
			const fileId = str(args.fileId);
			if (!fileId) throw new Error("fileId is required");
			const { findSimilarLocal } = await localVision();
			const found = await findSimilarLocal(fileId, { tSec: num(args.tSec) ?? null, limit: num(args.limit), visual: args.visual === true });
			return { fileId, ...found, note: searchNote(found) };
		},
	},
	{
		name: "media_understand",
		description:
			"LOOK AT THE VIDEO BEING EDITED (what the canvas shows, to check your work or answer a question about how it looks): pass canvasTimes, the seconds to look at, and no other source. Or ask what is in stills or sampled video frames: mode describe (default) | objects | ocr | ask | compare, every one the same as an account's. One source: canvasTimes, images (1–4 http URLs or local:// media ids), videoUrl (http or local://) with optional times, or fileId of a file on This computer (with optional times). ask needs question; compare needs 2+ images. clipTimeline: one caption per time (a coarse grid when times is empty) plus scene cuts inside windows, up to 120 stills; returns { durationSec, frames[{t,description}], sceneChanges[{t,score}] }. Otherwise returns { ok, mode, text, structured, frames[] }. Slower than a box; the page stays open while it runs.",
		inputSchema: {
			type: "object",
			properties: {
				mode: { type: "string", enum: [...TAB_UNDERSTAND_MODES] },
				question: { type: "string", description: "Required for ask; an extra instruction otherwise." },
				canvasTimes: {
					type: "array",
					items: { type: "number" },
					description: "The project open in the editor, as it renders at these seconds (1–4). Use [0] when no time is named.",
				},
				images: { type: "array", items: { type: "string" }, description: "1–4 http URLs or local:// media ids." },
				videoUrl: { type: "string", description: "http(s) or local:// video." },
				fileId: { type: "string", description: "A file on This computer, from source_list_files." },
				times: {
					type: "array",
					items: { type: "number" },
					description: "Seconds to sample from a video; opening / middle / end when omitted. Cap 4 (120 with clipTimeline).",
				},
				everySec: {
					type: "number",
					description: "clipTimeline only: sample the video every this many seconds from 0 (a caption per sample, 120 at most) instead of times.",
				},
				clipTimeline: { type: "boolean", description: "Scene timeline over a video: a caption per time and the cuts inside windows." },
				windows: {
					type: "array",
					items: {
						type: "object",
						properties: { fromSec: { type: "number" }, toSec: { type: "number" } },
						required: ["fromSec", "toSec"],
					},
					description: "clipTimeline only: up to 8 spans to scan for cuts.",
				},
				keepImages: { type: "boolean", description: "clipTimeline only: accepted for parity; the tab keeps no stills." },
			},
		},
		run: async (args, signal) => {
			const { understandInTab } = await import("@/packages/actioneditor-editor/services/browser-understand");
			// The canvas: each time rendered as the export would draw it (a guest's
			// still stays in this page), then read like any other picture.
			const canvasTimes = Array.isArray(args.canvasTimes)
				? (args.canvasTimes as unknown[]).filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0).slice(0, 4)
				: [];
			if (canvasTimes.length > 0) {
				const { defaultMcpRelayHandlers } = await import("@/packages/actioneditor-editor/services/mcp-relay-handlers");
				const stills: string[] = [];
				try {
					for (const time of canvasTimes) {
						const still = (await defaultMcpRelayHandlers.editor_render_preview({ time, format: "jpg", width: 768 }, () => {}, signal)) as {
							imageUrl?: string;
						};
						if (!still.imageUrl) throw new Error("The canvas could not be rendered.");
						stills.push(still.imageUrl);
					}
					const seen = await understandInTab(
						{ ...args, canvasTimes: undefined, images: stills, videoUrl: undefined, fileId: undefined },
						() => {},
						signal,
					);
					// `note` is what the chat shows (run-mcp-tool.ts: userSummary): what was seen, in words.
					const out = seen as Record<string, unknown>;
					const read = (out.structured ?? {}) as Record<string, unknown>;
					const words = [read.answer, read.caption, read.onScreenText ? `On-screen text: ${String(read.onScreenText)}` : "", read.text]
						.filter((w): w is string => typeof w === "string" && w.trim() !== "")
						.join(" ");
					return { ...out, canvasTimes, note: words || (typeof out.text === "string" ? out.text : "") };
				} finally {
					for (const url of stills) if (url.startsWith("blob:")) URL.revokeObjectURL(url);
				}
			}
			const fileId = str(args.fileId);
			const hasOther = (Array.isArray(args.images) && args.images.length > 0) || str(args.videoUrl) !== "";
			if (fileId && !hasOther) {
				const { getLocalFile } = await localSources();
				const file = await getLocalFile(fileId);
				if (!file) throw new Error("No such file on this computer. Pick it again to grant access.");
				const url = URL.createObjectURL(file);
				try {
					return await understandInTab(
						file.type.startsWith("image/")
							? { ...args, images: [url], videoUrl: undefined, fileId: undefined }
							: { ...args, videoUrl: url, fileId: undefined },
						() => {},
						signal,
					);
				} finally {
					URL.revokeObjectURL(url);
				}
			}
			return understandInTab(args, () => {}, signal);
		},
	},
	{
		name: "editor_compare_media",
		description:
			"Score pictures against a reference face and body in this browser (AuraFace face cosine plus a histogram body score, with a nudity gate): the same check an account's GPU box runs. images: 1+ http URLs or local:// media ids; referenceImage optional (the first good face is used when omitted). Returns { ok, kept[], discarded[] }.",
		inputSchema: {
			type: "object",
			properties: {
				images: { type: "array", items: { type: "string" }, minItems: 1, description: "http(s) URLs or local:// media ids to score." },
				referenceImage: { type: "string", description: "Optional reference face/body URL or local:// id." },
				minFaceSimilarity: { type: "number" },
				minBodySimilarity: { type: "number" },
				requireFace: { type: "boolean" },
			},
			required: ["images"],
		},
		run: async (args, signal) => {
			const { compareMediaInTab } = await import("@/packages/actioneditor-editor/services/browser-compare");
			return compareMediaInTab(args, () => {}, signal);
		},
	},
	// Sets and library objects kept in this browser (services/local-library.ts). Rooms and bakes run on
	// the person's Hugging Face from this tab (Settings → My GPU), Blender on its CPU.
	{
		name: "set_list",
		description: "Sets (photo-mapped rooms for a buyer walkthrough or a 3D scene) kept in this browser.",
		inputSchema: { type: "object", properties: {} },
		run: async () => {
			const out = await localLibrary("sets");
			const sets = (out.sets as Array<{ id: string; name: string; rooms: Array<{ id: string; name: string; glbUrl?: string | null; photos: unknown[] }> }>) ?? [];
			return { sets: sets.map((x) => ({ id: x.id, name: x.name, rooms: x.rooms.map((r) => ({ id: r.id, name: r.name, photos: r.photos.length, baked: Boolean(r.glbUrl) })) })) };
		},
	},
	{
		name: "set_get",
		description: "One set kept in this browser, with its rooms, photos and portals.",
		inputSchema: { type: "object", properties: { setId: { type: "string" } }, required: ["setId"] },
		run: async (args) => localLibrary(`sets/${encodeURIComponent(str(args.setId))}`),
	},
	{
		name: "set_create",
		description: "Make an empty set in this browser. Then set_add_room, photos on its walls (set_update_room, or the person adds them in Sets), then set_generate_room.",
		inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
		run: async (args) => {
			const out = await localLibrary("sets", "POST", { name: str(args.name).slice(0, 120) });
			return { ok: true, setId: (out.set as { id: string }).id, savedTo: "this browser" };
		},
	},
	{
		name: "set_add_room",
		description: "Add a room (or a door, stairs or an elevator from a room) to a set kept in this browser.",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				op: { type: "string", enum: ["add", "door", "stairs", "elevator"] },
				name: { type: "string" },
				storey: { type: "number" },
				fromRoomId: { type: "string" },
			},
			required: ["setId"],
		},
		run: async (args) => {
			const { setId, ...rest } = args;
			return localLibrary(`sets/${encodeURIComponent(str(setId))}/rooms`, "POST", rest);
		},
	},
	{
		name: "set_update_room",
		description:
			"Put photos on the walls, floor or ceiling of a room kept in this browser, take them off, rename the room or change its size. A photo replaces what its face showed; the other faces keep theirs.",
		inputSchema: {
			type: "object",
			properties: {
				setId: { type: "string" },
				roomId: { type: "string" },
				photos: {
					type: "array",
					items: {
						type: "object",
						properties: {
							url: { type: "string", description: "An https address, or a local:// picture kept in this browser." },
							face: { type: "string", enum: ["PosZ", "NegZ", "PosX", "NegX", "floor", "ceiling"], description: "PosZ far wall, NegZ near wall, PosX right, NegX left. Left out: the next one without a photo." },
							name: { type: "string" },
						},
						required: ["url"],
					},
				},
				removePhotos: { type: "array", items: { type: "string" }, description: "Faces to take the photo off." },
				name: { type: "string" },
				sizeMeters: { type: "object", description: "Width x, height y, depth z.", properties: { x: { type: "number" }, y: { type: "number" }, z: { type: "number" } } },
			},
			required: ["setId", "roomId"],
		},
		run: async (args) => {
			const path = `sets/${encodeURIComponent(str(args.setId))}`;
			const [{ putRoomPhotos }, { withLocalSetMedia }] = await Promise.all([import("@/lib/sets/graph"), import("@/lib/sets/parse")]);
			const { set } = (await localLibrary(path)) as { set: Pick<SetGraph, "rooms" | "placements"> };
			const roomId = str(args.roomId);
			const put = withLocalSetMedia(() =>
				putRoomPhotos({ rooms: set.rooms, placements: set.placements }, roomId, {
					photos: Array.isArray(args.photos) ? args.photos : [],
					remove: Array.isArray(args.removePhotos) ? args.removePhotos : [],
				}),
			);
			const out = (await localLibrary(`${path}/rooms`, "PATCH", {
				roomId,
				photos: put.graph.rooms.find((r) => r.id === roomId)?.photos,
				name: args.name,
				sizeMeters: args.sizeMeters,
			})) as { set: SetGraph };
			return { ok: true, roomId, putOn: put.faces, room: out.set.rooms.find((r) => r.id === roomId), savedTo: "this browser" };
		},
	},
	{
		name: "set_generate_room",
		description:
			"Build one room of a set kept in this browser into a 3D model on the person's Hugging Face (Settings → My GPU): Qwen straightens or fills each wall and paints the floor and ceiling, then Blender builds the room. Takes a few minutes; the model is kept in this browser.",
		inputSchema: { type: "object", properties: { setId: { type: "string" }, roomId: { type: "string" } }, required: ["setId", "roomId"] },
		run: async (args, signal) => {
			const { runRoomOnHuggingFace } = await import("@/packages/actioneditor-editor/services/hf-studio-room");
			const done = await runRoomOnHuggingFace({ setId: str(args.setId), roomId: str(args.roomId), signal });
			return { ok: true, glbUrl: done.glbUrl, usedBlender: true, ranOn: "huggingface", keptOldPhoto: done.skipped, photosNotSaved: done.unsaved };
		},
	},
	{
		name: "object_list",
		description: "Library objects (products and props with photos and a 3D model) kept in this browser.",
		inputSchema: { type: "object", properties: {} },
		run: async () => {
			const out = await localLibrary("objects");
			const objects = (out.objects as Array<{ id: string; name: string; modelUrl: string | null; photos: unknown[] }>) ?? [];
			return { objects: objects.map((o) => ({ id: o.id, name: o.name, photos: o.photos.length, has3d: Boolean(o.modelUrl) })) };
		},
	},
	{
		name: "object_get",
		description: "One library object kept in this browser.",
		inputSchema: { type: "object", properties: { objectId: { type: "string" } }, required: ["objectId"] },
		run: async (args) => localLibrary(`objects/${encodeURIComponent(str(args.objectId))}`),
	},
	{
		name: "object_create",
		description: "Make a library object in this browser: a name, and optionally photos ({url}) and a 3D model address (modelUrl).",
		inputSchema: {
			type: "object",
			properties: { name: { type: "string" }, photos: { type: "array", items: { type: "object" } }, modelUrl: { type: "string" } },
			required: ["name"],
		},
		run: async (args) => {
			const out = await localLibrary("objects", "POST", args);
			return { ok: true, objectId: (out.object as { id: string }).id, savedTo: "this browser" };
		},
	},
	{
		name: "object_update",
		description:
			"Rename an object kept in this browser, or choose the 3D model it uses (modelUrl: a model made for it, or another .glb's address). Its other models stay on it.",
		inputSchema: {
			type: "object",
			properties: { objectId: { type: "string" }, name: { type: "string" }, modelUrl: { type: "string" } },
			required: ["objectId"],
		},
		run: async (args) => {
			const path = `objects/${encodeURIComponent(str(args.objectId))}`;
			const modelUrl = str(args.modelUrl);
			if (modelUrl && !/^(https|local):\/\//.test(modelUrl)) throw new Error("modelUrl is an https address, or the local:// address of a model kept in this browser.");
			const [{ object }, { withModelInUse }] = await Promise.all([localLibrary(path), import("@/lib/object/models")]);
			const stored = object as { photos: Array<{ url: string }>; modelUrl: string | null };
			await localLibrary(path, "PATCH", { name: args.name, ...(modelUrl ? withModelInUse(stored.photos, stored.modelUrl, modelUrl) : {}) });
			return { ok: true, savedTo: "this browser" };
		},
	},
	{
		name: "object_bake_blender",
		description:
			"Recenter and scale an object's 3D model (or a .glb at sourceUrl, filed on objectId or a new object called name) in Blender on the person's Hugging Face. The new model is kept in this browser.",
		inputSchema: {
			type: "object",
			properties: {
				objectId: { type: "string" },
				name: { type: "string" },
				sourceUrl: { type: "string" },
				ops: { type: "array", items: { type: "string", enum: ["recenter", "unitScale", "flipY", "decimate", "reexport"] } },
			},
		},
		run: async (args, signal) => {
			let objectId = str(args.objectId);
			if (!objectId) {
				const name = str(args.name);
				if (!name || !str(args.sourceUrl)) throw new Error("object_bake_blender needs objectId, or a name and sourceUrl.");
				objectId = ((await localLibrary("objects", "POST", { name, modelUrl: str(args.sourceUrl) })).object as { id: string }).id;
			}
			const { runObjectBakeOnHuggingFace } = await import("@/packages/actioneditor-editor/services/hf-studio-bake");
			return runObjectBakeOnHuggingFace({ mode: "bake", args: { ...args, objectId, kind: "import" }, signal });
		},
	},
	{
		name: "object_edit_mesh",
		description: "Apply named Blender ops (recenter, unitScale, flipY, decimate, reexport) to an object's 3D model, on the person's Hugging Face. The new model is kept in this browser.",
		inputSchema: {
			type: "object",
			properties: {
				objectId: { type: "string" },
				ops: { type: "array", items: { type: "string", enum: ["recenter", "unitScale", "flipY", "decimate", "reexport"] } },
			},
			required: ["objectId"],
		},
		run: async (args, signal) => {
			const { runObjectBakeOnHuggingFace } = await import("@/packages/actioneditor-editor/services/hf-studio-bake");
			return runObjectBakeOnHuggingFace({ mode: "edit", args, signal });
		},
	},
	{
		name: "object_generate_mesh",
		description:
			"Make a 3D model of a product from one photo (imageUrl: an https address, or a local:// photo of the object) with TRELLIS on the person's Hugging Face, filed on objectId or on a new object called name. Set clearGlass for clear glass or see-through packaging. About a minute of their GPU time. The model is kept in this browser.",
		inputSchema: {
			type: "object",
			properties: {
				imageUrl: { type: "string" },
				objectId: { type: "string" },
				name: { type: "string" },
				photoName: { type: "string" },
				clearGlass: { type: "boolean" },
			},
			required: ["imageUrl"],
		},
		run: async (args, signal) => {
			if (!str(args.objectId) && !str(args.name)) throw new Error("object_generate_mesh needs objectId, or a name for a new object.");
			const { runProductMeshOnHuggingFace } = await import("@/packages/actioneditor-editor/services/hf-studio-mesh");
			return { ...(await runProductMeshOnHuggingFace({ args: { ...args, keepLocal: true }, signal })) };
		},
	},
	{
		name: "pipeline_list",
		description: "Pipelines saved in this browser.",
		inputSchema: { type: "object", properties: {} },
		run: async () => {
			const { listLocalPipelines } = await import("@/packages/actioneditor-editor/services/local-pipelines");
			const { normalizeBulkGenerate } = await import("@/lib/bulk-generate/types");
			const rows = await listLocalPipelines();
			return {
				pipelines: rows.map((r) => {
					// Template groups: the videos this pipeline makes (a folder only organizes them).
					const groups = normalizeBulkGenerate((r.generation_settings as { bulkGenerate?: Parameters<typeof normalizeBulkGenerate>[0] }).bulkGenerate).groups ?? [];
					const videos = groups.filter((g) => g.kind !== "folder");
					const templates = new Set(videos.flatMap((g) => Object.values(g.templatesByRatio ?? {}).filter((id) => typeof id === "string" && id.trim())));
					return { id: r.id, name: r.name, templates: templates.size, groups: videos.length, updatedAt: new Date(r.updatedAt).toISOString() };
				}),
				note: rows.length
					? "Ask the person which pipeline a new video belongs on, then pass its id as pipelineId on editor_begin or editor_save_template."
					: "No pipelines yet. pipeline_create { name } makes one in this browser; ask the person what to call it.",
			};
		},
	},
	{
		name: "pipeline_create",
		description:
			"Make a pipeline saved in this browser: where a guest keeps the templates, sources and clip ideas for one series of videos. Ask the person for the name. Pass the id it answers as pipelineId on editor_begin or editor_save_template to put a video on it.",
		inputSchema: { type: "object", properties: { name: { type: "string", description: "What the person calls this series of videos." } }, required: ["name"] },
		run: async (args) => {
			const name = str(args.name).slice(0, 120);
			if (!name) throw new Error("pipeline_create needs a name.");
			const { createLocalPipeline } = await import("@/packages/actioneditor-editor/services/local-pipelines");
			const row = await createLocalPipeline(name);
			// The open one from now on: the Director's header and its next steps use it.
			const { writeActiveRail } = await import("@/lib/editor/active-rail");
			writeActiveRail("pipeline", "guest", row.id);
			// Again, now that it is the open one: the Director's header reads which is open.
			window.dispatchEvent(new Event(LOCAL_PIPELINES_CHANGED_EVENT));
			return { ok: true, pipelineId: row.id, name: row.name, savedTo: "this browser", note: "Pass pipelineId on editor_begin or editor_save_template to put a video on it." };
		},
	},
	{
		name: "source_add_rss_feed",
		description:
			"Add an RSS or Atom feed to a pipeline saved in this browser (pipelineId from pipeline_list). This computer reads the feed itself: a browser tab reads the feeds whose site allows it, the desktop app reads any. In a browser tab an item's media stays on the site and is played from there; the desktop app saves it into its library folder, where it is listed under This computer and can be transcribed and cut. historyLimit is how many of the newest items to keep on the first read (default 1).",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string", description: "Leave it out to use the pipeline open in this browser (or a new one when there is none). Never ask the person for an id." },
				url: { type: "string" },
				title: { type: "string" },
				cadence: { type: "string", enum: ["daily", "weekly", "biweekly", "monthly"] },
				timeSlots: { type: "array", items: { type: "string" } },
				historyLimit: { type: "number" },
				maxFeedMb: { type: "number", description: "Largest feed read, in MB (default 50; 0 = no limit)." },
			},
			required: ["url"],
		},
		run: async (args) => {
			const { createLocalFeed } = await import("@/lib/local-web-sources/core");
			const pipeline = await guestToolPipeline(args.pipelineId);
			const added = await createLocalFeed(await localWebDeps(), { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...args, pipelineId: pipeline.id });
			// Kept in Sources with its error, but a feed this computer could not read is a failed step, not a done one:
			// the reason (a site that does not let a browser read it: use the desktop app) is what the Director tells the person.
			if (added.error) throw new Error(added.error);
			return { ...added, pipeline };
		},
	},
	{
		name: "source_list_rss_feeds",
		description: "The RSS feeds on a pipeline saved in this browser, each with its items (newest first): title, link, whether it has text or a media address.",
		inputSchema: { type: "object", properties: { pipelineId: { type: "string", description: "Leave it out to use the pipeline open in this browser (or a new one when there is none). Never ask the person for an id." }, } },
		run: async (args) => {
			const { listLocalFeeds, listLocalFeedItems } = await import("@/lib/local-web-sources/core");
			const deps = await localWebDeps();
			const feeds = [];
			for (const feed of await listLocalFeeds(deps, await guestReadPipelineId(args.pipelineId))) {
				feeds.push({ ...feed, items: (await listLocalFeedItems(deps, feed.id)).filter((i) => i.status === "ingested").slice(0, 50) });
			}
			return { feeds };
		},
	},
	{
		name: "source_get_rss_item",
		description: "One RSS item's full text and media address, from a feed kept in this browser.",
		inputSchema: { type: "object", properties: { feedId: { type: "string" }, itemId: { type: "string" } }, required: ["feedId", "itemId"] },
		run: async (args) => {
			const { readLocalFeedItem } = await import("@/lib/local-web-sources/core");
			return { item: await readLocalFeedItem(await localWebDeps(), str(args.feedId), str(args.itemId)) };
		},
	},
	{
		name: "source_add_website",
		description:
			"Add a website to a pipeline saved in this browser (pipelineId from pipeline_list). mode page reads that URL only, pages reads it plus pageUrls (same site, 20 at most), discover finds the site's pages itself. This computer reads the pages: a browser tab reads the sites that allow it, the desktop app reads any. A page that needs JavaScript to show its content cannot be read here.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string", description: "Leave it out to use the pipeline open in this browser (or a new one when there is none). Never ask the person for an id." },
				url: { type: "string" },
				title: { type: "string" },
				mode: { type: "string", enum: ["page", "pages", "discover"] },
				pageUrls: { type: "array", items: { type: "string" } },
			},
			required: ["url"],
		},
		run: async (args) => {
			const { createLocalSite } = await import("@/lib/local-web-sources/core");
			const pipeline = await guestToolPipeline(args.pipelineId);
			const added = await createLocalSite(await localWebDeps(), { ...args, pipelineId: pipeline.id });
			// No page read: kept in Sources with its error, and a failed step whose reason the Director tells the person
			// (most sites do not let a browser tab read them; the desktop app reads any public page).
			if (added.error && added.result.ingested === 0 && added.result.unchanged === 0) throw new Error(added.error);
			return { ...added, pipeline };
		},
	},
	{
		name: "source_list_websites",
		description: "The websites on a pipeline saved in this browser, each with its pages: title, address, whether it has text, and its image, video and audio addresses.",
		inputSchema: { type: "object", properties: { pipelineId: { type: "string", description: "Leave it out to use the pipeline open in this browser (or a new one when there is none). Never ask the person for an id." }, } },
		run: async (args) => {
			const { listLocalSites, listLocalSitePages } = await import("@/lib/local-web-sources/core");
			const deps = await localWebDeps();
			const websites = [];
			for (const site of await listLocalSites(deps, await guestReadPipelineId(args.pipelineId))) {
				websites.push({ ...site, pages: await listLocalSitePages(deps, site.id) });
			}
			return { websites };
		},
	},
	{
		name: "source_get_website_page",
		description: "One website page's full text and media addresses, from a website kept in this browser.",
		inputSchema: { type: "object", properties: { sourceId: { type: "string" }, pageId: { type: "string" } }, required: ["sourceId", "pageId"] },
		run: async (args) => {
			const { readLocalSitePage } = await import("@/lib/local-web-sources/core");
			return { page: await readLocalSitePage(await localWebDeps(), str(args.sourceId), str(args.pageId)) };
		},
	},
	{
		name: "template_list",
		description: "Templates (projects) saved on this device, newest first.",
		inputSchema: { type: "object", properties: {} },
		run: async () => {
			const { listLocalTemplates } = await import("@/packages/actioneditor-editor/services/local-projects");
			const rows = await listLocalTemplates();
			return { templates: rows.map((r) => ({ id: r.id, name: r.name, updatedAt: new Date(r.updatedAt).toISOString() })) };
		},
	},
	{
		name: "editor_make_slideshow",
		description:
			"A designed slideshow video from notes or a topic, built with the slide designs Generate Ideas Now uses: a title slide with the hook under it, one slide per point, and a closing call to action when given. Saved on this device as a new video; open it with editor_open (templateId). Write the words yourself from the person's notes: short lines, no markdown.",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string", description: "The video's title, on the first slide." },
				hook: { type: "string", description: "One sentence under the title that makes people watch." },
				points: {
					type: "array",
					items: { type: "string" },
					minItems: 1,
					maxItems: 12,
					description: "One short line per slide, in order (a slide per point).",
				},
				cta: { type: "string", description: "The closing slide's call to action. Left out: no closing slide." },
				ratio: { type: "string", enum: ["9:16", "16:9", "1:1", "4:5"], description: "The video's shape. Default 9:16." },
			},
			required: ["title", "points"],
		},
		run: async (args) => {
			const title = str(args.title);
			const points = (strList(args.points) ?? []).slice(0, 12);
			if (!title || points.length === 0) throw new Error("A slideshow needs a title and at least one point.");
			const ratio = ["9:16", "16:9", "1:1", "4:5"].includes(str(args.ratio)) ? str(args.ratio) : "9:16";
			const { ideaTemplate } = await import("@/lib/pipeline/agent/local-idea-template");
			const { newLocalTemplateId, writeLocalTemplate } = await import("@/packages/actioneditor-editor/services/local-projects");
			const built = ideaTemplate(
				{ title, hook: str(args.hook), points, caption: "", source: "AI Director", ctaLine: str(args.cta) || undefined, from: "model" },
				ratio,
			);
			const row = await writeLocalTemplate({ id: newLocalTemplateId(), name: built.name, edit: built.edit, background: true });
			return {
				ok: true,
				templateId: row.id,
				name: built.name,
				ratio,
				slides: built.slideCount,
				durationSec: Number(built.durationSec.toFixed(1)),
				savedTo: "this device",
				nextStep: { tool: "editor_open", args: { templateId: row.id }, label: "Open the new slideshow in the editor." },
			};
		},
	},
	{
		name: "ai_create_cloned_voice",
		description:
			"Clone the person's voice in this browser from a recording on This computer (fileId from source_list_files: about 10 seconds of clear speech, one speaker), and keep the clone here. The first clone downloads the voice model (about 1.5 GB) after asking. Answers with the voiceId (clone:...) for editor_add_voiceover.",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "What to call the voice, such as the person's name." },
				fileId: { type: "string", description: "A video or audio file from source_list_files with the voice in it." },
				fileIds: { type: "array", items: { type: "string" }, description: "More than one recording of the same voice." },
			},
			required: ["name"],
		},
		run: async (args) => {
			const ids = [...new Set([str(args.fileId), ...(strList(args.fileIds) ?? [])].filter(Boolean))];
			if (!ids.length) {
				return {
					ok: false,
					askUser:
						"Which recording should I clone from? Add about 10 seconds of you speaking under Sources (a video or a sound file), or record one in Voices → New clone.",
				};
			}
			const { readLocalSource, localSourceUrl } = await localSources();
			const { mediaKindOf } = await import("@/packages/actioneditor-editor/services/local-media-names");
			const urls: string[] = [];
			for (const id of ids) {
				const row = await readLocalSource(id);
				if (!row) throw new Error("No such file on this computer.");
				const kind = mediaKindOf(row.type, row.name);
				if (kind !== "video" && kind !== "audio") throw new Error(`${row.name} has no sound to clone from.`);
				const url = await localSourceUrl(id);
				if (!url) throw new Error(`${row.name} could not be read. Ask the person to click the file in Sources, then try again.`);
				urls.push(url);
			}
			const { createLocalClonedVoice } = await import("@/lib/tts/local-clone");
			const made = await createLocalClonedVoice({ name: str(args.name), sources: urls });
			return {
				ok: true,
				...made,
				savedTo: "this browser",
				nextStep: { tool: "editor_add_voiceover", args: { voiceId: made.voiceId }, label: "Narrate with the new voice." },
			};
		},
	},
	{
		name: "ai_list_voices",
		description: "The voices that speak on this device: Kokoro voices by language, and the person's cloned voices kept in this browser (clone:...).",
		inputSchema: {
			type: "object",
			properties: { language: { type: "string", description: "Two-letter code such as en, es, ja. All when omitted." } },
		},
		run: async (args) => {
			const { KOKORO_VOICES } = await import("@/packages/actioneditor-editor/editor/inspector/tts-constants");
			const { kokoroVoiceLang } = await import("@/lib/speech/script-lang");
			const code = str(args.language).split("-")[0].toLowerCase();
			const voices = KOKORO_VOICES.filter((v) => !code || kokoroVoiceLang(v.id) === code).map((v) => ({
				id: v.id,
				name: v.name,
				gender: v.gender,
				language: v.language,
			}));
			let clones: { id: string; name: string; engine: string }[] = [];
			try {
				const { listLocalVoices } = await import("@/packages/actioneditor-editor/services/local-voices");
				const { toCloneVoiceId } = await import("@/lib/tts/cloned-voice-ids");
				clones = (await listLocalVoices()).map((v) => ({ id: toCloneVoiceId(v.uuid), name: v.name, engine: "chatterbox" }));
			} catch {
				// No clone store in this browser: Kokoro alone.
			}
			return {
				voices,
				clones,
				...(clones.length ? {} : { note: "No cloned voice yet. ai_create_cloned_voice clones one from a recording on This computer." }),
			};
		},
	},
	{
		name: "translate",
		description:
			"Put the title, texts or captions of the timeline into another language where they are (clipIds), or translate any other words (text). On the timeline a text keeps its look, captions keep their timing, and one undo takes it back; words given as text only come back translated and change nothing. In this browser (opus-mt or M2M100). Languages: en, es, fr, hi, it, ja, pt, zh.",
		inputSchema: {
			type: "object",
			properties: {
				clipIds: {
					type: "array",
					items: { type: "string" },
					description: "The words on the timeline to change: ids of text clips or captions, or these names: title, text, captions, everything.",
				},
				text: { type: "string", description: "Words that are not on the timeline." },
				target: { type: "string", description: "Two-letter code." },
				source: { type: "string", description: "Two-letter code; read off the text when omitted." },
			},
			required: ["target"],
		},
		run: async (args, signal) => {
			const { languageCode } = await import("./translate-request");
			const target = languageCode(args.target);
			const source = languageCode(args.source) || undefined;
			const text = str(args.text);
			const clips = (Array.isArray(args.clipIds) ? args.clipIds : [args.clipIds]).map(str).filter(Boolean);
			if (!target) throw new Error(`target is required: the language to translate into, as a two-letter code such as es.${str(args.target) ? ` "${str(args.target)}" is none.` : ""}`);
			if (clips.length) {
				const { timelineTranslationNote, translateOnTimeline } = await import("@/packages/actioneditor-editor/services/timeline-translate");
				const out = await translateOnTimeline({ clips, target, source, signal });
				return { ok: true, note: timelineTranslationNote(out), target, changed: out.translated.length, translated: out.translated.slice(0, 12) };
			}
			if (!text) throw new Error("Pass clipIds (words on the timeline) or text.");
			const { translateText } = await import("@/lib/translate/text");
			const out = await translateText({ text, target, source, signal });
			return { text: out.text, target, where: out.where };
		},
	},
	...GUEST_PIPELINE_TOOLS,
	...GUEST_TEMPLATE_TOOLS,
	...GUEST_REVIEW_TOOLS,
];

const LOCAL_BY_NAME = new Map(GUEST_LOCAL_TOOLS.map((t) => [t.name, t]));

export function guestLocalTool(name: string): GuestLocalTool | undefined {
	const key = name.trim();
	return artifactLeavesOut(key) ? undefined : LOCAL_BY_NAME.get(key);
}

let browserToolsPromise: Promise<DirectorToolDescriptor[]> | null = null;

/** The fields a person's own machine reads for each own-compute tool (services/mcp-editor-ops/own-machine.ts runToolOnMachine). */
const OWN_COMPUTE_FIELDS: Record<string, readonly string[]> = {
	editor_compose_image: ["prompt", "images", "backgroundImage", "width", "height", "editModel", "seed"],
	editor_animate_scene: [
		"image",
		"script",
		"voiceId",
		"motionPrompt",
		"endImage",
		"durationSec",
		"backend",
		"videoModel",
		"ratio",
		"orientation",
		"width",
		"height",
		"seed",
		"add",
		"start",
		"trackId",
	],
};

const OWN_COMPUTE_LEAD: Record<string, string> = {
	editor_compose_image:
		"Compose one still from 1 to 3 source photos plus a prompt, on compute the person connected themselves: their Hugging Face account or GPU machine (Settings → My GPU), or the desktop app's Local AI. With none connected nothing runs and the answer says what to connect. Say what each picture becomes, e.g. the person from Picture 1 holding the bottle from Picture 2; backgroundImage makes that photo the canvas. A picture is a media id of the open project or an address. The still lands in the open project's media library on this device (editor_add_media puts it on the timeline). It takes minutes and answers when done with { ok, ranOn, mediaId, url, kept }; there is no job to poll.",
	editor_animate_scene:
		"Turn a still into a short scene video, on compute the person connected themselves: their Hugging Face account or the desktop app's Local AI (a silent clip on their GPU machine too), set up under Settings → My GPU. With none connected nothing runs and the answer says what to connect. Talking: image + script (+ voiceId from ai_list_voices, spoken in this tab), and the still is moved and lip-synced in one pass. Silent: image with no script (motionPrompt says how it moves, endImage is the frame it ends on), or on Local AI backend 't2v' with a motionPrompt and no image. The clip lands in the open project's media library on this device and on the timeline (add: false leaves it off). It takes minutes and answers when done with { ok, mode, ranOn, mediaId, url, durationSec, lastFrameUrl }; there is no job to poll.",
};

/** A guest's catalog entry for an own-compute tool: where it runs first, and only the fields that path reads. */
function ownComputeDescriptor(tool: DirectorToolDescriptor): DirectorToolDescriptor {
	const keep = OWN_COMPUTE_FIELDS[tool.name];
	const lead = OWN_COMPUTE_LEAD[tool.name];
	if (!keep || !lead) return tool;
	const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
	return {
		...tool,
		description: lead,
		inputSchema: {
			...tool.inputSchema,
			properties: Object.fromEntries(keep.filter((key) => props[key] !== undefined).map((key) => [key, props[key]])),
			required: (tool.inputSchema.required ?? []).filter((key) => keep.includes(key)),
		},
	};
}

/**
 * What a guest's catalog says of a browser tool where the guest's tab runs it
 * differently: editor_add_media also takes a file on This computer by its id,
 * which lib/ai-director/run-mcp-tool.ts puts on the timeline here
 * (services/local-source-timeline.ts); Generate renders in this tab and keeps
 * its videos here (guest-review-tools.ts); an own-compute tool runs where the
 * person connected. The first sentence and the fields are what the model reads
 * (catalog-format.ts schemaTextFor).
 */
export function guestToolForCatalog(tool: DirectorToolDescriptor): DirectorToolDescriptor {
	if (GUEST_OWN_COMPUTE_TOOLS.has(tool.name)) return ownComputeDescriptor(tool);
	const generate = guestGenerateDescriptor(tool);
	if (generate !== tool) return generate;
	if (tool.name !== "editor_add_media") return tool;
	const props = (tool.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
	const field = (key: string, description: string) =>
		props[key] ? { [key]: { ...props[key], description } } : { [key]: { type: "string", description } };
	return {
		...tool,
		description: `Add an image, video or audio file to the open project: a file on This computer by provider "Local" and its fileId from source_list_files as sourceFileId (no src; the whole file at the playhead, or trimStart and duration for a part), or another file by its URL in src. ${tool.description}`,
		inputSchema: {
			...tool.inputSchema,
			properties: {
				...props,
				...field(
					"provider",
					'"Local" for a file on This computer, with its sourceFileId and no src. Else the provider of a source uploaded in parts.',
				),
				...field(
					"sourceFileId",
					'The fileId source_list_files gives for a file on This computer (provider "Local"). Else a provider file id for a parts manifest.',
				),
			},
		},
	};
}

/** The browser-runtime tools a guest may call, from the static file. Empty when it is missing. */
export function loadGuestBrowserTools(): Promise<DirectorToolDescriptor[]> {
	if (typeof window === "undefined") return Promise.resolve([]);
	if (!browserToolsPromise) {
		browserToolsPromise = fetch(BROWSER_TOOLS_URL, { credentials: "omit" })
			.then(async (res) => {
				if (!res.ok) return [];
				const data = (await res.json()) as { tools?: DirectorToolDescriptor[] };
				return (data.tools ?? []).filter((t) => !leftOut(t.name)).map(guestToolForCatalog);
			})
			.catch(() => []);
	}
	return browserToolsPromise;
}

/**
 * Every tool a guest's Director may call, local ones first. Last come the
 * tools that plugins in the desktop app registered and the person has
 * switched on (lib/desktop/plugin-tools.ts): read now, at each call, since
 * they come and go with their plugins. They are in this list and nowhere
 * else: never in the server's registry.
 */
export async function guestToolDescriptors(): Promise<DirectorToolDescriptor[]> {
	const browser = await loadGuestBrowserTools();
	const localNames = new Set(GUEST_LOCAL_TOOLS.map((t) => t.name));
	const own: DirectorToolDescriptor[] = [
		...GUEST_LOCAL_TOOLS.filter((t) => !artifactLeavesOut(t.name)),
		...browser.filter((t) => !localNames.has(t.name)),
	];
	return mergePluginTools(own, activePluginTools());
}

export async function guestToolCatalogText(): Promise<string> {
	const tools = await guestToolDescriptors();
	const names = catalogTextFor(tools.map((t) => t.name));
	// A plugin's tool is new to the model: its name alone says too little.
	const plugins = activePluginToolDescriptors();
	return plugins.length ? `${names}\n\n${PLUGIN_TOOLS_HEADING}\n${pluginToolLines(plugins)}` : names;
}

export async function guestToolSchemaText(name: string): Promise<string | null> {
	const tools = await guestToolDescriptors();
	const tool = tools.find((t) => t.name === name.trim());
	return tool ? schemaTextFor(tool, false) : null;
}

export async function guestToolInputSchema(name: string): Promise<Record<string, unknown> | null> {
	const tools = await guestToolDescriptors();
	return (tools.find((t) => t.name === name.trim())?.inputSchema as Record<string, unknown> | undefined) ?? null;
}

/** Whether a guest's tab can run the tool: a local tool, or a browser tool that needs no account. */
export async function guestCanRunTool(name: string): Promise<boolean> {
	// A desktop plugin's tool, registered and switched on: it runs in this page, through its plugin.
	if (isPluginToolActive(name)) return true;
	if (artifactLeavesOut(name)) return false;
	if (LOCAL_BY_NAME.has(name)) return true;
	if (GUEST_UNAVAILABLE_TOOLS.has(name)) return false;
	const browser = await loadGuestBrowserTools();
	return browser.some((t) => t.name === name);
}

/** A saved-template render a guest cannot run, and the tool that renders the open project in this browser. */
const GUEST_RENDER_HERE: Record<string, string> = {
	template_render_video: "editor_export_video",
	template_render_gif: "editor_render_gif",
	template_render_audio: "editor_export_audio",
	template_render_image: "editor_render_preview",
};

/** A tool kept from guests for a reason other than running on our servers. */
const GUEST_NOT_OPEN_YET: Record<string, string> = {
	// The portrait is made in this browser (WebGPU); it is held back for now.
	editor_generate_portrait: "it is not open to guests yet, although it runs in this browser",
};

/**
 * What the model reads when an own-compute tool has nowhere of the person's to
 * run. It names what to connect and asks for no account: an account is not
 * what is missing (so the sign-up prompt, lib/mcp/account-asks.ts SIGNUP_TEXT,
 * does not open on it).
 */
export function guestOwnComputeNeeded(tool: string): string {
	const scene =
		tool === "editor_animate_scene"
			? " A talking scene takes one start still (image), a script and a voice; a silent clip takes a still and no script. A scene with a cast, or one that continues another clip, is not run for a guest."
			: "";
	return `${tool} did not run: for a guest it runs only on compute the person connected themselves, and none that takes this call is connected in this browser. The person connects their own Hugging Face account or GPU machine under Settings → My GPU (the desktop app's Local AI works too), and the same call then runs there.${scene} Nothing was sent anywhere, and everything else on this device still works.`;
}

/** The line the model reads when a guest asks for something an account does. */
export function guestToolUnavailable(tool: string): string {
	if (isClaudeArtifact()) {
		const site = PROJECT_HOME_HOST.replace(/^www\./, "");
		return `${tool} is not available in this Claude artifact: it needs the internet or an account, which the artifact cannot reach. Everything on this device still works (editing every kind of track, captions, voices, exports, the person's own files). For this, the person can use ${site} or the desktop app.`;
	}
	if (GUEST_OWN_COMPUTE_TOOLS.has(tool)) return guestOwnComputeNeeded(tool);
	const here = GUEST_RENDER_HERE[tool];
	const why = GUEST_NOT_OPEN_YET[tool] ?? "it runs on our servers";
	return `${tool} needs a free account: ${why}.${
		here ? ` ${here} renders the open project in this browser instead, with no account.` : ""
	} Everything on this device still works; the person can sign up from the account button.`;
}
