/**
 * Generate and the review list for a guest.
 *
 * Generate (generate_run and its two siblings) is the editor's own Generate
 * All: the pipeline's Generate tab renders each Merge Data row in this browser
 * and, for a guest, keeps each MP4 here as a post in the pipeline's To review
 * list (packages/actioneditor-editor/services/guest-generate.ts, local-posts.ts).
 * A tool call needs that tab mounted on the right pipeline and in step with
 * what the pipeline tools wrote, which `runGuestGenerate` sees to before it
 * hands the call to the tab's handler.
 *
 * The review tools (queue_list, queue_get_social_meta, queue_set_social_meta,
 * queue_reject, queue_delete) read and change those posts. An account's review
 * queue goes on to an approval, a schedule and posting on our servers; a video
 * kept here has no such steps (the person downloads the MP4, or signs up and
 * sends it to their account), so queue_approve and the scheduling tools stay
 * with an account.
 *
 * Browser-safe; nothing here talks to a server.
 */

import { footageGapWarning } from "@/lib/render/gate";
import type { LocalPost } from "@/packages/actioneditor-editor/services/local-posts";
import type { DirectorToolDescriptor } from "./catalog-format";
import { guestPipelineRow } from "./guest-pipeline-tools";
import type { GuestLocalTool, GuestToolProgress } from "./guest-tool-types";

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

/** The Generate tools a guest's tab runs through its own Generate tab. */
export const GUEST_GENERATE_TOOLS: ReadonlySet<string> = new Set(["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"]);

/** How long the editor is given to list a pipeline made a moment ago and open its Generate tab. */
const OPEN_TAB_TRIES_MS = 4_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What comes after a run, for videos kept in this browser: every tool named is one this browser runs. */
function nextAfterGenerate(pipelineId: string): Record<string, unknown> {
	return {
		workflow: "template-publish",
		step: 5,
		label: "Read the new videos in this pipeline's To review list on this device",
		tool: "queue_list",
		args: { pipelineId },
		remaining:
			"queue_set_social_meta changes a video's title, description or hashtags. The person plays and downloads each MP4 in Publish → To review; having them posted needs an account.",
	};
}

/**
 * generate_run, generate_videos_from_clips or generate_videos_from_csv for a
 * guest: open the pipeline's Generate tab, bring its copy of the settings in
 * step with the stored row, run the tab's own handler, and answer with where
 * the videos are and what a guest can do with them next.
 */
