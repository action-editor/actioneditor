"use client";

import { useTranslations } from "use-intl";
import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { nearPortal, resolveMove } from "@/lib/sets/collision";
import {
	roomTourable,
	tourFacePhotoUrl,
	tourFaceSpecs,
	tourUvTransform,
} from "@/lib/sets/tour-mesh";
import {
	type Look,
	lookWithFinger,
	lookWithMouse,
	walkerCamera,
	walkStep,
} from "@/lib/sets/tour-walk";
import { EYE_HEIGHT, type SetRoom } from "@/lib/sets/types";

type TourPayload = {
	ok: boolean;
	id: string;
	name: string;
	rooms: SetRoom[];
	startRoomId: string | null;
	walkerUrl: string | null;
	ready: boolean;
	error?: string;
};

const SPEED = 2.4;
const SPRINT = 4.2;
/** The phone's walking buttons; `z` 1 is ahead, `x` 1 is to the right. */
const WALK_BUTTONS = [
	{ arrow: "←", label: "walkLeft", x: -1, z: 0 },
	{ arrow: "↑", label: "walkForward", x: 0, z: 1 },
	{ arrow: "↓", label: "walkBack", x: 0, z: -1 },
	{ arrow: "→", label: "walkRight", x: 1, z: 0 },
] as const;

function loadTexture(loader: THREE.TextureLoader, url: string): Promise<THREE.Texture | null> {
	return new Promise((resolve) => {
		loader.load(
			url,
			(tex) => {
				tex.colorSpace = THREE.SRGBColorSpace;
				tex.needsUpdate = true;
				resolve(tex);
			},
			undefined,
			() => resolve(null),
		);
	});
}

function imageSize(image: unknown): { w: number; h: number } | null {
	if (!image || typeof image !== "object") return null;
	if (!("width" in image) || !("height" in image)) return null;
	const w = Number((image as { width: number }).width);
	const h = Number((image as { height: number }).height);
	if (!w || !h) return null;
	return { w, h };
}

function sampleStripColor(tex: THREE.Texture, edge: "top" | "bottom"): number | null {
	const size = imageSize(tex.image);
	if (!size) return null;
	const canvas = document.createElement("canvas");
	canvas.width = 24;
	canvas.height = 8;
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	const strip = Math.max(1, Math.round(size.h * 0.1));
	const sy = edge === "top" ? 0 : size.h - strip;
	try {
		ctx.drawImage(tex.image as CanvasImageSource, 0, sy, size.w, strip, 0, 0, 24, 8);
	} catch {
		return null;
	}
	const data = ctx.getImageData(0, 0, 24, 8).data;
	let r = 0;
	let g = 0;
	let b = 0;
	let n = 0;
	for (let i = 0; i < data.length; i += 4) {
		r += data[i] ?? 0;
		g += data[i + 1] ?? 0;
		b += data[i + 2] ?? 0;
		n += 1;
	}
	if (!n) return null;
	return (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n);
}

function grainSurface(color: number, repeats: number): THREE.Texture {
	const canvas = document.createElement("canvas");
	canvas.width = 256;
	canvas.height = 256;
	const ctx = canvas.getContext("2d");
	if (ctx) {
		ctx.fillStyle = `#${color.toString(16).padStart(6, "0")}`;
		ctx.fillRect(0, 0, 256, 256);
		const img = ctx.getImageData(0, 0, 256, 256);
		for (let i = 0; i < img.data.length; i += 4) {
			const n = (Math.random() - 0.5) * 14;
			img.data[i] = Math.max(0, Math.min(255, (img.data[i] ?? 0) + n));
			img.data[i + 1] = Math.max(0, Math.min(255, (img.data[i + 1] ?? 0) + n));
			img.data[i + 2] = Math.max(0, Math.min(255, (img.data[i + 2] ?? 0) + n));
		}
		ctx.putImageData(img, 0, 0);
	}
	const tex = new THREE.CanvasTexture(canvas);
	tex.colorSpace = THREE.SRGBColorSpace;
	tex.wrapS = THREE.RepeatWrapping;
	tex.wrapT = THREE.RepeatWrapping;
	tex.repeat.set(repeats, repeats);
	tex.needsUpdate = true;
	return tex;
}

function applyFaceUv(tex: THREE.Texture, spec: Parameters<typeof tourUvTransform>[0]) {
	const uv = tourUvTransform(spec);
	tex.wrapS = THREE.RepeatWrapping;
	tex.wrapT = THREE.RepeatWrapping;
	tex.repeat.set(uv.repeatX, uv.repeatY);
	tex.offset.set(uv.offsetX, uv.offsetY);
	tex.needsUpdate = true;
}

