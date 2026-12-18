/**
 * Drive speech morphs (aa/ih/ou/ee/oh + jawOpen), idle face morphs, and
 * Mixamo idle/walk clips on a plain GLB. VRM expressionManager is handled
 * separately and wins when present.
 */

import type { AnimationClip, AnimationMixer, Object3D, SkinnedMesh } from "three";
import {
	IDLE_FACE_MORPH_NAMES,
	SPEECH_MORPH_NAMES,
	blendVisemeMorphWeights,
	visemeMorphWeights,
} from "./viseme-vrm-bridge";

export interface MorphMeshLike {
	morphTargetDictionary?: Record<string, number>;
	morphTargetInfluences?: number[];
}

export function collectMorphMeshes(root: Object3D): MorphMeshLike[] {
	const out: MorphMeshLike[] = [];
	root.traverse((obj) => {
		const mesh = obj as SkinnedMesh;
		if (mesh.morphTargetDictionary && mesh.morphTargetInfluences) {
			out.push(mesh);
		}
	});
	return out;
}

function applyNamedWeights(
	meshes: MorphMeshLike[],
	weights: Record<string, number>,
	names: readonly string[],
): void {
	for (const mesh of meshes) {
		const dict = mesh.morphTargetDictionary;
		const inf = mesh.morphTargetInfluences;
		if (!dict || !inf) continue;
		for (const name of names) {
			const idx = dict[name];
			if (idx == null) continue;
			inf[idx] = weights[name] ?? 0;
		}
	}
}

/** Write speech channels only — never blink / smile / look. */
export function applyMorphWeights(
	meshes: MorphMeshLike[],
	weights: Record<string, number>,
): void {
	applyNamedWeights(meshes, weights, SPEECH_MORPH_NAMES);
}

/** Write idle/expression channels only — never aa/jawOpen. */
export function applyIdleFace(
	meshes: MorphMeshLike[],
	weights: Record<string, number>,
): void {
	applyNamedWeights(meshes, weights, IDLE_FACE_MORPH_NAMES);
}

export function applyVisemeToMorphMeshes(
	meshes: MorphMeshLike[],
	viseme: string,
	weight?: number,
): void {
	applyMorphWeights(meshes, visemeMorphWeights(viseme, weight));
}

export function blendVisemeToMorphMeshes(
	meshes: MorphMeshLike[],
	viseme: string,
	lerp = 0.4,
): void {
	if (!meshes.length) return;
	const current: Record<string, number> = {};
	const first = meshes[0];
	const dict = first.morphTargetDictionary ?? {};
	const inf = first.morphTargetInfluences ?? [];
	for (const name of SPEECH_MORPH_NAMES) {
		const idx = dict[name];
		current[name] = idx != null ? (inf[idx] ?? 0) : 0;
	}
	applyMorphWeights(meshes, blendVisemeMorphWeights(current, viseme, lerp));
}

export function pickClip(
	clips: AnimationClip[],
	want: "idle" | "walk",
): AnimationClip | null {
	const re = want === "idle" ? /idle/i : /walk|locomotion/i;
	return clips.find((c) => re.test(c.name)) ?? null;
}

export function playLoop(
	mixer: AnimationMixer,
	clip: AnimationClip | null,
): void {
	if (!clip) return;
	const action = mixer.clipAction(clip);
	// THREE.LoopRepeat — keep this file type-only vs three so unit tests don't load it.
	action.reset().setLoop(2201, Infinity).play();
}
