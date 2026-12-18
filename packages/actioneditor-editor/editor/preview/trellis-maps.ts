import type { Material, Object3D } from "three";
import {
	DoubleSide,
	LinearFilter,
	MeshBasicMaterial,
	SRGBColorSpace,
	Texture,
} from "three";

const MAP_KEYS = [
	"map",
	"metalnessMap",
	"roughnessMap",
	"normalMap",
	"emissiveMap",
] as const;

/**
 * TRELLIS atlases are tiny UV charts. Mipmaps sample across chart borders and
 * draw seam lines on skin and clothes. Linear (no mip) keeps the bake.
 *
 * The atlas is a photograph. MeshStandardMaterial + ACES re-lights and
 * compresses it, so the mesh looks greyer than the source still. Mapped
 * meshes display unlit (MeshBasicMaterial, toneMapped off) so the bake
 * matches the picture.
 */
export function softenTrellisMaps(root: Object3D) {
	root.traverse((obj) => {
		const mesh = obj as Object3D & {
			isMesh?: boolean;
			material?: Material | Material[];
		};
		if (!mesh.isMesh || !mesh.material) return;
		const original = mesh.material;
		const mats: Material[] = Array.isArray(original) ? original : [original];
		const next: Material[] = [];
		for (const mat of mats) {
			const rec = mat as unknown as Record<string, Texture | undefined | number>;
			if ("side" in mat) (mat as Material & { side: number }).side = DoubleSide;
			if ("metalness" in mat && typeof rec.metalness === "number") {
				rec.metalness = Math.min(rec.metalness, 0.12);
			}
			for (const key of MAP_KEYS) {
				const tex = rec[key];
				if (!(tex instanceof Texture)) continue;
				tex.generateMipmaps = false;
				tex.minFilter = LinearFilter;
				tex.magFilter = LinearFilter;
				if (key === "map") tex.colorSpace = SRGBColorSpace;
			}
			const map = rec.map;
			const isStandard =
				"isMeshStandardMaterial" in mat &&
				Boolean((mat as { isMeshStandardMaterial?: boolean }).isMeshStandardMaterial);
			if (isStandard && map instanceof Texture) {
				next.push(
					new MeshBasicMaterial({
						map,
						color: 0xffffff,
						side: DoubleSide,
						transparent: Boolean((mat as { transparent?: boolean }).transparent),
						opacity: Number((mat as { opacity?: number }).opacity ?? 1),
						alphaTest: Number((mat as { alphaTest?: number }).alphaTest ?? 0),
						toneMapped: false,
					}),
				);
			} else {
				if ("toneMapped" in mat) (mat as Material & { toneMapped: boolean }).toneMapped = false;
				next.push(mat);
			}
		}
		mesh.material = Array.isArray(original) ? next : next[0];
	});
}
