/**
 * Quiet ambient loop under speech. CLIP (or the motion prompt) picks a bed;
 * ffmpeg loops it. Not AudioX — no second GPU model.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isRetiredFile } from "./comfy-bundle-status.mjs";

export const AMBIENT_BED_IDS = [
	"auto",
	"birds",
	"water",
	"waves",
	"rain",
	"street",
	"room",
	"none",
];

export const AMBIENT_LOOP_IDS = [
	"birds",
	"water",
	"waves",
	"rain",
	"street",
	"room",
];

// Unset in the desktop app's CommonJS bundle (stage 7 host): ROOT is "" there.
const ROOT = import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "";

export function bedsRoot() {
	return process.env.AMBIENT_BEDS_DIR || "/opt/ambient-beds";
}

export function bedPath(id) {
	if (!id || id === "auto" || id === "none") return null;
	for (const ext of [".ogg", ".oga", ".wav", ".mp3"]) {
		const p = join(bedsRoot(), `${id}${ext}`);
		// A box baked before 2026-11-22 can still hold the share-alike loops.
		if (existsSync(p) && !isRetiredFile(p)) return p;
	}
	return null;
}

const PROMPT_RULES = [
	[/rain|storm|thunder|downpour/i, "rain"],
	// Shore / surf before generic water so a beach walk is not a pour/stream loop.
	[/\b(ocean|seaside|seashore|sea|surf|shore|coast|beach|waves?)\b/i, "waves"],
	[/river|lake|stream|waterfall|brook|fountain|water/i, "water"],
	[/bird|forest|garden|park|woods|trees|chirp/i, "birds"],
	[/street|city|traffic|urban|cars?|road|alley/i, "street"],
	[/indoor|studio|office|room|portrait|close[- ]?up|head and shoulders/i, "room"],
];

export function classifyBedFromPrompt(prompt) {
	const text = String(prompt ?? "").trim();
	if (!text) return null;
	for (const [re, id] of PROMPT_RULES) {
		if (re.test(text)) return id;
	}
	return null;
}

export function classifyBedFromImage(imagePath) {
	if (!imagePath || !existsSync(imagePath)) return null;
	const py = join(ROOT, "scripts", "classify-ambient.py");
	if (!existsSync(py)) return null;
	const r = spawnSync("python3", [py, imagePath], {
		encoding: "utf8",
		timeout: 60_000,
		env: { ...process.env, CUDA_VISIBLE_DEVICES: "" },
	});
	if (r.status !== 0) return null;
	const id = String(r.stdout ?? "")
		.trim()
		.split(/\s+/)[0];
	return AMBIENT_LOOP_IDS.includes(id) ? id : null;
}

export function ensureRoomBed() {
	const existing = bedPath("room");
	if (existing) return existing;
	mkdirSync(bedsRoot(), { recursive: true });
	const dest = join(bedsRoot(), "room.wav");
	const r = spawnSync(
		"ffmpeg",
		[
			"-y",
			"-f",
			"lavfi",
			"-i",
			"anoisesrc=color=brown:sample_rate=24000:duration=8",
			"-af",
			"volume=0.15",
			"-c:a",
			"pcm_s16le",
			dest,
		],
		{ encoding: "utf8" },
	);
	return r.status === 0 && existsSync(dest) ? dest : null;
}

export function resolveAmbientBed({
	bed = "auto",
	prompt = "",
	imagePath = null,
	closeUp = false,
} = {}) {
	const raw = String(bed ?? "auto")
		.trim()
		.toLowerCase();
	if (raw === "none") return { id: "none", path: null, source: "explicit" };
	if (raw !== "auto" && AMBIENT_LOOP_IDS.includes(raw)) {
		const path = raw === "room" ? ensureRoomBed() : bedPath(raw);
		return { id: raw, path, source: "explicit" };
	}
	const fromPrompt = classifyBedFromPrompt(prompt);
	if (fromPrompt) {
		const path = fromPrompt === "room" ? ensureRoomBed() : bedPath(fromPrompt);
		return { id: fromPrompt, path, source: "prompt" };
	}
	const fromClip = classifyBedFromImage(imagePath);
	if (fromClip) {
		const path = fromClip === "room" ? ensureRoomBed() : bedPath(fromClip);
		return { id: fromClip, path, source: "clip" };
	}
	if (closeUp) {
		return { id: "room", path: ensureRoomBed(), source: "closeUp" };
	}
	return { id: "none", path: null, source: "default" };
}
