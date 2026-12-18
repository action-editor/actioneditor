/**
 * lib/mcp/video-format.ts — One canonical answer to "how big is this video?".
 *
 * Three separate things decide the pixels of a render, and a caller may know any
 * subset of them:
 *
 *   - aspect ratio  — 9:16, 16:9, 4:5 …  (the shape)
 *   - orientation   — portrait | landscape | square  (which way up)
 *   - resolution    — 720p | 1080p | 1440p | 4k  (how many pixels)
 *
 * Ratio implies orientation, and ratio + resolution implies exact width/height,
 * so the three overlap — which is precisely why a caller can contradict itself
 * ("16:9, portrait"). `resolveVideoFormat` collapses whatever was supplied into
 * one exact canvas, refuses to guess when two inputs disagree, and reports what
 * it had to assume so the agent can put the question to the user instead of
 * silently authoring a template at the wrong size.
 *
 * Deliberately dependency-free: this module is imported by the server tool
 * definitions AND by the browser relay handlers that run inside the editor tab.
 */

export type Orientation = "portrait" | "landscape" | "square";

export interface RatioPreset {
	/** Canonical id, e.g. "9:16". */
	readonly id: string;
	readonly w: number;
	readonly h: number;
	readonly orientation: Orientation;
	readonly label: string;
}

/**
 * The shapes we offer as presets. Any other ratio still resolves (see
 * `parseRatio`) — this list is what we *recommend* and what the enums advertise.
 */
export const RATIO_PRESETS: readonly RatioPreset[] = [
	{
		id: "9:16",
		w: 9,
		h: 16,
		orientation: "portrait",
		label: "Full-screen vertical — TikTok, Reels, Shorts",
	},
	{
		id: "2:3",
		w: 2,
		h: 3,
		orientation: "portrait",
		label: "Classic portrait still",
	},
	{
		id: "4:5",
		w: 4,
		h: 5,
		orientation: "portrait",
		label: "Tall feed post — Instagram/Facebook feed",
	},
	{
		id: "1:1",
		w: 1,
		h: 1,
		orientation: "square",
		label: "Square — feed posts that must not crop either way",
	},
	{
		id: "3:2",
		w: 3,
		h: 2,
		orientation: "landscape",
		label: "Classic horizontal still",
	},
	{
		id: "4:3",
		w: 4,
		h: 3,
		orientation: "landscape",
		label: "Classic landscape",
	},
	{
		id: "16:9",
		w: 16,
		h: 9,
		orientation: "landscape",
		label: "Widescreen — YouTube, web, LinkedIn",
	},
	{
		id: "21:9",
		w: 21,
		h: 9,
		orientation: "landscape",
		label: "Cinematic ultrawide",
	},
];

export interface PlatformPreset {
	readonly id: string;
	readonly label: string;
	/** The shape this platform posts at. */
	readonly ratio: string;
	/**
	 * The resolution we render for this platform. 4k throughout — the house
	 * standard — but kept per-platform so capping one (several of these
	 * re-encode above 1080p) stays a one-line change rather than a refactor.
	 */
	readonly resolution: string;
	/** Extra spellings; matching also ignores case, spaces and punctuation. */
	readonly aliases: readonly string[];
}

/**
 * Naming where a video is going settles both the shape and the resolution, so
 * "post it to YouTube Shorts" is the single most useful thing a user can say.
 */
