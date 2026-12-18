/**
 * regenerate-clip-video.ts — Re-exports a video from a saved template.
 *
 * Used by the "Regenerate Video" button in the Review column after
 * a user edits the clip template in the OpenReel editor.
 *
 * Flow:
 *   1. Fetch the saved template (Shotstack format) from the API
 *   2. Convert from Shotstack → OpenReel project format
 *   3. Load into the project store (same store the editor uses)
 *   4. Export to video blob via the ExportEngine
 *   5. Upload via the export bridge (GHL → Supabase fallback)
 *   6. Return the new video URL
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { withGenerationLock } from "@/lib/editor/generation-queue";
import { isGuestEditorContext } from "@/lib/editor/session";

export interface RegenerateProgress {
	phase: "loading" | "exporting" | "uploading" | "done" | "error";
	/** 0-100 */
	progress: number;
	message: string;
	error?: string;
	/** The new video URL (set when phase=done) */
	videoUrl?: string;
}

export async function regenerateClipVideo(opts: {
	templateId: string;
	context: MediaEditorContext;
	onProgress: (p: RegenerateProgress) => void;
}): Promise<string> {
	const { templateId, context, onProgress } = opts;

	// Serialize against all other store-mutating generation/regeneration runs and
	// the editor. withGenerationLock snapshots/restores the editor session and
	// pauses autosave so this in-place re-export can't corrupt the shared store.
	return withGenerationLock(
		async () => {

	// ── 1. Fetch the template ──────────────────────────────────────
	onProgress({ phase: "loading", progress: 5, message: "Loading template…" });

	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const templateRes = await fetch(`${context.templatesApiBase}/${templateId}${qs}`, {
		credentials: "include",
	});

	if (!templateRes.ok) {
		throw new Error(`Failed to load template: ${templateRes.status}`);
	}

	const templateData = await templateRes.json();
	const shotstackEdit = templateData.edit;
	if (!shotstackEdit) {
		throw new Error("Template has no edit data");
	}

	// ── 2. Convert Shotstack → OpenReel ────────────────────────────
	onProgress({ phase: "loading", progress: 15, message: "Converting template…" });

	const { shotstackToOpenReel } = await import("@/lib/template/converter");
	const project = shotstackToOpenReel(shotstackEdit);

	// The reconstruction reflows titles by measuring their wrapping: load the
	// faces they draw with first (lib/fonts/render-fonts.ts).
	const { ensureTemplateFonts } = await import("@/lib/fonts/render-fonts");
	await ensureTemplateFonts(project, { timeoutMs: 5000 });

	// Rebuild TitleEngine / GraphicsEngine clips from the preserved ShotStack
	// side-band data. shotstackToOpenReel only fills _shotstack.*ClipData; without
	// this the live text and vector (SVG/shape) graphics would not render here
	// (the editor host does this same reconstruction on load).
	const { reconstructTemplateGraphics } = await import("@/lib/editor/reconstruct-template-graphics");
	await reconstructTemplateGraphics(project as any);

	// ── 3. Load into project store ─────────────────────────────────
	onProgress({ phase: "loading", progress: 25, message: "Loading project…" });

	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	useProjectStore.getState().loadProject(project as any);

	// ── 3.5. Migrate expiring URLs & fetch media blobs ─────────────
	// The template stores remote URLs (originalUrl) for each media item,
	// but the project store only has URL references — no actual blob data.
	// Without fetching the blobs, the ExportEngine renders blank frames.
	onProgress({ phase: "loading", progress: 30, message: "Fetching media assets…" });

	// Step A: Migrate any Supabase URLs to permanent GHL URLs
	try {
		const { urlNeedsMigration } = await import("@/lib/storage/urls");
		const migrateItems = project.mediaLibrary.items.filter(
			(item) => item.originalUrl && urlNeedsMigration(item.originalUrl),
		);

		if (migrateItems.length > 0) {
			// Signed-in surfaces only: a guest's media stays in this browser.
			if (!isGuestEditorContext(context)) {
				try {
					const migrateRes = await fetch("/api/templates/migrate-asset-url", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						credentials: "include",
						body: JSON.stringify({
							urls: migrateItems.map((item) => ({
								url: item.originalUrl!,
								filename: item.name,
							})),
						}),
					});

					if (migrateRes.ok) {
						const { results } = await migrateRes.json() as {
							results: Array<{ original: string; migrated: string; changed: boolean }>;
						};
						const urlMap = new Map(results.map((r) => [r.original, r]));
						let migratedCount = 0;

						// Update project media items with migrated URLs
						const currentProject = useProjectStore.getState().project;
						const updatedItems = currentProject.mediaLibrary.items.map(
							(item) => {
								if (!item.originalUrl) return item;
								const result = urlMap.get(item.originalUrl);
								if (result?.changed) {
									migratedCount++;
									return { ...item, originalUrl: result.migrated };
								}
								return item;
							},
						) as typeof currentProject.mediaLibrary.items;
						if (migratedCount > 0) {
							useProjectStore.setState({
								project: {
									...currentProject,
									mediaLibrary: { ...currentProject.mediaLibrary, items: updatedItems },
								},
							});
							console.log(`[regenerateClipVideo] Migrated ${migratedCount} URLs to permanent GHL storage`);
						}
					} else {
						console.warn("[regenerateClipVideo] URL migration endpoint failed:", migrateRes.status);
					}
				} catch (migrateErr) {
					console.warn("[regenerateClipVideo] URL migration request failed:", migrateErr);
				}
			}
		}
	} catch (migrationErr) {
		console.warn("[regenerateClipVideo] URL migration check failed:", migrationErr);
	}

	// Step B: Fetch remote media blobs so the ExportEngine has actual data
	const currentProject = useProjectStore.getState().project;
	const itemsToFetch = currentProject.mediaLibrary.items.filter(
		(item) => item.originalUrl && !item.blob,
	);

	if (itemsToFetch.length > 0) {
		console.log(`[regenerateClipVideo] Fetching ${itemsToFetch.length} media blobs…`);
		const fetchResults = await Promise.allSettled(
			itemsToFetch.map(async (item) => {
				const res = await fetch(item.originalUrl!);
				if (!res.ok) throw new Error(`${res.status} fetching ${item.originalUrl}`);
				return { id: item.id, blob: await res.blob() };
			}),
		);

		// Check for failures and provide actionable error messages
		const failures = fetchResults.filter((r) => r.status === "rejected");
		if (failures.length > 0) {
			const failMsgs = failures.map((r) => (r as PromiseRejectedResult).reason?.message || "Unknown");
			console.error(`[regenerateClipVideo] ${failures.length}/${itemsToFetch.length} media fetches failed:`, failMsgs);

			// If ALL media fetches failed, throw — the export would produce a blank video
			if (failures.length === itemsToFetch.length) {
				throw new Error(
					`Cannot regenerate: all ${failures.length} media files failed to load. ` +
					`The source video URL may have expired. Try re-uploading the source file.`,
				);
			}
		}

		// Update project store with fetched blobs
		const projectAfterFetch = useProjectStore.getState().project;
		const updatedMediaItems = projectAfterFetch.mediaLibrary.items.map(
			(item) => {
				const fetched = fetchResults.find(
					(r) => r.status === "fulfilled" && (r as PromiseFulfilledResult<{ id: string; blob: Blob }>).value.id === item.id,
				);
				if (fetched && fetched.status === "fulfilled") {
					return {
						...item,
						blob: (fetched as PromiseFulfilledResult<{ id: string; blob: Blob }>).value.blob,
						isPlaceholder: false,
					};
				}
				return item;
			},
		) as typeof projectAfterFetch.mediaLibrary.items;
		useProjectStore.setState({
			project: {
				...projectAfterFetch,
				mediaLibrary: { ...projectAfterFetch.mediaLibrary, items: updatedMediaItems },
			},
		});

		const successCount = fetchResults.filter((r) => r.status === "fulfilled").length;
		console.log(`[regenerateClipVideo] Fetched ${successCount}/${itemsToFetch.length} media blobs`);
	}

	// Brief pause for media decode
	await new Promise((r) => setTimeout(r, 300));

	// ── 3.7. Key the motion graphics the composer left as recipes ───
	// A bulk row with a floating clip carries its MotionSpec in the edit, not
	// keyframes; without this the render shows the clip parked in its corner.
	try {
		const { applyPendingMotion } = await import("@/packages/actioneditor-editor/editor/motion/pending-motion");
		const keyed = await applyPendingMotion(project as never);
		if (keyed.applied || keyed.errors.length) {
			console.log(`[regenerateClipVideo] Motion graphics keyed: ${keyed.applied}, skipped ${keyed.skipped}, errors ${keyed.errors.length}`);
		}
	} catch (err) {
		console.warn("[regenerateClipVideo] Motion graphics could not be keyed:", err);
	}

	// ── 4. Export to blob ───────────────────────────────────────────
	onProgress({ phase: "exporting", progress: 35, message: "Exporting video…" });

	const { chooseExportResolution } = await import("@/lib/editor/automation");
	const { exportWithFallback, resetRun } = await import("@/lib/render/export-strategy");

	const srcW = project.settings?.width || 1080;
	const srcH = project.settings?.height || 1920;
	const exportRes = chooseExportResolution(srcW, srcH);
	// Single-clip regeneration is its own run: probe the best export path fresh.
	resetRun();

	const exported = await exportWithFallback(exportRes.width, exportRes.height, {
		format: "mp4",
		codec: "h264",
		onProgress: (phase, pct) => {
			onProgress({
				phase: "exporting",
				progress: 35 + Math.round(pct * 0.40),
				message: `Exporting: ${phase} (${pct}%)`,
			});
		},
	});

	// ── 5. Upload ──────────────────────────────────────────────────
	onProgress({ phase: "uploading", progress: 75, message: "Uploading video…" });

	const { exportAndUpload } = await import("@/lib/editor/export-bridge");

	let uploadedUrl = "";
	await exportAndUpload({
		exportBlob: exported.blob,
		format: "mp4",
		templateId,
		context,
		onProgress: (ep) => {
			if (ep.fileUrl) uploadedUrl = ep.fileUrl;
			onProgress({
				phase: "uploading",
				progress: 75 + Math.round(ep.progress * 0.2),
				message: ep.phase,
			});
		},
	});

	if (!uploadedUrl) {
		throw new Error("Upload succeeded but no URL was returned");
	}

	// ── 6. Done ────────────────────────────────────────────────────
	onProgress({
		phase: "done",
		progress: 100,
		message: "Video regenerated!",
		videoUrl: uploadedUrl,
	});

	return uploadedUrl;

		},
		{
			onWaiting: () => {
				onProgress({
					phase: "loading",
					progress: 0,
					message: "Waiting for another generation to finish…",
				});
			},
		},
	);
}
