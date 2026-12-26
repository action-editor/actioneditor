/**
 * character-instance.ts — a loaded VRM/GLB character, independent of where it
 * is rendered.
 *
 * `AvatarLayerRenderer` used to own the mesh, a private camera and its own
 * WebGLRenderer as one unit, which is why a presenter could only ever be a
 * rectangle composited over the canvas. The mesh half lives here so the same
 * character can instead be parented into a shared 3D scene and lit, framed and
 * occluded alongside everything else — with the identical viseme stack.
 */

import * as THREE from "three";
import type { BodyProfile, LipSyncCapability, RiggingInfo } from "@actioneditor/core";
import {
	IDLE_FACE_MORPH_NAMES,
	SPEECH_MORPH_NAMES,
	idleFaceWeights,
	visemeMorphWeights,
} from "./viseme-vrm-bridge";
import {
	applyIdleFace,
	applyVisemeToMorphMeshes,
	blendVisemeToMorphMeshes,
	collectMorphMeshes,
	pickClip,
	playLoop,
	type MorphMeshLike,
} from "./avatar-morph-drive";
import { resolveModelUrl } from "@/lib/avatar/model-url";
import { humanoidMoves, type HumanoidMove } from "./humanoid-moves";
import { softenTrellisMaps } from "./trellis-maps";

export { resolveModelUrl };

type VRMInstance = import("@pixiv/three-vrm").VRM;

/** THREE.LoopRepeat / THREE.LoopOnce, inlined so this stays cheap to import. */
const LOOP_REPEAT = 2201;
const LOOP_ONCE = 2200;

/**
 * Canonical actions an agent may ask for, mapped to the name patterns rigs
 * actually ship with (Mixamo exports `mixamo.com|Walking`, VRMA sidecars use
 * bare verbs). Only actions that resolve to a real clip are advertised.
 */
const ACTION_PATTERNS: Record<string, RegExp> = {
	idle: /idle|breathing|(^|[^a-z])stand([^a-z]|$)/i,
	walk: /walk(?!.*back)|locomotion/i,
	run: /run(?!.*back)|sprint/i,
	jog: /jog/i,
	wave: /wav(e|ing)|greet/i,
	raiseHand: /raise.*(hand|arm)|hand.*up|point|^raiseHand$/i,
	lowerHand: /lower.*(hand|arm)|hand.*down|arm.*down|^lowerHand$/i,
	talk: /talk|speak|gesture/i,
	sit: /^sit$|sitting|sitDown/i,
	stand: /getUp|standUp|riseFromSit/i,
	lie: /^lie$|lying|lieDown|lieBack/i,
	eat: /^eat$|chew|bite/i,
	lift: /^lift$|liftUp|pickUp|holdUp/i,
};

export type CanonicalAction = keyof typeof ACTION_PATTERNS;

function detectLipSync(
	vrm: VRMInstance | undefined,
	morphMeshes: MorphMeshLike[],
): LipSyncCapability {
	if (vrm?.expressionManager) return "vrm";
	// A mouth we can drive means at least one of the five vowel shapes is a
	// named morph target; a prop with only a "Wind" morph is not a talker.
	for (const mesh of morphMeshes) {
		const dict = mesh.morphTargetDictionary;
		if (!dict) continue;
		for (const name of SPEECH_MORPH_NAMES) {
			if (dict[name] != null) return "morphs";
		}
	}
	return "none";
}

/** What a VRM can be asked to do whether or not its file has an animation. */
export function movesFor(vrm: VRMInstance): HumanoidMove[] {
	return humanoidMoves({
		bone: (name) => vrm.humanoid.getNormalizedBoneNode(name as Parameters<VRMInstance["humanoid"]["getNormalizedBoneNode"]>[0]),
		facesAway: vrm.meta?.metaVersion === "0",
	});
}

export class CharacterInstance {
	readonly root: THREE.Object3D;
	readonly rigging: RiggingInfo;
	readonly bodyProfile?: BodyProfile;
	private vrm?: VRMInstance;
	private mixer?: THREE.AnimationMixer;
	/** The file's own, then the moves made here for the verbs it has none for. */
	private clips: THREE.AnimationClip[];
	private made = new Map<THREE.AnimationClip, HumanoidMove>();
	private morphMeshes: MorphMeshLike[];
	private currentViseme = "sil";
	private activeAction: THREE.AnimationAction | null = null;
	private activeActionName: string | null = null;