export const PLATFORM_PRESETS: readonly PlatformPreset[] = [
	{
		id: "youtube-shorts",
		label: "YouTube Shorts",
		ratio: "9:16",
		resolution: "4k",
		aliases: ["shorts", "ytshorts"],
	},
	{
		id: "tiktok",
		label: "TikTok",
		ratio: "9:16",
		resolution: "4k",
		aliases: [],
	},
	{
		id: "instagram-reels",
		label: "Instagram Reels",
		ratio: "9:16",
		resolution: "4k",
		aliases: ["reels", "reel", "instagram", "insta", "ig", "igreels"],
	},
	{
		id: "facebook-reels",
		label: "Facebook Reels",
		ratio: "9:16",
		resolution: "4k",
		aliases: ["fbreels"],
	},
	{
		id: "instagram-story",
		label: "Instagram Story",
		ratio: "9:16",
		resolution: "4k",
		aliases: ["story", "stories", "igstory", "igstories"],
	},
	{
		id: "snapchat",
		label: "Snapchat",
		ratio: "9:16",
		resolution: "4k",
		aliases: ["snap"],
	},
	{
		id: "instagram-feed",
		label: "Instagram feed",
		ratio: "4:5",
		resolution: "4k",
		aliases: ["igfeed"],
	},
	{
		id: "facebook-feed",
		label: "Facebook feed",
		ratio: "4:5",
		resolution: "4k",
		aliases: ["facebook", "fb", "fbfeed"],
	},
	{
		id: "youtube",
		label: "YouTube",
		ratio: "16:9",
		resolution: "4k",
		aliases: ["yt", "youtubelong"],
	},
	{
		id: "vimeo",
		label: "Vimeo",
		ratio: "16:9",
		resolution: "4k",
		aliases: [],
	},
	{
		id: "linkedin",
		label: "LinkedIn",
		ratio: "16:9",
		resolution: "4k",
		aliases: ["li"],
	},
	{
		id: "x",
		label: "X / Twitter",
		ratio: "16:9",
		resolution: "4k",
		aliases: ["twitter", "tweet"],
	},
];

export const RATIO_IDS: readonly string[] = RATIO_PRESETS.map((r) => r.id);

export const ORIENTATIONS: readonly Orientation[] = [
	"portrait",
	"landscape",
	"square",
];

/**
 * Resolution tiers, keyed by SHORT side — the long side falls out of the ratio.
 * Same numbers as `QUALITY_SHORT_SIDE` in lib/bulk-generate/types.ts, which
 * scales an already-chosen canvas at export time.
 */
export const RESOLUTION_SHORT_SIDE: Record<string, number> = {
	"720p": 720,
	"1080p": 1080,
	"1440p": 1440,
	"4k": 2160,
};

export const RESOLUTION_IDS: readonly string[] = Object.keys(
	RESOLUTION_SHORT_SIDE,
);

/**
 * What we fall back to when nobody says: portrait, at the highest tier we
 * offer. Rendering down is lossless and rendering up is not, so an unanswered
 * size question resolves in favour of quality — the encoder probe in the export
 * paths steps a canvas down when a device can't sustain it.
 */
export const DEFAULT_RATIO_ID = "9:16";
export const DEFAULT_RESOLUTION_ID = "4k";

/** The ratio we reach for when orientation is known but the shape isn't. */
const DEFAULT_RATIO_BY_ORIENTATION: Record<Orientation, string> = {
	portrait: "9:16",
	landscape: "16:9",
	square: "1:1",
};

const ORIENTATION_ALIASES: Record<string, Orientation> = {
	portrait: "portrait",
	vertical: "portrait",
	tall: "portrait",
	upright: "portrait",
	landscape: "landscape",
	horizontal: "landscape",
	wide: "landscape",
	widescreen: "landscape",
	square: "square",
};

const RESOLUTION_ALIASES: Record<string, string> = {
	"720": "720p",
	"720p": "720p",
	hd: "720p",
	"1080": "1080p",
	"1080p": "1080p",
	fhd: "1080p",
	fullhd: "1080p",
	"1440": "1440p",
	"1440p": "1440p",
	"2k": "1440p",
	qhd: "1440p",
	"2160": "4k",
	"2160p": "4k",
	"4k": "4k",
	uhd: "4k",
};

/**
 * Platform lookup keyed on letters and digits only, so "YouTube Shorts",
 * "youtube-shorts" and "youtube_shorts" are one entry. Users type the label,
 * not the id.
 */
const PLATFORM_BY_KEY = new Map<string, PlatformPreset>();
for (const preset of PLATFORM_PRESETS) {
	for (const name of [preset.id, preset.label, ...preset.aliases]) {
		PLATFORM_BY_KEY.set(platformKey(name), preset);
	}
}

