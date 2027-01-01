/**
 * Rendering the current frame and saving the template.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import { visibleEditorOpen } from "@/lib/mcp/visible-editor";
import {
	saveProjectAsTemplate,
	waitForEditorReady,
} from "@/lib/editor/automation";
import { getEditorHost } from "@/packages/editor-host";
import { editorOnScreen } from "../../editor/host-open-template";
import {
	heldTemplateVersion,
	noteHeldSessionTemplate,
	noteSessionMatchesTemplate,
} from "../editor-session-realm";
import { TemplateChangedError } from "@/lib/template/version";
import { num, str } from "../mcp-arg-coercion";
import {
	maybePrepare,
	resolveSizeArgs,
	resolveTimeArg,
} from "../mcp-export-ops";
import {
	type MediaEditorContext,
	type ProjectStore,
	type Report,
	countClipsOnTracksOfType,
	getStore,
	markMcpOwnsStore,
	noop,
	releaseMcpStore,
} from "./shared";
import { rememberDestinationPipeline } from "./lifecycle";

// ── preview render + save ─────────────────────────────────────────────────────

type StoreProject = ReturnType<ProjectStore["getState"]>["project"];

/**
 * Mean-luma threshold below which a sampled frame counts as black. Same value
 * as the video-side guard in lib/bulk-generate/reframe-clip.ts.
 */
const BLACK_FRAME_LUMA = 12;

/**
 * Mean luma of a rendered still, or `null` when this environment cannot sample
 * it. Null means "unknown" and must never be treated as black — a check
 * limitation reporting a false failure is precisely the regression the video
 * black-guard had to be walked back from on headless Salad.
 */
async function meanLumaOfImageBlob(blob: Blob): Promise<number | null> {
	if (
		typeof createImageBitmap !== "function" ||
		typeof OffscreenCanvas === "undefined"
	) {
		return null;
	}
	let bitmap: ImageBitmap | null = null;
	try {
		bitmap = await createImageBitmap(blob);
		const canvas = new OffscreenCanvas(64, 64);
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		if (!ctx) return null;
		ctx.fillStyle = "#000";
		ctx.fillRect(0, 0, 64, 64);
		ctx.drawImage(bitmap, 0, 0, 64, 64);
		const { data } = ctx.getImageData(0, 0, 64, 64);
		let sum = 0;
		for (let i = 0; i < data.length; i += 4) {
			// Rec. 601 luma
			sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
		}
		return sum / (data.length / 4);
	} catch {
		return null;
	} finally {
		bitmap?.close();
	}
}

/**
 * Count media clips that should be painting at `time` and whose bytes are
 * actually present. A black frame is only suspicious when something was
 * supposed to be visible — a genuinely empty timeline renders black correctly.
 */
function renderableMediaClipsAt(project: StoreProject, time: number): number {
	let n = 0;
	for (const track of project.timeline.tracks) {
		if (track.type !== "video" && track.type !== "image") continue;
		if (track.hidden) continue;
		for (const clip of track.clips ?? []) {
			if (time < clip.startTime) continue;
			if (time >= clip.startTime + clip.duration) continue;
			const media = project.mediaLibrary.items.find(
				(i) => i.id === clip.mediaId,
			);
			if (media?.blob) n++;
		}
	}
	return n;
}

