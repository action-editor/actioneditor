import { SET_WALLS, type SetFace, type SetPhoto, type SetRoom, type Vec3 } from "./types";

export type TourFaceSpec = {
	face: SetFace;
	width: number;
	height: number;
	position: [number, number, number];
	rotation: [number, number, number];
	fallbackColor: number;
	/** Wall photos are wide room shots — inset UVs so side walls / floor / ceiling bleed less. */
	uvCropX?: number;
	uvCropY?: number;
	/** 180° Y on PosZ mirrors the photo; flip U to undo. */
	uvFlipX?: boolean;
	/** Floor/ceiling fills are extra room views; the walkthrough paints a surface instead. */
	usePhoto: boolean;
};

export type TourUvTransform = {
	repeatX: number;
	repeatY: number;
	offsetX: number;
	offsetY: number;
};

export function tourUsesPhoto(face: SetFace): boolean {
	return (SET_WALLS as readonly string[]).includes(face);
}

export function tourUvTransform(spec: Pick<TourFaceSpec, "uvCropX" | "uvCropY" | "uvFlipX">): TourUvTransform {
	const cropX = spec.uvCropX ?? 0;
	const cropY = spec.uvCropY ?? 0;
	const spanX = 1 - 2 * cropX;
	const spanY = 1 - 2 * cropY;
	if (spec.uvFlipX) {
		return { repeatX: -spanX, repeatY: spanY, offsetX: 1 - cropX, offsetY: cropY };
	}
	return { repeatX: spanX, repeatY: spanY, offsetX: cropX, offsetY: cropY };
}

const WALL_CROP_X = 0.1;
const WALL_CROP_Y = 0.08;

/** Inward-facing planes in room-local metres. Camera at (sx/2, eye, sz/2) looks −Z at NegZ. */
export function tourFaceSpecs(size: Vec3): TourFaceSpec[] {
	const sx = size.x;
	const sy = size.y;
	const sz = size.z;
	return [
		{
			face: "floor",
			width: sx,
			height: sz,
			position: [sx / 2, 0.004, sz / 2],
			rotation: [-Math.PI / 2, 0, 0],
			fallbackColor: 0x5a5348,
			usePhoto: false,
		},
		{
			face: "ceiling",
			width: sx,
			height: sz,
			position: [sx / 2, sy - 0.004, sz / 2],
			rotation: [Math.PI / 2, 0, 0],
			fallbackColor: 0xd8d4cc,
			usePhoto: false,
		},
		{
			face: "NegZ",
			width: sx,
			height: sy,
			position: [sx / 2, sy / 2, 0],
			rotation: [0, 0, 0],
			fallbackColor: 0x6a6a70,
			uvCropX: WALL_CROP_X,
			uvCropY: WALL_CROP_Y,
			usePhoto: true,
		},
		{
			face: "PosZ",
			width: sx,
			height: sy,
			position: [sx / 2, sy / 2, sz],
			rotation: [0, Math.PI, 0],
			fallbackColor: 0x6a6a70,
			uvCropX: WALL_CROP_X,
			uvCropY: WALL_CROP_Y,
			uvFlipX: true,
			usePhoto: true,
		},
		{
			face: "NegX",
			width: sz,
			height: sy,
			position: [0, sy / 2, sz / 2],
			rotation: [0, Math.PI / 2, 0],
			fallbackColor: 0x6a6a70,
			uvCropX: WALL_CROP_X,
			uvCropY: WALL_CROP_Y,
			usePhoto: true,
		},
		{
			face: "PosX",
			width: sz,
			height: sy,
			position: [sx, sy / 2, sz / 2],
			rotation: [0, -Math.PI / 2, 0],
			fallbackColor: 0x6a6a70,
			uvCropX: WALL_CROP_X,
			uvCropY: WALL_CROP_Y,
			usePhoto: true,
		},
	];
}

export function roomTourable(room: Pick<SetRoom, "glbUrl" | "photos">): boolean {
	return Boolean(room.glbUrl) || (room.photos?.some((p) => p.url) ?? false);
}

export function photoUrlByFace(photos: SetPhoto[]): Map<SetFace, string> {
	const out = new Map<SetFace, string>();
	for (const photo of photos) {
		if (photo.face && photo.url) out.set(photo.face, photo.url);
	}
	return out;
}

/** Walls always; floor/ceiling only after Qwen wrote a flat `surface` still. */
export function tourFacePhotoUrl(photos: SetPhoto[], face: SetFace): string | undefined {
	const photo = photos.find((p) => p.face === face && p.url);
	if (!photo?.url) return undefined;
	if (tourUsesPhoto(face)) return photo.url;
	if (/surface/i.test(photo.name ?? "")) return photo.url;
	return undefined;
}