function platformKey(v: string): string {
	return v.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export class VideoFormatError extends Error {
	/** Structured question to put to the user, when the failure is a real ambiguity. */
	readonly question?: VideoFormatQuestion;
	constructor(message: string, question?: VideoFormatQuestion) {
		super(message);
		this.name = "VideoFormatError";
		this.question = question;
	}
}

/** A choice we need a human to make, with the exact args for each answer. */
export interface VideoFormatOption {
	label: string;
	platform?: string;
	ratio?: string;
	orientation?: Orientation;
	resolution?: string;
	width?: number;
	height?: number;
}

export interface VideoFormatQuestion {
	/** Which of ratio / orientation / resolution is unresolved or contradictory. */
	fields: string[];
	/** Ready to put to the user as-is. */
	question: string;
	options: VideoFormatOption[];
}

export interface VideoFormatRequest {
	ratio?: unknown;
	orientation?: unknown;
	/** Tier name ("1080p", "4k", "auto") — not pixel dimensions. */
	resolution?: unknown;
	width?: unknown;
	height?: unknown;
	/** Optional platform hint, e.g. "tiktok", used only when ratio is absent. */
	platform?: unknown;
}

export interface ResolvedVideoFormat {
	width: number;
	height: number;
	/** Canonical preset id, or "w:h" for a ratio we don't preset. */
	ratio: string;
	orientation: Orientation;
	/** Tier id, or "custom" when explicit pixels don't land on a tier. */
	resolution: string;
	/** The platform preset that supplied the shape/resolution, if one did. */
	platform?: string;
	/** True when the caller pinned down ratio, orientation AND resolution. */
	complete: boolean;
	/** The ones we filled in ourselves. Empty when `complete`. */
	assumed: string[];
	/** How we read the input — normalizations, inferences, fallbacks. */
	notes: string[];
	/** Present unless `complete`. Ask this before committing to a canvas. */
	question?: VideoFormatQuestion;
}

// ── parsing ──────────────────────────────────────────────────────────────────

function norm(v: unknown): string | undefined {
	if (typeof v === "number" && Number.isFinite(v)) return String(v);
	if (typeof v !== "string") return undefined;
	const s = v.trim().toLowerCase().replace(/\s+/g, "");
	return s === "" ? undefined : s;
}

function findPreset(id: string): RatioPreset | undefined {
	return RATIO_PRESETS.find((p) => p.id === id);
}

/** Canonical `w:h` id, or null if the string is not a ratio. */
export function normalizeRatioId(raw: unknown): string | null {
	try {
		const { ratio } = parseRatio(raw, []);
		return ratio?.id ?? null;
	} catch {
		return null;
	}
}

/** Reduced integer parts for a ratio id (`16:9` → 16, 9). */
export function ratioParts(raw: unknown): { w: number; h: number } | null {
	try {
		const { ratio } = parseRatio(raw, []);
		return ratio ? { w: ratio.w, h: ratio.h } : null;
	} catch {
		return null;
	}
}

/** Reduce w:h so 1920:1080 and 16:9 name the same ratio. */
function reduce(w: number, h: number): { w: number; h: number } {
	const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
	const d = gcd(Math.round(w), Math.round(h)) || 1;
	return { w: Math.round(w) / d, h: Math.round(h) / d };
}

interface ParsedRatio {
	id: string;
	w: number;
	h: number;
	orientation: Orientation;
	preset?: RatioPreset;
}

function ratioFromParts(w: number, h: number): ParsedRatio {
	const r = reduce(w, h);
	const id = `${r.w}:${r.h}`;
	const preset = findPreset(id);
	return {
		id: preset?.id ?? id,
		w: r.w,
		h: r.h,
		orientation:
			preset?.orientation ??
			(r.w === r.h ? "square" : r.w < r.h ? "portrait" : "landscape"),
		preset,
	};
}

/**
 * Accepts "9:16", "9x16", "9/16" and — because agents do this — a bare
 * orientation word in the ratio slot.
 */
function parseRatio(
	raw: unknown,
	notes: string[],
): { ratio?: ParsedRatio; orientation?: Orientation } {
	const s = norm(raw);
	if (!s) return {};

	const asOrientation = ORIENTATION_ALIASES[s];
	if (asOrientation) {
		notes.push(
			`Read ratio "${String(raw)}" as the orientation "${asOrientation}" — it names a direction, not a shape.`,
		);
		return { orientation: asOrientation };
	}

	const parts = s.split(/[:x/]/);
	if (parts.length === 2) {
		const w = Number(parts[0]);
		const h = Number(parts[1]);
		if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
			const parsed = ratioFromParts(w, h);
			if (parsed.id !== s && !parsed.preset) {
				notes.push(`Normalized ratio "${String(raw)}" to ${parsed.id}.`);
			}
			return { ratio: parsed };
		}
	}

	throw new VideoFormatError(
		`Unrecognized aspect ratio "${String(raw)}". Use one of ${RATIO_IDS.join(", ")}, or any "w:h" pair (e.g. "16:10").`,
	);
}

