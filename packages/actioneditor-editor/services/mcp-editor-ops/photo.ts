/**
 * Photo layers and retouching.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type { AdjustmentType } from "@actioneditor/core";
import {
	ADJUSTMENT_TYPES,
	PHOTO_BLEND_MODES,
	RETOUCH_TOOLS,
} from "@actioneditor/core";
import {
	clamp01,
	num,
	requireNum,
	requireOneOf,
	requireStr,
	str,
} from "../mcp-arg-coercion";
import {
	type MediaEditorContext,
	type NewClipRow,
	type Report,
	addClipAndGet,
	addTrackAndGet,
	bumpTimelineDuration,
	extFromMime,
	getStoreForMutation,
	importAndGetMediaId,
	markMcpOwnsStore,
	noop,
	rowForNewClip,
	setClipTiming,
	setMediaOriginalUrl,
} from "./shared";
import { resolveInitImage } from "./image-generation";
import { clipsUsingMedia } from "./content";

// ── photo layers and retouching ─────────────────────────────────────────────

const PHOTO_OPS = [
	"list",
	"open",
	"create",
	"addLayer",
	"removeLayer",
	"reorderLayers",
	"setLayer",
	"duplicateLayer",
	"retouch",
	"addAdjustment",
	"updateAdjustment",
	"removeAdjustment",
	"flatten",
	"export",
] as const;

/**
 * The eight adjustments `applyAdjustments` has a branch for, with the range each
 * one reads. Offering a ninth would store a setting nothing renders.
 */
const ADJUSTMENT_RANGES: Record<AdjustmentType, [number, number]> = {
	brightness: [-1, 1],
	contrast: [0, 2],
	saturation: [0, 2],
	temperature: [-1, 1],
	exposure: [-2, 2],
	highlights: [-1, 1],
	shadows: [-1, 1],
	vibrance: [-1, 1],
};

/**
 * Read an adjustment's strength, held inside the range the filter reads.
 *
 * Out-of-range is clamped rather than refused: contrast 5 is a reasonable thing
 * to ask for and the shader saturates anyway, so the useful answer is the
 * strongest legal value plus a result that says what was applied.
 */
function clampAdjustment(type: AdjustmentType, value: unknown): number {
	const [min, max] = ADJUSTMENT_RANGES[type];
	const asked = requireNum(value, "value", `editor_photo ${type}`);
	return Math.min(max, Math.max(min, asked));
}

/**
 * editor_photo — layered photo editing, and the composite that leaves as media.
 *
 * A photo project is a stack of layers over one image, with adjustments and
 * retouch strokes. None of it reaches a rendered frame until `export`, which
 * renders the composite into the media library as an ordinary image — that is
 * the op to end on, and the one an agent should verify.
 */