export async function renderCurrentProjectFrame(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<{
	imageUrl: string;
	time: number;
	width: number;
	height: number;
	format: string;
	captionsHidden: boolean;
	preparedSources?: number;
}> {
	// The engine must be up before the project is read: the previous version
	// rendered whatever a half-initialized store held, which is how previews
	// came back at DEFAULT_PROJECT_SETTINGS instead of the real canvas size.
	await waitForEditorReady();
	const store = await getStore();
	// Hold the store so the editor host cannot loadProject a differently-shaped
	// template out from under the render.
	markMcpOwnsStore();

	const time = await resolveTimeArg(args);
	const format = (
		["jpg", "png", "webp"].includes(str(args.format)) ? str(args.format) : "jpg"
	) as "jpg" | "png" | "webp";
	const hideCaptions = args.hideCaptions === true;
	// `quality` is overloaded on purpose and unambiguously: a STRING is the size
	// ladder the dialog shows ("1080p"), a NUMBER is the JPEG/WebP quality slider
	// (was hardcoded at 90, so an agent could not ask for a crisper QC still).
	const imageQuality = Math.min(
		100,
		Math.max(1, Math.round(num(args.quality, 90))),
	);

	// Unconditional, and it throws when video/audio bytes are missing. The old
	// conditional fetch skipped items that had no originalUrl yet, so
	// VideoEngine.renderFrame hit `if (!mediaItem?.blob) continue` and returned
	// the black-cleared canvas as a success.
	const { hydrateProjectMediaBlobs } = await import(
		"@/lib/media/hydrate-project-blobs"
	);
	await hydrateProjectMediaBlobs({
		requireVideoBlobs: true,
		onProgress: (message) =>
			report({ phase: "loading", message, progress: 30 }),
	});

	const baseProject = store.getState().project;

	// Stills round to the nearest integer, not an even number: nothing here goes
	// through a video encoder, so a 1001-wide PNG is a legitimate answer.
	const { width, height } = resolveSizeArgs(args, baseProject, false);

	// Opt-in only. A QC still at export size is the one case worth a GPU round
	// trip; defaulting it on would make "show me the frame" start a multi-minute
	// Real-ESRGAN run nobody asked for.
	let preparedSources = 0;
	if (args.prepareSources === true) {
		const prepared = await maybePrepare(
			args,
			context,
			baseProject,
			width,
			height,
			(p) =>
				report({ phase: p.phase, message: p.message, progress: p.progress }),
		);
		preparedSources = prepared.prepared;
	}

	// Re-read: prepare re-points clips at the upscaled children, so rendering
	// `baseProject` would composite the soft originals it just replaced.
	const project = preparedSources > 0 ? store.getState().project : baseProject;

	const renderProject = hideCaptions
		? {
				...project,
				timeline: {
					...project.timeline,
					subtitles: [],
					tracks: project.timeline.tracks.map((t) =>
						t.type === "captions" ? { ...t, hidden: true } : t,
					),
				},
			}
		: project;

	const expectedMediaClips = renderableMediaClipsAt(renderProject, time);
	const hasVideoClips = countClipsOnTracksOfType(store, "video") > 0;

	// A hidden editor session mounts no preview, and the preview was the only
	// thing that fetched font stylesheets: every still it rendered drew its
	// text in the fallback face. Fonts are loaded and waited for first; one
	// that will not load is named in the result, not a reason to fail.
	const { ensureLiveProjectFonts } = await import("@/lib/fonts/render-fonts");
	const { fontsMissingWarning } = await import("@/lib/fonts/web-fonts");
	const fontsMissing = await ensureLiveProjectFonts(renderProject);

	const { getExportEngine, getVideoEngine } = await import("@actioneditor/core");
	const engine = getExportEngine();
	await engine.initialize();

	/**
	 * A still pulled out of a video needs a settled decoder. WebCodecs frame
	 * reuse is what produces a black first frame here, so drop the element
	 * cache and take the CPU path, matching the decode hardening in
	 * lib/bulk-generate/reframe-clip.ts.
	 */
	const renderOnce = async (mode: "auto" | "cpu") => {
		if (hasVideoClips) {
			try {
				getVideoEngine().clearVideoElementCache();
			} catch {}
		}
		engine.setRenderMode(mode);
		return engine.exportFrame(renderProject, time, {
			format,
			quality: imageQuality,
			width,
			height,
		});
	};

	let blob: Blob;
	try {
		report({
			phase: "rendering",
			message: `Rendering frame at ${time.toFixed(2)}s…`,
			progress: 60,
		});
		const firstMode: "auto" | "cpu" = hasVideoClips ? "cpu" : "auto";
		let result = await renderOnce(firstMode);
		if (!result.success || !result.blob) {
			throw new Error(result.error?.message || "Frame render failed");
		}

		if (expectedMediaClips > 0) {
			const luma = await meanLumaOfImageBlob(result.blob);
			if (luma !== null && luma < BLACK_FRAME_LUMA) {
				report({
					phase: "rendering",
					message: "Frame came back black — retrying on the CPU decode path…",
					progress: 70,
				});
				result = await renderOnce("cpu");
				if (!result.success || !result.blob) {
					throw new Error(
						result.error?.message || "Frame render failed on retry",
					);
				}
				const retryLuma = await meanLumaOfImageBlob(result.blob);
				if (retryLuma !== null && retryLuma < BLACK_FRAME_LUMA) {
					throw new Error(
						`Rendered frame is black at ${time.toFixed(2)}s even though ${expectedMediaClips} media clip(s) with loaded footage cover that time. ` +
							"This is a decode failure, not an empty timeline — refusing to upload a black plate. Check that the source media decodes in this browser.",
					);
				}
			}
		}
		blob = result.blob;
	} finally {
		// The export engine is a singleton; leaving it pinned to CPU would slow
		// every later export in this tab.
		engine.setRenderMode("auto");
	}

	let imageUrl: string;
	if (!getEditorHost().storage.account) {
		// A guest has no account to upload to: the still stays in this page.
		imageUrl = URL.createObjectURL(blob);
	} else {
		report({ phase: "uploading", message: "Uploading image…", progress: 85 });
		const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
		const mime = format === "jpg" ? "image/jpeg" : `image/${format}`;
		imageUrl = await uploadMediaBlob({
			blob,
			filename: `editor-preview-${Math.round(time * 1000)}ms.${format}`,
			contentType: mime,
			templateId: "editor-preview",
			context,
		});
	}
	report({ phase: "done", message: "Image ready", progress: 100 });
	return {
		imageUrl,
		time,
		width,
		height,
		format,
		captionsHidden: hideCaptions,
		...(preparedSources > 0 ? { preparedSources } : {}),
		...(fontsMissing.length > 0
			? { fontsMissing, fontsWarning: fontsMissingWarning(fontsMissing) }
			: {}),
	};
}

export async function editorSaveTemplate(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	/** keepSelection: a save nobody asked for joins its pipeline without becoming what a generate renders. */
	own: { keepSelection?: boolean } = {},
): Promise<{
	ok: true;
	templateId: string;
	name: string;
	/** "created" made a new template row; "overwrote" saved onto an existing one. */
	saved: "created" | "overwrote";
	pipelineId?: string;
	nextStep: unknown;
}> {
	// A guest's project is saved on this device and nowhere else.
	if (!getEditorHost().storage.account) {
		const { guestSaveDeps, saveGuestTemplate } = await import("../guest-local-template");
		const out = await saveGuestTemplate(args, await guestSaveDeps(context));
		noteSessionMatchesTemplate();
		releaseMcpStore();
		// A guest's pipelines are kept in this browser (services/local-pipelines.ts),
		// and a saved template joins one as an account's does: the pipeline named,
		// else the one open in the editor. Nothing here asks a server.
		const { attachGuestTemplateToPipeline } = await import("../guest-local-template");
		return { ...out, ...(await attachGuestTemplateToPipeline(out, args, await rememberDestinationPipeline(args))) };
	}
	const { isRowPreviewActive } = await import(
		"@/packages/actioneditor-editor/editor/generate/row-preview"
	);
	const { getOpenTemplateLineage, isOpenTemplateFork } = await import(
		"@/packages/actioneditor-editor/editor/open-template-lineage"
	);
	// Without a templateId the project goes back onto the template it was opened
	// from or first saved to (lib/template/sync.ts resolveMcpSaveTarget). Every
	// such save used to make a new row, and a new group on the pipeline.
	const onScreen = editorOnScreen();
	/** A merge data row's own copy. The editor stays on the template it was made from. */
	const rowFork = args.asRowFork === true;
	const {
		mcpTemplateChangedMessage,
		resolveMcpSaveTarget,
		syncedTemplate,
		versionIfOnlyRowFieldsChanged,
	} = await import("@/lib/template/sync");
	const { boundTemplateFor } = await import("../project-template-binding");
	const target = resolveMcpSaveTarget({
		explicitId: str(args.templateId),
		asNew: args.asNew === true,
		boundTemplateId: boundTemplateFor(
			(await getStore()).getState().project.id,
		),
	});
	const overwriteId = target.templateId;
	const open = getOpenTemplateLineage();
	if (
		isRowPreviewActive() &&
		!isOpenTemplateFork() &&
		args.asRowFork !== true
	) {
		throw new Error(
			"A Merge Data row is previewed on the pipeline template. Call pipeline_fork_row and save onto that fork — do not overwrite the master.",
		);
	}
	const store = await getStore();
	const explicitName = str(args.name).trim();
	const projectName = store.getState().project.name.trim();
	const placeholderName =
		!projectName ||
		projectName === "Untitled" ||
		projectName === "Untitled Template";
	const name =
		explicitName || (placeholderName ? "" : projectName) || "Untitled Template";
	let saveId = overwriteId;
	if (
		args.asRowFork === true &&
		isRowPreviewActive() &&
		!isOpenTemplateFork()
	) {
		const { prepareSaveOntoRowFork } = await import(
			"@/packages/actioneditor-editor/editor/save-as-row-fork"
		);
		const forked = await prepareSaveOntoRowFork();
		saveId = forked.forkId;
	}
	// A reload that did not know the template's name leaves the project called
	// Untitled. Writing that back over an existing row is how Isolation A became
	// Untitled a minute after it was saved.
	const preserveName = !explicitName && placeholderName && !!saveId;
	// The version this realm loaded or last saved rides every overwrite, so a
	// save cannot go over one made since (the user's editor, another session).
	// `force: true` is the caller saying it means to.
	const namedVersion = str(args.expectedUpdatedAt).trim();
	// The realm keeps one version slot, which a generation run's loads take over;
	// the per-template record still has this one.
	const versionFor = (id: string | undefined) =>
		namedVersion ||
		(args.force === true || !id
			? ""
			: (heldTemplateVersion(id) ?? syncedTemplate(id)?.updatedAt ?? ""));
	// The session counts as saved once the row has it (autosave's hash), so a
	// render of this template can run in this tab straight after
	// (lib/mcp/visible-editor.ts), and the editor on screen does not save the
	// same once more: it goes on with that row (below).
	// Undo steps the history caps leave out are said in the result.
	let historyNote: string | undefined;
	const saveOnto = (id: string | undefined, expectedUpdatedAt: string, firstSave = false) =>
		saveProjectAsTemplate(context, name, {
			templateId: id,
			firstSave,
			preserveName: preserveName && !!id,
			...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
			markSaved: !visibleEditorOpen() || (!!onScreen && !rowFork),
			onHistoryNote: (note) => {
				historyNote = note;
			},
		});
	let templateId: string;
	let saved: "created" | "overwrote" = saveId ? "overwrote" : "created";
	try {
		templateId = await saveOnto(saveId, versionFor(saveId), !saveId && args.asNew !== true);
	} catch (err) {
		if (err instanceof TemplateChangedError && saveId) {
			// updated_at moves on a rename or a change of projects too. Only a
			// different edit is someone else's work.
			const current = namedVersion
				? null
				: await versionIfOnlyRowFieldsChanged({
						templatesApiBase: context.templatesApiBase,
						templatesApiQuery: context.templatesApiQuery,
						templateId: saveId,
					});
			// Still a TemplateChangedError (a park reads the class and gives up
			// its copy), now saying what the caller can do about it.
			const refused = (e: TemplateChangedError) => {
				e.message = mcpTemplateChangedMessage(e.currentUpdatedAt);
				return e;
			};
			if (!current) throw refused(err);
			try {
				templateId = await saveOnto(saveId, current);
			} catch (again) {
				if (again instanceof TemplateChangedError) throw refused(again);
				throw again;
			}
		} else if (
			target.inferred &&
			saveId === target.templateId &&
			err instanceof Error &&
			/Failed to save template: (404|409)\b/.test(err.message)
		) {
			// The template it was opened from is not this user's to write (a
			// built-in, or one shared with them): keep the work as their own row,
			// as a save without a templateId always did.
			templateId = await saveOnto(undefined, "");
			saved = "created";
		} else {
			throw err;
		}
	}
	// The editor on screen goes where this session's next save goes. Left behind,
	// it would save what comes next to the template it had open, which `asNew`
	// and a named `templateId` leave as it is.
	if (onScreen && !rowFork && (explicitName || onScreen.id() !== templateId)) {
		onScreen.follow({ id: templateId, name, isBuiltin: false, isOwned: true });
	}
	// This realm's session now has somewhere to be parked: until the first save
	// there is no template to hibernate onto. (The server learns the same thing
	// from the result; see bindEditorSessionTemplate.)
	noteHeldSessionTemplate(templateId);
	noteSessionMatchesTemplate();
	// The work is persisted, so the page may own the store again. Without this the
	// claim lingers for 30 minutes and the editor opens blank on the template the
	// agent just wrote.
	releaseMcpStore();
	const { nextStepAfterEditorSave } = await import("@/lib/mcp/workflow");
	const { width, height } = store.getState().project.settings;
	const { canvasRatioId } = await import("@/lib/bulk-generate/row-templates");
	const ratioId = canvasRatioId(width, height);
	if (isOpenTemplateFork() || args.asRowFork === true || open.kind === "fork") {
		return {
			ok: true,
			templateId,
			name,
			saved,
			...(historyNote ? { historyNote } : {}),
			nextStep: {
				workflow: "template-publish",
				step: 3,
				label: "Row fork saved. Done unless the user asks to generate this row",
				args: {},
				remaining:
					"Nothing is required. Not pipeline_set_generate_section: a fork is never the group master.",
				alternatives: [
					{
						tool: "generate_run",
						label: "User asked to generate this row",
						args: { pipelineId: "<pipeline-id>", mode: "one" },
					},
				],
			},
		};
	}
	let assignedPipelineId: string | null = null;
	let adapted: Array<{ ratio: string; templateId: string }> | undefined;
	try {
		const dest = await rememberDestinationPipeline(args);
		const {
			maybeAssignSavedTemplateToSelectedPipeline,
		} = await import(
			"@/packages/actioneditor-editor/editor/assign-saved-template-pipeline"
		);
		const assigned = await maybeAssignSavedTemplateToSelectedPipeline({
			templateId,
			name,
			ratioId,
			pipelineId: dest,
			keepSelection: own.keepSelection,
		});
		if (assigned.action === "new-group" || assigned.action === "unchanged") {
			assignedPipelineId = assigned.pipelineId;
			adapted = assigned.adapted;
		}
	} catch (err) {
		console.warn("[editorSaveTemplate] Pipeline auto-assign failed:", err);
	}
	return {
		ok: true,
		templateId,
		name,
		saved,
		...(historyNote ? { historyNote } : {}),
		...(assignedPipelineId ? { pipelineId: assignedPipelineId } : {}),
		nextStep: nextStepAfterEditorSave(templateId, name, undefined, {
			ratioId,
			assignedPipelineId,
			adapted,
		}),
	};
}
