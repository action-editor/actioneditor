import {
	type AiContentAvatarInput,
	type AiContentLayout,
	type AiContentObjectInput,
	planAiContentStills,
} from "./stills";
import {
	WORDS_PER_SCENE,
	countScriptWords,
	splitScriptForScenes,
} from "../avatar/script-words";
import {
	clipDurationForLine,
	clampClipDuration,
} from "../speech/placement";

/** One optional voiceover per hop. Another turn is another scene. */
export const MAX_LINES_PER_SCENE = 1;

export type SceneLine = {
	avatarId?: string;
	voiceId?: string;
	script: string;
	/** Spoken text when the script language differs from the Kokoro voice. */
	translation?: string;
	startSec: number;
};

/** What the voice reads: the edited translation when one is saved. */
export function lineToSpeak(line: Pick<SceneLine, "script" | "translation">): string {
	return line.translation?.trim() || line.script.trim();
}

export type SceneDraft = {
	motionPrompt: string;
	durationSec: number;
	lines: SceneLine[];
};

export function emptyLine(startSec = 0, avatarId?: string): SceneLine {
	return { avatarId, voiceId: "", script: "", startSec };
}

export function emptySceneDraft(avatarId?: string): SceneDraft {
	return {
		motionPrompt: "",
		durationSec: 5,
		lines: [emptyLine(0, avatarId)],
	};
}

/**
 * Draft fields the generation poll must not restore.
 *
 * An empty motion prompt or narration is intentional. `||` treated those as
 * missing and snapped the last saved segment text back into the textarea.
 * The same for duration: a finished take is often 5s, which used to overwrite
 * a length the user had just typed.
 */
export function liveSceneDraftFields(
	existing:
		| {
				motionPrompt?: string;
				lines?: SceneLine[];
				durationSec?: number;
		  }
		| undefined,
	live: {
		motion_prompt?: string | null;
		script?: string | null;
		lines?: unknown;
		duration_sec?: number | null;
	},
): { motionPrompt: string; lines: SceneLine[]; durationSec: number } {
	const parsed = parseSceneLines(live.lines, live.script);
	const remoteLines = parsed.length ? parsed : [emptyLine()];
	const lines = oneLine(existing?.lines ?? remoteLines);
	return {
		motionPrompt:
			existing != null ? (existing.motionPrompt ?? "") : (live.motion_prompt ?? ""),
		lines,
		durationSec: clipDurationForLine(
			lines[0]?.script,
			existing != null ? existing.durationSec : live.duration_sec,
		),
	};
}

export function parseSceneLines(raw: unknown, fallbackScript?: string | null): SceneLine[] {
	if (Array.isArray(raw)) {
		const lines: SceneLine[] = [];
		for (const row of raw) {
			if (!row || typeof row !== "object") continue;
			const o = row as Record<string, unknown>;
			const start = Number(o.startSec);
			const line: SceneLine = {
				script: typeof o.script === "string" ? o.script : "",
				startSec: Number.isFinite(start) ? start : 0,
			};
			if (typeof o.avatarId === "string") line.avatarId = o.avatarId;
			if (typeof o.voiceId === "string") line.voiceId = o.voiceId;
			if (typeof o.translation === "string" && o.translation.trim()) {
				line.translation = o.translation;
			}
			lines.push(line);
		}
		return oneLine(lines);
	}
	const script = typeof fallbackScript === "string" ? fallbackScript.trim() : "";
	return script ? [{ script, startSec: 0 }] : [];
}

/** Keep at most one line (first spoken, else first empty). */
export function oneLine(lines: SceneLine[]): SceneLine[] {
	if (lines.length <= 1) return lines;
	const spoken = spokenLines(lines);
	return spoken.length ? [spoken[0]] : [lines[0]];
}

export function spokenLines(lines: SceneLine[]): SceneLine[] {
	return lines.filter((l) => l.script.trim().length > 0);
}

export function primaryScript(lines: SceneLine[]): string | undefined {
	const first = spokenLines(lines)[0];
	return first ? lineToSpeak(first) || undefined : undefined;
}

export function primarySpeechStart(_lines: SceneLine[], _clipSec: number): number {
	return 0;
}

export type SceneCastMember = {
	name: string;
	voiceId?: string;
	lines: string[];
	startSec: number;
	hint: "left" | "right" | null;
	referenceImage?: string;
};

/** Which half of a two-person still the speaker occupies (avatar list order). */
export function speakerFaceHint(
	avatarId: string | undefined,
	avatarOrder: string[],
): "left" | "right" | null {
	const id = avatarId?.trim();
	if (!id || avatarOrder.length < 2) return null;
	const i = avatarOrder.indexOf(id);
	if (i < 0) return null;
	return i === 0 ? "left" : "right";
}

