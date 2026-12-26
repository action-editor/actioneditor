/**
 * avatar-layer-renderer.ts — Talking-head presenter layer.
 *
 * Real VRMs use @pixiv/three-vrm expressionManager. Generated Mixamo GLBs use
 * AnimationMixer (idle/walk) plus speech morphs (vowels + jaw) and idle face
 * (blink/look/smile). Morph then skin.
 */

import * as THREE from "three";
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
import { movesFor } from "./character-instance";
import { softenTrellisMaps } from "./trellis-maps";

// Lazy-loaded types — only imported when the avatar feature is used.
type VRMInstance = import("@pixiv/three-vrm").VRM;

export class AvatarLayerRenderer {
	private scene: THREE.Scene;
	private camera: THREE.PerspectiveCamera;
	private renderer: THREE.WebGLRenderer;
	private _canvas: HTMLCanvasElement;
	private vrm?: VRMInstance;
	private clock = new THREE.Clock();
	private currentViseme = "sil";
	private loaded = false;
	private mixer?: THREE.AnimationMixer;
	private glbRoot?: THREE.Object3D;
	private morphMeshes: MorphMeshLike[] = [];
	private clips: THREE.AnimationClip[] = [];

	constructor(width: number, height: number) {
		this._canvas = document.createElement("canvas");
		this._canvas.width = width;
		this._canvas.height = height;

		this.renderer = new THREE.WebGLRenderer({
			canvas: this._canvas,
			alpha: true,
			premultipliedAlpha: false,
			antialias: true,
			preserveDrawingBuffer: true,
		});
		this.renderer.setSize(width, height);
		this.renderer.setClearColor(0x000000, 0);
		this.renderer.outputColorSpace = THREE.SRGBColorSpace;
		this.renderer.toneMapping = THREE.NoToneMapping;

		this.scene = new THREE.Scene();

		this.camera = new THREE.PerspectiveCamera(28, width / height, 0.1, 100);
		// Default camera position — will be auto-framed after avatar loads.
		this.camera.position.set(0, 1.55, 0.85);
		this.camera.lookAt(0, 1.5, 0);

		const key = new THREE.DirectionalLight(0xffffff, 2.2);
		key.position.set(1, 2, 2);
		this.scene.add(key);
		const fill = new THREE.DirectionalLight(0xffffff, 1.0);
		fill.position.set(-1, 1, 1);
		this.scene.add(fill);
		this.scene.add(new THREE.AmbientLight(0xffffff, 0.6));
	}

	get canvas(): HTMLCanvasElement {
		return this._canvas;
	}

	isLoaded(): boolean {
		return this.loaded;
	}

	resize(width: number, height: number): void {
		this._canvas.width = width;
		this._canvas.height = height;
		this.renderer.setSize(width, height);
		this.camera.aspect = width / height;
		this.camera.updateProjectionMatrix();
	}

