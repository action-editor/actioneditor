/**
 * AI Scene and AI Image recipes, and the build tour of a set.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type { LocalMotionSettings } from "@/lib/ai-scene/local-motion";
import { aiSceneQuality } from "@/lib/mcp/quality-defaults";
import { getEditorHost } from "@/packages/editor-host";
import { BACKGROUND_REQUEST_HEADER } from "@/lib/plan/upgrade-offers";
import { num, requireOneOf, requireStr, str } from "../mcp-arg-coercion";
import {
	type MediaEditorContext,
	type Report,
	bumpTimelineDuration,
	getStoreForMutation,
	markMcpOwnsStore,
	noop,
} from "./shared";
import { editorSetKeyframes } from "./properties";
import { editorAddSound } from "./audio-motion";
import { editorAddObject3d, editorAddScene3d } from "./scene3d";

// ── AI Scenes & AI Images ────────────────────────────────────────────────────

/** A picture or scene whose job has ended goes on its clip before the recipe is read out. */
const landFinished = async () => (await import("../ai-recipe-jobs")).landFinishedAiRecipes();

const AI_SCENE_OPS = [
	"get",
	"create",
	"set",
	"add_hop",
	"remove_hop",
	"reorder_hops",
	"import",
	"composeStill",
	"generate",
	"regenerate",
	"delete",
] as const;

/**
 * `localMotion` off the args, or undefined when the caller said nothing about it.
 *
 * Undefined has to stay distinguishable from an empty object: patching in `{}`
 * would look like a deliberate reset of a scene's drift to the defaults.
 */
function localMotionArg(
	args: Record<string, unknown>,
): LocalMotionSettings | undefined {
	const raw = args.localMotion;
	if (!raw || typeof raw !== "object") return undefined;
	const source = raw as Record<string, unknown>;
	const settings: LocalMotionSettings = {};
	if (typeof source.strengthX === "number")
		settings.strengthX = source.strengthX;
	if (typeof source.strengthY === "number")
		settings.strengthY = source.strengthY;
	if (typeof source.fps === "number") settings.fps = source.fps;
	return Object.keys(settings).length > 0 ? settings : undefined;
}

/**
 * Author a timeline AI Scene: the same recipe the Inspector edits.
 *
 * Every op here goes through `ai-scene-actions` / `ai-scene-generate`, which is
 * what keeps an agent and a person editing the same scene under one set of
 * rules — "add a hop" packs the group the same way in both, and a duration typed
 * by either one lands on both the clip and the recipe.
 */
