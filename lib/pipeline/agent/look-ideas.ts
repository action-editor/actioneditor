/** Prompts for a planned avatar hour. Plates and clothes edits stay. The inventor job does not. */

export type LookIdea = {
	activity: string;
	location: string;
	keepClothes: boolean;
	/** People-free library photo for this place. Absent means text-to-image an empty plate. */
	backgroundUrl?: string;
};


const POSE_VERBS =
	/\b(?:sits?(?:\s+down)?|sitting(?!\s+room)|seated|sit\s+back|lying|lies\s+down|lie\s+down|laying|lays?\s+down|laid\s+down|reclining|recumbent|stands?\s+(?:back\s+)?up|standing\s+up|gets?\s+up|getting\s+up|stood\s+up|out\s+of\s+bed)\b/gi;

export type EmptyLibraryPhoto = {
	url: string;
	name?: string;
	/** Vision finished. A photo that was never indexed is not treated as empty. */
	indexed: boolean;
	labels?: string[];
	/** A face or a person box was found. */
	hasPerson: boolean;
};

/**
 * A library photo of this place with nobody in it. Avatar wardrobe stills are
 * never the background. No match means the caller text-to-images an empty plate.
 */
export function pickEmptyBackground(opts: {
	photos: EmptyLibraryPhoto[];
	wardrobeUrls: string[];
	activity: string;
	location: string;
}): string | null {
	const blocked = new Set(opts.wardrobeUrls.filter((url) => url.startsWith("http")));
	const tokens = `${opts.location} ${opts.activity}`
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((token) => token.length > 2);
	if (tokens.length === 0) return null;
	const empty = opts.photos.filter(
		(photo) =>
			photo.url.startsWith("http") &&
			!blocked.has(photo.url) &&
			photo.indexed &&
			!photo.hasPerson &&
			!(photo.labels ?? []).some((label) => label.toLowerCase() === "person"),
	);
	const hit = empty.find((photo) => {
		const hay = `${photo.name ?? ""} ${(photo.labels ?? []).join(" ")}`.toLowerCase();
		return tokens.some((token) => hay.includes(token));
	});
	return hit?.url ?? null;
}


export function scrubPoseWords(text: string): string {
	return text
		.replace(POSE_VERBS, "")
		.replace(/\s{2,}/g, " ")
		.replace(/\s+([,.])/g, "$1")
		.trim();
}


/** The edit keeps the pose already in the photo. Sit, lie, and stand-up stay out of this sentence. */
export function composeLookPrompt(idea: LookIdea): string {
	const activity = scrubPoseWords(idea.activity);
	const location = scrubPoseWords(idea.location);
	const place = [activity, location].filter(Boolean).join(" at ");
	const clothes = idea.keepClothes
		? "Keep the clothes from Picture 1."
		: "New clothes. The body under the clothes stays the same size.";
	const scene = place || "the day";
	return `${scene}. Keep the pose from Picture 1. Picture 1 is the only person in the frame. ${clothes}`;
}

/** Verbs that name a person doing something. A plate is the empty place, so these stay out. */
const PLATE_ACTIONS = new Set([
	"eating",
	"eats",
	"eat",
	"drinking",
	"drinks",
	"drink",
	"walking",
	"walks",
	"walk",
	"talking",
	"talks",
	"talk",
	"cooking",
	"cooks",
	"cook",
	"reading",
	"reads",
	"read",
	"watching",
	"watches",
	"watch",
	"playing",
	"plays",
	"play",
	"shopping",
	"shops",
	"shop",
	"running",
	"runs",
	"run",
	"hiking",
	"hikes",
	"hike",
	"dining",
	"dines",
	"dine",
]);

const PLATE_OUTDOOR = new Set([
	"street",
	"outdoor",
	"outside",
	"sidewalk",
	"beach",
	"park",
	"bench",
	"porch",
	"picnic",
	"pool",
]);

/** Empty place. The prompt never names people — that wording makes the model draw them. */
export function emptyPlatePrompt(idea: LookIdea): string {
	const where = scrubPoseWords(idea.location) || scrubPoseWords(idea.activity) || "room";
	const tokens = where
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((token) => token.length > 2 && !PLATE_ACTIONS.has(token));
	const words = tokens.length ? tokens : ["room"];
	const outdoor = words.some((word) => PLATE_OUTDOOR.has(word));
	const line = outdoor
		? `A wide photograph of an empty ${words.join(" ")}. Continue the ground, the path, and the daylight.`
		: `A wide photograph of an empty table set for ${words.join(" ")}. Empty chairs. Continue the floor, furniture, and light.`;
	return `${line} Leave the foreground empty.`;
}
