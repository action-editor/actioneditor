/**
 * After a same-size edit: a new edge of at most 64px on a side is continued
 * from the photo, then the sharp photo is pasted back and a black frame is
 * removed. Anything farther builds
 * a new background and puts the person, and anything touching her, back on it.
 */

import { spawnFfprobe } from "./ffprobe-run.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeComfyInput } from "./comfy-runtime.mjs";
import { detectFaceRect } from "./face-box.mjs";
import { subjectMatte } from "./subject-matte.mjs";
import { completeLlm, llmVisionReady } from "./llm-runtime.mjs";
import { animalStillPrompt, backgroundPlatePrompt, companionStillPrompt, layoutBeside, layoutCrowd, layoutCutouts, outpaintContinuePrompt, placeIntoRoomPrompt, placeOntoPhotoPrompt, poseEditPrompt, promoteEmptyPhotos, requestedPosture, requiredText, sceneCast, textAnchor } from "./reference-pick.mjs";
import { facePersonBoxes, stillSubjects, subjectKeepBox } from "./vision-index.mjs";

function runFfmpeg(args, capture = false) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", ...args], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		let stdout = "";
		child.stdout?.on("data", (d) => {
			stdout += String(d);
		});
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		child.on("exit", (code) => {
			if (code === 0) resolve(capture ? `${stdout}\n${stderr}` : undefined);
			else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-400)}`));
		});
		child.on("error", reject);
	});
}

async function withStill(bytes, name, fn) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-extend-"));
	const src = join(dir, name);
	try {
		await writeFile(src, bytes);
		return await fn(dir, src);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function imageSize(bytes) {
	return withStill(bytes, "in.bin", async (_dir, src) => {
		const out = await new Promise((resolve, reject) => {
			const child = spawnFfprobe(
				[
					"-v",
					"error",
					"-select_streams",
					"v:0",
					"-show_entries",
					"stream=width,height",
					"-of",
					"csv=p=0:s=x",
					src,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let text = "";
			child.stdout?.on("data", (d) => {
				text += String(d);
			});
			child.on("exit", (code) => {
				if (code === 0) resolve(text.trim());
				else reject(new Error("ffprobe failed"));
			});
			child.on("error", reject);
		});
		const [w, h] = String(out).split("x").map((n) => Number(n));
		if (!w || !h) throw new Error("could not read the edited still size");
		return { width: w, height: h };
	});
}

async function coverBox(bytes, box) {
	const x = Math.max(0, Math.round(box.x));
	const y = Math.max(0, Math.round(box.y));
	const w = Math.max(8, Math.round(box.width));
	const h = Math.max(8, Math.round(box.height));
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "covered.png");
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			`delogo=x=${x}:y=${y}:w=${w}:h=${h}`,
			dest,
		]);
		return readFile(dest);
	});
}

async function overlayCutout(baseBytes, topBytes, x, y) {
	const left = Math.round(x);
	const top = Math.round(y);
	return withStill(baseBytes, "base.png", async (dir, base) => {
		const fg = join(dir, "top.png");
		const dest = join(dir, "out.png");
		await writeFile(fg, topBytes);
		await runFfmpeg([
			"-i",
			base,
			"-i",
			fg,
			"-filter_complex",
			`[1:v]format=rgba,split=3[fg0][fg1][sh0];[fg0]alphaextract,lut=y='if(gte(val,220),255,0)'[soft];[fg1][soft]alphamerge[merged];[sh0]colorchannelmixer=rr=0:gg=0:bb=0:aa=0.35,gblur=sigma=4[sh];[0:v][sh]overlay=${left}:${top + 6}[mid];[mid][merged]overlay=${left}:${top}`,
			dest,
		]);
		return readFile(dest);
	});
}

async function overlayAt(baseBytes, topBytes, x, y) {
	return withStill(baseBytes, "base.png", async (dir, base) => {
		const top = join(dir, "top.png");
		const dest = join(dir, "out.png");
		await writeFile(top, topBytes);
		await runFfmpeg([
			"-i",
			base,
			"-i",
			top,
			"-filter_complex",
			`overlay=${Math.round(x)}:${Math.round(y)}`,
			dest,
		]);
		return readFile(dest);
	});
}

/** Blurred fill of the frame, with no sharp subject left in the middle. */
async function blurFill(bytes, width, height) {
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "blur.png");
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			`scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},gblur=sigma=28`,
			dest,
		]);
		return readFile(dest);
	});
}

async function alphamerge(rgbBytes, maskBytes) {
	return withStill(rgbBytes, "rgb.png", async (dir, rgb) => {
		const mask = join(dir, "mask.png");
		const dest = join(dir, "cut.png");
		await writeFile(mask, maskBytes);
		await runFfmpeg([
			"-i",
			rgb,
			"-i",
			mask,
			"-filter_complex",
			"[0:v]format=rgba[rgb];[1:v]format=gray[msk];[rgb][msk]alphamerge",
			dest,
		]);
		return readFile(dest);
	});
}

async function scaleToHeight(bytes, height) {
	const h = Math.max(8, Math.round(height));
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "scaled.png");
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			`scale=-2:${h}:flags=lanczos`,
			dest,
		]);
		return readFile(dest);
	});
}

async function cropBox(bytes, box) {
	const x = Math.max(0, Math.round(box.x));
	const y = Math.max(0, Math.round(box.y));
	const w = Math.max(8, Math.round(box.width));
	const h = Math.max(8, Math.round(box.height));
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "crop.png");
		await runFfmpeg(["-i", src, "-vf", `crop=${w}:${h}:${x}:${y}`, dest]);
		return readFile(dest);
	});
}

/**
 * The subject with its background made transparent: people through MediaPipe's
 * segmenter, a plain backdrop through a colour key (subject-matte.mjs, D18).
 * With neither, the subject's box is cropped out instead.
 */
async function cutoutSubject(bytes, _runStill, _filename) {
	try {
		const matte = await subjectMatte(bytes);
		if (!matte?.mask?.byteLength) throw new Error("no person and no plain backdrop");
		return await alphamerge(bytes, matte.mask);
	} catch (e) {
		console.warn("[frame-extend] hair matte failed:", e?.message ?? e);
		const size = await imageSize(bytes);
		const box = await subjectKeepBox(bytes, size.width, size.height);
		if (!box) return bytes;
		return cropBox(bytes, box);
	}
}

async function hflip(bytes) {
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "flip.png");
		await runFfmpeg(["-i", src, "-vf", "hflip", dest]);
		return readFile(dest);
	});
}

/** Opaque pixels only, so empty canvas around a person is not treated as their height. */
async function opaqueBox(bytes) {
	const size = await imageSize(bytes);
	const full = {
		x: 0,
		y: 0,
		width: size.width,
		height: size.height,
		frameW: size.width,
		frameH: size.height,
	};
	try {
		const log = await withStill(bytes, "in.png", async (_dir, src) =>
			runFfmpeg(
				["-i", src, "-vf", "alphaextract,bbox=min_val=24", "-f", "null", "-"],
				true,
			),
		);
		const match = /x1:(\d+)\s+x2:(\d+)\s+y1:(\d+)\s+y2:(\d+)/.exec(String(log));
		if (!match) return full;
		const x = Number(match[1]);
		const y = Number(match[3]);
		const width = Number(match[2]) - x + 1;
		const height = Number(match[4]) - y + 1;
		if (width < 8 || height < 8) return full;
		return { x, y, width, height, frameW: size.width, frameH: size.height };
	} catch (e) {
		console.warn("[frame-extend] opaque bounds failed:", e?.message ?? e);
		return full;
	}
}

async function visionKind(bytes) {
	if (!llmVisionReady()) return null;
	try {
		const out = await completeLlm({
			prompt:
				"What is the main subject? Reply with one word: person, dog, cat, horse, bird, or object.",
			images: [{ mime: "image/jpeg", b64: Buffer.from(bytes).toString("base64") }],
			maxTokens: 4,
			temperature: 0,
		});
		const word = String(out?.text ?? "").toLowerCase();
		const animal = word.match(/\b(dog|cat|horse|bird)\b/);
		if (animal) return { kind: "animal", label: animal[1] };
		if (/\b(person|people|woman|man)\b/.test(word)) return { kind: "person" };
		if (/\bobject\b/.test(word)) return { kind: "object" };
		return null;
	} catch {
		return null;
	}
}

async function scaleToBox(bytes, width, height) {
	const w = Math.max(8, Math.round(width));
	const h = Math.max(8, Math.round(height));
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "scaled.png");
		await runFfmpeg(["-i", src, "-vf", `scale=${w}:${h}:flags=lanczos`, dest]);
		return readFile(dest);
	});
}

async function featherFace(bytes) {
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "face.png");
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			"format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(pow((X-W/2)/(W/2),2)+pow((Y-H/2)/(H/2),2),0.82),255,0)'",
			dest,
		]);
		return readFile(dest);
	});
}

async function roomPatch(bytes, box) {
	const size = await imageSize(bytes);
	const above = box.y > 24;
	const cropY = above ? 0 : Math.min(size.height - 16, box.y + box.height);
	const cropH = above ? Math.max(16, box.y) : Math.max(16, size.height - cropY);
	const strip = await cropBox(bytes, { x: 0, y: cropY, width: size.width, height: cropH });
	const scaled = await scaleToBox(strip, box.width, box.height);
	const blurred = await withStill(scaled, "in.png", async (dir, src) => {
		const dest = join(dir, "blur.png");
		await runFfmpeg(["-i", src, "-vf", "gblur=sigma=18", dest]);
		return readFile(dest);
	});
	return overlayAt(bytes, blurred, box.x, box.y);
}

async function keepOriginalFace(original, posed) {
	try {
		const src = await detectFaceRect(original, { image: true });
		const dst = await detectFaceRect(posed, { image: true });
		if (!src?.w) return posed;
		const face = await featherFace(
			await cropBox(original, { x: src.x, y: src.y, width: src.w, height: src.h }),
		);
		if (dst?.w) {
			const pad = 0.12;
			const fitted = await scaleToBox(face, dst.w * (1 + pad * 2), dst.h * (1 + pad * 2));
			return await overlayAt(posed, fitted, dst.x - dst.w * pad, dst.y - dst.h * pad);
		}
		const srcSize = await imageSize(original);
		const dstSize = await imageSize(posed);
		const sx = dstSize.width / Math.max(1, srcSize.width);
		const sy = dstSize.height / Math.max(1, srcSize.height);
		const fitted = await scaleToBox(face, src.w * sx, src.h * sy);
		return await overlayAt(posed, fitted, src.x * sx, src.y * sy);
	} catch (err) {
		console.warn("[frame-extend] face lock skipped:", err?.message ?? err);
		return posed;
	}
}

/** Rebuild only the hole. Pixels outside it stay the original photo. */
async function fillHole(bytes, box, runStill, filename) {
	const x = Math.max(0, Math.round(box.x));
	const y = Math.max(0, Math.round(box.y));
	const w = Math.max(8, Math.round(box.width));
	const h = Math.max(8, Math.round(box.height));
	const cleared = await coverBox(bytes, { x, y, width: w, height: h });
	const painted = await paintPlate(
		runStill,
		cleared,
		"Fill only the empty patch so this room continues. Same floor, walls, and light. No people, no text.",
		filename,
	);
	if (!painted) return roomPatch(bytes, { x, y, width: w, height: h });
	const donor = painted;
	const size = await imageSize(bytes);
	return withStill(bytes, "base.png", async (dir, base) => {
		const patch = join(dir, "patch.png");
		const dest = join(dir, "out.png");
		await writeFile(patch, donor);
		await runFfmpeg([
			"-i",
			base,
			"-i",
			patch,
			"-filter_complex",
			`[1:v]scale=${size.width}:${size.height},format=rgba[p];color=c=black:s=${size.width}x${size.height},format=gray,drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=white:t=fill,gblur=sigma=6[m];[p][m]alphamerge[hole];[0:v][hole]overlay`,
			dest,
		]);
		return readFile(dest);
	});
}

async function poseCutout(bytes, runStill, posture, filename) {
	const prompt = poseEditPrompt(posture);
	if (!prompt) return bytes;
	try {
		await writeComfyInput(filename, bytes);
		const made = await runStill({
			image1: filename,
			images: undefined,
			prompt,
			skipComposeBodyLock: true,
			skipLightingLock: true,
			keepScene: true,
		});
		if (!made?.bytes) return bytes;
		return await keepOriginalFace(bytes, Buffer.from(made.bytes));
	} catch (err) {
		console.warn("[frame-extend] pose edit skipped:", err?.message ?? err);
		return bytes;
	}
}

async function subjectsFromPhoto(bytes, runStill, jobId, index, posture) {
	const size = await imageSize(bytes);
	const found = await stillSubjects(bytes, size.width, size.height);
	let people = found ? found.people : null;
	let animals = found ? found.animals : [];
	if (!found) {
		const faces = await facePersonBoxes(bytes, size.width, size.height);
		if (faces.length) {
			people = faces;
		} else {
			const kind = await visionKind(bytes);
			if (kind?.kind === "animal") {
				people = [];
				animals = [{
					x: 0,
					y: 0,
					width: size.width,
					height: size.height,
					frameW: size.width,
					frameH: size.height,
					kind: "animal",
					label: kind.label,
				}];
			} else if (kind?.kind === "object") {
				people = [];
			} else {
				people = [{ x: 0, y: 0, width: size.width, height: size.height }];
			}
		}
	}
	const cut = async (box, kind, slot) => {
		const region = { ...box, frameW: size.width, frameH: size.height, kind };
		let slice = bytes;
		if (kind === "animal" && (region.width < size.width - 4 || region.height < size.height - 4)) {
			slice = await cropBox(bytes, region);
		}
		if (kind !== "animal" && posture && posture !== "upright") {
			slice = await poseCutout(slice, runStill, posture, `pose-${jobId}-${index}-${slot}.png`);
		}
		const matted = await cutoutSubject(slice, runStill, `matte-${jobId}-${index}-${slot}.png`);
		const tight = await opaqueBox(matted);
		return {
			bytes: matted,
			box: {
				x: tight.x,
				y: tight.y,
				width: tight.width,
				height: tight.height,
				frameW: tight.frameW,
				frameH: tight.frameH,
				kind,
			},
		};
	};
	const personCuts = [];
	// One matte per photo. A second detector box was matting the same picture again.
	if ((people ?? []).length) {
		personCuts.push(await cut(people[0], "person", "p0"));
	}
	const animalCuts = [];
	for (let i = 0; i < animals.length; i++) {
		animalCuts.push(await cut(animals[i], "animal", `a${i}`));
	}
	return { people: personCuts, animals: animalCuts };
}

async function placeCutouts(background, cutouts, faceInward) {
	const frame = await imageSize(background);
	const people = [];
	const boxes = [];
	for (const raw of cutouts) {
		const given = raw && typeof raw === "object" && raw.bytes ? raw : null;
		let bytes = Buffer.from(given ? given.bytes : raw);
		let box = given?.box ?? null;
		const tight = await opaqueBox(bytes);
		const slack = tight.width < tight.frameW - 4 || tight.height < tight.frameH - 4;
		if (slack) {
			bytes = await cropBox(bytes, tight);
			box = {
				x: 0,
				y: 0,
				width: tight.width,
				height: tight.height,
				frameW: tight.width,
				frameH: tight.height,
				kind: box?.kind,
				label: box?.label,
			};
		}
		if (!box) box = tight;
		people.push(bytes);
		boxes.push(box);
	}
	if (faceInward && people.length >= 2) {
		const firstOnRight = Math.ceil(people.length / 2);
		for (let i = firstOnRight; i < people.length; i++) {
			people[i] = await hflip(people[i]);
		}
	}
	const layout = layoutCutouts(frame.width, frame.height, boxes);
	let canvas = background;
	for (let i = 0; i < people.length; i++) {
		const spot = layout[i];
		if (!spot) continue;
		const sized = await scaleToHeight(people[i], spot.height);
		const sz = await imageSize(sized);
		const x = Math.max(0, Math.round(spot.x + (spot.width - sz.width) / 2));
		const y = Math.max(0, Math.min(spot.y, frame.height - sz.height));
		try {
			canvas = await overlayCutout(canvas, sized, x, y);
		} catch (err) {
			console.warn("[frame-extend] soft overlay failed:", err?.message ?? err);
			canvas = await overlayAt(canvas, sized, x, y);
		}
	}
	return canvas;
}

function cutoutFillsFrame(box) {
	const fw = Number(box?.frameW) || 0;
	const fh = Number(box?.frameH) || 0;
	if (fw < 8 || fh < 8) return false;
	return (Number(box.width) * Number(box.height)) / (fw * fh) > 0.88;
}

async function solidPlate(width, height) {
	const w = Math.max(16, Math.round(width));
	const h = Math.max(16, Math.round(height));
	const dir = await mkdtemp(join(tmpdir(), "plate-"));
	try {
		const dest = join(dir, "solid.png");
		await runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			`color=c=0x808080:s=${w}x${h}`,
			"-frames:v",
			"1",
			dest,
		]);
		return readFile(dest);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Picture 1 is the empty room. Picture 2 is the person. The old photo is not pasted on top. */
async function drawPersonIntoPlate(runStill, plateBytes, personBytes, prompt, jobId) {
	try {
		const plateName = `room-${jobId}.png`;
		const personName = `who-${jobId}.png`;
		await writeComfyInput(plateName, plateBytes);
		await writeComfyInput(personName, personBytes);
		const made = await runStill({
			image1: plateName,
			image2: personName,
			images: undefined,
			prompt,
			skipComposeBodyLock: true,
			skipLightingLock: true,
		});
		if (!made?.bytes) return null;
		return Buffer.from(made.bytes);
	} catch (err) {
		console.warn("[frame-extend] place into room skipped:", err?.message ?? err);
		return null;
	}
}

/** White on the new margin, black on the photo. The sampler may only change the white. */
export async function outpaintMarginMask(width, height, box) {
	const dir = await mkdtemp(join(tmpdir(), "outpaint-mask-"));
	try {
		const dest = join(dir, "mask.png");
		await runFfmpeg([
			"-f", "lavfi", "-i", `color=c=white:s=${width}x${height}`,
			"-vf",
			`drawbox=x=${box.placeX}:y=${box.placeY}:w=${box.cropW}:h=${box.cropH}:color=black:t=fill`,
			"-frames:v", "1",
			dest,
		]);
		return await readFile(dest);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function paintPlate(runStill, plateBytes, prompt, filename, extra = {}) {
	try {
		await writeComfyInput(filename, plateBytes);
		let outpaintMask;
		if (extra.maskBytes) {
			outpaintMask = extra.maskName || "outpaint-mask.png";
			await writeComfyInput(outpaintMask, extra.maskBytes);
		}
		const painted = await runStill({
			image1: filename,
			images: undefined,
			prompt,
			...(extra.denoise != null ? { denoise: extra.denoise } : {}),
			...(outpaintMask ? { outpaintMask } : {}),
			skipComposeBodyLock: true,
			skipLightingLock: true,
		});
		if (!painted?.bytes) return null;
		return Buffer.from(painted.bytes);
	} catch (err) {
		console.warn("[frame-extend] background pass skipped:", err?.message ?? err);
		return null;
	}
}

/** Drop a near-black line the model paints around the canvas. The photo stays put. */
async function clearBlackFrame(bytes) {
	const size = await imageSize(bytes);
	const raw = await withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "raw.rgb");
		await runFfmpeg(["-i", src, "-f", "rawvideo", "-pix_fmt", "rgb24", dest]);
		return readFile(dest);
	});
	const w = size.width;
	const h = size.height;
	const darkRow = (y) => {
		let sum = 0;
		const step = Math.max(1, Math.floor(w / 32));
		let n = 0;
		for (let x = 0; x < w; x += step) {
			const i = (y * w + x) * 3;
			sum += raw[i] + raw[i + 1] + raw[i + 2];
			n += 1;
		}
		return sum / n < 36;
	};
	const darkCol = (x) => {
		let sum = 0;
		const step = Math.max(1, Math.floor(h / 32));
		let n = 0;
		for (let y = 0; y < h; y += step) {
			const i = (y * w + x) * 3;
			sum += raw[i] + raw[i + 1] + raw[i + 2];
			n += 1;
		}
		return sum / n < 36;
	};
	let top = 0;
	while (top < 12 && top < h && darkRow(top)) top += 1;
	let bottom = 0;
	while (bottom < 12 && top + bottom < h && darkRow(h - 1 - bottom)) bottom += 1;
	let left = 0;
	while (left < 12 && left < w && darkCol(left)) left += 1;
	let right = 0;
	while (right < 12 && left + right < w && darkCol(w - 1 - right)) right += 1;
	if (top + bottom + left + right === 0) return bytes;
	const cropW = w - left - right;
	const cropH = h - top - bottom;
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "edge.png");
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			`crop=${cropW}:${cropH}:${left}:${top},pad=${w}:${h}:${left}:${top}:black,fillborders=left=${left}:right=${right}:top=${top}:bottom=${bottom}:mode=smear`,
			dest,
		]);
		return readFile(dest);
	});
}

/**
 * Where the original photo sits on the larger frame.
 * The smear and the final paste both use this origin. Cover-scaling the photo
 * to fill the frame crops a different window, so the painted edge misses the photo.
 */
export function outpaintPadBox(srcW, srcH, width, height) {
	const pasteX = Math.round((width - srcW) / 2);
	const pasteY = Math.round((height - srcH) / 2);
	const cropX = Math.max(0, -pasteX);
	const cropY = Math.max(0, -pasteY);
	const cropW = Math.min(srcW - cropX, width);
	const cropH = Math.min(srcH - cropY, height);
	const placeX = Math.max(0, pasteX);
	const placeY = Math.max(0, pasteY);
	return {
		pasteX,
		pasteY,
		cropX,
		cropY,
		cropW,
		cropH,
		placeX,
		placeY,
		left: placeX,
		right: Math.max(0, width - placeX - cropW),
		top: placeY,
		bottom: Math.max(0, height - placeY - cropH),
	};
}

/** Sharp photo, unscaled, with only the new margin smeared from its own edge. */
export function outpaintPlateFilter(srcW, srcH, width, height) {
	const box = outpaintPadBox(srcW, srcH, width, height);
	const crop =
		box.cropX || box.cropY || box.cropW !== srcW || box.cropH !== srcH
			? `crop=${box.cropW}:${box.cropH}:${box.cropX}:${box.cropY},`
			: "";
	return [
		`[0:v]${crop}split[sharp][base]`,
		`[base]pad=${width}:${height}:${box.placeX}:${box.placeY}:color=black,fillborders=left=${box.left}:right=${box.right}:top=${box.top}:bottom=${box.bottom}:mode=smear,gblur=sigma=24[bg]`,
		`[bg][sharp]overlay=${box.placeX}:${box.placeY}`,
	].join(";");
}

/** Soft continuation behind the sharp photo, so the model does not copy a stretched edge. */
async function smearPad(bytes, width, height) {
	const size = await imageSize(bytes);
	const box = outpaintPadBox(size.width, size.height, width, height);
	if (box.left + box.right + box.top + box.bottom === 0) return bytes;
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "pad.png");
		await runFfmpeg([
			"-i",
			src,
			"-filter_complex",
			outpaintPlateFilter(size.width, size.height, width, height),
			dest,
		]);
		return readFile(dest);
	});
}

/**
 * "plate" when a detector ran and found nobody.
 * "noface" when that detector is missing and this photo has no face.
 * A missing detector must not call every photo a person, or an empty park stays a second person.
 */
async function referenceRole(bytes) {
	const size = await imageSize(bytes);
	const found = await stillSubjects(bytes, size.width, size.height);
	if (found) {
		if (found.people?.length) return "person";
		if (found.animals?.length) return "animal";
		return "plate";
	}
	const faces = await facePersonBoxes(bytes, size.width, size.height);
	if (faces.length) return "person";
	return "noface";
}

/** One entry per reference URL. Null when that photo could not be downloaded. */
export async function splitReferenceRoles(urls, fetchBytes) {
	const items = [];
	for (const url of urls) {
		try {
			const raw = await fetchBytes(url);
			if (!raw?.length) {
				items.push(null);
				continue;
			}
			const bytes = Buffer.from(raw);
			items.push({ bytes, role: await referenceRole(bytes) });
		} catch (err) {
			console.warn("[frame-extend] reference role skipped:", err?.message ?? err);
			items.push(null);
		}
	}
	const roles = promoteEmptyPhotos(items.map((item) => item?.role ?? null));
	for (let i = 0; i < items.length; i++) {
		if (items[i] && roles[i]) items[i].role = roles[i];
	}
	return items;
}

async function drawSubjectsOnPlate(opts, subjects, sceneText, jobId) {
	let canvas = Buffer.from(opts.plateBytes);
	if (opts.reframePlate) {
		const frame = opts.frame ?? {};
		const targetW = Math.round(Number(frame.width));
		const targetH = Math.round(Number(frame.height));
		const plateSize = await imageSize(canvas);
		if (
			targetW >= 64 &&
			targetH >= 64 &&
			(targetW !== plateSize.width || targetH !== plateSize.height)
		) {
			canvas = await scaleToBox(canvas, targetW, targetH);
		}
	}
	const prompt = placeOntoPhotoPrompt(sceneText);
	let drew = false;
	for (let i = 0; i < subjects.length; i++) {
		const drawn = await drawPersonIntoPlate(
			opts.runStill,
			canvas,
			subjects[i],
			i === 0 ? prompt : `${prompt} Keep anyone already in Picture 1.`,
			`${jobId}-on-${i}`,
		);
		if (drawn) {
			canvas = drawn;
			drew = true;
		}
	}
	if (drew) return canvas;
	const posture = requestedPosture(sceneText);
	const cuts = [];
	for (let i = 0; i < subjects.length; i++) {
		const group = await subjectsFromPhoto(subjects[i], opts.runStill, jobId, i, posture);
		cuts.push(...group.people, ...group.animals);
	}
	if (!cuts.length) return canvas;
	return placeCutouts(canvas, cuts, false);
}

/**
 * `editedBytes` is the same-size clothes edit. This only adds canvas around it.
 */
export async function extendEditedStill(opts) {
	const frame = opts.frame ?? {};
	let plan =
		frame.plan === "sides" || frame.plan === "ends" || frame.plan === "same"
			? frame.plan
			: "same";
	const edited = Buffer.from(opts.editedBytes);
	const source = await imageSize(edited);
	const targetW = plan === "same" ? source.width : Math.round(Number(frame.width));
	const targetH = plan === "same" ? source.height : Math.round(Number(frame.height));
	// Keep in lockstep with OUTPAINT_MAX_NEW_FRACTION in lib/image-compose.ts.
	// A thin border is outpainted. A larger share of the frame is a new background.
	if (plan === "ends" && targetW > 0 && targetH > 0 && source.width > 0 && source.height > 0) {
		const added = 1 - (source.width * source.height) / (targetW * targetH);
		if (added > 0.08) plan = "sides";
	}
	const subjects = Array.isArray(opts.subjects) && opts.subjects.length
		? opts.subjects.map((b) => Buffer.from(b))
		: [edited];
	const sceneText = String(opts.scenePrompt || "");
	const preview = sceneCast(sceneText, Math.max(subjects.length, 1));
	const castActive = preview.people.length > 0 || Boolean(preview.extras) || preview.crowd > 0;
	const filename = `frame-extend-${opts.jobId || "still"}.png`;
	const jobId = opts.jobId || "still";
	const posture = requestedPosture(sceneText);
	const talking = /\b(talking|conversation|facing each other|interview(?:ing)?)\b/i.test(
		String(opts.backgroundPrompt ?? "") + sceneText,
	);
	if (opts.plateBytes) {
		return drawSubjectsOnPlate(opts, subjects, sceneText, jobId);
	}
	if (opts.removeBackground) {
		const clear = await composeOnClear(opts, {
			subjects,
			sceneText,
			targetW,
			targetH,
			source,
			jobId,
			posture,
			talking,
			preview,
		});
		if (clear) return clear;
	}
	if (plan === "same" && !castActive) return edited;
	// A named place is a new room even when the frame is the same size or smaller.
	// Returning the photo here is what left her on the rooftop.
	if (plan === "ends" && !castActive && targetW <= source.width && targetH <= source.height) {
		return edited;
	}
	const addedEdge = Math.max(targetW - source.width, targetH - source.height);
	if (plan !== "sides" && (plan !== "ends" || addedEdge <= 128)) {
		let canvas = edited;
		if (plan === "ends" && (targetW > source.width || targetH > source.height)) {
			const plate = await smearPad(edited, targetW, targetH);
			const placed = outpaintPadBox(source.width, source.height, targetW, targetH);
			const mask = await outpaintMarginMask(targetW, targetH, placed);
			const painted = await paintPlate(
				opts.runStill,
				plate,
				outpaintContinuePrompt(opts.scenePrompt, opts.backgroundPrompt),
				filename,
				{
					maskBytes: mask,
					maskName: filename.replace(/\.png$/i, "") + "-mask.png",
				},
			);
			canvas = await overlayAt(painted ?? plate, edited, placed.pasteX, placed.pasteY);
			canvas = await clearBlackFrame(canvas);
		}
		if (!castActive && posture === "upright" && subjects.length < 2) {
			return withCrowd(canvas, opts.runStill, preview.crowd, jobId);
		}
		const base = await subjectsFromPhoto(subjects[0], opts.runStill, jobId, 0, posture);
		const added = [];
		for (let i = 1; i < subjects.length; i++) {
			const part = await subjectsFromPhoto(subjects[i], opts.runStill, jobId, i, posture);
			added.push(...part.people, ...part.animals);
		}
		const present = base.people.length + added.filter((item) => item.box?.kind !== "animal").length;
		const cast = sceneCast(sceneText, present);
		let extras = cast.extras;
		for (const animal of [...base.animals, ...added]) {
			const label = animal.box?.label;
			if (!label) continue;
			extras = extras.replace(new RegExp(`\\b(?:\\d+\\s+)?${label}s?\\b`, "ig"), "");
		}
		const posed = posture === "upright" ? [] : base.people;
		const placed = plan === "ends" ? outpaintPadBox(source.width, source.height, targetW, targetH) : null;
		const padX = placed ? placed.pasteX : 0;
		const padY = placed ? placed.pasteY : 0;
		if (posed.length) {
			for (const person of base.people) {
				if (!person.box) continue;
				canvas = await fillHole(
					canvas,
					{
						x: person.box.x + padX,
						y: person.box.y + padY,
						width: person.box.width,
						height: person.box.height,
					},
					opts.runStill,
					`hole-${jobId}.png`,
				);
			}
		}
		const newcomers = [
			...posed,
			...added,
			...(await inventedCutouts(opts.runStill, cast, extras, jobId, posture)),
		];
		if (!newcomers.length) return withCrowd(canvas, opts.runStill, preview.crowd, jobId);
		const frame = await imageSize(canvas);
		const avoid = base.people[0]?.box
			? (base.people[0].box.x + base.people[0].box.width / 2) / Math.max(1, base.people[0].box.frameW)
			: 0.35;
		return withCrowd(
			await placeAt(
				canvas,
				newcomers,
				layoutBeside(frame.width, frame.height, newcomers.map((item) => item.box), avoid),
				talking,
			),
			opts.runStill,
			preview.crowd,
			jobId,
		);
	}
	const cast = sceneCast(sceneText, subjects.length);
	const extras = cast.extras;
	let painted = null;
	const platePrompt = backgroundPlatePrompt(opts.backgroundPrompt, extras);
	try {
		const made = await opts.runStill({
			workflow: "txt2img",
			prompt: platePrompt,
			width: targetW,
			height: targetH,
			skipComposeBodyLock: true,
			skipLightingLock: true,
		});
		if (made?.bytes) painted = Buffer.from(made.bytes);
	} catch (err) {
		console.warn("[frame-extend] new background skipped:", err?.message ?? err);
	}
	if (!painted) {
		const blank = await solidPlate(targetW, targetH);
		painted = (await paintPlate(opts.runStill, blank, platePrompt, filename)) ?? blank;
	}
	if (subjects.length === 1) {
		const drawn = await drawPersonIntoPlate(
			opts.runStill,
			painted,
			subjects[0],
			placeIntoRoomPrompt(sceneText, opts.backgroundPrompt),
			jobId,
		);
		if (drawn) return withCrowd(drawn, opts.runStill, preview.crowd, jobId);
	}
	const groups = [];
	for (let i = 0; i < subjects.length; i++) {
		groups.push(await subjectsFromPhoto(subjects[i], opts.runStill, jobId, i, posture));
	}
	const people = groups.flatMap((group) => group.people);
	const animals = groups.flatMap((group) => group.animals);
	const cutouts = [
		...people,
		...animals,
		...(await inventedCutouts(opts.runStill, cast, extras, jobId, posture)),
	].filter((item) => item.box?.kind === "animal" || !cutoutFillsFrame(item.box));
	const placed = cutouts.length
		? await placeCutouts(painted, cutouts, talking)
		: painted;
	return withCrowd(placed, opts.runStill, preview.crowd, jobId);
}

async function withCrowd(canvas, runStill, count, jobId) {
	const n = Math.max(0, Math.min(5, Math.round(Number(count) || 0)));
	if (!n) return canvas;
	const cuts = [];
	for (let i = 0; i < n; i++) {
		try {
			const made = await runStill({
				workflow: "txt2img",
				prompt: companionStillPrompt("adult", i, "upright"),
				width: 512,
				height: 896,
				skipComposeBodyLock: true,
				skipLightingLock: true,
			});
			if (!made?.bytes) continue;
			cuts.push({
				bytes: await cutoutSubject(
					Buffer.from(made.bytes),
					runStill,
					`crowd-${jobId}-${i}.png`,
				),
			});
		} catch (err) {
			console.warn("[frame-extend] crowd person skipped:", err?.message ?? err);
		}
	}
	if (!cuts.length) return canvas;
	const frame = await imageSize(canvas);
	return placeAt(canvas, cuts, layoutCrowd(frame.width, frame.height, cuts.length), false);
}

function ffmpegText(value) {
	return String(value ?? "")
		.replace(/\\/g, "\\\\")
		.replace(/:/g, "\\:")
		.replace(/'/g, "")
		.replace(/%/g, "\\%");
}

function textFont() {
	const fonts = [
		"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
		"/System/Library/Fonts/Supplemental/Arial Bold.ttf",
		"/Library/Fonts/Arial Bold.ttf",
	];
	return fonts.find((path) => existsSync(path)) ?? "";
}

async function readStillText(bytes) {
	if (!llmVisionReady()) return { text: "", region: "none" };
	try {
		const out = await completeLlm({
			prompt:
				'Reply with JSON only: {"text":"","region":"top"}. text is the visible words, empty if none. region is top, middle, bottom, or none.',
			images: [{ mime: "image/jpeg", b64: Buffer.from(bytes).toString("base64") }],
			maxTokens: 200,
			temperature: 0,
		});
		const raw = String(out?.text ?? "");
		const start = raw.indexOf("{");
		const end = raw.lastIndexOf("}");
		if (start < 0 || end <= start) return { text: raw, region: "top" };
		const parsed = JSON.parse(raw.slice(start, end + 1));
		const region = ["top", "middle", "bottom"].includes(parsed?.region) ? parsed.region : "top";
		return { text: String(parsed?.text ?? ""), region };
	} catch {
		return { text: "", region: "none" };
	}
}

async function clearBand(bytes, region) {
	const size = await imageSize(bytes);
	const band = region === "middle"
		? { y: size.height * 0.4, height: size.height * 0.18 }
		: region === "bottom"
			? { y: size.height * 0.58, height: size.height * 0.12 }
			: { y: size.height * 0.02, height: size.height * 0.14 };
	const x1 = Math.round(size.width * 0.08);
	const y1 = Math.round(band.y);
	const x2 = x1 + Math.round(size.width * 0.84);
	const y2 = y1 + Math.max(16, Math.round(band.height));
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "clear.png");
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			`format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(gt(X,${x1})*lt(X,${x2})*gt(Y,${y1})*lt(Y,${y2}),0,alpha(X,Y))'`,
			dest,
		]);
		return readFile(dest);
	});
}