export async function runGuestGenerate(
	tool: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	onProgress?: GuestToolProgress,
	/** How long to keep asking the editor to open the pipeline (a test passes less). */
	openTriesMs: number = OPEN_TAB_TRIES_MS,
): Promise<Record<string, unknown>> {
	if (tool === "generate_videos_from_csv") {
		if (str(args.fileUrl)) {
			throw new Error(
				"generate_videos_from_csv takes the rows as text in csv for a pipeline kept in this browser; fileUrl is not read here. Read the table yourself and pass it as csv, or the person imports the file in the pipeline's Generate tab. Nothing was rendered.",
			);
		}
		if (!str(args.csv)) throw new Error("generate_videos_from_csv needs the rows as text in csv (header row first). Nothing was rendered.");
	}
	const row = await guestPipelineRow(tool, args.pipelineId);
	const relay = await import("@/packages/actioneditor-editor/services/mcp-relay-client");
	// The editor lists a pipeline a tool made a moment ago only once its rail has read the store again.
	const started = Date.now();
	let opened = await relay.openPipelineGenerateTab(row.id);
	while (!opened && Date.now() - started < openTriesMs && !signal?.aborted) {
		await sleep(250);
		opened = await relay.openPipelineGenerateTab(row.id);
	}
	if (signal?.aborted) throw new Error(`${tool} was stopped before it started.`);
	if (!opened) {
		throw new Error(
			`${tool} renders in the editor's Generate tab, and the editor could not open the pipeline "${row.name}" there (on a phone, or with the pipeline panel hidden, it cannot be opened for you). Ask the person to open the pipeline in the editor (Pipelines, then "${row.name}"), then call ${tool} again. Nothing was rendered.`,
		);
	}
	// The person sees the run where it reports. The editor asks for the tab as it
	// opens the pipeline, which a drawer not yet on that pipeline does not hear.
	try {
		window.dispatchEvent(new CustomEvent("mcp-open-generate-tab", { detail: { pipelineId: row.id } }));
	} catch {
		/* no page to show it in */
	}
	// The drawer saves what it holds, then reads the stored row: the run uses what the pipeline tools wrote.
	const drawer = await import("@/packages/actioneditor-editor/services/local-pipeline-drawer-sync");
	await drawer.beforeLocalPipelineWrite(row.id);
	await drawer.afterLocalPipelineWrite(row.id);
	const handler = relay.getMcpRelayHandler(tool);
	if (!handler) {
		throw new Error(`${tool}: the Generate tab of "${row.name}" did not open in the editor. Ask the person to open the pipeline's Generate tab, then call it again. Nothing was rendered.`);
	}
	const sent: Record<string, unknown> = { ...args, pipelineId: row.id };
	for (const key of GENERATE_LEFT_OUT[tool] ?? []) delete sent[key];
	const ran = await handler(sent, onProgress ?? (() => {}), signal);
	const result: Record<string, unknown> = ran && typeof ran === "object" && !Array.isArray(ran) ? { ...(ran as Record<string, unknown>) } : { result: ran };
	// The tab's handler points an account at QC and scheduling on our servers; a guest's videos stay here.
	delete result.nextStep;
	// Each video rendered from a copy of its template, which the run removed
	// again (services/guest-generate.ts dropRenderedInstance). Name the template
	// its group holds: the one that is still on this device.
	if (Array.isArray(result.videos) && result.videos.length > 0) {
		const { listLocalPosts } = await postStore();
		const posts = new Map((await listLocalPosts(row.id)).map((post) => [post.id, post] as const));
		result.videos = result.videos.map((video: unknown) => {
			if (!video || typeof video !== "object") return video;
			const named = { ...(video as Record<string, unknown>) };
			const post = typeof named.queueItemId === "string" ? posts.get(named.queueItemId) : undefined;
			if (post?.templateId) named.templateId = post.templateId;
			else delete named.templateId;
			return named;
		});
	}
	const count = Array.isArray(result.videos) ? result.videos.length : 0;
	return {
		...result,
		pipelineId: row.id,
		keptIn: "this device",
		note:
			count > 0
				? `${count} video${count === 1 ? "" : "s"} rendered in this browser and kept in the To review list of "${row.name}" on this device (each videos[].queueItemId is its id there). Nothing was uploaded.`
				: "No video was rendered. errors[] says why for each row; the Generate tab shows the same.",
		...(count > 0 ? { nextStep: nextAfterGenerate(row.id) } : {}),
	};
}

/** How every guest Generate tool ends: when it answers, and with what. */
const GENERATE_ANSWER =
	"pipelineId defaults to the pipeline open in the editor. It renders while this tab stays open and answers when the run is done, with { ok, count, videos: [{ title, queueItemId, templateId, ratioId, durationSec, width, height, videoUrl }], errors, nextStep }; there is no job to poll. A run goes to its end once started (only closing the tab ends it sooner), so with many rows render one first (mode 'one'). A videoUrl is an address inside this tab: other editor tools here can read it, nothing outside can.";

const GENERATE_DESCRIPTION: Record<string, string> = {
	generate_run: `Render the Merge Data rows of a pipeline kept in this browser, in this browser tab: each video is kept on this device in the pipeline's To review list (queue_list), and nothing is uploaded. It renders the selected group (or groupId / groupIds / slots; a folder id renders the videos under it). mode all unless the person named one row ('one' + fromRow) or a range ('range', fromRow..toRow, 1-based). Each row makes one video per template the group assigns (rows × ratios). A blank cell keeps the template's own text, ignored rows are skipped, and a template with no merge fields makes one video per size. It fails if a video group has no template: pipeline_set_generate_section or pipeline_set_template_group assigns one. importIds renders past imports for this run only. ${GENERATE_ANSWER}`,
	generate_videos_from_clips: `Render a pipeline's liked clip ideas through its Merge Data table, in this browser tab: each video is kept on this device in the pipeline's To review list (queue_list), and nothing is uploaded. Each liked clip renders against every row (one blank row = one video per clip) at every size the group assigns; the clip fills the bound media field (usually CLIP_SRC) whose cell holds no address. The group needs its templatesByRatio first (pipeline_set_generate_section). Captions come from the template. clipIds picks some of the liked clips. ${GENERATE_ANSWER}`,
	generate_videos_from_csv: `Add CSV text as a new merge import on a video group of a pipeline kept in this browser (earlier imports stay, unchecked), select only it, and render it in this browser tab: each video is kept on this device in the pipeline's To review list (queue_list), and nothing is uploaded. Pass the rows as text in csv, header row first. Columns match the template's bound {{KEY}} fields by name, case- and space-insensitive; each row renders once per assigned ratio. fromRow / toRow render part of it. ${GENERATE_ANSWER}`,
};