	/** Load a VRM (or GLB) avatar and prepare it for viseme-driven animation. */
	async loadAvatar(avatarUrl: string): Promise<boolean> {
		try {
			const { GLTFLoader } = await import(
				"three/examples/jsm/loaders/GLTFLoader.js"
			);
			const threeVrm = await import("@pixiv/three-vrm");
			const { VRMLoaderPlugin, VRMUtils } = threeVrm;

			const loader = new GLTFLoader();
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			loader.register((parser: any) => new VRMLoaderPlugin(parser));

			const resolvedUrl = resolveModelUrl(avatarUrl);

			console.log("[avatar-layer] loading VRM from:", resolvedUrl);
			const gltf = await loader.loadAsync(resolvedUrl);
			const vrm = gltf.userData.vrm as VRMInstance | undefined;

			if (vrm) {
				this.vrm = vrm;

				// VRMUtils.rotateVRM0 handles the coordinate system difference
				// between VRM 0.x (+Z forward) and Three.js (-Z forward).
				if (typeof VRMUtils.rotateVRM0 === "function") {
					VRMUtils.rotateVRM0(vrm);
					console.log("[avatar-layer] applied VRM0 rotation fix");
				} else {
					// Manual fallback: rotate to face camera
					vrm.scene.rotation.y = Math.PI;
				}

				this.scene.add(vrm.scene);
				this.glbRoot = vrm.scene;
				softenTrellisMaps(vrm.scene);
				this._bindClipsAndMorphs(gltf, vrm.scene);

				// Auto-frame camera based on the model's bounding box.
				this._autoFrameCamera(vrm.scene);

				// Log diagnostic info
				const exprNames = vrm.expressionManager
					? Array.from(
						// eslint-disable-next-line @typescript-eslint/no-explicit-any
						((vrm.expressionManager as any)._expressionMap as Map<string, unknown>)?.keys?.() ?? []
					)
					: [];
				console.log("[avatar-layer] VRM loaded:", {
					expressions: exprNames.length > 0 ? exprNames : "none found",
					hasExpressionManager: !!vrm.expressionManager,
					childCount: vrm.scene.children.length,
				});
			} else {
				// Plain GLB: Mixamo mixer + speech/idle face morphs (no VRM metadata).
				console.warn("[avatar-layer] No VRM data found, driving GLB morphs + clips");
				this.scene.add(gltf.scene);
				this.glbRoot = gltf.scene;
				softenTrellisMaps(gltf.scene);
				this._bindClipsAndMorphs(gltf, gltf.scene);
				this._autoFrameCamera(gltf.scene);
			}

			// Do a test render to verify something draws.
			this.renderer.render(this.scene, this.camera);
			const pixels = new Uint8Array(4);
			const gl = this.renderer.getContext();
			const w = this._canvas.width;
			const h = this._canvas.height;
			gl.readPixels(w / 2, h / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
			const hasVisiblePixels = pixels[3] > 0;
			console.log("[avatar-layer] test render:", {
				centerPixel: Array.from(pixels),
				hasVisiblePixels,
				canvasSize: `${w}x${h}`,
			});

			this.loaded = true;
			return true;
		} catch (err) {
			console.warn("[avatar-layer] Failed to load avatar:", err);
			this.loaded = false;
			return false;
		}
	}

	/**
	 * Auto-frame the camera for a "talking head" presenter close-up.
	 *
	 * VRM avatars are ~1.6-1.7m tall. In their default T-pose the bounding box
	 * is very wide (arms extend sideways). We ignore the horizontal extent and
	 * frame based on the model HEIGHT only, positioning the camera for a tight
	 * head-and-upper-shoulders shot.
	 */
	private _autoFrameCamera(root: THREE.Object3D): void {
		const box = new THREE.Box3().setFromObject(root);
		const size = box.getSize(new THREE.Vector3());
		const center = box.getCenter(new THREE.Vector3());

		console.log("[avatar-layer] model bounds:", {
			min: [box.min.x.toFixed(2), box.min.y.toFixed(2), box.min.z.toFixed(2)],
			max: [box.max.x.toFixed(2), box.max.y.toFixed(2), box.max.z.toFixed(2)],
			size: [size.x.toFixed(2), size.y.toFixed(2), size.z.toFixed(2)],
			center: [center.x.toFixed(2), center.y.toFixed(2), center.z.toFixed(2)],
		});

		const modelHeight = size.y;

		// Camera Y: position at ~87% of model height (forehead level).
		const cameraY = box.min.y + modelHeight * 0.87;
		// Look-at Y: aim at ~82% of model height (chin/mouth area).
		const lookAtY = box.min.y + modelHeight * 0.82;

		// Visible height: show only the top ~20% of the model (head + upper shoulders).
		// This gives a tight presenter framing similar to a news anchor.
		const visibleHeight = modelHeight * 0.20;
		const fov = this.camera.fov * (Math.PI / 180);
		const dist = (visibleHeight / 2) / Math.tan(fov / 2);

		// Use model's center X/Z (not bounding box center, which shifts with T-pose arms).
		const cx = center.x;
		const cz = center.z;

		this.camera.position.set(cx, cameraY, cz + dist);
		this.camera.lookAt(cx, lookAtY, cz);
		this.camera.updateProjectionMatrix();

		console.log("[avatar-layer] camera framed:", {
			position: [this.camera.position.x.toFixed(2), this.camera.position.y.toFixed(2), this.camera.position.z.toFixed(2)],
			lookAt: [cx.toFixed(2), lookAtY.toFixed(2), cz.toFixed(2)],
			dist: dist.toFixed(2),
			visibleHeight: visibleHeight.toFixed(2),
		});
	}

	private _bindClipsAndMorphs(
		gltf: { scene: THREE.Object3D; animations?: THREE.AnimationClip[] },
		root: THREE.Object3D,
	): void {
		this.morphMeshes = collectMorphMeshes(root);
		// A VRM's file has no idle: the shoulders would stay in the T-pose.
		this.clips = [...(gltf.animations ?? []), ...(this.vrm ? movesFor(this.vrm).map((move) => move.clip) : [])];
		this.mixer = new THREE.AnimationMixer(root);
		const idle = pickClip(this.clips, "idle");
		playLoop(this.mixer, idle);
	}

	/** Set the active viseme as an additive speech mix (lips + jaw). Never zeros blink/smile. */
	setViseme(viseme: string, weight?: number): void {
		this.currentViseme = viseme;
		const weights = visemeMorphWeights(viseme, weight);
		if (this.vrm?.expressionManager) {
			this._setVrmNamed(SPEECH_MORPH_NAMES, weights);
			return;
		}
		applyVisemeToMorphMeshes(this.morphMeshes, viseme, weight);
	}

	/** Smoothly blend toward a target viseme (for nicer live preview). */
	blendToViseme(viseme: string, lerp = 0.4): void {
		this.currentViseme = viseme;
		const target = visemeMorphWeights(viseme);
		if (this.vrm?.expressionManager) {
			const mgr = this.vrm.expressionManager;
			const current: Record<string, number> = {};
			for (const expr of SPEECH_MORPH_NAMES) {
				current[expr] = mgr.getValue(expr) ?? 0;
			}
			for (const expr of SPEECH_MORPH_NAMES) {
				const cur = current[expr] ?? 0;
				mgr.setValue(expr, cur + (target[expr] - cur) * lerp);
			}
			return;
		}
		blendVisemeToMorphMeshes(this.morphMeshes, viseme, lerp);
	}

	private _setVrmNamed(names: readonly string[], weights: Record<string, number>): void {
		const mgr = this.vrm?.expressionManager;
		if (!mgr) return;
		for (const name of names) {
			mgr.setValue(name, weights[name] ?? 0);
		}
	}

	render(): HTMLCanvasElement {
		const delta = this.clock.getDelta();
		this.mixer?.update(delta);
		const idle = idleFaceWeights(this.clock.elapsedTime);
		if (this.vrm?.expressionManager) {
			this._setVrmNamed(IDLE_FACE_MORPH_NAMES, idle);
			const blink = idle.blinkLeft;
			this.vrm.expressionManager.setValue("blink", blink);
		} else {
			applyIdleFace(this.morphMeshes, idle);
		}
		// VRM update drives spring bones, look-at, expression smoothing.
		if (this.vrm) {
			this.vrm.update(delta);
		}
		this.renderer.render(this.scene, this.camera);
		return this._canvas;
	}

	getCurrentViseme(): string {
		return this.currentViseme;
	}

	dispose(): void {
		if (this.mixer && this.glbRoot) {
			this.mixer.stopAllAction();
			this.mixer.uncacheRoot(this.glbRoot);
		}
		if (this.vrm) {
			this.scene.remove(this.vrm.scene);
		} else if (this.glbRoot) {
			this.scene.remove(this.glbRoot);
		}
		this.scene.traverse((obj) => {
			const mesh = obj as THREE.Mesh;
			if (mesh.isMesh) {
				mesh.geometry?.dispose();
				const mat = mesh.material;
				if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
				else mat?.dispose();
			}
		});
		this.renderer.dispose();
		this.vrm = undefined;
		this.mixer = undefined;
		this.glbRoot = undefined;
		this.morphMeshes = [];
		this.clips = [];
		this.loaded = false;
	}
}