async function blurBand(bytes, region) {
	const size = await imageSize(bytes);
	const band = region === "middle"
		? { y: size.height * 0.4, height: size.height * 0.18 }
		: region === "bottom"
			? { y: size.height * 0.58, height: size.height * 0.12 }
			: { y: size.height * 0.02, height: size.height * 0.14 };
	return roomPatch(bytes, {
		x: Math.round(size.width * 0.08),
		y: Math.round(band.y),
		width: Math.round(size.width * 0.84),
		height: Math.max(16, Math.round(band.height)),
	});
}

function textSeen(hay, line) {
	const norm = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
	const want = norm(line);
	return want.length > 0 && norm(hay).includes(want);
}

async function drawLines(bytes, lines, boxed, region) {
	const font = textFont();
	const fontArg = font ? `fontfile=${font}:` : "";
	const box = boxed ? ":box=1:boxcolor=black@0.72:boxborderw=16" : ":borderw=3:bordercolor=black";
	const anchor = textAnchor(region);
	const filters = lines.map((line, index) => {
		const y = index === 0 ? `h*${anchor}` : `h*${anchor}+${index}*h*0.06`;
		return `drawtext=${fontArg}text='${ffmpegText(line)}':fontsize=h/16:fontcolor=white${box}:x=(w-text_w)/2:y=${y}`;
	});
	return withStill(bytes, "in.png", async (dir, src) => {
		const dest = join(dir, "text.png");
		await runFfmpeg(["-i", src, "-vf", `format=rgba,${filters.join(",")}`, dest]);
		return readFile(dest);
	});
}

