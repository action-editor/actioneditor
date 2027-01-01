/**
 * 3D scenes and objects.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type {
	MaterialOverride,
	Object3DClip,
	ObjectTexture,
	PrimitiveKind,
	SceneClip,
} from "@actioneditor/core";
import {
	CYCLE_ACTIONS,
	DEFAULT_OBJECT_TRANSFORM_3D,
	DEFAULT_SCENE_CAMERA,
	DEFAULT_SCENE_LIGHTS,
	DEFAULT_SCENE_VIEWPORT,
	sampleAlongPath,
	takeToClipData,
	toMono,
	visemesFromAudio,
} from "@actioneditor/core";
import { clamp01, num, requireStr, str } from "../mcp-arg-coercion";
import {
	addTrackAndGet,
	bumpTimelineDuration,
	getStoreForMutation,
	rowForNewClip,
	withTimeout,
} from "./shared";

/**
 * A 3D viewport on the canvas: the rectangle a Three.js world is drawn into,
 * plus the camera framing it.
 *
 * The viewport is 2D placement, in fractions of the canvas — it is not the size
 * of the world. The world is measured in metres, and how much of it you see is
 * the camera's business.
 */
export async function editorAddScene3d(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const { sceneEngine } = await import("@actioneditor/core");
	const op = str(args.op) || "add";

	if (op === "list") {
		return {
			ok: true,
			op,
			scenes: sceneEngine.getAllSceneClips().map((scene) => ({
				sceneId: scene.id,
				trackId: scene.trackId,
				name: scene.name,
				start: scene.startTime,
				duration: scene.duration,
				camera: scene.camera,
				lights: scene.lights,
				objectCount: sceneEngine.getObjectsForScene(scene.id).length,
			})),
		};
	}

	if (op === "remove") {
		const sceneId = requireStr(args.sceneId, "sceneId", "remove");
		if (!s().deleteSceneClip(sceneId)) {
			throw new Error(`No 3D scene "${sceneId}".`);
		}
		return { ok: true, op, sceneId };
	}

	const isUpdate = op === "update";
	if (!isUpdate && op !== "add") {
		throw new Error(`Unknown op "${op}" for editor_add_scene3d`);
	}

	/**
	 * A follow overrides where the camera aims, so it is only worth binding to
	 * something that exists — a typo'd clip id would otherwise read as a camera
	 * that silently ignores its own keyframes.
	 */
	const unbindFollow = str(args.followClipId) === "none";

	const followFromArgs = (
		base: SceneClip["camera"],
		position: { x: number; y: number; z: number },
	): SceneClip["camera"]["follow"] | undefined => {
		const clipId = str(args.followClipId);
		if (unbindFollow) return undefined;
		if (!clipId) return base.follow;

		const target = sceneEngine.getObjectClip(clipId);
		if (!target) {
			throw new Error(
				`followClipId "${clipId}" is not a 3D object. Use editor_add_object3d with op:"list" to see the objects in this scene, or pass followClipId:"none" to unbind.`,
			);
		}

		const mode = str(args.followMode) === "track" ? "track" : "aim";
		const explicit =
			args.followOffsetX !== undefined ||
			args.followOffsetY !== undefined ||
			args.followOffsetZ !== undefined;

		// A ride-along with no offset given keeps the framing the camera already
		// has, by freezing the gap between it and the target as it stands now.
		const start = target.transform.position;
		const offset =
			mode === "track"
				? {
						x: num(args.followOffsetX, explicit ? 0 : position.x - start.x),
						y: num(args.followOffsetY, explicit ? 0 : position.y - start.y),
						z: num(args.followOffsetZ, explicit ? 0 : position.z - start.z),
					}
				: undefined;

		return {
			clipId,
			mode,
			...(offset ? { offset } : {}),
			...(args.aimHeight !== undefined
				? { aimHeight: clamp01(args.aimHeight, 0.9) }
				: base.follow?.aimHeight !== undefined
					? { aimHeight: base.follow.aimHeight }
					: {}),
		};
	};

	const cameraFromArgs = (base: SceneClip["camera"]): SceneClip["camera"] => {
		const position = {
			x: num(args.cameraX, base.position.x),
			y: num(args.cameraY, base.position.y),
			z: num(args.cameraZ, base.position.z),
		};
		const follow = followFromArgs(base, position);
		const camera: {
			-readonly [K in keyof SceneClip["camera"]]: SceneClip["camera"][K];
		} = {
			...base,
			position,
			pointOfInterest: {
				x: num(args.lookAtX, base.pointOfInterest.x),
				y: num(args.lookAtY, base.pointOfInterest.y),
				z: num(args.lookAtZ, base.pointOfInterest.z),
			},
			fov: Math.max(1, num(args.fov, base.fov)),
		};
		// Assigned rather than spread: `...base` already carries any existing
		// follow, so unbinding has to remove the key, not decline to add it.
		if (follow) camera.follow = follow;
		else delete camera.follow;
		return camera;
	};

	const lightsFromArgs = (base: SceneClip["lights"]): SceneClip["lights"] => ({
		...base,
		ambient: Math.max(0, num(args.ambient, base.ambient)),
		directional: {
			...base.directional,
			color: str(args.lightColor) || base.directional.color,
			intensity: Math.max(
				0,
				num(args.lightIntensity, base.directional.intensity),
			),
			position: {
				x: num(args.lightX, base.directional.position.x),
				y: num(args.lightY, base.directional.position.y),
				z: num(args.lightZ, base.directional.position.z),
			},
		},
	});

	if (isUpdate) {
		const sceneId = requireStr(args.sceneId, "sceneId", "update");
		const existing = sceneEngine.getSceneClip(sceneId);
		if (!existing) throw new Error(`No 3D scene "${sceneId}".`);

		const background = str(args.background);
		const updated = s().updateSceneClip(sceneId, {
			startTime: num(args.start, existing.startTime),
			duration: Math.max(0.1, num(args.duration, existing.duration)),
			camera: cameraFromArgs(existing.camera),
			lights: lightsFromArgs(existing.lights),
			viewport: {
				...existing.viewport,
				position: {
					x: clamp01(args.x, existing.viewport.position.x),
					y: clamp01(args.y, existing.viewport.position.y),
				},
				scale: {
					x: Math.max(0.01, num(args.width, existing.viewport.scale.x)),
					y: Math.max(0.01, num(args.height, existing.viewport.scale.y)),
				},
				opacity: clamp01(args.opacity, existing.viewport.opacity),
			},
			...(background
				? {
						background:
							background === "transparent"
								? ("transparent" as const)
								: { color: background },
					}
				: {}),
		});
		if (!updated) throw new Error("update failed");
		return {
			ok: true,
			op,
			sceneId,
			camera: updated.camera,
			lights: updated.lights,
			viewport: updated.viewport,
		};
	}

	const { trackId, trackNote } = await rowForNewClip(store, args.trackId, "scene3d", () =>
		addTrackAndGet(store, "scene3d", 0),
	);
	const start = Math.max(0, num(args.start, 0));
	const duration = Math.max(0.1, num(args.duration, 10));
	const background = str(args.background);

	const clip = s().createSceneClip(trackId, {
		startTime: start,
		duration,
		name: str(args.name) || undefined,
		camera: cameraFromArgs(DEFAULT_SCENE_CAMERA),
		lights: lightsFromArgs(DEFAULT_SCENE_LIGHTS),
		viewport: {
			...DEFAULT_SCENE_VIEWPORT,
			position: { x: clamp01(args.x, 0.5), y: clamp01(args.y, 0.5) },
			scale: {
				x: Math.max(0.01, num(args.width, 1)),
				y: Math.max(0.01, num(args.height, 1)),
			},
			opacity: clamp01(args.opacity, 1),
		},
		...(background && background !== "transparent"
			? { background: { color: background } }
			: {}),
	});
	if (!clip) throw new Error("Failed to create the 3D scene");

	bumpTimelineDuration(store, start + duration);
	return {
		ok: true,
		op,
		sceneId: clip.id,
		trackId,
		start,
		duration,
		camera: clip.camera,
		lights: clip.lights,
		viewport: clip.viewport,
		...(trackNote ? { trackNote } : {}),
		nextStep:
			"Add objects with editor_add_object3d, passing this sceneId. Positions are metres with the ground at y = 0; a person is about 1.7 m tall. To keep the camera on someone who moves, come back with op:'update' and followClipId once the object exists.",
	};
}