function parseOrientation(raw: unknown): Orientation | undefined {
	const s = norm(raw);
	if (!s) return undefined;
	const hit = ORIENTATION_ALIASES[s];
	if (hit) return hit;
	throw new VideoFormatError(
		`Unrecognized orientation "${String(raw)}". Use ${ORIENTATIONS.join(", ")} (or the aliases vertical / horizontal).`,
	);
}

/** Returns undefined for "auto" — the caller decides what native means. */
function parseResolution(raw: unknown, notes: string[]): string | undefined {
	const s = norm(raw);
	if (!s) return undefined;
	if (s === "auto" || s === "native" || s === "source" || s === "default") {
		notes.push(
			`Resolution "${String(raw)}" means "match the source", which a new canvas has none of — using ${DEFAULT_RESOLUTION_ID}.`,
		);
		return undefined;
	}
	const hit = RESOLUTION_ALIASES[s];
	if (hit) return hit;
	throw new VideoFormatError(
		`Unrecognized resolution "${String(raw)}". Use ${RESOLUTION_IDS.join(", ")} (or auto), or pass explicit width and height.`,
	);
}

function parsePlatform(raw: unknown): PlatformPreset | undefined {
	if (typeof raw !== "string" || raw.trim() === "") return undefined;
	const preset = PLATFORM_BY_KEY.get(platformKey(raw));
	if (!preset) {
		throw new VideoFormatError(
			`Unknown platform "${raw}". Known: ${platformNames().join(", ")}.`,
		);
	}
	return preset;
}

export function platformNames(): string[] {
	return PLATFORM_PRESETS.map((p) => p.id);
}

/** Which platforms post at a given shape — used by the catalog. */
export function platformsForRatio(ratioId: string): string[] {
	return PLATFORM_PRESETS.filter((p) => p.ratio === ratioId).map((p) => p.id);
}

function optPixels(v: unknown): number | undefined {
	const n = typeof v === "number" ? v : Number(norm(v));
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return n;
}

// ── dimensions ───────────────────────────────────────────────────────────────

/** Encoders want even dimensions; 16px is the floor the editor accepts. */
function even(n: number): number {
	const v = Math.max(16, Math.round(n));
	return v % 2 === 0 ? v : v + 1;
}

/** Exact canvas for a w:h shape at a given SHORT side. */
export function dimensionsFor(
	w: number,
	h: number,
	shortSide: number,
): { width: number; height: number } {
	if (w <= h) {
		return { width: even(shortSide), height: even((shortSide * h) / w) };
	}
	return { width: even((shortSide * w) / h), height: even(shortSide) };
}

/** Canvas for a preset ratio id at a resolution tier. Throws on unknown ids. */
export function dimensionsForRatio(
	ratioId: string,
	resolutionId: string = DEFAULT_RESOLUTION_ID,
): { width: number; height: number } {
	const notes: string[] = [];
	const { ratio } = parseRatio(ratioId, notes);
	if (!ratio) {
		throw new VideoFormatError(`"${ratioId}" is not an aspect ratio.`);
	}
	const shortSide =
		RESOLUTION_SHORT_SIDE[parseResolution(resolutionId, notes) ?? ""] ??
		RESOLUTION_SHORT_SIDE[DEFAULT_RESOLUTION_ID];
	return dimensionsFor(ratio.w, ratio.h, shortSide);
}

function resolutionOfShortSide(shortSide: number): string {
	for (const [id, side] of Object.entries(RESOLUTION_SHORT_SIDE)) {
		if (side === shortSide) return id;
	}
	return "custom";
}

// ── the resolver ─────────────────────────────────────────────────────────────

/** Ratios within this much of each other are the same shape (rounding slack). */
const RATIO_TOLERANCE = 0.02;

/**
 * Collapse whatever the caller supplied into one exact canvas.
 *
 * Throws `VideoFormatError` when an input is unreadable, or when two inputs
 * contradict each other — in the second case with a `question` carrying the
 * concrete choices, because only the user can say which one they meant.
 */