/** Draw prompt quotes and sign text when the picture does not already contain them. */
export async function applyRequiredText(bytes, prompt) {
	const lines = requiredText(prompt);
	if (!lines.length || !bytes) return bytes;
	let current = Buffer.from(bytes);
	let seen = await readStillText(current);
	let missing = lines.filter((line) => !textSeen(seen.text, line));
	if (!missing.length) return current;
	const place = seen.text ? seen.region : "none";
	if (seen.text) {
		try {
			const range = await alphaRange(current);
			const transparent = Boolean(range && range.min < 250);
			current = transparent
				? await clearBand(current, seen.region)
				: await blurBand(current, seen.region);
		} catch (err) {
			console.warn("[frame-extend] text cover skipped:", err?.message ?? err);
		}
	}
	try {
		current = await drawLines(current, missing, false, place);
	} catch (err) {
		console.warn("[frame-extend] text overlay skipped:", err?.message ?? err);
		return Buffer.from(bytes);
	}
	seen = await readStillText(current);
	missing = lines.filter((line) => !textSeen(seen.text, line));
	if (!missing.length) return current;
	try {
		return await drawLines(current, missing, true, place);
	} catch (err) {
		console.warn("[frame-extend] text box skipped:", err?.message ?? err);
		return current;
	}
}

