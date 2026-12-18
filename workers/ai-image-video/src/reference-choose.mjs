/**
 * Load each reference, group the same face, and keep one photo per person.
 */

import { spawnFfprobe } from "./ffprobe-run.mjs";
import { detectFaceRect } from "./face-box.mjs";
import { completeLlm, llmVisionReady } from "./llm-runtime.mjs";
import {
	assignFaceGroups,
	pickReferencePhotos,
	poseFromLayout,
} from "./reference-pick.mjs";
import { embedFace } from "./similarity.mjs";
import { stillSubjects, subjectKeepBox } from "./vision-index.mjs";

async function imageSize(bytes) {
	const { spawn } = await import("node:child_process");
	const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = await mkdtemp(join(tmpdir(), "ref-size-"));
	try {
		const src = join(dir, "in.bin");
		await writeFile(src, bytes);
		const text = await new Promise((resolve, reject) => {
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
			let out = "";
			child.stdout?.on("data", (d) => {
				out += String(d);
			});
			child.on("exit", (code) => {
				if (code === 0) resolve(out.trim());
				else reject(new Error("ffprobe failed"));
			});
			child.on("error", reject);
		});
		const [width, height] = String(text).split("x").map((n) => Number(n));
		return { width: width || 1, height: height || 1 };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function cropFace(bytes, face) {
	const { spawn } = await import("node:child_process");
	const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const pad = 0.45;
	const x = Math.max(0, Math.round(face.x - face.w * pad));
	const y = Math.max(0, Math.round(face.y - face.h * pad));
	const w = Math.max(16, Math.round(face.w * (1 + pad * 2)));
	const h = Math.max(16, Math.round(face.h * (1 + pad * 2)));
	const dir = await mkdtemp(join(tmpdir(), "ref-face-"));
	try {
		const src = join(dir, "in.bin");
		const dest = join(dir, "face.png");
		await writeFile(src, bytes);
		await new Promise((resolve, reject) => {
			const child = spawn(
				"ffmpeg",
				["-y", "-i", src, "-vf", `crop=${w}:${h}:${x}:${y}`, dest],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			child.on("exit", (code) => {
				if (code === 0) resolve();
				else reject(new Error("face crop failed"));
			});
			child.on("error", reject);
		});
		return readFile(dest);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function settingLabel(bytes) {
	if (!llmVisionReady()) return "";
	try {
		const out = await completeLlm({
			prompt:
				"Where is this photo? Reply with one word: street, bedroom, gym, beach, studio, kitchen, park, or indoor.",
			images: [{ mime: "image/jpeg", b64: Buffer.from(bytes).toString("base64") }],
			maxTokens: 8,
			temperature: 0,
		});
		return String(out?.text ?? "").toLowerCase();
	} catch {
		return "";
	}
}

export async function chooseReferenceUrls(prompt, urls, fetchBytes) {
	if (!Array.isArray(urls) || urls.length <= 1) return urls ?? [];
	const photos = [];
	const bytesByIndex = [];
	for (let index = 0; index < urls.length; index++) {
		let bytes = null;
		try {
			bytes = await fetchBytes(urls[index]);
		} catch {
			bytes = null;
		}
		if (!bytes) continue;
		bytesByIndex[index] = bytes;
		const frame = await imageSize(bytes).catch(() => ({ width: 1, height: 1 }));
		const subjects = bytes
			? await stillSubjects(bytes, frame.width, frame.height).catch(() => null)
			: null;
		const people = subjects ? subjects.people : null;
		const person = people?.length
			? people[0]
			: bytes
				? await subjectKeepBox(bytes, frame.width, frame.height).catch(() => null)
				: null;
		const face = bytes
			? await detectFaceRect(bytes, { image: true }).catch(() => null)
			: null;
		const faceBox = face
			? { x: face.x, y: face.y, width: face.w, height: face.h }
			: null;
		const embedBytes = bytes && face ? await cropFace(bytes, face).catch(() => bytes) : bytes;
		const embed = embedBytes ? await embedFace(embedBytes) : null;
		const faceArea = face ? face.w * face.h : person ? person.width * person.height : 0;
		photos.push({
			index,
			embed,
			pose: poseFromLayout({
				person,
				face: faceBox,
				frameW: frame.width,
				frameH: frame.height,
			}),
			setting: "",
			faceArea,
			faceScore: face ? 1 : 0,
			hasPerson: people == null ? true : people.length > 0,
			hasAnimal: Boolean(subjects?.animals?.length),
		});
	}
	assignFaceGroups(photos);
	for (const photo of photos) {
		const bytes = bytesByIndex[photo.index];
		if (bytes) photo.setting = await settingLabel(bytes);
	}
	const keep = new Set(pickReferencePhotos({ prompt, photos }));
	const downloaded = photos.map((photo) => photo.index);
	const chosen = urls.filter((_, index) => keep.has(index));
	if (chosen.length) return chosen;
	const fallback = urls.filter((_, index) => downloaded.includes(index));
	return fallback.length ? fallback : [];
}
