"use client";

import { useTranslations } from "use-intl";
import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { resolveModelUrl } from "@/lib/avatar/model-url";
import { useLocalMediaSrc } from "../services/local-media-src";
import { pickClip, playLoop } from "./preview/avatar-morph-drive";
import { softenTrellisMaps } from "./preview/trellis-maps";

export function ObjectGlbPreview({
	modelUrl: givenUrl,
	onCapture,
	inside = false,
}: {
	modelUrl: string;
	/** Shows "Capture" when given (a cover picture). */
	onCapture?: (blob: Blob) => void;
	/** A set's room: the camera stands in the middle at eye height and looks around, rather than orbiting outside. */
	inside?: boolean;
}) {
	// A model kept in this browser (`local://`, services/local-library.ts) loads from its blob.
	const modelUrl = useLocalMediaSrc(givenUrl);
	const t = useTranslations("editorDialogs.objectGlbPreview");
	const mountRef = useRef<HTMLDivElement>(null);
	const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
	const mixerRef = useRef<THREE.AnimationMixer | null>(null);
	const walkClipRef = useRef<THREE.AnimationClip | null>(null);
	const clockRef = useRef<THREE.Clock | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [ready, setReady] = useState(false);
	const [hasWalk, setHasWalk] = useState(false);
	const [walking, setWalking] = useState(false);

	useEffect(() => {
		const mount = mountRef.current;
		if (!mount || !modelUrl) return;
		let disposed = false;
		setError(null);
		setReady(false);
		setHasWalk(false);
		setWalking(false);
		mixerRef.current = null;
		walkClipRef.current = null;
		clockRef.current = null;
		const scene = new THREE.Scene();
		scene.background = new THREE.Color(0xd8d8d8);
		// Drawn at the box's own size, which grows with the text size setting, and kept to it.
		const boxSize = () => ({ w: mount.clientWidth || 320, h: mount.clientHeight || 240 });
		const camera = new THREE.PerspectiveCamera(35, boxSize().w / boxSize().h, 0.01, 100);
		const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
		renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
		renderer.setSize(boxSize().w, boxSize().h);
		renderer.domElement.style.display = "block";
		const resize = new ResizeObserver(() => {
			const { w, h } = boxSize();
			renderer.setSize(w, h);
			camera.aspect = w / h;
			camera.updateProjectionMatrix();
		});
		resize.observe(mount);
		mount.appendChild(renderer.domElement);
		rendererRef.current = renderer;
		scene.add(new THREE.HemisphereLight(0xffffff, 0xb4b4b4, 0.85));
		scene.add(new THREE.AmbientLight(0xffffff, 0.35));
		const key = new THREE.DirectionalLight(0xffffff, 0.7);
		key.position.set(2, 3, 4);
		scene.add(key);
		const fill = new THREE.DirectionalLight(0xe8f0ff, 0.35);
		fill.position.set(-3, 1, -2);
		scene.add(fill);
		const envScene = new THREE.Scene();
		envScene.add(new THREE.HemisphereLight(0xffffff, 0x888888, 1));
		const envRt = new THREE.WebGLCubeRenderTarget(64);
		const envCam = new THREE.CubeCamera(0.1, 10, envRt);
		envCam.update(renderer, envScene);
		scene.environment = envRt.texture;

		let controls: { update: () => void; dispose?: () => void } | null = null;
		let raf = 0;
		const tick = () => {
			if (disposed) return;
			const mixer = mixerRef.current;
			const clock = clockRef.current;
			if (mixer && clock) mixer.update(clock.getDelta());
			controls?.update();
			renderer.render(scene, camera);
			raf = requestAnimationFrame(tick);
		};

		void (async () => {
			try {
				const [{ GLTFLoader }, { OrbitControls }] = await Promise.all([
					import("three/examples/jsm/loaders/GLTFLoader.js"),
					import("three/examples/jsm/controls/OrbitControls.js"),
				]);
				if (disposed) return;
				const loader = new GLTFLoader();
				const gltf = await loader.loadAsync(resolveModelUrl(modelUrl));
				if (disposed) return;
				const root = gltf.scene;
				softenTrellisMaps(root);
				scene.add(root);
				const box = new THREE.Box3().setFromObject(root);
				const size = box.getSize(new THREE.Vector3());
				const center = box.getCenter(new THREE.Vector3());
				root.position.sub(center);
				const maxDim = Math.max(size.x, size.y, size.z, 0.01);
				const orbit = new OrbitControls(camera, renderer.domElement);
				if (inside) {
					// Eye height 1.6 m, or lower in a low room; drag to look around, scroll to step back.
					const eye = -size.y / 2 + Math.min(1.6, size.y * 0.6);
					camera.fov = 70;
					camera.updateProjectionMatrix();
					orbit.target.set(0, eye, 0);
					camera.position.set(0, eye, 0.05);
					orbit.minDistance = 0.05;
					orbit.maxDistance = Math.max(0.1, Math.min(size.x, size.z) * 0.45);
					orbit.enablePan = false;
					orbit.rotateSpeed = -0.4;
				} else {
					camera.position.set(maxDim * 1.4, maxDim * 0.8, maxDim * 1.6);
					orbit.target.set(0, 0, 0);
				}
				camera.lookAt(orbit.target);
				controls = orbit;
				const clips = gltf.animations ?? [];
				const walk = pickClip(clips, "walk");
				if (walk) {
					mixerRef.current = new THREE.AnimationMixer(root);
					clockRef.current = new THREE.Clock();
					walkClipRef.current = walk;
					setHasWalk(true);
				}
				setReady(true);
				tick();
			} catch (e) {
				if (!disposed) {
					// "" shows the translated fallback below.
					setError(e instanceof Error ? e.message : "");
				}
			}
		})();

		return () => {
			disposed = true;
			resize.disconnect();
			cancelAnimationFrame(raf);
			mixerRef.current?.stopAllAction();
			mixerRef.current = null;
			walkClipRef.current = null;
			clockRef.current = null;
			controls?.dispose?.();
			envRt.dispose();
			renderer.dispose();
			if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
			rendererRef.current = null;
		};
	}, [modelUrl, inside]);

	return (
		<div className="space-y-2">
			<div
				ref={mountRef}
				className="relative w-full h-ui-240 rounded-lg light overflow-hidden border border-border bg-gray-6"
			>
				{error !== null ? (
					<p className="absolute inset-0 z-10 flex items-center justify-center px-3 text-center text-11px text-red-11 bg-gray-6">
						{error || t("loadFailed")}
					</p>
				) : !ready ? (
					<p className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-11px text-text-muted">
						{t("loading")}
					</p>
				) : null}
			</div>
			<div className="flex flex-wrap gap-2">
				{hasWalk ? (
					<button
						type="button"
						onClick={() => {
							const mixer = mixerRef.current;
							const clip = walkClipRef.current;
							if (!mixer || !clip) return;
							if (walking) {
								mixer.stopAllAction();
								setWalking(false);
								return;
							}
							playLoop(mixer, clip);
							setWalking(true);
						}}
						className="text-11px px-3 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary"
					>
						{walking ? t("stopWalk") : t("playWalk")}
					</button>
				) : null}
				{onCapture ? (
				<button
					type="button"
					onClick={() => {
						const canvas = rendererRef.current?.domElement;
						if (!canvas) return;
						canvas.toBlob((blob) => {
							if (blob) onCapture(blob);
						}, "image/jpeg", 0.92);
					}}
					disabled={!ready}
					className="text-11px px-3 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary disabled:opacity-50"
				>
					{t("capture")}
				</button>
				) : null}
			</div>
		</div>
	);
}
