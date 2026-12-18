/**
 * Closed format taxonomy for viral / library videos.
 * Qwen classifies into these labels; do not invent new ones at ingest time.
 */

export const FORMAT_IDS = [
	"talking-head-captions",
	"pov",
	"listicle-text",
	"green-screen",
	"stitch-reaction",
	"before-after",
	"day-in-the-life",
	"tutorial-screen",
	"storytime",
	"skit",
	"product-demo",
	"street-interview",
	"montage-vo",
] as const;

export type FormatId = (typeof FORMAT_IDS)[number];

export const FORMAT_LABELS: Record<FormatId, string> = {
	"talking-head-captions": "Talking-head + captions",
	pov: "POV / you're not gonna believe",
	"listicle-text": "Listicle / text-on-screen",
	"green-screen": "Green-screen commentary",
	"stitch-reaction": "Stitch / duet / reaction",
	"before-after": "Before-after / proof",
	"day-in-the-life": "Day-in-the-life",
	"tutorial-screen": "Tutorial / screen-record",
	storytime: "Storytime",
	skit: "Skit / sketch",
	"product-demo": "Product-demo / UGC-ad",
	"street-interview": "Street-interview / vox-pop",
	"montage-vo": "Montage / b-roll + VO",
};

const ALIASES: Record<string, FormatId> = {
	"talking head": "talking-head-captions",
	talkinghead: "talking-head-captions",
	captions: "talking-head-captions",
	"point of view": "pov",
	listicle: "listicle-text",
	"text on screen": "listicle-text",
	greenscreen: "green-screen",
	"green screen": "green-screen",
	stitch: "stitch-reaction",
	duet: "stitch-reaction",
	reaction: "stitch-reaction",
	"before after": "before-after",
	"day in the life": "day-in-the-life",
	tutorial: "tutorial-screen",
	screenrecord: "tutorial-screen",
	sketch: "skit",
	ugc: "product-demo",
	"product demo": "product-demo",
	interview: "street-interview",
	montage: "montage-vo",
};

export function parseFormatId(raw: string | null | undefined): FormatId | null {
	if (!raw) return null;
	const key = raw.trim().toLowerCase().replace(/[_]+/g, "-");
	if ((FORMAT_IDS as readonly string[]).includes(key)) return key as FormatId;
	const spaced = key.replace(/-/g, " ");
	return ALIASES[key] ?? ALIASES[spaced] ?? null;
}