export async function editorAiScene(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	await getStoreForMutation();
	const { applyOpenPipelineBrandToPrompt } = await import(
		"../../stores/pipeline-brand-guide-store"
	);
	const brandedMotion = (raw: unknown) => {
		const t = str(raw);
		return t ? applyOpenPipelineBrandToPrompt(t) : undefined;
	};
	const op = requireOneOf(args.op, AI_SCENE_OPS, "op", "editor_ai_scene");
	const actions = await import("../ai-scene-actions");
	const generate = await import("../ai-scene-generate");
	const ext = await import("../../editor/ai-scene-ext");
	const { findSceneForClip } = await import("@/lib/ai-scene/group");

	/** Resolve the scene from either `sceneId` or any of its `clipId`s. */
	const resolve = () => {
		const recipes = ext.readAiRecipes();
		const sceneId = str(args.sceneId);
		if (sceneId) {
			const scene = recipes.aiScenes[sceneId];
			if (!scene) throw new Error(`No AI Scene ${sceneId}`);
			return { sceneId, scene };
		}
		const clipId = str(args.clipId);
		if (clipId) {
			const owner = findSceneForClip(recipes.aiScenes, clipId);
			if (owner) return owner;
			throw new Error(
				`Clip ${clipId} is not part of an AI Scene. Use op:"create" to start one, or editor_ai_scene op:"import" to place existing hops.`,
			);
		}
		throw new Error("sceneId or clipId is required");
	};

	/** The hop addressed by `clipId` or `hopIndex`, defaulting to the last one. */
	const hopOf = (scene: { segments: Array<{ clipId: string }> }) => {
		const clipId = str(args.clipId);
		if (clipId && scene.segments.some((s) => s.clipId === clipId))
			return clipId;
		if (typeof args.hopIndex === "number") {
			const hop = scene.segments[Math.round(args.hopIndex)];
			if (!hop) throw new Error(`No hop at index ${args.hopIndex}`);
			return hop.clipId;
		}
		const last = scene.segments[scene.segments.length - 1];
		if (!last) throw new Error("This scene has no segments");
		return last.clipId;
	};

	const describe = (sceneId: string) => {
		const scene = ext.readAiRecipes().aiScenes[sceneId];
		if (!scene) return { sceneId, deleted: true as const };
		return {
			sceneId,
			mode: scene.mode,
			...(scene.localMotion ? { localMotion: scene.localMotion } : {}),
			clipIds: scene.clipIds,
			segments: scene.segments,
			...(scene.selectedAvatars
				? { selectedAvatars: scene.selectedAvatars }
				: {}),
			...(scene.selectedObjects
				? { selectedObjects: scene.selectedObjects }
				: {}),
			...(scene.layout ? { layout: scene.layout } : {}),
			...(scene.voiceId ? { voiceId: scene.voiceId } : {}),
			...(scene.sourceGenerationId
				? { sourceGenerationId: scene.sourceGenerationId }
				: {}),
		};
	};

	switch (op) {
		case "get": {
			await landFinished();
			const { sceneId } = resolve();
			return { ok: true, op, ...describe(sceneId) };
		}

		case "create": {
			const mode =
				args.mode === "i2v" || args.mode === "local" ? args.mode : "t2v";
			const created = await actions.createAiScene({
				trackId: str(args.trackId) || undefined,
				startTime: num(args.start, 0),
				mode,
				localMotion: localMotionArg(args),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				motionPrompt: brandedMotion(args.motionPrompt),
				script: str(args.script) || undefined,
				voiceId: str(args.voiceId) || undefined,
				speakerAvatarId: str(args.speakerAvatarId) || undefined,
				startFrameUrl: str(args.startFrameUrl) || undefined,
				endFrameUrl: str(args.endFrameUrl) || undefined,
				selectedAvatars: recordOfStrings(args.selectedAvatars),
				selectedObjects: recordOfStrings(args.selectedObjects),
				layout:
					args.layout === "alternate" || args.layout === "shared_scene"
						? args.layout
						: undefined,
			});
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				...describe(created.sceneId),
				clipId: created.clipId,
				trackId: created.trackId,
				nextStep:
					'Fill in the recipe with op:"set" if anything is missing, then op:"generate". Missing avatars/objects/voices are created with avatar_create / object_create / ai_create_cloned_voice.',
			};
		}

		case "set": {
			const { sceneId, scene } = resolve();
			const sceneePatch: Record<string, unknown> = {};
			if (args.mode === "t2v" || args.mode === "i2v" || args.mode === "local") {
				sceneePatch.mode = args.mode;
			}
			const localMotion = localMotionArg(args);
			if (localMotion) sceneePatch.localMotion = localMotion;
			if (args.layout === "alternate" || args.layout === "shared_scene") {
				sceneePatch.layout = args.layout;
			}
			if (typeof args.voiceId === "string") sceneePatch.voiceId = args.voiceId;
			if (typeof args.avatarId === "string")
				sceneePatch.avatarId = args.avatarId;
			const avatarsMap = recordOfStrings(args.selectedAvatars);
			if (avatarsMap) sceneePatch.selectedAvatars = avatarsMap;
			const objectsMap = recordOfStrings(args.selectedObjects);
			if (objectsMap) sceneePatch.selectedObjects = objectsMap;
			if (Object.keys(sceneePatch).length > 0) {
				actions.patchAiSceneMeta(sceneId, sceneePatch);
			}

			// Hop-level fields only apply when the caller named a hop, so a
			// scene-wide `set` cannot silently rewrite segment 1's prompt.
			const hopFields = [
				"motionPrompt",
				"script",
				"speakerAvatarId",
				"startFrameUrl",
				"endFrameUrl",
			] as const;
			const touchesHop =
				hopFields.some((k) => typeof args[k] === "string") ||
				typeof args.durationSec === "number" ||
				(typeof args.hopVoiceId === "string" && args.hopVoiceId.length > 0);
			if (touchesHop) {
				const clipId = hopOf(scene);
				const patch: Record<string, unknown> = {};
				for (const key of hopFields) {
					if (typeof args[key] === "string") {
						const v =
							key === "motionPrompt" ? brandedMotion(args[key]) : args[key];
						patch[key] = v || undefined;
					}
				}
				if (typeof args.hopVoiceId === "string")
					patch.voiceId = args.hopVoiceId;
				if (Object.keys(patch).length > 0) {
					actions.patchAiSceneSegment(sceneId, clipId, patch);
				}
				if (typeof args.durationSec === "number") {
					actions.setAiSceneHopDuration(sceneId, clipId, args.durationSec);
				}
			}
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				...describe(sceneId),
				nextStep:
					'Recipe only — nothing renders until op:"generate" (or op:"regenerate" for a hop that already has video).',
			};
		}

		case "add_hop": {
			const { sceneId } = resolve();
			const added = await actions.addAiSceneHop(sceneId, {
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				motionPrompt: brandedMotion(args.motionPrompt),
				script: str(args.script) || undefined,
				voiceId: str(args.voiceId) || undefined,
				speakerAvatarId: str(args.speakerAvatarId) || undefined,
				startFrameUrl: str(args.startFrameUrl) || undefined,
				endFrameUrl: str(args.endFrameUrl) || undefined,
				index:
					typeof args.sortOrder === "number"
						? Math.round(args.sortOrder)
						: undefined,
			});
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				clipId: added.clipId,
				...describe(sceneId),
				nextStep:
					'The hop is a placeholder until op:"generate" runs it. Its start still defaults to the previous hop\'s last frame so the cut is invisible.',
			};
		}

		case "remove_hop": {
			const { sceneId, scene } = resolve();
			const clipId = hopOf(scene);
			await actions.removeAiSceneHop(sceneId, clipId);
			markMcpOwnsStore();
			return { ok: true, op, removedClipId: clipId, ...describe(sceneId) };
		}

		case "reorder_hops": {
			const { sceneId, scene } = resolve();
			const order = Array.isArray(args.clipIds)
				? (args.clipIds as unknown[]).map((v) => String(v))
				: Array.isArray(args.order)
					? (args.order as unknown[])
							.map((v) => scene.segments[Math.round(Number(v))]?.clipId)
							.filter((v): v is string => Boolean(v))
					: [];
			if (order.length === 0) {
				throw new Error("clipIds[] (or order[] of hop indexes) is required");
			}
			actions.reorderAiSceneHops(sceneId, order);
			markMcpOwnsStore();
			return { ok: true, op, ...describe(sceneId) };
		}

		case "import": {
			const hops = Array.isArray(args.hops)
				? (args.hops as Array<Record<string, unknown>>)
						.map((hop) => ({
							url: str(hop.url),
							durationSec:
								typeof hop.durationSec === "number" ? hop.durationSec : null,
							motionPrompt: str(hop.motionPrompt) || null,
							script: str(hop.script) || null,
							startFrameUrl: str(hop.startFrameUrl) || null,
							endFrameUrl: str(hop.endFrameUrl) || null,
							lastFrameUrl: str(hop.lastFrameUrl) || null,
						}))
						.filter((hop) => hop.url)
				: [];
			if (hops.length === 0) {
				throw new Error(
					"hops[] with at least one { url } is required. Read past hops from the generations API, or pass a joined output's clipUrls.",
				);
			}
			const imported = await actions.importAiSceneFromHops({
				hops,
				trackId: str(args.trackId) || undefined,
				startTime: num(args.start, 0),
				sourceGenerationId: str(args.generationId) || undefined,
				sourceOutputId: str(args.outputId) || undefined,
			});
			markMcpOwnsStore();
			return { ok: true, op, ...describe(imported.sceneId) };
		}

		case "composeStill": {
			const { sceneId, scene } = resolve();
			const clipId = hopOf(scene);
			const images = Array.isArray(args.images)
				? (args.images as unknown[]).map((v) => String(v)).filter(Boolean)
				: [
						...Object.values(scene.selectedAvatars ?? {}),
						...Object.values(scene.selectedObjects ?? {}),
					];
			const prompt = applyOpenPipelineBrandToPrompt(
				requireStr(args.prompt, "prompt", "editor_ai_scene"),
			);
			if (images.length === 0) {
				throw new Error(
					'Nothing to compose from. Pass images[], or choose avatar/object stills first with op:"set" selectedAvatars / selectedObjects.',
				);
			}
			// A guest has no account for the compose API: say so before any request.
			if (!getEditorHost().compute.cloud) {
				const { guestNeedsAccountMessage } = await import("@/lib/mcp/account-asks");
				throw new Error(guestNeedsAccountMessage('Composing a still (editor_ai_scene op "composeStill")'));
			}
			report({ phase: "compose", message: "Composing still…", progress: 10 });
			const res = await fetch("/api/ai-content/compose", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json", [BACKGROUND_REQUEST_HEADER]: "1" },
				body: JSON.stringify({
					prompt,
					images,
					width: num(args.width, 768),
					height: num(args.height, 1024),
					keepScene: args.keepScene !== false,
					...(args.removeBackground === true ? { removeBackground: true } : {}),
				}),
			});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || "Compose failed");
			if (json.status === "running" && json.jobId) {
				return {
					ok: true,
					op,
					status: "running",
					jobId: json.jobId,
					sceneId,
					clipId,
					nextStep:
						'Poll mcp_job_status, then write the returned url onto the hop with op:"set" startFrameUrl (or endFrameUrl).',
				};
			}
			if (!json.url) throw new Error("Compose finished without an image.");
			const slot = args.slot === "end" ? "endFrameUrl" : "startFrameUrl";
			actions.patchAiSceneSegment(sceneId, clipId, { [slot]: json.url });
			markMcpOwnsStore();
			return { ok: true, op, url: json.url, slot, ...describe(sceneId) };
		}

		case "generate":
		case "regenerate": {
			const { sceneId, scene } = resolve();
			// No hop named and nothing rendered yet means "run the whole scene",
			// which is what an agent that just built one actually wants.
			const targets =
				str(args.clipId) || typeof args.hopIndex === "number"
					? [hopOf(scene)]
					: scene.segments
							.filter((s) => op === "regenerate" || !(s.outputUrl || generate.localHopDrawn(scene, s)))
							.map((s) => s.clipId);
			if (targets.length === 0) {
				return {
					ok: true,
					op,
					...describe(sceneId),
					nextStep:
						'Every segment already has video. Use op:"regenerate" with clipId or hopIndex to re-render one.',
				};
			}
			// draft | standard | final, the editor_animate_scene tiers; the old
			// fast | full still arrive and fold into draft | standard. Omitted
			// leaves the tier to the worker.
			const quality = aiSceneQuality(args.quality);
			const jobs: Array<{ clipId: string; jobId: string | null }> = [];
			for (const [index, clipId] of targets.entries()) {
				if (scene.mode === "local") {
					report({
						phase: "generating",
						message: `Drawing segment ${index + 1} of ${targets.length}…`,
						progress: Math.round(5 + (90 * index) / targets.length),
					});
				}
				const result = await generate.generateAiSceneHop({
					sceneId,
					clipId,
					regenerate: op === "regenerate",
					...(quality ? { quality } : {}),
				});
				if (result.localError) {
					markMcpOwnsStore();
					throw new Error(
						`Segment ${scene.segments.findIndex((s) => s.clipId === clipId) + 1} has no video: ${result.localError}`,
					);
				}
				jobs.push({ clipId, jobId: result.jobId });
			}
			markMcpOwnsStore();
			// Drawn in this page: nothing is left to wait for, and there is no job to ask about.
			if (scene.mode === "local") {
				return {
					ok: true,
					op,
					status: "done",
					...describe(sceneId),
					nextStep:
						"The video is on the timeline. editor_render_preview shows a frame of it; editor_save_template keeps it.",
				};
			}
			return {
				ok: true,
				op,
				status: "running",
				sceneId,
				jobs,
				jobId: jobs[0]?.jobId ?? null,
				...(quality ? { quality } : {}),
				nextStep:
					'Poll mcp_job_status for each jobId. When they finish, call editor_ai_scene op:"get" — the finished MP4s land on the timeline automatically and lastFrameUrl is stamped for chaining. Do not add their url with editor_add_media as well: the video would be on the timeline twice. A segment with no jobId waits for the one before it and starts by itself.',
			};
		}

		case "delete": {
			const { sceneId } = resolve();
			await actions.deleteAiScene(sceneId);
			markMcpOwnsStore();
			return { ok: true, op, sceneId, deleted: true };
		}
	}
}