export function resolveVideoFormat(
	req: VideoFormatRequest,
): ResolvedVideoFormat {
	const notes: string[] = [];
	const parsedRatio = parseRatio(req.ratio, notes);
	const explicitOrientation = parseOrientation(req.orientation);
	const resolution = parseResolution(req.resolution, notes);
	const width = optPixels(req.width);
	const height = optPixels(req.height);

	// An orientation word in the ratio slot is still the caller stating an
	// orientation — but if they stated a different one in the proper slot, that
	// is a contradiction rather than something to silently pick a winner for.
	if (
		explicitOrientation &&
		parsedRatio.orientation &&
		explicitOrientation !== parsedRatio.orientation
	) {
		throw conflict(
			`ratio "${String(req.ratio)}" and orientation "${String(req.orientation)}" name different orientations.`,
			["ratio", "orientation"],
			[explicitOrientation, parsedRatio.orientation].map((o) => ({
				label: `${o} (${DEFAULT_RATIO_BY_ORIENTATION[o]})`,
				ratio: DEFAULT_RATIO_BY_ORIENTATION[o],
				orientation: o,
			})),
		);
	}

	let ratio = parsedRatio.ratio;
	let orientation = explicitOrientation ?? parsedRatio.orientation;

	const saidOrientation = Boolean(orientation);
	const saidResolution = Boolean(resolution);

	// A platform answers both questions at once: the shape it posts at, and the
	// resolution it actually delivers. Neither overrides something the caller
	// stated outright.
	const platform = parsePlatform(req.platform);
	if (platform && !ratio && !saidOrientation) {
		const preset = findPreset(platform.ratio) as RatioPreset;
		ratio = ratioFromParts(preset.w, preset.h);
		notes.push(
			`${platform.label} posts at ${platform.ratio}, so that's the shape.`,
		);
	} else if (platform && ratio && ratio.id !== platform.ratio) {
		// Not a conflict to refuse: platforms accept off-spec shapes and letterbox
		// them, and the caller naming a ratio outright is the stronger signal. Say
		// it out loud, though — it's usually a mistake.
		notes.push(
			`${platform.label} posts at ${platform.ratio}, but you asked for ${ratio.id} — keeping ${ratio.id}, which ${platform.label} will letterbox.`,
		);
	}
	const saidRatio = Boolean(ratio);

	// ── explicit pixels win, but must not contradict what else was said ──
	if (width && height) {
		const actual = ratioFromParts(width, height);
		const actualValue = width / height;

		if (ratio && Math.abs(actualValue - ratio.w / ratio.h) > RATIO_TOLERANCE) {
			throw conflict(
				`width ${Math.round(width)} × height ${Math.round(height)} is ${actual.id}, which is not the requested ${ratio.id}.`,
				["ratio", "width", "height"],
				[
					{
						label: `Keep the exact pixels (${Math.round(width)}×${Math.round(height)}, ${actual.id})`,
						width: Math.round(width),
						height: Math.round(height),
					},
					{
						label: `Keep the ${ratio.id} shape instead`,
						ratio: ratio.id,
						resolution: resolution ?? DEFAULT_RESOLUTION_ID,
					},
				],
			);
		}

		if (
			saidOrientation &&
			orientation &&
			orientation !== actual.orientation
		) {
			throw conflict(
				`width ${Math.round(width)} × height ${Math.round(height)} is ${actual.orientation}, not ${orientation}.`,
				["orientation", "width", "height"],
				[
					{
						label: `Keep the exact pixels (${actual.orientation}, ${actual.id})`,
						width: Math.round(width),
						height: Math.round(height),
					},
					{
						label: `Switch to ${orientation} at ${flip(actual).id}`,
						ratio: flip(actual).id,
						resolution: resolution ?? DEFAULT_RESOLUTION_ID,
					},
				],
			);
		}

		const shortSide = Math.min(even(width), even(height));
		const tier = resolutionOfShortSide(shortSide);
		if (saidResolution && resolution && RESOLUTION_SHORT_SIDE[resolution] !== shortSide) {
			throw conflict(
				`width ${Math.round(width)} × height ${Math.round(height)} has a short side of ${shortSide}px, which is not ${resolution} (${RESOLUTION_SHORT_SIDE[resolution]}px).`,
				["resolution", "width", "height"],
				[
					{
						label: `Keep the exact pixels (${Math.round(width)}×${Math.round(height)})`,
						width: Math.round(width),
						height: Math.round(height),
					},
					{
						label: `Keep ${resolution} at ${actual.id}`,
						ratio: actual.id,
						resolution,
					},
				],
			);
		}

		return {
			width: even(width),
			height: even(height),
			ratio: actual.id,
			orientation: actual.orientation,
			resolution: tier,
			complete: true,
			assumed: [],
			notes,
		};
	}

	if (width || height) {
		notes.push(
			`Only ${width ? "width" : "height"} was given; pixel sizing needs both, so the ratio decided the other side.`,
		);
	}

	// ── ratio vs orientation ──
	if (ratio && saidOrientation && orientation && orientation !== ratio.orientation) {
		const flipped = flip(ratio);
		throw conflict(
			`${ratio.id} is ${ratio.orientation}, but you asked for ${orientation}.`,
			["ratio", "orientation"],
			ratio.orientation === "square" || orientation === "square"
				? [
						{ label: `Square at 1:1`, ratio: "1:1" },
						{
							label: `Keep ${ratio.id} (${ratio.orientation})`,
							ratio: ratio.id,
							orientation: ratio.orientation,
						},
					]
				: [
						{
							label: `${orientation} — flip it to ${flipped.id}`,
							ratio: flipped.id,
							orientation,
						},
						{
							label: `${ratio.orientation} — keep ${ratio.id}`,
							ratio: ratio.id,
							orientation: ratio.orientation,
						},
					],
		);
	}

	// Orientation follows from the ratio, so a caller who named a ratio has told
	// us the shape outright — only a missing ratio is a guess on our part.
	const assumed: string[] = [];

	if (!ratio) {
		const id = orientation
			? DEFAULT_RATIO_BY_ORIENTATION[orientation]
			: DEFAULT_RATIO_ID;
		const preset = findPreset(id) as RatioPreset;
		ratio = ratioFromParts(preset.w, preset.h);
		assumed.push("ratio");
		if (!saidOrientation) assumed.push("orientation");
		notes.push(
			orientation
				? `No aspect ratio given — used the default ${orientation} shape, ${id}. Other ${orientation} options exist.`
				: `Neither aspect ratio nor orientation given — used the social default, ${id}.`,
		);
	}
	orientation = orientation ?? ratio.orientation;

	const resolutionId =
		resolution ?? platform?.resolution ?? DEFAULT_RESOLUTION_ID;
	if (!saidResolution) {
		assumed.push("resolution");
		notes.push(
			platform
				? `No resolution given — used ${resolutionId}, the default for ${platform.label}.`
				: `No resolution given — used ${DEFAULT_RESOLUTION_ID}.`,
		);
	}

	const dims = dimensionsFor(
		ratio.w,
		ratio.h,
		RESOLUTION_SHORT_SIDE[resolutionId],
	);

	const complete = saidRatio && saidResolution;
	return {
		width: dims.width,
		height: dims.height,
		ratio: ratio.id,
		orientation,
		resolution: resolutionId,
		complete,
		assumed,
		notes,
		...(platform ? { platform: platform.id } : {}),
		...(complete
			? {}
			: {
					question: missingQuestion(
						assumed,
						ratio,
						orientation,
						resolutionId,
						platform,
					),
				}),
	};
}

