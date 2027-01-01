/**
 * scene3d-renderer.ts — the one Three.js renderer behind `scene3d` tracks.
 *
 * Both the editor preview and `VideoEngine.renderFrame` call this, so what an
 * export encodes is what the preview drew. There is no bake: objects appear,
 * disappear and keyframe independently on the timeline, so each frame
 * re-evaluates which objects exist and where they are before rendering.
 *
 * `renderer.render()` is synchronous and never scheduled on
 * `requestAnimationFrame`, which is what lets the headless cloud worker drive
 * it one frame at a time.
 */

import * as THREE from "three";
import {
	sceneEngine,
	type MaterialOverride,
	type Object3DClip,
	type ObjectTexture,
	type PrimitiveKind,
	type SceneClip,
	type Transform3D,
} from "@actioneditor/core";
import { noteInEngine } from "../../stores/project-store";
import { CharacterInstance } from "./character-instance";
import { fetchModelBuffer, resolveObjectSourceUrl } from "./scene3d-asset-cache";
import {
	loadTexture,
	seekVideoTexture,
	type TextureEntry,
	textureKey,
} from "./scene3d-texture-cache";

const DEG = Math.PI / 180;

/** Clamp so a scrub jump does not fast-forward an animation mixer by minutes. */
const MAX_DELTA_SEC = 0.25;

/** A surface being scrolled or played, revisited each frame. */
interface LiveSurface {
	material: THREE.MeshStandardMaterial;
	entry: TextureEntry;
	spec: ObjectTexture;
}

interface ObjectEntry {
	root: THREE.Object3D;
	character?: CharacterInstance;
	/** Identity of the source that produced `root`, so a swap rebuilds it. */
	sourceKey: string;
	/** The asset's authored size, before this clip's scale is applied. */
	boundsMeters: THREE.Vector3;
	/**
	 * The scale the reported bounds were measured at, or null before the first
	 * report. Rescaling is the whole point of reading the bounds — "0.05 m, so
	 * scale it 100×" — so the answer has to change when the scale does, or the
	 * check afterwards keeps returning the size that prompted the change.
	 */
	reportedScale: THREE.Vector3 | null;
	/** Identity of the applied material overrides, so an edit re-applies them. */
	materialKey: string;
	/** Textures that have to be advanced per frame: scrolled or seeked. */
	surfaces: LiveSurface[];
	/** Child names from the file, reported once so a set can be taken apart. */
	nodes: string[];
	meshNames: string[];
	nodesReported: boolean;
}

function sourceKeyOf(clip: Object3DClip): string {
	const source = clip.source;
	if (source.kind === "primitive") {
		return `primitive:${source.primitive}:${source.color}`;
	}
	if (source.kind === "glb" && (source.node || source.hiddenNodes?.length)) {
		return `glb:${source.url ?? source.mediaId ?? ""}:${source.node ?? ""}:${(
			source.hiddenNodes ?? []
		).join(",")}`;
	}
	return `${source.kind}:${source.url ?? source.mediaId ?? ""}`;
}

function primitiveGeometry(kind: PrimitiveKind): THREE.BufferGeometry {
	switch (kind) {
		case "sphere":
			return new THREE.SphereGeometry(0.5, 32, 16);
		case "plane":
			return new THREE.PlaneGeometry(1, 1);
		case "cylinder":
			return new THREE.CylinderGeometry(0.5, 0.5, 1, 32);
		case "cone":
			return new THREE.ConeGeometry(0.5, 1, 32);
		default:
			return new THREE.BoxGeometry(1, 1, 1);
	}
}

function applyTransform(root: THREE.Object3D, transform: Transform3D): void {
	root.position.set(
		transform.position.x - transform.anchor.x,
		transform.position.y - transform.anchor.y,
		transform.position.z - transform.anchor.z,
	);
	root.rotation.set(
		transform.rotation.x * DEG,
		transform.rotation.y * DEG,
		transform.rotation.z * DEG,
	);
	root.scale.set(transform.scale.x, transform.scale.y, transform.scale.z);

	if (transform.opacity < 1) {
		root.traverse((obj) => {
			const mesh = obj as THREE.Mesh;
			if (!mesh.isMesh) return;
			const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
			for (const material of materials) {
				material.transparent = true;
				material.opacity = transform.opacity;
			}
		});
	}
}

