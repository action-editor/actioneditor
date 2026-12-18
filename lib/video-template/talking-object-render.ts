/**
 * video-template/talking-object-render.ts — Shared 2.5D talking-object renderer
 * primitives.
 *
 * The per-frame draw (body + blinking eyes + viseme mouth + idle motion) is used
 * in three places that must stay pixel-identical:
 *   - the export bake (`talking-object.ts` → `bakeTalkingObjectVideo`),
 *   - the regenerate re-bake (`presenter-reconstruct.ts`),
 *   - the live editor preview layer (`preview/live-presenter-layer.ts`).
 *
 * Keeping the asset loader + frame drawer here (with no MediaRecorder / pipeline
 * deps) lets the editor package import it for the live layer without pulling in
 * the generation pipeline.
 */

// ─── Mouth/eye kit ────────────────────────────────────────────────────────────

export interface MouthKit {
	id: string;
	label: string;
	basePath: string;
	mouths: Record<string, string>;
	eyes: { open: string; closed: string };
}

let kitCache: MouthKit[] | null = null;

export async function loadMouthKits(): Promise<MouthKit[]> {
	if (kitCache) return kitCache;
	try {
		const res = await fetch("/talking-objects/manifest.json", { credentials: "omit" });
		if (res.ok) {
			const data = (await res.json()) as { kits: MouthKit[] };
			kitCache = data.kits ?? [];
			return kitCache;
		}
	} catch {
		/* fall through */
	}
	kitCache = [];
	return kitCache;
}

export async function resolveKit(id: string | undefined): Promise<MouthKit | null> {
	const kits = await loadMouthKits();
	return kits.find((k) => k.id === (id || "default")) ?? kits[0] ?? null;
}

export function loadImg(src: string): Promise<HTMLImageElement | null> {
	return new Promise((resolve) => {
		const img = new Image();
		img.crossOrigin = "anonymous";
		img.onload = () => resolve(img);
		img.onerror = () => resolve(null);
		img.src = src;
	});
}

// ─── Face anchoring ───────────────────────────────────────────────────────────

export interface FaceAnchors {
	mouth: { x: number; y: number; scale: number };
	leftEye: { x: number; y: number; scale: number };
	rightEye: { x: number; y: number; scale: number };
}

export const CENTERED_ANCHORS: FaceAnchors = {
	mouth: { x: 0.5, y: 0.64, scale: 0.3 },
	leftEye: { x: 0.4, y: 0.42, scale: 0.22 },
	rightEye: { x: 0.6, y: 0.42, scale: 0.22 },
};

// ─── Loaded assets + per-frame draw ───────────────────────────────────────────

export interface TalkingObjectAssets {
	bodyImg: HTMLImageElement;
	eyeOpen: HTMLImageElement | null;
	eyeClosed: HTMLImageElement | null;
	mouthImgs: Record<string, HTMLImageElement | null>;
	anchors: FaceAnchors;
}

/** Load the body + eye + per-viseme mouth images. Returns null if the body fails. */
export async function loadTalkingObjectAssets(args: {
	bodyImageUrl: string;
	kit: MouthKit;
	anchors: FaceAnchors;
}): Promise<TalkingObjectAssets | null> {
	const bodyImg = await loadImg(args.bodyImageUrl);
	if (!bodyImg) return null;
	const eyeOpen = await loadImg(`${args.kit.basePath}/${args.kit.eyes.open}`);
	const eyeClosed = await loadImg(`${args.kit.basePath}/${args.kit.eyes.closed}`);
	const mouthImgs: Record<string, HTMLImageElement | null> = {};
	await Promise.all(
		Object.entries(args.kit.mouths).map(async ([v, file]) => {
			mouthImgs[v] = await loadImg(`${args.kit.basePath}/${file}`);
		}),
	);
	return { bodyImg, eyeOpen, eyeClosed, mouthImgs, anchors: args.anchors };
}

const ENTRANCE_SECONDS = 0.5;

/** easeOutBack — matches `easing-functions` "easeOutBack" without a dynamic import. */
function easeOutBack(x: number): number {
	const c1 = 1.70158;
	const c3 = c1 + 1;
	return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2;
}

/**
 * Draw one frame of the 2.5D talking object into `ctx` (sized W×H, transparent).
 * `t` is local time (s) within the clip; `viseme` is the active Oculus viseme id;
 * `motion` scales the idle breathing/bob/tilt (0 disables it).
 */
export function drawTalkingObjectFrame(
	ctx: CanvasRenderingContext2D,
	args: {
		W: number;
		H: number;
		assets: TalkingObjectAssets;
		t: number;
		viseme: string;
		motion?: number;
		/**
		 * Opaque card color painted behind the character. Only for a bake that
		 * cannot pack its alpha into the frames; omitted for the live editor layer
		 * and for packed bakes, both of which need the transparency intact.
		 */
		background?: string;
	},
): void {
	const { W, H, assets, t, viseme } = args;
	const motion = args.motion ?? 1;
	const { bodyImg, eyeOpen, eyeClosed, mouthImgs, anchors: a } = assets;

	// Body fit (contain), centered.
	const bAspect = bodyImg.width / bodyImg.height || 1;
	const cAspect = W / H;
	let bw: number, bh: number;
	if (bAspect > cAspect) {
		bw = W * 0.9;
		bh = bw / bAspect;
	} else {
		bh = H * 0.9;
		bw = bh * bAspect;
	}
	const bx = (W - bw) / 2;
	const by = (H - bh) / 2;

	const entrance = t < ENTRANCE_SECONDS ? easeOutBack(Math.max(0, t) / ENTRANCE_SECONDS) : 1;
	const breathe = (1 + Math.sin(t * 2.0) * 0.012 * motion) * (0.94 + 0.06 * entrance);
	const bob = Math.sin(t * 1.4) * 6 * motion * entrance;
	const tilt = Math.sin(t * 0.7) * 0.02 * motion * entrance;

	ctx.clearRect(0, 0, W, H);
	if (args.background) {
		ctx.save();
		ctx.globalAlpha = 1;
		ctx.fillStyle = args.background;
		ctx.fillRect(0, 0, W, H);
		ctx.restore();
	}
	ctx.save();
	ctx.globalAlpha = entrance;
	ctx.translate(W / 2, H / 2 + bob);
	ctx.rotate(tilt);
	ctx.scale(breathe, breathe);
	ctx.translate(-W / 2, -H / 2);
	ctx.drawImage(bodyImg, bx, by, bw, bh);

	// Eyes (blink ~ every 3.2s for 120ms).
	const blink = t % 3.2 < 0.12;
	const eye = blink ? eyeClosed : eyeOpen;
	if (eye) {
		const ew = bw * a.leftEye.scale;
		const eh = ew * (eye.height / eye.width || 0.4);
		const exC = bx + bw * ((a.leftEye.x + a.rightEye.x) / 2);
		const eyC = by + bh * a.leftEye.y;
		ctx.drawImage(eye, exC - ew, eyC - eh / 2, ew * 2, eh);
	}

	// Mouth (viseme swap).
	const m = mouthImgs[viseme] || mouthImgs["sil"];
	if (m) {
		const mw = bw * a.mouth.scale;
		const mh = mw * (m.height / m.width || 0.6);
		const mxC = bx + bw * a.mouth.x;
		const myC = by + bh * a.mouth.y;
		ctx.drawImage(m, mxC - mw / 2, myC - mh / 2, mw, mh);
	}
	ctx.restore();
}