export async function editorPhoto(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const op = requireOneOf(args.op, PHOTO_OPS, "op", "editor_photo");

	const describe = (projectId: string) => {
		const project = s().getPhotoProject(projectId);
		if (!project) return null;
		return {
			photoProjectId: project.id,
			name: project.name,
			width: project.width,
			height: project.height,
			sourceMediaId: project.sourceMediaId ?? null,
			selectedLayerId: project.layers[project.selectedLayerIndex]?.id ?? null,
			// Bottom of the stack first, which is the composite's draw order, so an
			// index here means the same thing `reorderLayers` takes.
			layers: project.layers.map((layer, index) => ({
				layerId: layer.id,
				index,
				name: layer.name,
				type: layer.type,
				visible: layer.visible,
				locked: layer.locked,
				opacity: layer.opacity,
				blendMode: layer.blendMode,
				// A layer whose pixels have not loaded yet renders as nothing, and
				// that is worth seeing before blaming an adjustment.
				hasPixels: Boolean(layer.content),
				adjustments: layer.adjustments.map((a) => ({
					adjustmentId: a.id,
					type: a.type,
					enabled: a.enabled,
					value: (a.params as { value?: number } | undefined)?.value,
				})),
			})),
		};
	};

	const requireProject = (): string => {
		const projectId = requireStr(
			args.photoProjectId,
			"photoProjectId",
			`editor_photo ${op}`,
		);
		if (!s().getPhotoProject(projectId)) {
			const open = [...s().photoProjects.values()].map(
				(p) => `${p.id} (${p.name})`,
			);
			throw new Error(
				`No open photo project "${projectId}".${
					open.length > 0
						? ` Open: ${open.join(", ")}.`
						: " Open one with op:'open' on a media item."
				}`,
			);
		}
		return projectId;
	};

	const requireLayer = (projectId: string): string => {
		const layerId = requireStr(args.layerId, "layerId", `editor_photo ${op}`);
		const project = s().getPhotoProject(projectId);
		if (!project?.layers.some((l) => l.id === layerId)) {
			throw new Error(
				`No layer "${layerId}" in that photo project. op:'list' shows the stack.`,
			);
		}
		return layerId;
	};

	switch (op) {
		case "list": {
			const projectId = str(args.photoProjectId);
			if (projectId) return { ok: true, op, ...describe(requireProject()) };
			return {
				ok: true,
				op,
				photoProjects: [...s().photoProjects.keys()]
					.map((id) => describe(id))
					.filter(Boolean),
			};
		}

		case "open": {
			const mediaRef = requireStr(args.image, "image", "editor_photo open");
			let mediaId = mediaRef;
			// A URL has to become a library item first: a photo project's layers are
			// stored against media ids, so an unimported image could not be reloaded.
			if (!s().getMediaItem(mediaRef)) {
				const { blob } = await resolveInitImage(store, mediaRef);
				const contentType = blob.type || "image/png";
				mediaId = await importAndGetMediaId(
					store,
					new File([blob], `photo-${Date.now()}.${extFromMime(contentType)}`, {
						type: contentType,
					}),
				);
			}
			const opened = await s().editMediaAsPhoto(mediaId);
			if (!opened) {
				throw new Error(
					`Could not open "${mediaId}" for photo editing — its pixels are not available in this tab.`,
				);
			}
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				...describe(opened.id),
				nextStep:
					"Edit with op:'addLayer' / 'retouch' / 'addAdjustment', then op:'export' to render the composite back into the media library.",
			};
		}

		case "create": {
			const created = s().createPhotoProject(
				Math.round(num(args.width, 1080)),
				Math.round(num(args.height, 1080)),
				str(args.name, "Photo Edit"),
			);
			if (!created) throw new Error("Could not create the photo project");
			markMcpOwnsStore();
			return { ok: true, op, ...describe(created.id) };
		}

		case "addLayer": {
			const projectId = requireProject();
			// From an image, always. A layer with no pixels draws nothing and nothing
			// in this tool can paint into one, so an empty layer would be a stack
			// entry that can never affect the composite.
			const imageRef = requireStr(args.image, "image", "editor_photo addLayer");
			const { blob } = await resolveInitImage(store, imageRef);
			const bitmap = await createImageBitmap(blob);
			const before = new Set(
				(s().getPhotoProject(projectId)?.layers ?? []).map((l) => l.id),
			);
			const updated = await s().addPhotoLayerFromImage(projectId, bitmap, {
				name: str(args.name) || undefined,
				opacity:
					args.opacity === undefined ? undefined : clamp01(args.opacity, 1),
				blendMode:
					args.blendMode === undefined
						? undefined
						: requireOneOf(args.blendMode, PHOTO_BLEND_MODES, "blendMode", op),
			});
			if (!updated) throw new Error("Could not add the layer");
			return {
				ok: true,
				op,
				layerId: updated.layers.find((l) => !before.has(l.id))?.id,
				...describe(projectId),
			};
		}

		case "removeLayer": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			if (!s().removePhotoLayer(projectId, layerId)) {
				throw new Error("Could not remove the layer");
			}
			return { ok: true, op, ...describe(projectId) };
		}

		case "reorderLayers": {
			const projectId = requireProject();
			const from = Math.round(requireNum(args.fromIndex, "fromIndex", op));
			const to = Math.round(requireNum(args.toIndex, "toIndex", op));
			if (!s().reorderPhotoLayers(projectId, from, to)) {
				throw new Error(
					`Could not move layer ${from} to ${to} — indices are 0-based from the bottom of the stack.`,
				);
			}
			return { ok: true, op, ...describe(projectId) };
		}

		case "setLayer": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const changed: string[] = [];
			if (args.visible !== undefined) {
				s().setPhotoLayerVisibility(projectId, layerId, args.visible === true);
				changed.push("visible");
			}
			if (args.opacity !== undefined) {
				s().setPhotoLayerOpacity(projectId, layerId, clamp01(args.opacity, 1));
				changed.push("opacity");
			}
			if (args.blendMode !== undefined) {
				s().setPhotoLayerBlendMode(
					projectId,
					layerId,
					requireOneOf(args.blendMode, PHOTO_BLEND_MODES, "blendMode", op),
				);
				changed.push("blendMode");
			}
			if (args.name !== undefined) {
				s().renamePhotoLayer(
					projectId,
					layerId,
					requireStr(args.name, "name", op),
				);
				changed.push("name");
			}
			if (args.locked !== undefined) {
				s().setPhotoLayerLocked(projectId, layerId, args.locked === true);
				changed.push("locked");
			}
			if (args.active === true) {
				s().selectPhotoLayer(projectId, layerId);
				changed.push("active");
			}
			if (changed.length === 0) {
				throw new Error(
					"setLayer needs at least one of visible, opacity, blendMode, name, locked, active.",
				);
			}
			return { ok: true, op, layerId, changed, ...describe(projectId) };
		}

		case "duplicateLayer": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const before = new Set(
				(s().getPhotoProject(projectId)?.layers ?? []).map((l) => l.id),
			);
			const updated = s().duplicatePhotoLayer(projectId, layerId);
			if (!updated) throw new Error("Could not duplicate the layer");
			return {
				ok: true,
				op,
				layerId: updated.layers.find((l) => !before.has(l.id))?.id,
				...describe(projectId),
			};
		}

		case "retouch": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const tool = requireOneOf(args.tool, RETOUCH_TOOLS, "tool", "retouch");
			const project = s().getPhotoProject(projectId);
			// Pixel coordinates on the layer, because that is what the brush works
			// in; a normalized point would silently land in the corner on a
			// non-square photo.
			const x = Math.round(requireNum(args.x, "x", "retouch"));
			const y = Math.round(requireNum(args.y, "y", "retouch"));
			if (
				project &&
				(x < 0 || y < 0 || x > project.width || y > project.height)
			) {
				throw new Error(
					`(${x}, ${y}) is outside the ${project.width}x${project.height} image. x and y are pixels from the top-left.`,
				);
			}
			if (tool === "cloneStamp") {
				// Clone stamp copies from somewhere else in the image, so without a
				// source there is nothing to paint with.
				const { getRetouchingEngine } = await import("@actioneditor/core");
				const engine = getRetouchingEngine();
				const sourceX = args.sourceX;
				const sourceY = args.sourceY;
				if (typeof sourceX === "number" && typeof sourceY === "number") {
					engine.setCloneSource(Math.round(sourceX), Math.round(sourceY));
				} else if (!engine.getCloneSource()) {
					throw new Error(
						"cloneStamp needs sourceX and sourceY — the point to copy pixels from.",
					);
				}
			}
			report({ phase: "retouch", message: `Running ${tool}…`, progress: 40 });
			const updated = await s().applyPhotoRetouch(
				projectId,
				layerId,
				tool,
				{ x, y },
				typeof args.radius === "number" ? Math.max(1, args.radius) : undefined,
			);
			if (!updated) throw new Error(`${tool} failed`);
			const layer = updated.layers.find((l) => l.id === layerId);
			return {
				ok: true,
				op,
				tool,
				layerId,
				at: { x, y },
				// A locked layer is skipped rather than failed, so say which happened.
				applied: layer?.locked !== true,
				...(layer?.locked === true
					? {
							warning: `Layer "${layer.name}" is locked, so nothing was painted.`,
						}
					: {}),
				...describe(projectId),
			};
		}

		case "addAdjustment": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const type = requireOneOf(
				args.type,
				ADJUSTMENT_TYPES,
				"type",
				"addAdjustment",
			);
			const value = clampAdjustment(type, args.value);
			const before = new Set(
				(
					s()
						.getPhotoProject(projectId)
						?.layers.find((l) => l.id === layerId)?.adjustments ?? []
				).map((a) => a.id),
			);
			const updated = s().addPhotoAdjustment(projectId, layerId, type, {
				value,
			});
			if (!updated) throw new Error(`Could not add a ${type} adjustment`);
			const added = updated.layers
				.find((l) => l.id === layerId)
				?.adjustments.find((a) => !before.has(a.id));
			return {
				ok: true,
				op,
				adjustmentId: added?.id,
				type,
				value,
				...describe(projectId),
				nextStep:
					"Adjustments render in the composite, so op:'export' is what makes them visible on the timeline.",
			};
		}

		case "updateAdjustment": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const adjustmentId = requireStr(args.adjustmentId, "adjustmentId", op);
			const existing = s()
				.getPhotoProject(projectId)
				?.layers.find((l) => l.id === layerId)
				?.adjustments.find((a) => a.id === adjustmentId);
			if (!existing) {
				throw new Error(
					`No adjustment "${adjustmentId}" on that layer. op:'list' shows their ids.`,
				);
			}
			const value = clampAdjustment(
				existing.type as AdjustmentType,
				args.value,
			);
			if (
				!s().updatePhotoAdjustment(projectId, layerId, adjustmentId, { value })
			) {
				throw new Error(`Could not update "${adjustmentId}"`);
			}
			return { ok: true, op, adjustmentId, value, ...describe(projectId) };
		}

		case "removeAdjustment": {
			const projectId = requireProject();
			const layerId = requireLayer(projectId);
			const adjustmentId = requireStr(args.adjustmentId, "adjustmentId", op);
			if (!s().removePhotoAdjustment(projectId, layerId, adjustmentId)) {
				throw new Error(`No adjustment "${adjustmentId}" on that layer`);
			}
			return { ok: true, op, adjustmentId, ...describe(projectId) };
		}

		case "flatten": {
			const projectId = requireProject();
			report({ phase: "flatten", message: "Baking the layers…", progress: 40 });
			const flattened = await s().flattenPhotoProject(projectId);
			if (!flattened) throw new Error("Could not flatten the photo project");
			return {
				ok: true,
				op,
				...describe(projectId),
				nextStep: "op:'export' puts the flattened image in the media library.",
			};
		}

		case "export": {
			const projectId = requireProject();
			report({
				phase: "render",
				message: "Rendering the composite…",
				progress: 30,
			});
			const item = await s().exportPhotoToMediaLibrary(projectId);
			if (!item) throw new Error("Could not render the composite");

			// Uploaded like any other generated media, so a saved template can fetch
			// the pixels back in a tab that never had this photo project.
			let url: string | undefined;
			const blob = item.blob ?? undefined;
			if (blob) {
				report({ phase: "upload", message: "Uploading…", progress: 70 });
				const { uploadMediaBlob } = await import(
					"@/lib/editor/export-bridge"
				);
				const contentType = blob.type || "image/png";
				url = await uploadMediaBlob({
					blob,
					filename: `photo-${Date.now()}.${extFromMime(contentType)}`,
					contentType,
					templateId: "editor-photo",
					context,
				});
				setMediaOriginalUrl(store, item.id, url);
			}

			const replaceMediaId = str(args.replaceMediaId);
			const replacedClips: string[] = [];
			if (replaceMediaId) {
				// The round trip that makes photo editing useful on an existing edit:
				// swap the source under the clips already on the timeline rather than
				// asking the caller to re-place and re-position them.
				for (const clipId of clipsUsingMedia(store, replaceMediaId)) {
					if (s().swapClipMedia(clipId, item.id)) replacedClips.push(clipId);
				}
			}

			let clipId: string | undefined;
			let row: NewClipRow | undefined;
			let start: number | undefined;
			let duration: number | undefined;
			if (args.add === true) {
				start = Math.max(0, num(args.start, 0));
				duration = Math.max(0.1, num(args.duration, 5));
				// The track, the clip and its length are one undo step.
				const history = s().actionHistory;
				history.beginGroup("Add photo");
				try {
					row = await rowForNewClip(store, args.trackId, "image", () => addTrackAndGet(store, "image", 0));
					clipId = await addClipAndGet(store, row.trackId, item.id, start);
					setClipTiming(store, clipId, start, duration, 0);
				} finally {
					history.endGroup();
				}
				bumpTimelineDuration(store, start + duration);
			}

			markMcpOwnsStore();
			report({ phase: "done", message: "Composite exported", progress: 100 });
			return {
				ok: true,
				op,
				mediaId: item.id,
				name: item.name,
				...(url ? { url } : {}),
				added: args.add === true,
				...(clipId ? { clipId, ...row, start, duration } : {}),
				...(replaceMediaId ? { replaceMediaId, replacedClips } : {}),
				nextStep:
					"Confirm it with editor_render_preview — the rendered frame is the only proof the retouch and adjustments landed.",
			};
		}
	}
}