async function buildPhotoRoom(
	room: SetRoom,
	loader: THREE.TextureLoader,
): Promise<THREE.Group> {
	const group = new THREE.Group();
	group.name = room.name;
	const specs = tourFaceSpecs(room.sizeMeters);
	const wallMaps = new Map<string, THREE.Texture>();
	const surfaceMaps = new Map<string, THREE.Texture>();
	for (const spec of specs) {
		const url = tourFacePhotoUrl(room.photos, spec.face);
		const tex = url ? await loadTexture(loader, url) : null;
		if (!tex) continue;
		if (spec.usePhoto) applyFaceUv(tex, spec);
		if (spec.usePhoto) wallMaps.set(spec.face, tex);
		else surfaceMaps.set(spec.face, tex);
	}
	const floorSamples = [...wallMaps.values()]
		.map((tex) => sampleStripColor(tex, "bottom"))
		.filter((c): c is number => c != null);
	const ceilSamples = [...wallMaps.values()]
		.map((tex) => sampleStripColor(tex, "top"))
		.filter((c): c is number => c != null);
	const avg = (colors: number[], fallback: number) => {
		if (!colors.length) return fallback;
		let r = 0;
		let g = 0;
		let b = 0;
		for (const c of colors) {
			r += (c >> 16) & 255;
			g += (c >> 8) & 255;
			b += c & 255;
		}
		const n = colors.length;
		return (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n);
	};
	const floorTex = grainSurface(avg(floorSamples, 0x5a5348), 6);
	const ceilTex = grainSurface(avg(ceilSamples, 0xd8d4cc), 2);

	for (const spec of specs) {
		const map = spec.usePhoto
			? (wallMaps.get(spec.face) ?? null)
			: (surfaceMaps.get(spec.face) ?? (spec.face === "floor" ? floorTex : ceilTex));
		const mat = new THREE.MeshBasicMaterial({
			map: map ?? undefined,
			color: map ? 0xffffff : spec.fallbackColor,
			side: THREE.DoubleSide,
		});
		const mesh = new THREE.Mesh(new THREE.PlaneGeometry(spec.width, spec.height), mat);
		mesh.name = spec.face;
		mesh.position.set(...spec.position);
		mesh.rotation.set(...spec.rotation);
		group.add(mesh);
	}
	return group;
}