	private constructor(params: {
		root: THREE.Object3D;
		vrm?: VRMInstance;
		clips: THREE.AnimationClip[];
		bodyProfile?: BodyProfile;
	}) {
		this.root = params.root;
		this.vrm = params.vrm;
		this.clips = [...params.clips];
		for (const move of params.vrm ? movesFor(params.vrm) : []) {
			const verb = Object.values(ACTION_PATTERNS).find((pattern) => pattern.test(move.clip.name));
			if (verb && params.clips.some((clip) => verb.test(clip.name))) continue;
			this.clips.push(move.clip);
			this.made.set(move.clip, move);
		}
		this.bodyProfile = params.bodyProfile;
		this.morphMeshes = collectMorphMeshes(params.root);
		this.mixer = new THREE.AnimationMixer(params.root);

		this.rigging = {
			kind: params.vrm ? "vrm" : params.clips.length > 0 ? "gltf-skinned" : "none",
			clipNames: params.clips.map((c) => c.name),
			actions: this.availableActions(),
			humanoid: Boolean(params.vrm?.humanoid),
			lipSync: detectLipSync(params.vrm, this.morphMeshes),
		};
	}

	/**
	 * Loads a `.vrm` or `.glb`. The buffer is cached per URL by the caller; the
	 * parse is per instance so two characters from one file pose independently.
	 *
	 * `facesFront`: the root faces +z at rest, whichever way the file was written (Object3DClip).
	 */
	static async load(url: string, buffer?: ArrayBuffer, options: { facesFront?: boolean } = {}): Promise<CharacterInstance> {
		const { GLTFLoader } = await import(
			"three/examples/jsm/loaders/GLTFLoader.js"
		);
		const { VRMLoaderPlugin, VRMUtils } = await import("@pixiv/three-vrm");

		const loader = new GLTFLoader();
		// biome-ignore lint/suspicious/noExplicitAny: GLTFLoader parser has no public type
		loader.register((parser: any) => new VRMLoaderPlugin(parser));

		const gltf = buffer
			? await loader.parseAsync(buffer, "")
			: await loader.loadAsync(resolveModelUrl(url));

		const vrm = gltf.userData.vrm as VRMInstance | undefined;
		if (vrm) {
			// VRM 0.x is +Z forward where Three.js is -Z; without this the
			// character stands with its back to the camera.
			if (typeof VRMUtils.rotateVRM0 === "function") {
				VRMUtils.rotateVRM0(vrm);
			} else {
				vrm.scene.rotation.y = Math.PI;
			}
		}

		let root: THREE.Object3D = vrm ? vrm.scene : gltf.scene;
		if (vrm && options.facesFront) {
			// The scene writes a clip's rotation onto the root, over the turn just made.
			root = new THREE.Group();
			root.add(vrm.scene);
		}
		softenTrellisMaps(root);
		const extras = (gltf as { parser?: { json?: { asset?: { extras?: { bodyProfile?: BodyProfile } } } } })
			.parser?.json?.asset?.extras?.bodyProfile;
		return new CharacterInstance({
			root,
			vrm,
			clips: gltf.animations ?? [],
			bodyProfile: extras,
		});
	}

	/** Actions this rig can actually perform, resolved against its own clips. */
	availableActions(): CanonicalAction[] {
		return (Object.keys(ACTION_PATTERNS) as CanonicalAction[]).filter((action) =>
			this.clips.some((clip) => ACTION_PATTERNS[action].test(clip.name)),
		);
	}

	resolveAction(action: string): THREE.AnimationClip | null {
		const pattern = ACTION_PATTERNS[action];
		if (!pattern) return null;
		return this.clips.find((clip) => pattern.test(clip.name)) ?? null;
	}

	resolveClipByName(clipName: string): THREE.AnimationClip | null {
		return (
			this.clips.find((clip) => clip.name === clipName) ??
			this.clips.find(
				(clip) => clip.name.toLowerCase() === clipName.toLowerCase(),
			) ??
			null
		);
	}

	/**
	 * Poses the rig at an exact point inside a clip.
	 *
	 * An animation mixer normally accumulates: you hand it the time since the
	 * last frame and it advances. That makes the pose depend on how the
	 * playhead got there, so scrubbing to eight seconds and playing to eight
	 * seconds disagree — fine for a game, wrong for something you direct, and
	 * wrong for re-rendering one frame of an export. Setting the action's time
	 * outright makes the pose a function of the timeline instead.
	 *
	 * The cost is the crossfade: blending between two clips is a stateful
	 * wall-clock effect, so switching body clips is a cut rather than a blend.
	 *
	 * A move made here knows what it is: a cycle (talking, walking) goes on for as
	 * long as it is asked for, and one that plays once is over within a shorter
	 * `window`, so a wave does not end with the arm in the air.
	 */
	poseAt(clip: THREE.AnimationClip | null, localTime: number, repeat: boolean, window?: number): void {
		if (!this.mixer || !clip) return;
		const made = this.made.get(clip);
		const loop = repeat || made?.cycle === true;
		const at = made && !loop && window && window < clip.duration ? (localTime * clip.duration) / window : localTime;

		if (this.activeActionName !== clip.name) {
			if (this.activeAction) {
				this.activeAction.stop();
				this.activeAction.enabled = false;
			}
			const next = this.mixer.clipAction(clip);
			next.reset().setLoop(loop ? LOOP_REPEAT : LOOP_ONCE, loop ? Infinity : 1);
			next.clampWhenFinished = !loop;
			next.play();
			this.activeAction = next;
			this.activeActionName = clip.name;
		}

		const action = this.activeAction;
		if (!action) return;
		// Paused so the mixer contributes the pose without advancing the clock
		// it would otherwise keep for itself.
		action.paused = true;
		action.enabled = true;
		action.weight = 1;

		const length = clip.duration;
		action.time =
			length > 0
				? loop
					? ((at % length) + length) % length
					: Math.min(Math.max(at, 0), length)
				: 0;
		this.mixer.update(0);
	}