/** Every named child of a loaded file, and which of them are meshes. */
function collectNodeNames(root: THREE.Object3D): {
	nodes: string[];
	meshNames: string[];
} {
	const nodes: string[] = [];
	const meshNames: string[] = [];
	root.traverse((child) => {
		if (!child.name || child === root) return;
		nodes.push(child.name);
		if ((child as THREE.Mesh).isMesh) meshNames.push(child.name);
	});
	return { nodes, meshNames };
}

/**
 * Pulls one child out of a loaded file as a standalone object.
 *
 * The node keeps the place the file gave it — baked into an inner wrapper —
 * so an extracted prop sits where the set put it and the clip's own transform
 * reads as "nudge it from there" rather than "teleport it to the origin".
 */
function extractNode(root: THREE.Object3D, name: string): THREE.Object3D | null {
	const found = root.getObjectByName(name);
	if (!found) return null;

	found.updateWorldMatrix(true, false);
	const placed = found.clone(true);
	placed.position.set(0, 0, 0);
	placed.rotation.set(0, 0, 0);
	placed.scale.set(1, 1, 1);
	placed.applyMatrix4(found.matrixWorld);

	const wrapper = new THREE.Group();
	wrapper.name = name;
	wrapper.add(placed);
	return wrapper;
}

function materialsOf(root: THREE.Object3D): Array<{
	mesh: THREE.Mesh;
	material: THREE.MeshStandardMaterial;
}> {
	const out: Array<{ mesh: THREE.Mesh; material: THREE.MeshStandardMaterial }> = [];
	root.traverse((child) => {
		const mesh = child as THREE.Mesh;
		if (!mesh.isMesh) return;
		const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
		for (const material of list) {
			if ((material as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
				out.push({ mesh, material: material as THREE.MeshStandardMaterial });
			}
		}
	});
	return out;
}

/** Identity of the overrides, so they are re-applied only when they change. */
function materialKeyOf(clip: Object3DClip): string {
	return JSON.stringify(clip.materials ?? []);
}

/**
 * Where a character is being driven live, while a take is recording.
 *
 * This is the one place the scene is not a function of the timeline, and it
 * exists only between pressing record and pressing stop: the performer needs
 * to see themselves move before there are any keyframes to move them. It is
 * cleared when the take ends, at which point the keyframes it produced take
 * over and the scene goes back to being time-addressable.
 */
const livePoses = new Map<
  string,
  { position: { x: number; y: number; z: number }; rotationY: number }
>();

export function setLivePose(
	clipId: string,
	pose: { position: { x: number; y: number; z: number }; rotationY: number } | null,
): void {
	if (pose) livePoses.set(clipId, pose);
	else livePoses.delete(clipId);
}

function applyLivePose(
	root: THREE.Object3D,
	clipId: string,
): void {
	const pose = livePoses.get(clipId);
	if (!pose) return;
	root.position.set(pose.position.x, pose.position.y, pose.position.z);
	root.rotation.y = (pose.rotationY * Math.PI) / 180;
}

function findNamedBone(root: THREE.Object3D, wanted: string): THREE.Object3D | null {
	const short = wanted.replace(/^mixamorig:/i, "");
	const needles = [wanted, short, `mixamorig:${short}`];
	let found: THREE.Object3D | null = null;
	root.traverse((obj) => {
		if (found) return;
		const name = obj.name || "";
		if (needles.some((n) => name === n || name.endsWith(n))) found = obj;
	});
	return found;
}

/**
 * A point up the target's body to aim at. An object's origin is at its feet,
 * so aiming at the origin puts a face in the top of frame and stares at the
 * floor; `height` is the fraction of its own height to look at instead.
 */
function aimPointOf(object: ObjectEntry, height: number): THREE.Vector3 {
	const point = new THREE.Vector3();
	object.root.getWorldPosition(point);
	point.y += object.boundsMeters.y * object.root.scale.y * height;
	return point;
}

interface SceneEntry {
	scene: THREE.Scene;
	camera: THREE.PerspectiveCamera;
	ambient: THREE.AmbientLight;
	directional: THREE.DirectionalLight;
	objects: Map<string, ObjectEntry>;
	/** Reusable look-at anchors so retargeting does not allocate per frame. */
	lookAtTargets: Map<string, THREE.Object3D>;
}

export class Scene3DRenderer {
	private renderer: THREE.WebGLRenderer;
	private canvas: HTMLCanvasElement;
	private scenes = new Map<string, SceneEntry>();
	/** Loads in flight, so a slow GLB is requested once, not once per frame. */
	private loading = new Map<string, Promise<void>>();
	private lastTime: number | null = null;

	constructor() {
		this.canvas = document.createElement("canvas");
		this.canvas.width = 16;
		this.canvas.height = 16;
		this.renderer = new THREE.WebGLRenderer({
			canvas: this.canvas,
			alpha: true,
			premultipliedAlpha: false,
			antialias: true,
			// Required: the compositor reads the canvas back after the draw call
			// rather than presenting it, and without this the buffer is cleared.
			preserveDrawingBuffer: true,
		});
		this.renderer.setClearColor(0x000000, 0);
		this.renderer.outputColorSpace = THREE.SRGBColorSpace;
		// r152+ defaults to ACESFilmicToneMapping, which greys a photo albedo
		// relative to the source still. The TRELLIS bake already carries light.
		this.renderer.toneMapping = THREE.NoToneMapping;
	}

	/**
	 * Renders `sceneClip` at `time` and returns the canvas to composite.
	 *
	 * Awaits any model still loading so an export frame never silently omits an
	 * object that the preview shows. Returns null when there is nothing to draw.
	 */
	async render(
		sceneClip: SceneClip,
		objects: Object3DClip[],
		time: number,
		width: number,
		height: number,
	): Promise<HTMLCanvasElement | null> {
		if (width <= 0 || height <= 0) return null;

		const entry = this.ensureScene(sceneClip);
		await this.syncObjects(entry, objects);

		const delta =
			this.lastTime === null
				? 0
				: Math.min(Math.max(time - this.lastTime, 0), MAX_DELTA_SEC);
		this.lastTime = time;

		this.applyLights(entry, sceneClip, time);
		this.applyBackground(entry, sceneClip);
		this.applyCamera(entry, sceneClip, time, width, height);

		for (const clip of objects) {
			const object = entry.objects.get(clip.id);
			if (!object) continue;
			applyTransform(object.root, sceneEngine.getObjectTransformAtTime(clip, time));
			applyLivePose(object.root, clip.id);
			this.reportBounds(clip, object);
			this.driveCharacter(entry, object, clip, time, delta);
			await this.applyMaterials(clip, object);
			// Awaited: a video surface that has not finished seeking would be
			// encoded showing the previous frame, or black at a clip's start.
			await this.advanceSurfaces(clip, object, time);
		}

		// After characters are posed so a held prop follows the hand, not the
		// rest pose the skeleton had before the walk/lift clip ran.
		this.applyAttachments(entry, objects);

		// After the objects have been posed, so a follow frames where a walking
		// character actually got to rather than where their clip transform says.
		this.applyFollow(entry, sceneClip);

		if (
			this.canvas.width !== width ||
			this.canvas.height !== height
		) {
			this.renderer.setSize(width, height, false);
		}
		entry.camera.aspect = width / height;
		entry.camera.updateProjectionMatrix();

		this.renderer.render(entry.scene, entry.camera);
		return this.canvas;
	}

	private ensureScene(sceneClip: SceneClip): SceneEntry {
		const existing = this.scenes.get(sceneClip.id);
		if (existing) return existing;

		const scene = new THREE.Scene();
		const ambient = new THREE.AmbientLight(0xffffff, 1);
		const directional = new THREE.DirectionalLight(0xffffff, 1);
		scene.add(ambient, directional);

		const entry: SceneEntry = {
			scene,
			camera: new THREE.PerspectiveCamera(45, 1, 0.1, 1000),
			ambient,
			directional,
			objects: new Map(),
			lookAtTargets: new Map(),
		};
		this.scenes.set(sceneClip.id, entry);
		return entry;
	}

	private applyLights(entry: SceneEntry, sceneClip: SceneClip, time: number): void {
		const lights = sceneEngine.getSceneLightsAtTime(sceneClip, time);
		entry.ambient.intensity = lights.ambient;
		entry.directional.intensity = lights.directional.intensity;
		entry.directional.color.set(lights.directional.color);
		entry.directional.position.set(
			lights.directional.position.x,
			lights.directional.position.y,
			lights.directional.position.z,
		);
	}

	private applyBackground(entry: SceneEntry, sceneClip: SceneClip): void {
		if (sceneClip.background === "transparent") {
			entry.scene.background = null;
			this.renderer.setClearAlpha(0);
			return;
		}
		entry.scene.background = new THREE.Color(sceneClip.background.color);
		this.renderer.setClearAlpha(1);
	}

	private applyCamera(
		entry: SceneEntry,
		sceneClip: SceneClip,
		time: number,
		width: number,
		height: number,
	): void {
		const camera = sceneEngine.getSceneCameraAtTime(sceneClip, time);
		entry.camera.fov = camera.fov;
		entry.camera.near = camera.near;
		entry.camera.far = camera.far;
		entry.camera.aspect = width / height;
		entry.camera.position.set(
			camera.position.x,
			camera.position.y,
			camera.position.z,
		);
		entry.camera.lookAt(
			camera.pointOfInterest.x,
			camera.pointOfInterest.y,
			camera.pointOfInterest.z,
		);
		entry.camera.updateProjectionMatrix();
	}

	/** Adds meshes for newly active clips and drops ones that left the timeline. */
	private async syncObjects(
		entry: SceneEntry,
		objects: Object3DClip[],
	): Promise<void> {
		const wanted = new Set(objects.map((o) => o.id));
		for (const [clipId, object] of entry.objects) {
			if (wanted.has(clipId)) continue;
			object.character?.dispose();
			entry.scene.remove(object.root);
			entry.objects.delete(clipId);
		}

		await Promise.all(
			objects.map(async (clip) => {
				const existing = entry.objects.get(clip.id);
				if (existing && existing.sourceKey === sourceKeyOf(clip)) return;
				if (existing) {
					existing.character?.dispose();
					entry.scene.remove(existing.root);
					entry.objects.delete(clip.id);
				}
				await this.loadObject(entry, clip);
			}),
		);
	}

	private async loadObject(entry: SceneEntry, clip: Object3DClip): Promise<void> {
		const key = `${clip.id}:${sourceKeyOf(clip)}`;
		const inFlight = this.loading.get(key);
		if (inFlight) return inFlight;

		const task = (async () => {
			try {
				const built = await this.buildObject(clip);
				if (!built) return;
				entry.scene.add(built.root);
				entry.objects.set(clip.id, built);
				this.reportBounds(clip, built);
			} catch (error) {
				console.warn(`[Scene3DRenderer] Failed to load object ${clip.id}`, error);
			} finally {
				this.loading.delete(key);
			}
		})();

		this.loading.set(key, task);
		return task;
	}

	private async buildObject(clip: Object3DClip): Promise<ObjectEntry | null> {
		const source = clip.source;
		const sourceKey = sourceKeyOf(clip);

		if (source.kind === "primitive") {
			const mesh = new THREE.Mesh(
				primitiveGeometry(source.primitive),
				new THREE.MeshStandardMaterial({
					color: new THREE.Color(source.color),
					roughness: 0.6,
					metalness: 0.05,
				}),
			);
			return {
				root: mesh,
				sourceKey,
				boundsMeters: new THREE.Box3()
					.setFromObject(mesh)
					.getSize(new THREE.Vector3()),
				reportedScale: null,
				materialKey: "",
				surfaces: [],
				nodes: [],
				meshNames: [],
				nodesReported: false,
			};
		}

		const url = resolveObjectSourceUrl(source);
		if (!url) return null;
		const buffer = await fetchModelBuffer(url);
		const character = await CharacterInstance.load(url, buffer, { facesFront: clip.facesFront });

		if (source.kind === "avatar") {
			character.playIdleIfAvailable();
		}

		// Read the file's parts before anything is pulled out of it, so what is
		// reported is what the file offers rather than what is left.
		const { nodes, meshNames } = collectNodeNames(character.root);

		let root: THREE.Object3D = character.root;
		let extracted: CharacterInstance | undefined = character;
		if (source.kind === "glb" && source.node) {
			const node = extractNode(character.root, source.node);
			if (!node) {
				throw new Error(
					`"${source.node}" is not a node in this model. It has: ${nodes.slice(0, 40).join(", ")}`,
				);
			}
			root = node;
			// The extracted subtree is a clone, so the animation mixer bound to
			// the original would drive a tree that is no longer on screen.
			extracted = undefined;
		}

		if (source.kind === "glb" && source.hiddenNodes?.length) {
			for (const name of source.hiddenNodes) {
				const hidden = root.getObjectByName(name);
				if (hidden) hidden.visible = false;
			}
		}

		return {
			root,
			character: extracted,
			sourceKey,
			boundsMeters: new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()),
			reportedScale: null,
			materialKey: "",
			surfaces: [],
			nodes,
			meshNames,
			nodesReported: false,
		};
	}

	/**
	 * Lays the clip's surface overrides over whatever the asset shipped with.
	 *
	 * Runs when the overrides change rather than per frame: recolouring is a
	 * one-off, and the per-frame part — scrolling and video seeking — is
	 * collected into `surfaces` for the frame loop to advance.
	 */
	private async applyMaterials(
		clip: Object3DClip,
		object: ObjectEntry,
	): Promise<void> {
		const key = materialKeyOf(clip);
		if (object.materialKey === key) return;
		object.materialKey = key;
		object.surfaces = [];

		const overrides = clip.materials ?? [];
		if (overrides.length === 0) return;

		for (const { mesh, material } of materialsOf(object.root)) {
			for (const override of overrides) {
				if (override.target && override.target !== mesh.name) continue;

				if (override.color) material.color.set(override.color);
				if (override.roughness !== undefined) material.roughness = override.roughness;
				if (override.metalness !== undefined) material.metalness = override.metalness;
				if (override.emissive) material.emissive.set(override.emissive);
				if (override.emissiveIntensity !== undefined) {
					material.emissiveIntensity = override.emissiveIntensity;
				}

				if (override.texture && textureKey(override.texture)) {
					const entry = await loadTexture(override.texture);
					if (!entry) continue;
					// Three multiplies the map by the material colour, and a
					// primitive's default is a blue — which would tint a water
					// video blue. A texture with no colour asked for shows as
					// itself.
					if (!override.color) material.color.set("#ffffff");
					// Two meshes sharing one image must be able to tile it
					// differently, so each gets its own view of it. A video
					// texture is not cloned: the copy would carry the same
					// element without the wiring that uploads its frames.
					const map = entry.video ? entry.texture : entry.texture.clone();
					map.wrapS = THREE.RepeatWrapping;
					map.wrapT = THREE.RepeatWrapping;
					const repeat = override.texture.repeat;
					if (repeat) map.repeat.set(repeat.x, repeat.y);
					map.needsUpdate = true;
					material.map = map;
					material.needsUpdate = true;
					object.surfaces.push({
						material,
						entry: { texture: map, video: entry.video },
						spec: override.texture,
					});
				}
			}
		}
	}

	/**
	 * Advances the surfaces that are not still: scrolls UVs and puts every
	 * video texture on the moment being drawn.
	 *
	 * Both are computed from the clip's own elapsed time rather than from a
	 * frame counter, so the same timeline second always looks the same.
	 */
	private async advanceSurfaces(
		clip: Object3DClip,
		object: ObjectEntry,
		time: number,
	): Promise<void> {
		if (object.surfaces.length === 0) return;
		const local = Math.max(0, time - clip.startTime);

		for (const surface of object.surfaces) {
			const scroll = surface.spec.scroll;
			if (scroll) {
				surface.entry.texture.offset.set(local * scroll.x, local * scroll.y);
			}
			if (surface.entry.video) {
				await seekVideoTexture(surface.entry, surface.spec, local);
			}
		}
	}

	/**
	 * Writes the measured size and rig capabilities back onto the clip. This is
	 * how the inspector and `editor_add_object3d` can tell an agent that its
	 * "building" loaded 2 cm tall, or that a mesh has no mouth to lip-sync.
	 */
	private reportBounds(clip: Object3DClip, object: ObjectEntry): void {
		const scale = clip.transform.scale;
		if (
			object.reportedScale?.x === scale.x &&
			object.reportedScale.y === scale.y &&
			object.reportedScale.z === scale.z
		) {
			return;
		}
		object.reportedScale = new THREE.Vector3(scale.x, scale.y, scale.z);
		const first = !object.nodesReported;
		object.nodesReported = true;
		const report = () => {
			sceneEngine.updateObjectClip(clip.id, {
				boundsMeters: {
					x: object.boundsMeters.x * scale.x,
					y: object.boundsMeters.y * scale.y,
					z: object.boundsMeters.z * scale.z,
				},
				rigging: object.character?.rigging,
				bodyProfile: object.character?.bodyProfile,
				...(first ? { nodes: object.nodes, meshNames: object.meshNames } : {}),
			});
		};
		// The first follows from the model's being read, and nobody did that. A
		// later one follows from an edit of the scale, and is part of it.
		if (first) noteInEngine("engine:object3dClips", report);
		else report();
	}

	/**
	 * Applies this frame's mouth, body clip and gaze.
	 *
	 * Speech is timed off the active turn's own clock, not the object's, so a
	 * character stays in the shot with a closed mouth while the other one talks.
	 */
	private driveCharacter(
		entry: SceneEntry,
		object: ObjectEntry,
		clip: Object3DClip,
		time: number,
		delta: number,
	): void {
		const character = object.character;
		if (!character) return;

		if (clip.source.kind === "avatar") {
			character.setViseme(sceneEngine.getVisemeAtTime(clip, time));
		}

		this.applyActions(character, clip, time);
		this.applyLookAt(entry, character, clip);
		character.update(delta, time);
	}

	private applyActions(
		character: CharacterInstance,
		clip: Object3DClip,
		time: number,
	): void {
		const actions = clip.actions;
		if (!actions || actions.length === 0) {
			character.poseIdleAt(time);
			return;
		}

		// Last one to have started and not yet finished: actions queued later
		// take over, so "walk in, then wave" does not stay walking.
		const active = [...actions]
			.sort((a, b) => a.start - b.start)
			.filter(
				(action) =>
					time >= action.start &&
					(action.duration === undefined ||
						time < action.start + action.duration),
			)
			.pop();
		if (!active) {
			// Back to standing, or the character freezes mid-wave for the rest
			// of the shot — `clampWhenFinished` holds the last pose.
			character.poseIdleAt(time);
			return;
		}

		// The name may be a clip out of the file or a canonical verb; a rig that
		// has neither keeps standing rather than snapping to its T-pose. The
		// pose is taken from how far into the action's own window we are, so a
		// frame looks the same however the playhead arrived at it.
		character.poseAt(
			character.resolveClipByName(active.clipName) ??
				character.resolveAction(active.clipName),
			time - active.start,
			active.loop,
			active.duration,
		);

		// Most locomotion cycles are authored in place, so the ground travel is
		// ours to do: slide the root along the path over the action's window.
		if (active.from && active.to && active.duration) {
			const progress = Math.min(
				1,
				Math.max(0, (time - active.start) / active.duration),
			);
			character.root.position.x =
				active.from.x + (active.to.x - active.from.x) * progress;
			character.root.position.z =
				active.from.z + (active.to.z - active.from.z) * progress;
			character.root.rotation.y = Math.atan2(
				active.to.x - active.from.x,
				active.to.z - active.from.z,
			);
		}
	}

	private applyLookAt(
		entry: SceneEntry,
		character: CharacterInstance,
		clip: Object3DClip,
	): void {
		const lookAt = clip.lookAt;
		if (lookAt === undefined || lookAt === "camera") {
			character.setLookAtTarget(entry.camera);
			return;
		}
		if (lookAt === "none") {
			character.setLookAtTarget(null);
			return;
		}

		const other = entry.objects.get(lookAt.clipId);
		if (!other) {
			character.setLookAtTarget(null);
			return;
		}

		// Aim at the other character's head rather than their origin, which sits
		// at the feet — otherwise a two-shot has both people looking at the floor.
		let anchor = entry.lookAtTargets.get(clip.id);
		if (!anchor) {
			anchor = new THREE.Object3D();
			entry.scene.add(anchor);
			entry.lookAtTargets.set(clip.id, anchor);
		}
		anchor.position.copy(aimPointOf(other, 0.9));
		character.setLookAtTarget(anchor);
	}

	/**
	 * Keeps the camera on a moving target.
	 *
	 * Runs after the objects are posed, so it reads where the character ended
	 * up — including the ground slide a walk action applies to the root, which
	 * is invisible in the clip's own transform. Following the transform instead
	 * would leave the camera watching the spot someone started from.
	 */
	private applyFollow(entry: SceneEntry, sceneClip: SceneClip): void {
		const follow = sceneClip.camera.follow;
		if (!follow) return;
		const target = entry.objects.get(follow.clipId);
		if (!target) return;

		const aim = aimPointOf(target, follow.aimHeight ?? 0.9);
		if (follow.mode === "track") {
			const offset = follow.offset ?? { x: 0, y: 0, z: 0 };
			entry.camera.position.set(
				target.root.position.x + offset.x,
				target.root.position.y + offset.y,
				target.root.position.z + offset.z,
			);
		}
		entry.camera.lookAt(aim);
		entry.camera.updateProjectionMatrix();
	}

	private applyAttachments(entry: SceneEntry, objects: Object3DClip[]): void {
		for (const clip of objects) {
			const attach = clip.attachTo;
			if (!attach?.clipId) continue;
			const held = entry.objects.get(clip.id);
			const holder = entry.objects.get(attach.clipId);
			if (!held || !holder || holder === held) continue;
			const bone = findNamedBone(holder.root, attach.bone || "RightHand");
			if (!bone) continue;
			bone.updateWorldMatrix(true, false);
			const pos = new THREE.Vector3();
			const quat = new THREE.Quaternion();
			bone.getWorldPosition(pos);
			bone.getWorldQuaternion(quat);
			const offset = new THREE.Vector3(0, 0.04, 0.02).applyQuaternion(quat);
			held.root.position.copy(pos).add(offset);
			held.root.quaternion.copy(quat);
		}
	}

	/** Drops one scene's world, e.g. when its clip is deleted. */
	disposeScene(sceneId: string): void {
		const entry = this.scenes.get(sceneId);
		if (!entry) return;
		for (const object of entry.objects.values()) {
			object.character?.dispose();
			entry.scene.remove(object.root);
		}
		entry.objects.clear();
		entry.lookAtTargets.clear();
		this.scenes.delete(sceneId);
	}

	/**
	 * The object under a point of a scene's picture, nearest the camera first,
	 * or null. `u`/`v` are fractions of the picture from its top-left. Reads the
	 * world as it was last rendered (camera, poses), which for a paused preview
	 * is the frame on screen; a scene never rendered has nothing to hit.
	 */
	pick(sceneId: string, u: number, v: number, objectIds: readonly string[]): string | null {
		const entry = this.scenes.get(sceneId);
		if (!entry) return null;
		entry.scene.updateMatrixWorld(true);
		const ray = new THREE.Raycaster();
		ray.setFromCamera(new THREE.Vector2(u * 2 - 1, 1 - v * 2), entry.camera);
		let best: { id: string; distance: number } | null = null;
		for (const id of objectIds) {
			const object = entry.objects.get(id);
			if (!object || !object.root.visible) continue;
			const hit = ray.intersectObject(object.root, true)[0];
			if (hit && (!best || hit.distance < best.distance)) best = { id, distance: hit.distance };
		}
		return best?.id ?? null;
	}

	dispose(): void {
		for (const sceneId of Array.from(this.scenes.keys())) {
			this.disposeScene(sceneId);
		}
		this.renderer.dispose();
		this.lastTime = null;
	}
}

let sharedRenderer: Scene3DRenderer | null = null;

/**
 * One WebGL context for the whole app. Browsers cap the number of live
 * contexts, and preview + export + MCP renders all run through here.
 */
export function getScene3DRenderer(): Scene3DRenderer {
	if (typeof document === "undefined") {
		throw new Error("Scene3DRenderer requires a DOM");
	}
	if (!sharedRenderer) sharedRenderer = new Scene3DRenderer();
	return sharedRenderer;
}

/** The renderer if one exists; a click test must not be what creates the WebGL context. */
export function peekScene3DRenderer(): Scene3DRenderer | null {
	return sharedRenderer;
}

export function disposeScene3DRenderer(): void {
	sharedRenderer?.dispose();
	sharedRenderer = null;
}