export function SetTourClient({ setId }: { setId: string }) {
	const mountRef = useRef<HTMLDivElement>(null);
	const [status, setStatus] = useState<"load" | "empty" | "missing" | "ready" | "error">("load");
	const t = useTranslations("publicPages.setTour");
	const [hint, setHint] = useState<"hintDefault" | "hintWalker" | "hintFirstPerson">("hintDefault");
	const [locked, setLocked] = useState(false);
	const stickRef = useRef({ x: 0, z: 0 });
	const stopWalking = () => {
		stickRef.current = { x: 0, z: 0 };
	};

	useEffect(() => {
		const mount = mountRef.current;
		if (!mount) return;
		let disposed = false;
		let renderer: THREE.WebGLRenderer | null = null;
		let raf = 0;
		let resize: ResizeObserver | null = null;

		const keys = { w: false, a: false, s: false, d: false, shift: false, e: false };
		const look: Look = { yaw: 0, pitch: 0 };
		let room: SetRoom | null = null;
		let rooms: SetRoom[] = [];
		const roomRoots = new Map<string, THREE.Object3D>();
		const pos = new THREE.Vector3(0, EYE_HEIGHT, 0);
		let third: THREE.Object3D | null = null;
		let elevatorArmed = false;

		const onKey = (e: KeyboardEvent, down: boolean) => {
			if (e.code === "KeyW" || e.code === "ArrowUp") keys.w = down;
			if (e.code === "KeyS" || e.code === "ArrowDown") keys.s = down;
			if (e.code === "KeyA" || e.code === "ArrowLeft") keys.a = down;
			if (e.code === "KeyD" || e.code === "ArrowRight") keys.d = down;
			if (e.code === "ShiftLeft" || e.code === "ShiftRight") keys.shift = down;
			if (e.code === "KeyE") {
				if (down && !keys.e) elevatorArmed = true;
				keys.e = down;
			}
			if (e.code === "Escape" && down) document.exitPointerLock();
		};

		const boot = async () => {
			const res = await fetch(`/api/sets/${encodeURIComponent(setId)}/tour`, {
				credentials: "omit",
			});
			if (res.status === 404) {
				if (!disposed) setStatus("missing");
				return;
			}
			const tour = (await res.json()) as TourPayload;
			if (!tour.ready || !tour.rooms.some(roomTourable)) {
				if (!disposed) setStatus("empty");
				return;
			}
			rooms = tour.rooms;
			const start =
				rooms.find((r) => r.id === tour.startRoomId && roomTourable(r)) ??
				rooms.find(roomTourable);
			if (!start) {
				if (!disposed) setStatus("empty");
				return;
			}
			room = start;

			const scene = new THREE.Scene();
			scene.background = new THREE.Color(0x1a1a1c);
			scene.add(new THREE.AmbientLight(0xffffff, 0.85));

			const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 80);
			renderer = new THREE.WebGLRenderer({ antialias: true });
			renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
			const fit = () => {
				if (!renderer) return;
				const w = Math.max(1, mount.clientWidth || window.innerWidth);
				const h = Math.max(1, mount.clientHeight || window.innerHeight);
				camera.aspect = w / h;
				camera.updateProjectionMatrix();
				renderer.setSize(w, h);
			};
			fit();
			resize = new ResizeObserver(fit);
			resize.observe(mount);
			mount.appendChild(renderer.domElement);

			const texLoader = new THREE.TextureLoader();
			const gltfLoader = new GLTFLoader();
			for (const r of rooms) {
				if (!roomTourable(r)) continue;
				try {
					let root: THREE.Object3D | null = null;
					if (r.photos.some((p) => p.url)) {
						root = await buildPhotoRoom(r, texLoader);
					} else if (r.glbUrl) {
						const gltf = await gltfLoader.loadAsync(r.glbUrl);
						gltf.scene.traverse((obj) => {
							const mesh = obj as THREE.Mesh;
							if (!mesh.isMesh || !mesh.material) return;
							const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
							const next = list.map((m: THREE.Material) => {
								if ("map" in m && m.map) {
									return new THREE.MeshBasicMaterial({
										map: m.map as THREE.Texture,
										side: THREE.DoubleSide,
									});
								}
								m.side = THREE.DoubleSide;
								return m;
							});
							mesh.material = Array.isArray(mesh.material) ? next : next[0];
						});
						root = gltf.scene;
					}
					if (!root) continue;
					root.position.set(r.originMeters.x, r.originMeters.y, r.originMeters.z);
					root.visible = r.id === start.id;
					scene.add(root);
					roomRoots.set(r.id, root);
				} catch {
					// Skip a room that failed to build; other rooms can still tour.
				}
			}

			if (roomRoots.size === 0) {
				if (!disposed) setStatus("error");
				return;
			}

			if (tour.walkerUrl) {
				try {
					const gltf = await gltfLoader.loadAsync(tour.walkerUrl);
					third = gltf.scene;
					third.scale.setScalar(1);
					scene.add(third);
				} catch {
					third = null;
				}
			}

			pos.set(
				start.originMeters.x + start.sizeMeters.x / 2,
				start.originMeters.y + EYE_HEIGHT,
				start.originMeters.z + start.sizeMeters.z / 2,
			);

			const switchRoom = (nextId: string | null) => {
				if (!nextId || !room) return;
				const next = rooms.find((r) => r.id === nextId);
				if (!next || !roomRoots.has(next.id)) return;
				const prev = roomRoots.get(room.id);
				const incoming = roomRoots.get(next.id);
				if (prev) prev.visible = false;
				if (incoming) incoming.visible = true;
				room = next;
				pos.set(
					next.originMeters.x + next.sizeMeters.x / 2,
					next.originMeters.y + EYE_HEIGHT,
					next.originMeters.z + next.sizeMeters.z / 2,
				);
			};

			const canvas = renderer.domElement;
			// A finger cannot capture the pointer: it drags the view instead.
			canvas.style.touchAction = "none";
			let drag: { id: number; x: number; y: number } | null = null;
			let lastPointer = "mouse";
			canvas.addEventListener("pointerdown", (e) => {
				lastPointer = e.pointerType;
				if (e.pointerType === "mouse" || drag) return;
				drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
				canvas.setPointerCapture(e.pointerId);
			});
			canvas.addEventListener("pointermove", (e) => {
				if (!drag || e.pointerId !== drag.id) return;
				Object.assign(look, lookWithFinger(look, e.clientX - drag.x, e.clientY - drag.y));
				drag = { id: drag.id, x: e.clientX, y: e.clientY };
			});
			const endDrag = (e: PointerEvent) => {
				if (drag?.id === e.pointerId) drag = null;
			};
			canvas.addEventListener("pointerup", endDrag);
			canvas.addEventListener("pointercancel", endDrag);
			canvas.addEventListener("click", () => {
				if (lastPointer !== "mouse") return;
				void canvas.requestPointerLock?.();
			});
			const onLock = () => setLocked(document.pointerLockElement === canvas);
			document.addEventListener("pointerlockchange", onLock);
			canvas.addEventListener("mousemove", (e) => {
				if (document.pointerLockElement !== canvas) return;
				Object.assign(look, lookWithMouse(look, e.movementX, e.movementY));
			});

			const onDown = (e: KeyboardEvent) => onKey(e, true);
			const onUp = (e: KeyboardEvent) => onKey(e, false);
			window.addEventListener("keydown", onDown);
			window.addEventListener("keyup", onUp);

			let last = performance.now();
			const tick = (now: number) => {
				if (disposed || !renderer || !room) return;
				const dt = Math.min(0.05, (now - last) / 1000);
				last = now;
				const speed = (keys.shift ? SPRINT : SPEED) * dt;
				const forward = (keys.w ? 1 : 0) - (keys.s ? 1 : 0) + stickRef.current.z;
				const strafe = (keys.d ? 1 : 0) - (keys.a ? 1 : 0) + stickRef.current.x;
				const step = walkStep(look.yaw, forward, strafe);
				const next = {
					x: pos.x + step.x * speed,
					y: pos.y,
					z: pos.z + step.z * speed,
				};
				const resolved = resolveMove(room, { x: pos.x, y: pos.y - EYE_HEIGHT, z: pos.z }, {
					x: next.x,
					y: next.y - EYE_HEIGHT,
					z: next.z,
				});
				pos.set(resolved.x, resolved.y + EYE_HEIGHT, resolved.z);

				const hit = nearPortal(room, { x: pos.x, y: resolved.y, z: pos.z });
				if (hit?.toRoomId) {
					const dest = rooms.find((r) => r.id === hit.toRoomId);
					const kind = room.portals.find((p) => p.id === hit.portalId)?.kind;
					if (kind === "elevator") {
						if (elevatorArmed) {
							elevatorArmed = false;
							switchRoom(hit.toRoomId);
						}
					} else if (kind === "door" || kind === "stairs" || dest) {
						switchRoom(hit.toRoomId);
					}
				}

				if (third) {
					third.position.set(pos.x, resolved.y, pos.z);
					third.rotation.y = look.yaw + Math.PI;
					const behind = walkerCamera(pos, look.yaw);
					camera.position.set(behind.x, pos.y + 0.35, behind.z);
					camera.lookAt(pos.x, pos.y, pos.z);
				} else {
					camera.position.copy(pos);
					camera.rotation.order = "YXZ";
					camera.rotation.y = look.yaw;
					camera.rotation.x = look.pitch;
				}
				renderer.render(scene, camera);
				raf = requestAnimationFrame(tick);
			};
			raf = requestAnimationFrame(tick);
			if (!disposed) {
				setStatus("ready");
				setHint(
					tour.walkerUrl ? "hintWalker" : "hintFirstPerson",
				);
			}

			return () => {
				document.removeEventListener("pointerlockchange", onLock);
				window.removeEventListener("keydown", onDown);
				window.removeEventListener("keyup", onUp);
			};
		};

		let cleanup: (() => void) | undefined;
		void boot().then((fn) => {
			cleanup = fn;
		});

		return () => {
			disposed = true;
			cleanup?.();
			resize?.disconnect();
			cancelAnimationFrame(raf);
			if (renderer) {
				renderer.dispose();
				renderer.domElement.remove();
			}
		};
	}, [setId]);

	if (status === "missing") {
		return (
			<div className="dark min-h-screen flex items-center justify-center bg-gray-1 text-gray-12 p-8">
				<p className="text-2">{t("notPublished")}</p>
			</div>
		);
	}
	if (status === "empty") {
		return (
			<div className="dark min-h-screen flex items-center justify-center bg-gray-1 text-gray-12 p-8">
				<p className="text-2">{t("stillBuilding")}</p>
			</div>
		);
	}
	if (status === "error") {
		return (
			<div className="dark min-h-screen flex items-center justify-center bg-gray-1 text-gray-12 p-8">
				<p className="text-2">{t("loadFailed")}</p>
			</div>
		);
	}

	return (
		<div className="relative min-h-screen bg-black">
			<div ref={mountRef} className="absolute inset-0" />
			{status === "load" ? (
				<p className="absolute inset-0 flex items-center justify-center text-2 text-gray-10">
					{t("loading")}

				</p>
			) : null}
			<div className="absolute left-3 bottom-20 md:bottom-3 text-11px text-white/80 bg-black/50 rounded-md px-2 py-1">
				<span className="pointer-coarse:hidden">{locked ? t(hint) : t("capturePointer")}</span>
				<span className="hidden pointer-coarse:inline">{t("dragToLook")}</span>
			</div>
			<div className="absolute right-3 bottom-3 md:hidden flex gap-2">
				{WALK_BUTTONS.map((b) => (
					<button
						key={b.arrow}
						type="button"
						aria-label={t(b.label)}
						className="w-14 h-14 rounded-full bg-white/15 text-white select-none touch-none"
						onPointerDown={() => {
							stickRef.current = { x: b.x, z: b.z };
						}}
						onPointerUp={stopWalking}
						onPointerLeave={stopWalking}
						onPointerCancel={stopWalking}
						onContextMenu={(e) => e.preventDefault()}
					>
						{b.arrow}
					</button>
				))}
			</div>
		</div>
	);
}