/** Non-throwing form, for the negotiation tool. */
export function tryResolveVideoFormat(
	req: VideoFormatRequest,
):
	| { ok: true; format: ResolvedVideoFormat }
	| { ok: false; error: string; question?: VideoFormatQuestion } {
	try {
		return { ok: true, format: resolveVideoFormat(req) };
	} catch (err) {
		if (err instanceof VideoFormatError) {
			return { ok: false, error: err.message, question: err.question };
		}
		throw err;
	}
}

function flip(r: ParsedRatio): ParsedRatio {
	return ratioFromParts(r.h, r.w);
}

function conflict(
	summary: string,
	fields: string[],
	options: VideoFormatOption[],
): VideoFormatError {
	const question = `${summary} Which did you mean: ${options.map((o) => o.label).join(", or ")}?`;
	return new VideoFormatError(
		`Contradictory video format — ${question} Ask the user, then call again with the answer (or use video_format_resolve to check first).`,
		{ fields, question, options },
	);
}

/**
 * The question for the *incomplete* case, always paired with concrete options
 * the caller can hand straight back.
 *
 * When the shape is still open, the question to ask is NOT "what aspect ratio
 * do you want" — most people don't think in ratios — it's "where are you
 * posting this", which answers the shape and the resolution together. Once the
 * shape is settled, only the resolution is re-asked; a caller who pinned two of
 * the three is never made to restate all three.
 */