/**
 * Arguments a guest's Generate tool does not take. idempotencyKey names a
 * server job to find again, and a guest's run has none. fileUrl (with fileName
 * and sheet) would have this browser read an address the caller names; a
 * guest's rows come as csv text, and the person imports a spreadsheet file in
 * the Generate tab themselves.
 */
const GENERATE_LEFT_OUT: Record<string, readonly string[]> = {
	generate_run: ["idempotencyKey"],
	generate_videos_from_clips: ["idempotencyKey"],
	generate_videos_from_csv: ["idempotencyKey", "fileUrl", "fileName", "sheet"],
};

/** What a guest's catalog says of a Generate tool: where it renders and where the videos go, with the fields a guest's run reads. */
export function guestGenerateDescriptor(tool: DirectorToolDescriptor): DirectorToolDescriptor {
	const description = GENERATE_DESCRIPTION[tool.name];
	if (!description) return tool;
	const left = new Set(GENERATE_LEFT_OUT[tool.name] ?? []);
	const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
	return {
		...tool,
		description,
		inputSchema: {
			...tool.inputSchema,
			properties: Object.fromEntries(Object.entries(props).filter(([key]) => !left.has(key))),
			// The pipeline open in the editor is the default, as for every guest pipeline tool.
			required: (tool.inputSchema.required ?? []).filter((key) => key !== "pipelineId" && !left.has(key)),
		},
	};
}

// ─── The To review list on this device ──────────────────────────────────────

async function postStore() {
	return import("@/packages/actioneditor-editor/services/local-posts");
}

/** The account queue's word for a post still to be looked at. */
function statusWord(status: LocalPost["status"]): string {
	return status === "review" ? "reviewing" : status;
}

function postSummary(post: LocalPost, fileName: string): Record<string, unknown> {
	return {
		id: post.id,
		pipelineId: post.pipelineId,
		status: statusWord(post.status),
		title: post.title,
		description: post.description,
		hashtags: post.hashtags ?? [],
		...(post.ratioId ? { ratioId: post.ratioId } : {}),
		...(post.durationSec ? { durationSec: post.durationSec } : {}),
		...(post.width && post.height ? { width: post.width, height: post.height } : {}),
		...(post.groupId ? { groupId: post.groupId } : {}),
		...(post.templateId ? { templateId: post.templateId } : {}),
		fileName,
		hasVideo: Boolean(post.video || post.videoUrl),
		...(post.videoUrl ? { videoUrl: post.videoUrl } : {}),
		...(post.footageGaps?.length ? { footageWarning: footageGapWarning(post.footageGaps) } : {}),
		...(post.sentToQueueId ? { sentToAccountQueueItemId: post.sentToQueueId } : {}),
		createdAt: new Date(post.createdAt).toISOString(),
	};
}

/** One post by its id, from any pipeline on this device. */
async function postById(tool: string, id: unknown): Promise<LocalPost> {
	const asked = str(id);
	if (!asked) throw new Error(`${tool} needs the video's id (queue_list gives it).`);
	const { listLocalPosts } = await postStore();
	const post = (await listLocalPosts("*")).find((p) => p.id === asked);
	if (!post) throw new Error(`No video "${asked}" is in a To review list on this device. queue_list names the ones that are.`);
	return post;
}

const POST_ID = { type: "string", description: "The video's id from queue_list (also videos[].queueItemId from a generate tool)." } as const;