async function alphaRange(bytes) {
	try {
		const log = await withStill(bytes, "in.png", async (_dir, src) =>
			runFfmpeg(
				["-i", src, "-vf", "alphaextract,signalstats,metadata=print:file=-", "-f", "null", "-"],
				true,
			),
		);
		const min = /YMIN[:=](\d+)/.exec(String(log));
		const max = /YMAX[:=](\d+)/.exec(String(log));
		if (!min || !max) return null;
		return { min: Number(min[1]), max: Number(max[1]) };
	} catch {
		return null;
	}
}

async function transparentCanvas(width, height) {
	const w = Math.max(16, Math.round(width));
	const h = Math.max(16, Math.round(height));
	const dir = await mkdtemp(join(tmpdir(), "openreel-clear-"));
	const dest = join(dir, "clear.png");
	try {
		await runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			`color=c=black@0.0:s=${w}x${h}:r=1`,
			"-frames:v",
			"1",
			"-vf",
			"format=rgba",
			dest,
		]);
		return await readFile(dest);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * Place every cutout on an empty canvas. Returns null when nothing with a
 * transparent edge was produced, so the caller can try one matte instead.
 */
async function composeOnClear(opts, ctx) {
	const width = ctx.targetW > 16 ? ctx.targetW : ctx.source.width;
	const height = ctx.targetH > 16 ? ctx.targetH : ctx.source.height;
	let canvas = await transparentCanvas(width, height);
	const groups = [];
	for (let i = 0; i < ctx.subjects.length; i++) {
		groups.push(
			await subjectsFromPhoto(ctx.subjects[i], opts.runStill, ctx.jobId, i, ctx.posture),
		);
	}
	const people = groups.flatMap((group) => group.people);
	const animals = groups.flatMap((group) => group.animals);
	const cast = sceneCast(ctx.sceneText, people.length);
	let extras = cast.extras;
	for (const animal of animals) {
		const label = animal.box?.label;
		if (!label) continue;
		extras = extras.replace(new RegExp(`\\b(?:\\d+\\s+)?${label}s?\\b`, "ig"), "");
	}
	const cutouts = [
		...people,
		...animals,
		...(await inventedCutouts(opts.runStill, cast, extras, ctx.jobId, ctx.posture)),
	];
	if (cutouts.length) canvas = await placeCutouts(canvas, cutouts, ctx.talking);
	canvas = await withCrowd(canvas, opts.runStill, ctx.preview.crowd, ctx.jobId);
	const range = await alphaRange(canvas);
	const removed = Boolean(range && range.min < 250 && range.max > 16);
	if (!removed) return null;
	if (opts.finish) opts.finish.backgroundRemoved = true;
	return canvas;
}