function missingQuestion(
	assumed: string[],
	ratio: ParsedRatio,
	orientation: Orientation,
	resolutionId: string,
	platform?: PlatformPreset,
): VideoFormatQuestion {
	const current = `${ratio.id} at ${resolutionId} (${dimsLabel(ratio, resolutionId)})`;
	const shapeOpen =
		assumed.includes("ratio") || assumed.includes("orientation");

	if (shapeOpen) {
		return {
			fields: assumed,
			question: `Where is this video going? Naming the platform settles the shape and the resolution in one answer — ${PLATFORM_PRESETS.slice(0, 4)
				.map((p) => `${p.label} (${p.ratio}, ${p.resolution})`)
				.join(", ")}, and so on. Or give me an aspect ratio and resolution directly. Until you say, I've used ${current}.`,
			options: [
				...PLATFORM_PRESETS.map((p) => ({
					label: `${p.label} — ${p.ratio} at ${p.resolution}`,
					platform: p.id,
					ratio: p.ratio,
					resolution: p.resolution,
				})),
				...RATIO_PRESETS.map((p) => ({
					label: `${p.id} — ${p.label}`,
					ratio: p.id,
					orientation: p.orientation,
					resolution: resolutionId,
				})),
			],
		};
	}

	// Shape settled, resolution not. Name the shape we locked in alongside the
	// resolution we picked, so confirming one doesn't read as confirming both —
	// but only credit the platform for a shape it actually chose, since the
	// caller may have overridden it.
	const shapeFromPlatform = platform?.ratio === ratio.id;
	return {
		fields: assumed,
		question: platform
			? `${shapeFromPlatform ? `${platform.label} posts at ${ratio.id}` : `You asked for ${ratio.id} on ${platform.label}`}, and I've defaulted to ${current}. Keep that, or pick another resolution? Lower tiers render faster and upload smaller; several platforms re-encode above 1080p anyway.`
			: `I assumed the resolution (${resolutionId}), giving ${current}. Confirm that, or tell me which resolution you want — lower tiers render faster.`,
		options: RESOLUTION_IDS.map((id) => ({
			label:
				id === resolutionId
					? `${id} — ${dimsLabel(ratio, id)} (current default)`
					: `${id} — ${dimsLabel(ratio, id)}`,
			ratio: ratio.id,
			orientation,
			resolution: id,
		})),
	};
}

function dimsLabel(ratio: ParsedRatio, resolutionId: string): string {
	const d = dimensionsFor(
		ratio.w,
		ratio.h,
		RESOLUTION_SHORT_SIDE[resolutionId] ??
			RESOLUTION_SHORT_SIDE[DEFAULT_RESOLUTION_ID],
	);
	return `${d.width}×${d.height}`;
}

/** The full catalog, for the discovery half of `video_format_resolve`. */
export function videoFormatCatalog() {
	return {
		ratios: RATIO_PRESETS.map((p) => ({
			id: p.id,
			orientation: p.orientation,
			label: p.label,
			platforms: platformsForRatio(p.id),
			dimensions: Object.fromEntries(
				RESOLUTION_IDS.map((r) => {
					const d = dimensionsFor(p.w, p.h, RESOLUTION_SHORT_SIDE[r]);
					return [r, `${d.width}x${d.height}`];
				}),
			),
		})),
		orientations: [...ORIENTATIONS],
		resolutions: RESOLUTION_IDS.map((id) => ({
			id,
			shortSidePx: RESOLUTION_SHORT_SIDE[id],
		})),
		/**
		 * The most useful list here: one answer ("YouTube Shorts") fixes both the
		 * shape and the resolution, so an agent can offer these as the choices
		 * rather than asking someone to think in aspect ratios.
		 */
		platforms: PLATFORM_PRESETS.map((p) => {
			const preset = findPreset(p.ratio) as RatioPreset;
			const d = dimensionsFor(
				preset.w,
				preset.h,
				RESOLUTION_SHORT_SIDE[p.resolution],
			);
			return {
				id: p.id,
				label: p.label,
				ratio: p.ratio,
				resolution: p.resolution,
				dimensions: `${d.width}x${d.height}`,
			};
		}),
		defaults: { ratio: DEFAULT_RATIO_ID, resolution: DEFAULT_RESOLUTION_ID },
	};
}