const AI_IMAGE_OPS = ["get", "create", "set", "generate", "delete"] as const;

/**
 * Author a timeline AI Image: a still with a recipe behind it.
 *
 * `compose` is the mode that justifies keeping a recipe at all — one avatar,
 * some objects, a background and a sentence tying them together is a request
 * nobody wants to retype to change one word of.
 */
export async function editorAiImage(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	await getStoreForMutation();
	const op = requireOneOf(args.op, AI_IMAGE_OPS, "op", "editor_ai_image");
	const actions = await import("../ai-scene-actions");
	const ext = await import("../../editor/ai-scene-ext");

	const clipIdOf = () => requireStr(args.clipId, "clipId", "editor_ai_image");
	const recipeOf = (clipId: string) => {
		const recipe = ext.readAiRecipes().aiImages[clipId];
		if (!recipe) throw new Error(`Clip ${clipId} has no AI Image recipe`);
		return recipe;
	};

	switch (op) {
		case "get": {
			await landFinished();
			const clipId = clipIdOf();
			return { ok: true, op, clipId, recipe: recipeOf(clipId) };
		}

		case "create": {
			const mode =
				args.mode === "i2i" || args.mode === "compose" ? args.mode : "t2i";
			const created = await actions.createAiImage({
				trackId: str(args.trackId) || undefined,
				startTime: num(args.start, 0),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				recipe: {
					mode,
					prompt: str(args.prompt),
					...(str(args.avatarId) ? { avatarId: str(args.avatarId) } : {}),
					...(str(args.avatarImageUrl)
						? { avatarImageUrl: str(args.avatarImageUrl) }
						: {}),
					...(Array.isArray(args.objectIds)
						? { objectIds: (args.objectIds as unknown[]).map((v) => String(v)) }
						: {}),
					...(Array.isArray(args.objectImageUrls)
						? {
								objectImageUrls: (args.objectImageUrls as unknown[]).map((v) =>
									String(v),
								),
							}
						: {}),
					...(Array.isArray(args.extraImageUrls)
						? {
								extraImageUrls: (args.extraImageUrls as unknown[]).map((v) =>
									String(v),
								),
							}
						: {}),
					...(str(args.initImageUrl)
						? { initImageUrl: str(args.initImageUrl) }
						: {}),
					width: num(args.width, 768),
					height: num(args.height, 1024),
					status: "idle",
				},
			});
			markMcpOwnsStore();
			return {
				ok: true,
				op,
				clipId: created.clipId,
				trackId: created.trackId,
				recipe: recipeOf(created.clipId),
				nextStep:
					'The clip is a placeholder until op:"generate" runs it. Compose mode needs at least one reference image.',
			};
		}

		case "set": {
			const clipId = clipIdOf();
			recipeOf(clipId);
			const patch: Record<string, unknown> = {};
			if (
				args.mode === "t2i" ||
				args.mode === "i2i" ||
				args.mode === "compose"
			) {
				patch.mode = args.mode;
			}
			for (const key of [
				"prompt",
				"avatarId",
				"avatarImageUrl",
				"initImageUrl",
			] as const) {
				if (typeof args[key] === "string") patch[key] = args[key];
			}
			for (const key of [
				"objectIds",
				"objectImageUrls",
				"extraImageUrls",
			] as const) {
				if (Array.isArray(args[key])) {
					patch[key] = (args[key] as unknown[]).map((v) => String(v));
				}
			}
			for (const key of ["width", "height", "strength"] as const) {
				if (typeof args[key] === "number") patch[key] = args[key];
			}
			actions.patchAiImage(clipId, patch);
			if (typeof args.durationSec === "number") {
				actions.setAiImageDuration(clipId, args.durationSec);
			}
			markMcpOwnsStore();
			return { ok: true, op, clipId, recipe: recipeOf(clipId) };
		}

		case "generate": {
			const clipId = clipIdOf();
			const recipe = recipeOf(clipId);
			if (!recipe.prompt.trim()) throw new Error("The recipe has no prompt");
			const references =
				recipe.mode === "i2i"
					? [recipe.initImageUrl].filter((v): v is string => Boolean(v))
					: [
							...(recipe.avatarImageUrl ? [recipe.avatarImageUrl] : []),
							...(recipe.objectImageUrls ?? []),
							...(recipe.extraImageUrls ?? []),
						];
			if (recipe.mode !== "t2i" && references.length === 0) {
				throw new Error(
					'This mode needs reference images. Set avatarImageUrl / objectImageUrls / extraImageUrls with op:"set", or switch mode to "t2i".',
				);
			}
			report({ phase: "generate", message: "Generating image…", progress: 10 });
			const res =
				recipe.mode === "t2i"
					? await fetch("/api/ai-content/generate-image", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								prompt: recipe.prompt,
								shape:
									(recipe.width ?? 1024) > (recipe.height ?? 1024)
										? "landscape"
										: (recipe.width ?? 1024) < (recipe.height ?? 1024)
											? "portrait"
											: "square",
								count: 1,
								landsOnClip: true,
							}),
						})
					: await fetch("/api/ai-content/compose", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json", [BACKGROUND_REQUEST_HEADER]: "1" },
							body: JSON.stringify({
								prompt: recipe.prompt,
								images: references,
								width: recipe.width ?? 768,
								height: recipe.height ?? 1024,
								landsOnClip: true,
							}),
						});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				kept?: Array<{ url: string }>;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || "Generate failed");
			if (json.status === "running" && json.jobId) {
				actions.patchAiImage(clipId, { status: "pending", jobId: json.jobId });
				(await import("../ai-recipe-jobs")).watchAiRecipes();
				return {
					ok: true,
					op,
					status: "running",
					jobId: json.jobId,
					clipId,
					nextStep:
						'Poll mcp_job_status. When it is done the still goes on this clip by itself; editor_ai_image op:"get" shows it there. Do not add the url with editor_add_media as well: the picture would be on the timeline twice.',
				};
			}
			const url = json.url ?? json.kept?.[0]?.url;
			if (!url) throw new Error("Generate finished without an image.");
			await actions.landAiImageMedia({ clipId, url });
			markMcpOwnsStore();
			return { ok: true, op, clipId, url, recipe: recipeOf(clipId) };
		}

		case "delete": {
			const clipId = clipIdOf();
			await actions.deleteAiImage(clipId);
			markMcpOwnsStore();
			return { ok: true, op, clipId, deleted: true };
		}
	}
}