/** PNG of the subject with the background removed. `removed` is false when the matte fails. */
export async function removeStillBackground(bytes, runStill, jobId) {
	try {
		const cut = await cutoutSubject(
			Buffer.from(bytes),
			runStill,
			`alpha-${jobId || "still"}.png`,
		);
		const range = cut?.byteLength ? await alphaRange(cut) : null;
		if (range && range.min < 250 && range.max > 16) {
			return { bytes: cut, removed: true };
		}
	} catch (err) {
		console.warn("[frame-extend] background removal skipped:", err?.message ?? err);
	}
	return { bytes, removed: false };
}

async function inventedCutouts(runStill, cast, extras, jobId, posture) {
	const cutouts = [];
	for (let i = 0; i < cast.people.length; i++) {
		try {
			const made = await runStill({
				workflow: "txt2img",
				prompt: companionStillPrompt(cast.people[i], i, posture),
				width: 768,
				height: 1344,
				skipComposeBodyLock: true,
				skipLightingLock: true,
			});
			if (!made?.bytes) continue;
			const box = posture === "seated"
				? { x: 40, y: 360, width: 520, height: 760, frameW: 768, frameH: 1344 }
				: posture === "reclining"
					? { x: 20, y: 520, width: 720, height: 280, frameW: 768, frameH: 1344 }
					: { x: 80, y: 20, width: 420, height: 1280, frameW: 768, frameH: 1344 };
			cutouts.push({
				bytes: await cutoutSubject(
					Buffer.from(made.bytes),
					runStill,
					`companion-${jobId}-${i}.png`,
				),
				box,
			});
		} catch (err) {
			console.warn("[frame-extend] companion skipped:", err?.message ?? err);
		}
	}
	const have = new Set();
	for (const animal of ["dog", "cat", "horse", "bird"]) {
		if (have.has(animal)) continue;
		if (!new RegExp(`\\b${animal}s?\\b`, "i").test(extras)) continue;
		have.add(animal);
		try {
			const made = await runStill({
				workflow: "txt2img",
				prompt: animalStillPrompt(animal),
				width: 768,
				height: 768,
				skipComposeBodyLock: true,
				skipLightingLock: true,
			});
			if (!made?.bytes) continue;
			cutouts.push({
				bytes: await cutoutSubject(
					Buffer.from(made.bytes),
					runStill,
					`animal-${jobId}-${animal}.png`,
				),
				box: { kind: "animal", label: animal, x: 0, y: 0, width: 768, height: 512, frameW: 768, frameH: 768 },
			});
		} catch (err) {
			console.warn("[frame-extend] animal skipped:", err?.message ?? err);
		}
	}
	return cutouts;
}