export const GUEST_REVIEW_TOOLS: GuestLocalTool[] = [
	{
		name: "queue_list",
		description:
			"List the videos in the To review list on this device: what Generate rendered in this browser, newest first, each with its title, description and hashtags. Filter by pipelineId. Nothing here is posted for the person: they play and download each MP4 in Publish → To review, or sign up and send it to their account.",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string", description: "From pipeline_list. Default: every pipeline on this device." },
				status: { type: "string", description: "Optional. reviewing (the default state), approved or rejected; comma-separated allowed." },
				limit: { type: "number", description: "How many to return. Default 50, at most 200." },
			},
		},
		run: async (args) => {
			const asked = str(args.pipelineId);
			const pipelineId = asked ? (await guestPipelineRow("queue_list", asked)).id : "*";
			const wanted = new Set(
				str(args.status)
					.split(",")
					.map((s) => s.trim().toLowerCase())
					.filter(Boolean)
					.map((s) => (s === "review" ? "reviewing" : s)),
			);
			const limit = Math.max(1, Math.min(200, Math.round(typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 50)));
			const { listLocalPosts, postFileName } = await postStore();
			const all = (await listLocalPosts(pipelineId)).filter((p) => wanted.size === 0 || wanted.has(statusWord(p.status)));
			const items = all.slice(0, limit).map((p) => postSummary(p, postFileName(p)));
			return {
				items,
				total: all.length,
				returned: items.length,
				keptIn: "this device",
				note:
					all.length > 0
						? "queue_set_social_meta changes a video's title, description or hashtags; queue_delete removes one. The person plays and downloads each MP4 in the pipeline's Publish → To review."
						: "No videos here yet. generate_run renders a pipeline's Merge Data rows in this browser and puts each video in this list.",
			};
		},
	},
	{
		name: "queue_get_social_meta",
		description: "Read the title, description and hashtags kept with one video in the To review list on this device.",
		inputSchema: { type: "object", properties: { id: POST_ID }, required: ["id"] },
		run: async (args) => {
			const post = await postById("queue_get_social_meta", args.id);
			return {
				id: post.id,
				pipelineId: post.pipelineId,
				status: statusWord(post.status),
				title: post.title,
				description: post.description,
				hashtags: post.hashtags ?? [],
				note: "A video kept in this browser has one text for every platform. queue_set_social_meta changes it.",
			};
		},
	},
	{
		name: "queue_set_social_meta",
		description:
			"Set the title, description and hashtags of one video in the To review list on this device (exact text, no AI): write the copy yourself from what the video says. Only the fields you pass change. A video kept in this browser has one text for every platform, so platform is not needed.",
		inputSchema: {
			type: "object",
			properties: {
				id: POST_ID,
				title: { type: "string" },
				description: { type: "string", description: "The caption." },
				tags: { type: "array", items: { type: "string" }, description: "Hashtags, with or without the # prefix. The full list: it replaces the ones kept." },
				platform: { type: "string", description: "Accepted and not used: there is one text for every platform here." },
			},
			required: ["id"],
		},
		run: async (args) => {
			const post = await postById("queue_set_social_meta", args.id);
			const patch: { title?: string; description?: string; hashtags?: string[] } = {};
			if (typeof args.title === "string") patch.title = args.title.trim();
			if (typeof args.description === "string") patch.description = args.description.trim();
			if (Array.isArray(args.tags)) {
				// Kept with the # the To review list shows, each once.
				const byKey = new Map<string, string>();
				for (const raw of args.tags) {
					const word = str(raw).replace(/\s+/g, "").replace(/^#+/, "");
					if (word && !byKey.has(word.toLowerCase())) byKey.set(word.toLowerCase(), `#${word}`);
				}
				patch.hashtags = [...byKey.values()];
			}
			if (Object.keys(patch).length === 0) throw new Error("queue_set_social_meta needs title, description or tags.");
			const { updateLocalPost } = await postStore();
			const saved = await updateLocalPost(post.id, patch);
			if (!saved) throw new Error(`The video "${post.id}" could not be changed: it is no longer on this device.`);
			const left = ["accountId", "call_to_action", "clear"].filter((key) => args[key] !== undefined);
			return {
				ok: true,
				id: saved.id,
				title: saved.title,
				description: saved.description,
				hashtags: saved.hashtags ?? [],
				...(left.length > 0
					? { notUsed: left, note: `${left.join(", ")} belong${left.length === 1 ? "s" : ""} to an account's review queue. A video kept in this browser has a title, a description and hashtags.` }
					: {}),
			};
		},
	},
	{
		name: "queue_reject",
		description:
			"Remove one video from the To review list on this device, as the list's own delete button does. Permanent: its MP4 is deleted from this device, so ask the person first.",
		inputSchema: { type: "object", properties: { id: POST_ID }, required: ["id"] },
		run: async (args) => {
			const post = await postById("queue_reject", args.id);
			const { deleteLocalPost } = await postStore();
			await deleteLocalPost(post.id);
			return { ok: true, id: post.id, title: post.title, deleted: true };
		},
	},
	{
		name: "queue_delete",
		description:
			"Delete one video from the To review list on this device, whatever its state. Permanent: its MP4 is deleted from this device, so ask the person first.",
		inputSchema: { type: "object", properties: { id: POST_ID }, required: ["id"] },
		run: async (args) => {
			const post = await postById("queue_delete", args.id);
			const { deleteLocalPost } = await postStore();
			await deleteLocalPost(post.id);
			return { ok: true, id: post.id, title: post.title, deleted: true };
		},
	},
];