/** `{ id: url }` maps arrive from MCP as loose JSON; keep only string pairs. */
function recordOfStrings(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		if (typeof raw === "string" && raw.trim()) out[key] = raw.trim();
	}
	return out;
}

const SET_TOUR_NAME_PREFIX = "Set tour";

/** Listing video from a Set: one Scene3D, room GLBs swapped at portal times. */
export async function setBuildTour(
	args: Record<string, unknown>,
	context: MediaEditorContext,
) {
	const setId = requireStr(args.setId, "setId", "set_build_tour");
	// A set kept in this browser (a guest's, or "Keep on this computer") is read here.
	const { libraryFetch } = await import("../local-library");
	const res = await libraryFetch(`/api/sets/${encodeURIComponent(setId)}`, {
		credentials: "include",
	});
	const json = (await res.json()) as {
		error?: string;
		set?: {
			name: string;
			rooms: Array<{
				id: string;
				name: string;
				glbUrl: string | null;
				originMeters: { x: number; y: number; z: number };
			}>;
			placements: Array<{
				id: string;
				kind: string;
				refId: string;
				roomId: string;
				x: number;
				y: number;
				z: number;
				rotationY: number;
				scale: number;
			}>;
			walkerAvatarId: string | null;
			startRoomId: string | null;
		};
	};
	if (!res.ok || !json.set) throw new Error(json.error || "Set not found");
	const set = json.set;
	const { buildTourPath, tourDurationSec } = await import(
		"@/lib/sets/tour-path"
	);
	const path = buildTourPath(
		{ rooms: set.rooms as never, placements: set.placements as never },
		set.startRoomId,
	);
	if (path.length === 0) {
		throw new Error("Add and bake at least one room before set_build_tour.");
	}
	const duration = Math.max(2, tourDurationSec(path));

	const store = await getStoreForMutation();
	const { sceneEngine } = await import("@actioneditor/core");
	for (const scene of sceneEngine.getAllSceneClips()) {
		if ((scene.name ?? "").startsWith(SET_TOUR_NAME_PREFIX)) {
			store.getState().deleteSceneClip(scene.id);
		}
	}

	const first = path[0];
	const scene = await editorAddScene3d({
		op: "add",
		name: `${SET_TOUR_NAME_PREFIX} ${set.name}`,
		start: 0,
		duration,
		width: 1,
		height: 1,
		x: 0.5,
		y: 0.5,
		cameraX: first.position.x,
		cameraY: first.position.y,
		cameraZ: first.position.z,
		lookAtX: first.lookAt.x,
		lookAtY: first.lookAt.y,
		lookAtZ: first.lookAt.z,
		ambient: 0.5,
	});

	let cursor = 0;
	for (const waypoint of path) {
		const room = set.rooms.find((r) => r.id === waypoint.roomId);
		if (room?.glbUrl) {
			await editorAddObject3d({
				sceneId: scene.sceneId,
				name: `${SET_TOUR_NAME_PREFIX} room ${room.name}`,
				kind: "glb",
				modelUrl: room.glbUrl,
				start: cursor,
				duration: Math.max(0.1, waypoint.durationSec),
				x: room.originMeters.x,
				y: room.originMeters.y,
				z: room.originMeters.z,
			});
		}
		cursor += waypoint.durationSec;
	}

	cursor = 0;
	const keyframes: Array<{ time: number; property: string; value: number }> =
		[];
	for (const waypoint of path) {
		keyframes.push(
			{
				time: cursor,
				property: "camera.position.x",
				value: waypoint.position.x,
			},
			{
				time: cursor,
				property: "camera.position.y",
				value: waypoint.position.y,
			},
			{
				time: cursor,
				property: "camera.position.z",
				value: waypoint.position.z,
			},
			{
				time: cursor,
				property: "camera.pointOfInterest.x",
				value: waypoint.lookAt.x,
			},
			{
				time: cursor,
				property: "camera.pointOfInterest.y",
				value: waypoint.lookAt.y,
			},
			{
				time: cursor,
				property: "camera.pointOfInterest.z",
				value: waypoint.lookAt.z,
			},
		);
		cursor += waypoint.durationSec;
	}
	await editorSetKeyframes({
		clipId: scene.sceneId,
		keyframes,
		replace: true,
	});

	if (set.walkerAvatarId) {
		const avatarRes = await fetch(
			`/api/avatars/${encodeURIComponent(set.walkerAvatarId)}`,
			{
				credentials: "include",
			},
		);
		const avatarJson = (await avatarRes.json()) as {
			avatar?: { modelUrl?: string | null };
		};
		const modelUrl = avatarJson.avatar?.modelUrl;
		if (modelUrl) {
			const walker = await editorAddObject3d({
				sceneId: scene.sceneId,
				name: `${SET_TOUR_NAME_PREFIX} walker`,
				kind: "avatar",
				modelUrl,
				start: 0,
				duration,
				x: first.position.x,
				y: first.position.y - 1.6,
				z: first.position.z,
			});
			await editorAddObject3d({
				op: "take",
				clipId: walker.clipId,
				gait: "walk",
				start: 0,
				path: path.map((w, i) => ({
					x: w.position.x,
					y: w.position.y - 1.6,
					z: w.position.z,
					t: path.slice(0, i).reduce((s, p) => s + p.durationSec, 0),
				})),
			});
		}
	}

	bumpTimelineDuration(store, duration);

	let ambientSoundId: string | null = null;
	let ambientWarning: string | undefined;
	try {
		const { SET_TOUR_AMBIENT_SOUND_ID } = await import("@/lib/sets/types");
		// Through the handler's context (the guest editor's for a guest).
		await editorAddSound(context, {
			op: "add",
			soundId: SET_TOUR_AMBIENT_SOUND_ID,
			start: 0,
			duration,
			volume: 0.28,
		});
		ambientSoundId = SET_TOUR_AMBIENT_SOUND_ID;
	} catch (e) {
		ambientWarning =
			e instanceof Error ? e.message : "Could not add interior ambient";
	}

	return {
		ok: true,
		sceneId: scene.sceneId,
		durationSec: duration,
		waypoints: path.length,
		ambientSoundId,
		...(ambientWarning ? { ambientWarning } : {}),
		nextStep: {
			tool: "editor_render_preview",
			label: "Preview the listing walkthrough",
		},
	};
}