export function buildSceneCast(
	lines: SceneLine[],
	fallbackVoice?: string | null | {
		fallbackVoice?: string | null;
		avatarOrder?: string[];
		stillsByAvatar?: Record<string, string>;
	},
): SceneCastMember[] {
	const opts =
		fallbackVoice && typeof fallbackVoice === "object" ? fallbackVoice : { fallbackVoice };
	const voice = opts.fallbackVoice;
	const order = opts.avatarOrder ?? [];
	const stills = opts.stillsByAvatar ?? {};
	return spokenLines(lines)
		.slice(0, MAX_LINES_PER_SCENE)
		.map((l) => {
			const avatarId = l.avatarId?.trim();
			const referenceImage = avatarId ? stills[avatarId]?.trim() : "";
			return {
				name: avatarId || "character",
				voiceId: l.voiceId?.trim() || voice?.trim() || undefined,
				lines: [l.script.trim()],
				startSec: Math.max(0, Number(l.startSec) || 0),
				hint: speakerFaceHint(avatarId, order),
				...(referenceImage ? { referenceImage } : {}),
			};
		});
}

export function speakerAvatarIds(lines: SceneLine[]): string[] {
	const ids: string[] = [];
	for (const l of spokenLines(lines)) {
		const id = l.avatarId?.trim();
		if (id && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

export function planSceneStills(opts: {
	avatars: AiContentAvatarInput[];
	objects: AiContentObjectInput[];
	layout?: AiContentLayout;
	lines: SceneLine[];
}) {
	const speakers = speakerAvatarIds(opts.lines);
	// Shared scene: every selected avatar stays in the still. The speaker id
	// only chooses who speaks — it must not drop the listener.
	if (opts.layout === "shared_scene") {
		return planAiContentStills({
			avatars: opts.avatars,
			objects: opts.objects,
			layout: "shared_scene",
		});
	}
	if (speakers.length === 1) {
		return planAiContentStills({
			avatars: opts.avatars,
			objects: opts.objects,
			layout: opts.layout ?? "alternate",
			hopAvatarId: speakers[0],
		});
	}
	return planAiContentStills({
		avatars: opts.avatars,
		objects: opts.objects,
		layout: opts.layout,
	});
}

export type SceneFit = { blockers: string[]; notes: string[] };

/** Why this hop is too much for one Comfy clip. */
export function sceneFit(
	scene: SceneDraft,
	opts?: { avatarCount?: number },
): SceneFit {
	const blockers: string[] = [];
	const notes: string[] = [];
	const spoken = spokenLines(oneLine(scene.lines));
	const clip = spoken[0]
		? clipDurationForLine(spoken[0].script)
		: clampClipDuration(scene.durationSec);
	if (scene.lines.length > MAX_LINES_PER_SCENE || spokenLines(scene.lines).length > MAX_LINES_PER_SCENE) {
		blockers.push("One scene has one line. Add another scene (+) for the next turn.");
	}
	if (
		spoken.length === 1 &&
		!spoken[0].avatarId?.trim() &&
		(opts?.avatarCount ?? 0) >= 2
	) {
		blockers.push("Pick which avatar speaks so lip-sync can target that face.");
	}
	for (const line of spoken) {
		const words = countScriptWords(line.script);
		const pieces = splitScriptForScenes(line.script);
		if (pieces.length > 1) {
			notes.push(
				`${words} words — this scene keeps the first ${WORDS_PER_SCENE} (~5s). The rest continues on ${pieces.length - 1} more scene${pieces.length === 2 ? "" : "s"}.`,
			);
		}
	}
	if (spoken.length === 1 && splitScriptForScenes(spoken[0].script).length <= 1) {
		notes.push(
			`This clip is ~${clip}s (the line, max 5s). Add a scene before or after to pad motion.`,
		);
	}
	if (spoken.length === 1 && (opts?.avatarCount ?? 0) >= 2) {
		notes.push(
			"Two people stay in the wide shot. Lip-sync follows the avatar you pick — the other stays in frame, mouth closed.",
		);
	}
	return { blockers, notes };
}

/** Keep the first ~5s of a line on this hop; later chunks become following scenes. */
export function capLineToScene(lines: SceneLine[]): {
	lines: SceneLine[];
	overflow: SceneLine[];
} {
	const spoken = spokenLines(oneLine(lines));
	if (!spoken[0]) return { lines: oneLine(lines), overflow: [] };
	const chunks = splitScriptForScenes(spoken[0].script);
	const first: SceneLine = { ...spoken[0], script: chunks[0] ?? "", startSec: 0 };
	if (chunks.length <= 1) return { lines: [first], overflow: [] };
	return {
		lines: [first],
		overflow: chunks.slice(1).map((script) => ({
			...spoken[0],
			script,
			startSec: 0,
		})),
	};
}

/**
 * Put overflow words on the next empty scenes, or insert new ones.
 * Does not overwrite a scene that already has a line or a clip.
 */
export function spillScriptAcrossScenes<
	T extends {
		sortOrder: number;
		motionPrompt: string;
		durationSec: number;
		lines: SceneLine[];
		outputUrl?: string | null;
	},
>(
	scenes: T[],
	index: number,
	opts: { newScene: (sortOrder: number, avatarId?: string) => T },
): T[] {
	const card = scenes[index];
	if (!card) return scenes;
	const { lines, overflow } = capLineToScene(card.lines);
	if (!overflow.length) {
		const same =
			card.lines.length === lines.length &&
			(card.lines[0]?.script ?? "") === (lines[0]?.script ?? "") &&
			(card.lines[0]?.startSec ?? 0) === 0;
		if (same) return scenes;
		return scenes.map((s, i) =>
			i === index
				? {
						...s,
						lines,
						durationSec: clipDurationForLine(lines[0]?.script, s.durationSec),
					}
				: s,
		);
	}
	const next = scenes.slice();
	next[index] = {
		...card,
		lines,
		durationSec: clipDurationForLine(lines[0]?.script, card.durationSec),
	};
	let insertAt = index + 1;
	for (const extra of overflow) {
		const existing = next[insertAt];
		const empty =
			existing &&
			spokenLines(oneLine(existing.lines)).length === 0 &&
			!(existing.outputUrl ?? "").trim();
		const patch = {
			durationSec: clipDurationForLine(extra.script),
			lines: [extra],
		};
		if (empty) {
			next[insertAt] = {
				...existing,
				...patch,
				motionPrompt: existing.motionPrompt.trim() || card.motionPrompt,
			};
		} else {
			const created = opts.newScene(insertAt, extra.avatarId);
			next.splice(insertAt, 0, {
				...created,
				...patch,
				motionPrompt: card.motionPrompt,
			});
		}
		insertAt += 1;
	}
	return next.map((s, i) => ({ ...s, sortOrder: i }));
}

export function sceneBlocksGenerate(scene: SceneDraft): boolean {
	return sceneFit(scene).blockers.length > 0;
}

/** Move one scene; keep prompt, lines, and clip together. Remap sortOrder 0..n. */
export function moveSceneOrder<T extends { sortOrder: number }>(
	scenes: T[],
	fromIndex: number,
	toIndex: number,
): T[] {
	if (
		fromIndex === toIndex ||
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= scenes.length ||
		toIndex >= scenes.length
	) {
		return scenes;
	}
	const next = scenes.slice();
	const [item] = next.splice(fromIndex, 1);
	next.splice(toIndex, 0, item);
	return next.map((c, i) => ({ ...c, sortOrder: i }));
}

/** Previous sort_order values in the order they should appear after a move. */
export function sceneOrderAfterMove(
	sortOrders: number[],
	fromIndex: number,
	toIndex: number,
): number[] {
	if (
		fromIndex === toIndex ||
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= sortOrders.length ||
		toIndex >= sortOrders.length
	) {
		return sortOrders.slice();
	}
	const next = sortOrders.slice();
	const [item] = next.splice(fromIndex, 1);
	next.splice(toIndex, 0, item);
	return next;
}

/** Drop draft-only indexes; keep any persisted hop the client omitted. */
export function persistedSceneOrder(
	order: number[],
	persistedSorts: number[],
): number[] {
	const allow = new Set(persistedSorts);
	const requested = [...new Set(order.filter((n) => allow.has(n)))];
	const missing = persistedSorts.filter((n) => !requested.includes(n));
	return [...requested, ...missing];
}

/**
 * Full script only when the server will create the storyline (overflow once).
 * When leftover hops are already saved, send the capped line for this hop.
 */
export function generateHopLines(opts: {
	original: SceneLine[];
	capped: SceneLine[];
	hasStoryline: boolean;
}): SceneLine[] {
	return oneLine(opts.hasStoryline ? opts.capped : opts.original);
}

/**
 * Script for a new take of an existing hop.
 *
 * Sending a script or lines (even empty) is the current draft: empty means
 * motion-only. Omitting both keeps the previous take's line, so MCP can
 * regenerate a talking hop without repeating it.
 */
export function takeScriptForRegen(opts: {
	resolved?: string | null;
	previous?: string | null;
	script?: string;
	lines?: SceneLine[];
	liveLines?: unknown;
}): string | undefined {
	const resolved = opts.resolved?.trim() || undefined;
	const provided = typeof opts.script === "string" || Array.isArray(opts.lines);
	if (provided) return resolved;
	if (opts.liveLines !== undefined && opts.liveLines !== null) {
		return primaryScript(parseSceneLines(opts.liveLines)) || undefined;
	}
	return resolved ?? (opts.previous?.trim() || undefined);
}

/** Pin the generating bar to a scene id/key so remapped sortOrder cannot steal it. */
export function sceneCardIsRunning(
	card: { key: string; id?: string | null; sortOrder: number },
	running: { key?: string | null; id?: string | null; sortOrder?: number | null } | null,
): boolean {
	if (!running) return false;
	const runId = running.id?.trim();
	const cardId = card.id?.trim();
	if (runId && cardId) return runId === cardId;
	if (running.key && card.key === running.key) return true;
	return (
		typeof running.sortOrder === "number" && running.sortOrder === card.sortOrder
	);
}

/** Prefer the clip URL so a reorder cannot attach the wrong MP4 on refetch. */
export function takeMatchingScene<
	T extends {
		key: string;
		sortOrder: number;
		outputUrl?: string | null;
		id?: string | null;
	},
>(
	prev: T[],
	used: Set<string>,
	live: {
		sort_order: number;
		output_url?: string | null;
		storyline_scene_id?: string | null;
	},
): T | undefined {
	const take = (pred: (c: T) => boolean) => {
		const hit = prev.find((c) => !used.has(c.key) && pred(c));
		if (hit) used.add(hit.key);
		return hit;
	};
	const url = typeof live.output_url === "string" ? live.output_url.trim() : "";
	if (url) {
		const byUrl = take((c) => (c.outputUrl ?? "").trim() === url);
		if (byUrl) return byUrl;
	}
	const sceneId =
		typeof live.storyline_scene_id === "string"
			? live.storyline_scene_id.trim()
			: "";
	if (sceneId) {
		const byId = take((c) => (c.id ?? "").trim() === sceneId);
		if (byId) return byId;
	}
	return take(
		(c) => c.sortOrder === live.sort_order && !(c.outputUrl ?? "").trim(),
	);
}

/** Keep local visual order (including drafts) and attach live hops by clip URL. */
export function mergeStoryboardScenes<
	T extends {
		key: string;
		sortOrder: number;
		outputUrl?: string | null;
		id?: string | null;
	},
	S extends {
		sort_order: number;
		output_url?: string | null;
		storyline_scene_id?: string | null;
	},
>(
	prev: T[],
	live: S[],
	hydrate: (row: S, existing?: T) => T,
): T[] {
	const usedLive = new Set<number>();
	const assigned = new Array<T | undefined>(prev.length);
	const takeLive = (pred: (row: S) => boolean) =>
		live.findIndex((row, i) => !usedLive.has(i) && pred(row));

	for (let p = 0; p < prev.length; p++) {
		const url = (prev[p].outputUrl ?? "").trim();
		if (!url) continue;
		const i = takeLive((row) => (row.output_url ?? "").trim() === url);
		if (i >= 0) {
			usedLive.add(i);
			assigned[p] = hydrate(live[i], prev[p]);
		}
	}

	for (let p = 0; p < prev.length; p++) {
		if (assigned[p]) continue;
		const id = prev[p].id?.trim();
		if (!id) continue;
		const i = takeLive((row) => (row.storyline_scene_id ?? "").trim() === id);
		if (i >= 0) {
			usedLive.add(i);
			assigned[p] = hydrate(live[i], prev[p]);
		}
	}

	for (let p = 0; p < prev.length; p++) {
		if (assigned[p]) continue;
		if ((prev[p].outputUrl ?? "").trim()) continue;
		const i = takeLive((row) => row.sort_order === prev[p].sortOrder);
		if (i >= 0) {
			usedLive.add(i);
			assigned[p] = hydrate(live[i], prev[p]);
		}
	}

	const next: T[] = [];
	for (let p = 0; p < prev.length; p++) {
		next.push(assigned[p] ?? prev[p]);
	}
	live.forEach((row, i) => {
		if (!usedLive.has(i)) next.push(hydrate(row));
	});
	return next.map((c, i) => ({ ...c, sortOrder: i }));
}