async function placeAt(background, cutouts, layout, faceInward) {
	const frame = await imageSize(background);
	const people = [];
	for (const raw of cutouts) {
		let bytes = Buffer.from(raw.bytes);
		const tight = await opaqueBox(bytes);
		if (tight.width < tight.frameW - 4 || tight.height < tight.frameH - 4) {
			bytes = await cropBox(bytes, tight);
		}
		people.push(bytes);
	}
	if (faceInward && people.length >= 2) {
		const firstOnRight = Math.ceil(people.length / 2);
		for (let i = 0; i < people.length; i++) {
			if (i >= firstOnRight) people[i] = await hflip(people[i]);
		}
	}
	let canvas = background;
	for (let i = 0; i < people.length; i++) {
		const spot = layout[i];
		if (!spot) continue;
		const sized = await scaleToHeight(people[i], spot.height);
		const sz = await imageSize(sized);
		const x = Math.max(0, Math.min(Math.round(spot.x), frame.width - 8));
		const y = Math.max(0, Math.min(spot.y, frame.height - sz.height));
		try {
			canvas = await overlayCutout(canvas, sized, x, y);
		} catch (err) {
			console.warn("[frame-extend] soft overlay failed:", err?.message ?? err);
			canvas = await overlayAt(canvas, sized, x, y);
		}
	}
	return canvas;
}