/**
 * A mesh inside a scene: a primitive, a GLB from the media library, or a rigged
 * avatar.
 *
 * Everything is metres. `boundsMeters` in the result is the object's measured
 * size once the asset has loaded, which is the only way to catch a model
 * authored in centimetres before it renders as a speck.
 */
export async function editorAddObject3d(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const s = () => store.getState();
	const { sceneEngine, SceneEngine } = await import("@actioneditor/core");
	const op = str(args.op) || "add";

	if (op === "list") {
		return {
			ok: true,
			op,
			objects: sceneEngine.getAllObjectClips().map((object) => ({
				clipId: object.id,
				trackId: object.trackId,
				sceneId: object.sceneId,
				name: object.name,
				start: object.startTime,
				duration: object.duration,
				source: object.source,
				transform: object.transform,
				boundsMeters: object.boundsMeters,
				rigging: object.rigging,
				lookAt: object.lookAt,
				attachTo: object.attachTo,
				actions: object.actions,
				materials: object.materials,
				nodes: object.nodes,
				meshNames: object.meshNames,
			})),
			nextStep:
				"rigging.actions lists the verbs each character can be asked for with op:'action', and nodes/meshNames list the parts of an imported model — pull one out with node:, hide one with hideNodes:, or paint one with targetMesh:. All three are filled in once the asset loads, so an empty list means render a preview frame and read it again.",
		};
	}

	if (op === "remove") {
		const clipId = requireStr(args.clipId, "clipId", "remove");
		if (!s().deleteObject3DClip(clipId)) {
			throw new Error(`No 3D object "${clipId}".`);
		}
		return { ok: true, op, clipId };
	}

	if (op === "speech") {
		const clipId = requireStr(args.clipId, "clipId", "speech");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);
		if (existing.source.kind !== "avatar") {
			throw new Error(
				`"${clipId}" was added as kind:"${existing.source.kind}" and has no mouth to drive. Re-add it with kind:"avatar".`,
			);
		}
		if (existing.rigging && existing.rigging.lipSync === "none") {
			throw new Error(
				`"${clipId}" loaded with no VRM expressions and no mappable morph targets, so it cannot lip-sync. Use a .vrm, or a GLB whose mesh has aa/ih/ou/ee/oh morphs.`,
			);
		}

		const mediaId = str(args.mediaId);
		const url = str(args.audioUrl);
		if (!mediaId && !url) {
			throw new Error(
				"speech needs mediaId (an audio item in the library) or audioUrl. To capture a real voice, mint a recording link with account_record_link first.",
			);
		}

		let bytes: ArrayBuffer;
		if (mediaId) {
			const item = s().getMediaItem(mediaId);
			if (!item) throw new Error(`No media "${mediaId}".`);
			if (item.type !== "audio" && item.type !== "video") {
				throw new Error(
					`"${mediaId}" is ${item.type}, which carries no speech.`,
				);
			}
			if (item.blob) {
				bytes = await item.blob.arrayBuffer();
			} else if (item.originalUrl) {
				const response = await withTimeout(
					fetch(item.originalUrl),
					60_000,
					`Timed out fetching ${item.originalUrl}`,
				);
				if (!response.ok) {
					throw new Error(`Fetch failed for "${mediaId}": ${response.status}`);
				}
				bytes = await response.arrayBuffer();
			} else {
				throw new Error(
					`"${mediaId}" has no local audio to analyse. Call editor_begin so the media is hydrated.`,
				);
			}
		} else {
			const response = await withTimeout(
				fetch(url),
				60_000,
				`Timed out fetching ${url}`,
			);
			if (!response.ok)
				throw new Error(`Fetch failed for ${url}: ${response.status}`);
			bytes = await response.arrayBuffer();
		}

		const audio = new AudioContext();
		let decoded: AudioBuffer;
		try {
			decoded = await audio.decodeAudioData(bytes.slice(0));
		} finally {
			void audio.close();
		}

		const start = Math.max(0, num(args.start, existing.startTime));
		const channels: Float32Array[] = [];
		for (let i = 0; i < decoded.numberOfChannels; i++) {
			channels.push(decoded.getChannelData(i));
		}
		const visemes = visemesFromAudio(toMono(channels), decoded.sampleRate, {
			offset: start,
			...(typeof args.intensity === "number"
				? { intensity: args.intensity }
				: {}),
		});

		const updated = sceneEngine.addSpeechTurn(clipId, {
			id: `speech-${Date.now().toString(36)}`,
			start,
			duration: decoded.duration,
			visemes,
		});
		if (!updated) throw new Error("Could not attach the speech turn");
		// The engine owns speech, so tell the store to pick the change up for
		// autosave and undo rather than leaving it only in memory.
		s().updateObject3DClip(clipId, { source: updated.source });

		bumpTimelineDuration(store, start + decoded.duration);
		return {
			ok: true,
			op,
			clipId,
			start,
			duration: Number(decoded.duration.toFixed(3)),
			visemes: visemes.length,
			nextStep:
				"The mouth now moves but nothing plays: add the same audio to an audio track starting at the same time with editor_add_media, or the character mimes. Shapes are inferred from the waveform, so they read as speech in a mid or wide shot but are approximate in a tight close-up.",
		};
	}

	if (op === "take") {
		const clipId = requireStr(args.clipId, "clipId", "take");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);

		const raw = Array.isArray(args.path) ? args.path : [];
		if (raw.length < 2) {
			throw new Error(
				'take needs path[] with at least 2 points, each { x, z, y?, t? } in metres. Give a "t" on the points that have to hit a beat and the gait will pace the rest.',
			);
		}
		const waypoints = raw.map((point, i) => {
			const record = point as Record<string, unknown>;
			if (typeof record.x !== "number" || typeof record.z !== "number") {
				throw new Error(`path[${i}] needs numeric x and z (metres).`);
			}
			return {
				x: record.x,
				z: record.z,
				...(typeof record.y === "number" ? { y: record.y } : {}),
				...(typeof record.t === "number" ? { t: record.t } : {}),
			};
		});

		const gait = str(args.gait) || "walk";
		const available = existing.rigging?.actions ?? [];
		if (available.length > 0 && !available.includes(gait)) {
			throw new Error(
				`"${gait}" is not a cycle this rig has. It has: ${available.join(", ")}.`,
			);
		}

		const samples = sampleAlongPath(waypoints, {
			gait,
			startTime: num(args.start, existing.startTime),
			faceTravel: args.faceTravel !== false,
			...(typeof args.rotationY === "number"
				? { rotationY: args.rotationY }
				: {}),
		});
		const take = takeToClipData(samples, {
			...(typeof args.tolerance === "number"
				? { positionTolerance: Math.max(0.001, args.tolerance) }
				: {}),
			idPrefix: `take-${Date.now().toString(36)}`,
		});

		// A route replaces the previous one by default. Merging two paths on the
		// same character would interleave their keys and send them somewhere
		// neither route went.
		const keep = args.replace === false;
		const updated = s().updateObject3DClip(clipId, {
			keyframes: (keep
				? [...existing.keyframes, ...take.keyframes]
				: take.keyframes) as never,
			actions: keep
				? [...(existing.actions ?? []), ...take.actions]
				: take.actions,
		});
		if (!updated) throw new Error("Could not write the take");

		const last = samples[samples.length - 1];
		bumpTimelineDuration(store, last.t);
		return {
			ok: true,
			op,
			clipId,
			keyframes: take.keyframes.length,
			actions: take.actions.map((action) => ({
				clipName: action.clipName,
				start: Number(action.start.toFixed(3)),
				duration: Number((action.duration ?? 0).toFixed(3)),
			})),
			sampled: take.sampleCount,
			start: samples[0].t,
			end: last.t,
			duration: Number((last.t - samples[0].t).toFixed(3)),
			nextStep:
				"The route is position keyframes plus matching leg cycles, so do not also give this character a walk action with toX/toZ — the two would drive it from different places. To keep the camera on it, pass followClipId to editor_add_scene3d.",
		};
	}

	if (op === "action") {
		const clipId = requireStr(args.clipId, "clipId", "action");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);

		const name = requireStr(args.action, "action", "action");
		if (existing.source.kind === "primitive") {
			throw new Error(`"${clipId}" is a plain ${existing.source.primitive}: it has no limbs to move. Animate it with editor_set_keyframes.`);
		}
		const available = existing.rigging?.actions ?? [];
		const clipNames = existing.rigging?.clipNames ?? [];
		// Rigging is filled in once the asset has loaded: with none there, what it can do is not known yet.
		if (
			existing.rigging &&
			!available.includes(name) &&
			!clipNames.some((clip) => clip.toLowerCase() === name.toLowerCase())
		) {
			const all = [...available, ...clipNames];
			throw new Error(
				all.length > 0
					? `"${name}" is not something this rig can do. It has: ${all.join(", ")}.`
					: `This model cannot do "${name}": its file has no animation, and only a .vrm has the skeleton the built-in moves need. Use a .vrm character, or a .glb with its own animation.`,
			);
		}

		const from = existing.transform.position;
		const hasPath =
			typeof args.toX === "number" || typeof args.toZ === "number";
		const to = hasPath
			? { x: num(args.toX, from.x), z: num(args.toZ, from.z) }
			: undefined;
		const distance = to ? Math.hypot(to.x - from.x, to.z - from.z) : 0;
		// An in-place walk cycle covers no ground on its own, so when a
		// destination is given the duration follows from a plausible gait
		// rather than from a number the agent has to invent.
		const duration =
			typeof args.duration === "number"
				? Math.max(0.1, args.duration)
				: to && distance > 0
					? SceneEngine.gaitDuration(name, distance)
					: undefined;

		const updated = s().addObject3DAction(clipId, {
			id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
			clipName: name,
			start: Math.max(0, num(args.start, existing.startTime)),
			duration,
			// A cycle has to repeat to cover its window, and an open-ended action
			// has nothing to stop it; a timed one-shot like a wave plays once and
			// holds.
			loop:
				typeof args.loop === "boolean"
					? args.loop
					: to !== undefined || duration === undefined || CYCLE_ACTIONS.has(name),
			...(to ? { from: { x: from.x, z: from.z }, to } : {}),
		});
		if (!updated) throw new Error("Could not queue the action");

		bumpTimelineDuration(store, updated.startTime + updated.duration);
		return {
			ok: true,
			op,
			clipId,
			action: name,
			duration,
			actions: updated.actions,
			nextStep: to
				? "The walk cycle is in place and the root slides along the path, so check the pace with editor_render_preview at a couple of times."
				: "Render a frame inside the action's window with editor_render_preview. A model that had not loaded yet may turn out to have no such move: it then stands still, and op:'list' shows what it has.",
		};
	}

	const isUpdate = op === "update";
	if (!isUpdate && op !== "add") {
		throw new Error(`Unknown op "${op}" for editor_add_object3d`);
	}

	const transformFromArgs = (
		base: Object3DClip["transform"],
	): Object3DClip["transform"] => {
		const scale = num(args.scale, Number.NaN);
		const uniform = Number.isFinite(scale) ? scale : undefined;
		return {
			...base,
			position: {
				x: num(args.x, base.position.x),
				y: num(args.y, base.position.y),
				z: num(args.z, base.position.z),
			},
			rotation: {
				x: num(args.rotationX, base.rotation.x),
				y: num(args.rotationY, base.rotation.y),
				z: num(args.rotationZ, base.rotation.z),
			},
			scale: {
				x: num(args.scaleX, uniform ?? base.scale.x),
				y: num(args.scaleY, uniform ?? base.scale.y),
				z: num(args.scaleZ, uniform ?? base.scale.z),
			},
			opacity: clamp01(args.opacity, base.opacity),
		};
	};

	/**
	 * One surface edit per call, merged into the clip's list by which mesh it
	 * targets — so painting the water and then the trees leaves both, while
	 * painting the water twice replaces rather than stacks.
	 *
	 * `color` on a primitive stays a property of the shape itself; on a model
	 * it can only be an override, since the file supplies the material.
	 */
	const materialsFromArgs = (
		existing: Object3DClip,
	): Object3DClip["materials"] | undefined => {
		const textureUrl = str(args.textureUrl);
		const textureMediaId = str(args.textureMediaId);
		const target = str(args.targetMesh);
		const isPrimitive = existing.source.kind === "primitive";
		const color = str(args.color);

		const texture: ObjectTexture | undefined =
			textureUrl || textureMediaId
				? {
						...(textureMediaId ? { mediaId: textureMediaId } : {}),
						...(textureUrl ? { url: textureUrl } : {}),
						...(args.textureRepeat !== undefined
							? {
									repeat: {
										x: num(args.textureRepeat, 1),
										y: num(args.textureRepeat, 1),
									},
								}
							: {}),
						...(args.scrollX !== undefined || args.scrollY !== undefined
							? { scroll: { x: num(args.scrollX, 0), y: num(args.scrollY, 0) } }
							: {}),
						...(typeof args.textureLoop === "boolean"
							? { loop: args.textureLoop }
							: {}),
						...(args.textureOffset !== undefined
							? { offset: num(args.textureOffset, 0) }
							: {}),
					}
				: undefined;

		const override: MaterialOverride = {
			...(target ? { target } : {}),
			...(color && !isPrimitive ? { color } : {}),
			...(args.roughness !== undefined
				? { roughness: num(args.roughness, 0.6) }
				: {}),
			...(args.metalness !== undefined
				? { metalness: num(args.metalness, 0) }
				: {}),
			...(str(args.emissive) ? { emissive: str(args.emissive) } : {}),
			...(args.emissiveIntensity !== undefined
				? { emissiveIntensity: num(args.emissiveIntensity, 1) }
				: {}),
			...(texture ? { texture } : {}),
		};

		// `target` alone says which mesh, not what to do to it.
		const keys = Object.keys(override).filter((k) => k !== "target");
		if (keys.length === 0) return undefined;

		if (
			texture &&
			!target &&
			existing.meshNames &&
			existing.meshNames.length > 4
		) {
			throw new Error(
				`This model has ${existing.meshNames.length} meshes, so an untargeted texture would paint all of them. Pass targetMesh — it has: ${existing.meshNames.slice(0, 20).join(", ")}.`,
			);
		}

		const kept = (existing.materials ?? []).filter(
			(m) => (m.target ?? "") !== (override.target ?? ""),
		);
		return [...kept, override];
	};

	// "camera" / "none" / another object's clipId, so an agent can say who a
	// character is talking to without knowing the shape of the union.
	const lookAtFromArgs = (): Object3DClip["lookAt"] | undefined => {
		const raw = str(args.lookAt);
		if (!raw) return undefined;
		if (raw === "camera" || raw === "none") return raw;
		if (!sceneEngine.getObjectClip(raw)) {
			throw new Error(
				`lookAt "${raw}" is neither "camera", "none", nor the clipId of another 3D object.`,
			);
		}
		return { clipId: raw };
	};

	const attachToFromArgs = (
		existing?: Object3DClip["attachTo"],
	): Object3DClip["attachTo"] | null | undefined => {
		const raw = str(args.attachClipId);
		const boneArg = str(args.attachBone);
		if (!raw && !boneArg && args.attachClipId == null) return undefined;
		if (raw === "none" || raw === "") return null;
		const clipId = raw || existing?.clipId;
		if (!clipId) {
			throw new Error(
				'attachClipId is the clipId of the character whose hand should hold this object, or "none" to detach.',
			);
		}
		if (!sceneEngine.getObjectClip(clipId)) {
			throw new Error(
				`attachClipId "${clipId}" is not the clipId of another 3D object.`,
			);
		}
		if (str(args.clipId) && clipId === str(args.clipId)) {
			throw new Error("A 3D object cannot attach to itself.");
		}
		const bone = boneArg || existing?.bone;
		return { clipId, ...(bone ? { bone } : {}) };
	};

	/**
	 * Recolours a primitive, changes its shape, or swaps the model on an
	 * existing object. Doing that by remove-and-re-add would mint a new clipId
	 * and drop the speech turns, actions and keyframes hanging off the old one.
	 * Returns undefined when the args say nothing about the source.
	 */
	const sourceFromArgs = (
		existing: Object3DClip["source"],
	): Object3DClip["source"] | undefined => {
		const primitive = str(args.primitive);
		const color = str(args.color);
		const mediaId = str(args.mediaId);
		const modelUrl = str(args.modelUrl);
		const kind = str(args.kind) || existing.kind;

		if (kind === "primitive") {
			if (existing.kind === "primitive") {
				if (!primitive && !color) return undefined;
				return {
					kind: "primitive",
					primitive: (primitive || existing.primitive) as PrimitiveKind,
					color: color || existing.color,
				};
			}
			return {
				kind: "primitive",
				primitive: (primitive || "box") as PrimitiveKind,
				color: color || "#4f9cf9",
			};
		}

		// A model swap replaces the reference outright: inheriting the old url
		// alongside a new mediaId leaves two answers to "which file is this".
		const swapping = Boolean(mediaId || modelUrl);
		if (!swapping && kind === existing.kind) return undefined;
		const nextMediaId = swapping
			? mediaId
			: existing.kind === "primitive"
				? ""
				: (existing.mediaId ?? "");
		const nextUrl = swapping
			? modelUrl
			: existing.kind === "primitive"
				? ""
				: (existing.url ?? "");
		if (!nextMediaId && !nextUrl) {
			throw new Error(
				`kind:"${kind}" needs a model — pass mediaId (import a .glb/.gltf/.vrm first) or modelUrl.`,
			);
		}
		return {
			kind: kind === "avatar" ? "avatar" : "glb",
			...(nextMediaId ? { mediaId: nextMediaId } : {}),
			...(nextUrl ? { url: nextUrl } : {}),
			// Keep the lines this character has already been given, unless they
			// are being turned into something that cannot speak.
			...(kind === "avatar" && existing.kind === "avatar" && existing.speech
				? { speech: existing.speech }
				: {}),
		};
	};

	if (isUpdate) {
		const clipId = requireStr(args.clipId, "clipId", "update");
		const existing = sceneEngine.getObjectClip(clipId);
		if (!existing) throw new Error(`No 3D object "${clipId}".`);

		const lookAt = lookAtFromArgs();
		const attachTo = attachToFromArgs(existing.attachTo);
		const source = sourceFromArgs(existing.source);
		const materials = materialsFromArgs(existing);
		const updated = s().updateObject3DClip(clipId, {
			sceneId: str(args.sceneId) || existing.sceneId,
			name: str(args.name) || existing.name,
			startTime: num(args.start, existing.startTime),
			duration: Math.max(0.1, num(args.duration, existing.duration)),
			transform: transformFromArgs(existing.transform),
			...(lookAt !== undefined ? { lookAt } : {}),
			...(attachTo === null
				? { attachTo: undefined }
				: attachTo
					? { attachTo }
					: {}),
			...(materials ? { materials } : {}),
			// The measurements describe the asset that was there before, so a
			// swap has to clear them rather than report the old model's size and
			// rig until the new one happens to load.
			...(source
				? { source, boundsMeters: undefined, rigging: undefined }
				: {}),
		});
		if (!updated) throw new Error("update failed");
		return {
			ok: true,
			op,
			clipId,
			sceneId: updated.sceneId,
			source: updated.source,
			transform: updated.transform,
			lookAt: updated.lookAt,
			attachTo: updated.attachTo,
			materials: updated.materials,
			boundsMeters: updated.boundsMeters,
			...(source
				? {
						nextStep:
							"The source changed, so boundsMeters and rigging are cleared until the new asset loads. Render a frame with editor_render_preview, then read them back with op:'list'.",
					}
				: {}),
		};
	}

	// Falling back to the only scene is the common case — one world, several
	// objects — and it keeps an agent from having to call editor_state first.
	const scenes = sceneEngine.getAllSceneClips();
	const sceneId =
		str(args.sceneId) || (scenes.length === 1 ? scenes[0].id : "");
	if (!sceneId) {
		throw new Error(
			scenes.length === 0
				? "There is no 3D scene to put this object in. Call editor_add_scene3d first."
				: `sceneId is required: this project has ${scenes.length} scenes (${scenes.map((sc) => sc.id).join(", ")}).`,
		);
	}
	const scene = sceneEngine.getSceneClip(sceneId);
	if (!scene) throw new Error(`No 3D scene "${sceneId}".`);

	const mediaId = str(args.mediaId);
	const url = str(args.modelUrl);
	const kind = str(args.kind) || (mediaId || url ? "glb" : "primitive");

	let source: Object3DClip["source"];
	if (kind === "primitive") {
		source = {
			kind: "primitive",
			primitive: (str(args.primitive) || "box") as PrimitiveKind,
			color: str(args.color) || "#4f9cf9",
		};
	} else {
		if (!mediaId && !url) {
			throw new Error(
				`kind:"${kind}" needs a model — pass mediaId (import a .glb/.gltf/.vrm first) or modelUrl.`,
			);
		}
		const node = str(args.node);
		const hideNodes = Array.isArray(args.hideNodes)
			? args.hideNodes.map((n) => String(n)).filter(Boolean)
			: [];
		if (kind === "avatar" && (node || hideNodes.length > 0)) {
			throw new Error(
				'node/hideNodes take apart a set, so they need kind:"glb". An avatar is instanced whole because its rig and mouth are the point of it.',
			);
		}
		source = {
			kind: kind === "avatar" ? "avatar" : "glb",
			...(mediaId ? { mediaId } : {}),
			...(url ? { url } : {}),
			...(node ? { node } : {}),
			...(hideNodes.length > 0 ? { hiddenNodes: hideNodes } : {}),
		};
	}

	const { trackId, trackNote } = await rowForNewClip(store, args.trackId, "object3d", () =>
		addTrackAndGet(store, "object3d", 0),
	);
	// Defaulting the span to the scene's is what makes "put a car in the shot"
	// one call: an object outside its scene's window renders nothing.
	const start = Math.max(0, num(args.start, scene.startTime));
	const duration = Math.max(0.1, num(args.duration, scene.duration));

	const lookAt = lookAtFromArgs();
	const attachTo = attachToFromArgs();
	const clip = s().createObject3DClip(trackId, sceneId, source, {
		startTime: start,
		duration,
		name: str(args.name) || undefined,
		transform: transformFromArgs(DEFAULT_OBJECT_TRANSFORM_3D),
		...(lookAt !== undefined ? { lookAt } : {}),
		...(attachTo ? { attachTo } : {}),
	});
	if (!clip) throw new Error("Failed to create the 3D object");

	// Surfaces are read off the finished clip, so the mesh-count guard sees the
	// object it is about to paint rather than the arguments that made it.
	const materials = materialsFromArgs(clip);
	if (materials) s().updateObject3DClip(clip.id, { materials });

	bumpTimelineDuration(store, start + duration);
	return {
		ok: true,
		op,
		clipId: clip.id,
		trackId,
		sceneId,
		start,
		duration,
		source: clip.source,
		transform: clip.transform,
		lookAt: clip.lookAt,
		attachTo: clip.attachTo,
		materials,
		...(trackNote ? { trackNote } : {}),
		nextStep:
			"Render a frame with editor_render_preview to see it, then read boundsMeters from editor_add_object3d op:list — a model authored in another unit will measure wrong and needs scale, not position. The same listing reports nodes/meshNames, which is how a set gets taken apart or one of its surfaces painted.",
	};
}