	/** Poses the standing clip, which loops for as long as nothing else runs. */
	poseIdleAt(time: number): void {
		const idle = pickClip(this.clips, "idle");
		if (!idle) {
			this.playIdleIfAvailable();
			return;
		}
		this.poseAt(idle, time, true);
	}

	/**
	 * Falls back to whatever standing clip there is. Without this a character
	 * renders in its authored T-pose, which reads as a mannequin in any shot
	 * wider than a talking head.
	 */
	playIdleIfAvailable(): void {
		if (this.activeAction) return;
		const idle = pickClip(this.clips, "idle");
		if (idle && this.mixer) playLoop(this.mixer, idle);
		if (idle) {
			this.activeActionName = idle.name;
			this.activeAction = this.mixer?.clipAction(idle) ?? null;
		}
	}


	setViseme(viseme: string, weight?: number): void {
		this.currentViseme = viseme;
		if (this.vrm?.expressionManager) {
			const weights = visemeMorphWeights(viseme, weight);
			for (const name of SPEECH_MORPH_NAMES) {
				this.vrm.expressionManager.setValue(name, weights[name] ?? 0);
			}
			return;
		}
		applyVisemeToMorphMeshes(this.morphMeshes, viseme, weight);
	}

	blendToViseme(viseme: string, lerp = 0.4): void {
		this.currentViseme = viseme;
		if (this.vrm?.expressionManager) {
			const mgr = this.vrm.expressionManager;
			const target = visemeMorphWeights(viseme);
			for (const name of SPEECH_MORPH_NAMES) {
				const cur = mgr.getValue(name) ?? 0;
				mgr.setValue(name, cur + (target[name] - cur) * lerp);
			}
			return;
		}
		blendVisemeToMorphMeshes(this.morphMeshes, viseme, lerp);
	}

	getCurrentViseme(): string {
		return this.currentViseme;
	}

	/**
	 * Turns the head/eyes toward a world point, or disables VRM look-at.
	 *
	 * VRM's default look-at targets the camera, which is right for a talking
	 * head and wrong for a two-shot: both people end up staring down the lens
	 * instead of at each other.
	 */
	setLookAtTarget(target: THREE.Object3D | null): void {
		if (!this.vrm?.lookAt) return;
		this.vrm.lookAt.target = target ?? undefined;
		this.vrm.lookAt.autoUpdate = target !== null;
	}

	/**
	 * The parts of a frame that are not the body pose: the idle face, and the
	 * VRM's own per-frame work (spring bones).
	 *
	 * The skeleton is not advanced here — `poseAt` sets it from the timeline —
	 * so `elapsed` drives everything that has to be reproducible and `delta`
	 * only feeds the spring simulation, which settles rather than accumulating
	 * anywhere visible.
	 */
	update(delta: number, elapsed: number): void {
		const idle = idleFaceWeights(elapsed);
		if (this.vrm?.expressionManager) {
			for (const name of IDLE_FACE_MORPH_NAMES) {
				this.vrm.expressionManager.setValue(name, idle[name] ?? 0);
			}
			this.vrm.expressionManager.setValue("blink", idle.blinkLeft);
		} else {
			applyIdleFace(this.morphMeshes, idle);
		}
		this.vrm?.update(delta);
	}

	dispose(): void {
		if (this.mixer) {
			this.mixer.stopAllAction();
			this.mixer.uncacheRoot(this.root);
		}
		this.root.removeFromParent();
		this.root.traverse((obj) => {
			const mesh = obj as THREE.Mesh;
			if (!mesh.isMesh) return;
			mesh.geometry?.dispose();
			const material = mesh.material;
			if (Array.isArray(material)) material.forEach((m) => m.dispose());
			else material?.dispose();
		});
		this.mixer = undefined;
		this.vrm = undefined;
		this.clips = [];
		this.made.clear();
		this.morphMeshes = [];
		this.activeAction = null;
		this.activeActionName = null;
	}
}
