/**
 * Which reference photos to keep when the same person appears more than once.
 * Named photo wins. Otherwise one photo per face: pose that fits the prompt,
 * then background closer to the prompt, then a larger sharper face.
 */

const FACE_MATCH = 0.42;

const POSE_RULES = [
	[/lying|lie down|on (?:her|his|their) back|reclining|in bed/, "reclining"],
	[/sitting|seated|on a (?:chair|sofa|couch)/, "seated"],
	[/standing|walk(?:ing)?|talking|conversation|on the street/, "upright"],
];

const SETTING_WORDS = [
	"street",
	"outdoor",
	"outside",
	"sidewalk",
	"indoor",
	"room",
	"bed",
	"bedroom",
	"gym",
	"beach",
	"kitchen",
	"studio",
	"park",
	"couch",
	"sofa",
	"bench",
	"porch",
	"diner",
	"booth",
	"restaurant",
	"picnic",
	"breakfast",
	"dinner",
	"lounge",
	"pool",
];

export function wantedPose(prompt) {
	const text = String(prompt ?? "").toLowerCase();
	for (const [re, pose] of POSE_RULES) {
		if (re.test(text)) return pose;
	}
	return null;
}

export function poseScore(photoPose, wanted) {
	if (!wanted) return 1;
	if (!photoPose || photoPose === "unknown") return 1;
	if (photoPose === wanted) return 2;
	if (wanted === "upright" && photoPose === "closeup") return 1;
	return 0;
}

export function settingScore(prompt, setting) {
	const have = String(setting ?? "").toLowerCase();
	if (!have) return 0;
	const text = String(prompt ?? "").toLowerCase();
	return SETTING_WORDS.filter((word) => text.includes(word) && have.includes(word))
		.length;
}

export function namedIndexes(prompt, count) {
	const text = String(prompt ?? "").toLowerCase();
	const out = new Set();
	for (const match of text.matchAll(/(?:picture|photo|image)\s*(\d+)/g)) {
		const n = Number(match[1]);
		if (n >= 1 && n <= count) out.add(n - 1);
	}
	if (/\bfirst (?:photo|picture|image)\b/.test(text)) out.add(0);
	if (/\bsecond (?:photo|picture|image)\b/.test(text) && count > 1) out.add(1);
	return [...out];
}

export function keepEveryCopy(prompt) {
	return /\b(both|two of (?:her|him|them)|each of them|all (?:of )?them)\b/i.test(
		String(prompt ?? ""),
	);
}

const GARMENT =
	/\b(wear(?:ing|s)?|dressed|outfit|clothes|clothing|jacket|shirt|t-?shirt|top|dress|gown|legging|pants|skirt|coat|corset|shoes?|hat|color|blue|red|black|white)\b/i;
const SCENE =
	/\b(street|talking|together|background|room|bed|bedroom|outdoor|outside|scene|sidewalk|park|gym|beach)\b/i;

/**
 * "At the camera", "in the mirror", "on the left": what she looks at, a prop, or a spot in the frame.
 * Read as a place, "She smiles at the camera." replaced the room with "a wide photograph of a camera" (job e6d9392e).
 * Keep in lockstep with lib/image-compose.ts.
 */
const NOT_A_PLACE_WORD =
	/^(?:camera|lens|viewer|mirror|phone|screen|air|left|right|middle|center|centre|front|back|side|top|bottom|foreground|edge|corner|frame|picture|photo|image|pose|way|moment|hands?|arms?|lap|face|eyes?)$/;
const GAZE_BEFORE_AT = /\b(?:look|star|glanc|gaz|point|wav|wink|peer)[a-z]*(?:\s+[a-z]+)?\s+$/;

function notAPlace(phrase, before, whole) {
	const last = phrase.trim().split(/\s+/).pop() ?? "";
	if (NOT_A_PLACE_WORD.test(last)) return true;
	return /^at\b/.test(whole) && GAZE_BEFORE_AT.test(before);
}

/**
 * Only a word that names somewhere to be makes "in a ..." a place. Any noun used to count, so "in a red dress",
 * "on a tray", "in a good mood" and "at a joke" each replaced the photo's room (15 of 40 everyday edit prompts).
 * The phrase is kept through its place word: "kitchen holding a cup" is "kitchen".
 * Keep in lockstep with lib/image-compose.ts.
 */
const PLACE_WORD = new RegExp(
	"^(?:alley|alleyway|apartment|aquarium|arcade|arena|attic|bakery|balcony|bar|barn|basement|bathroom|beach|bedroom|bench|boardwalk|boat|booth|bridge|bus|cabin|cafe|campsite|canyon|car|carnival|casino|castle|cathedral|cave|cellar|cemetery|chapel|church|cinema|circus|city|classroom|club|cliff|clinic|concert|cottage|counter|countryside|courtyard|deck|desert|desk|diner|dock|dojo|dorm|downtown|driveway|elevator|factory|fair|farm|ferry|festival|field|forest|gallery|garage|garden|glacier|greenhouse|gym|hall|hallway|harbor|highway|hill|hilltop|home|hospital|hotel|house|island|jungle|kitchen|lab|laboratory|lake|library|lighthouse|lobby|loft|lounge|mall|mansion|marina|market|meadow|metro|moon|mosque|mountains?|museum|neighborhood|nursery|ocean|office|orchard|palace|pantry|parade|park|party|path|patio|penthouse|picnic|pier|plane|playground|plaza|pool|porch|prairie|pub|ranch|restaurant|rink|river|road|roof|room|rooftop|ruins|runway|salon|sauna|school|sea|shop|shore|shrine|sidewalk|spa|spaceship|square|stable|stadium|stage|station|store|street|studio|suburb|subway|supermarket|swamp|table|taxi|temple|tent|terrace|theater|theatre|tower|town|track|trail|train|tunnel|valley|village|vineyard|volcano|warehouse|waterfall|wedding|woods|yacht|yard|zoo|[a-z]+(?:room|shop|store|yard|house|side|land|town|field|club|scape))s?$",
);

function throughPlaceWord(phrase) {
	const words = phrase.trim().split(/\s+/);
	const at = words.findIndex((word) => PLACE_WORD.test(word));
	return at < 0 ? "" : words.slice(0, at + 1).join(" ");
}

function scenePlaces(text) {
	const lower = String(text ?? "").toLowerCase();
	const found = [];
	const push = (phrase) => {
		const clean = String(phrase ?? "").replace(/\s+/g, " ").trim();
		if (clean.length < 3) return;
		if (found.some((item) => item === clean || item.includes(clean) || clean.includes(item))) return;
		found.push(clean);
	};
	for (const word of SETTING_WORDS) {
		if (new RegExp(`\\b${word}s?\\b`).test(lower)) push(word);
	}
	const re =
		/\b(?:at|in|on|inside)\s+(?:a|an|the)\s+([a-z]+(?:\s+[a-z]+){0,3}?)(?=\s+(?:with|and|talking|wearing|beside|next|on|in|at)\b|[.,]|$)/gi;
	let match;
	while ((match = re.exec(lower))) {
		if (notAPlace(match[1], lower.slice(0, match.index), match[0])) continue;
		const named = throughPlaceWord(match[1]);
		if (named) push(named);
	}
	return found;
}

const VAGUE_PLACE = /^(outdoor|outside|indoor)$/;

const OUTDOOR_PLACES = new Set([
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

/** A room keeps a floor and furniture. A bench or a park keeps the ground and daylight. */
export function placeBackgroundLine(places) {
	const list = (Array.isArray(places) ? places : []).filter((place) => !VAGUE_PLACE.test(place));
	const named =
		list.length === 1 && !/^(a|an|the)\b/.test(list[0]) ? `a ${list[0]}` : list.join(", ");
	const where = list.length ? named : "this place";
	const outdoor = list.some((place) => OUTDOOR_PLACES.has(place));
	const tail = outdoor
		? "Continue the ground, the path, and the daylight."
		: "Continue the floor, furniture, and light.";
	return `A wide photograph of ${where}. ${tail}`;
}

/** A named place should replace the room. The keep-background lock cancels it. */
export function promptForPhotoEdit(scene, sent) {
	const sceneText = String(scene ?? "").trim();
	const sentText = String(sent ?? "").trim();
	const places = scenePlaces(`${sceneText} ${sentText}`).filter((place) => !VAGUE_PLACE.test(place));
	if (!places.length) return sentText || sceneText;
	let text = sceneText || sentText;
	text = text
		.replace(/\band the background unchanged\b/gi, "")
		.replace(/\bkeep that exact person, pose, camera, and background\b/gi, "Keep that exact person, pose, and camera")
		.replace(/\bkeep that background\.?/gi, "")
		.replace(/\bdo not replace the room\.?/gi, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!places.some((place) => text.toLowerCase().includes(place))) {
		text = `${text} Put her in the ${places[0]}.`;
	}
	return text;
}

const EDIT_PREFIX =
	"Keep this person, their pose, the camera, and the background unchanged.";

/** Repeated lock lines. "Do not add another person" makes the model draw one. */
const EDIT_LOCK_PHRASES = [
	"Do not add another person.",
	"Picture 1 is the photo to edit.",
	"Keep that exact person, pose, camera, and background.",
	"Copy that silhouette, volume, and weight.",
	"Change only what the prompt names.",
	"Do not stand them up, do not move them, and do not replace the room.",
	"The body under the clothes stays the same volume and weight.",
	"Keep that background. Do not replace the room.",
	"The new clothes stretch over the same belly, hips, chest, and width.",
	"Keep this person, their pose, and the camera.",
];

function stripEditPhrases(text, phrases) {
	let out = String(text ?? "");
	for (const phrase of phrases) {
		const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(`${escaped}\\s*`, "gi"), " ");
	}
	return out.replace(/\s+/g, " ").trim();
}

/** Clothes stay on the same-size edit. The place is only for the later background. */
export function splitGeneratePrompt(prompt) {
	const text = stripEditPhrases(String(prompt ?? "").trim(), [
		EDIT_PREFIX,
		...EDIT_LOCK_PHRASES,
	]);
	const parts = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
	const sentences = parts.length ? parts : text ? [text] : [];
	const addedPerson =
		/\b(?:another|extra|second)\s+(?:person|woman|man|guy|people)\b|\bstanding next to (?:her|him|them)\b/i;
	const local = sentences.filter(
		(sentence) =>
			!addedPerson.test(sentence) &&
			(GARMENT.test(sentence) || !SCENE.test(sentence)),
	);
	const combining =
		/\b(?:picture|photo|image)\s*[2-9]\b/i.test(text) ||
		/\b(?:both (?:women|men|people|of them)|interview)/i.test(text);
	const places = scenePlaces(text).filter((place) => !VAGUE_PLACE.test(place));
	const prefix = combining
		? "Keep each person from their own photo."
		: places.length
			? ""
			: EDIT_PREFIX;
	const kept = local.join(" ");
	// Picture 2 can be a person or an empty place. Keep the user's sentence either way.
	// A place-only line leaves no clothes sentence. Keep it, or From images
	// rejects the job as a missing prompt.
	let edit = combining
		? `${prefix}${kept ? ` ${kept}` : ""}`.trim()
		: [prefix, kept].filter(Boolean).join(" ");
	if (!edit) edit = text;
	const background = placeBackgroundLine(places);
	return { edit, background };
}

/**
 * Edit the empty room (Picture 1). Picture 2 is who she is, not a photo to paste.
 * Sitting and lying have to be drawn here — a cutout of her standing photo cannot sit.
 */
export function placeIntoRoomPrompt(scene, background) {
	const action = String(scene ?? "").replace(/\s+/g, " ").trim();
	const room = String(background ?? "").replace(/\s+/g, " ").trim();
	const lines = [
		"Picture 1 is the empty room. Edit Picture 1.",
		"Picture 2 is the only person. Put that person into Picture 1 in the pose the next sentence names.",
		action,
		"Copy Picture 2's face, clothes, and body size and weight. Heavier, not slimmer.",
		"Do not copy Picture 2's background, sky, floor, or furniture.",
		"Do not leave them standing in front of the furniture. They are on the seat the sentence names.",
	];
	if (room) lines.push(room);
	return lines.filter(Boolean).join(" ");
}

/** Picture 1 is a real photo of the place, not a room to invent. */
export function placeOntoPhotoPrompt(scene) {
	const action = String(scene ?? "")
		.replace(/\band the background unchanged\b/gi, "")
		.replace(/\bkeep that background\.?/gi, "")
		.replace(/\bdo not replace the room\.?/gi, "")
		.replace(/\s+/g, " ")
		.trim();
	const posture = requestedPosture(action);
	const onSeat = posture === "seated" || posture === "reclining";
	const lines = [
		"Picture 1 is the place. Edit Picture 1. Keep its background.",
		"Picture 2 is one person. Add only that person to Picture 1. Do not draw them twice.",
		onSeat
			? "Put them on the seat already in Picture 1. Do not also leave a standing copy."
			: "They are standing on their feet. Do not seat them. Leave every bench and chair empty.",
		action,
		"Copy Picture 2's face, clothes, and body size and weight. Heavier, not slimmer.",
		"Do not copy Picture 2's background.",
		"Do not add a room, a floor, furniture, or a new bench.",
	];
	return lines.filter(Boolean).join(" ");
}

/**
 * A photo the detector found nobody in. A named picture wins. Otherwise the last empty photo.
 * `roles[i]` is "plate", "person", "animal", "noface", or null.
 */
export function pickBackgroundIndex(roles, prompt) {
	const plates = [];
	for (let i = 0; i < roles.length; i++) {
		if (roles[i] === "plate") plates.push(i);
	}
	if (!plates.length) return null;
	for (const index of namedIndexes(prompt, roles.length)) {
		if (plates.includes(index)) return index;
	}
	return plates[plates.length - 1];
}

/** When one photo has a face and another has none, the empty one is the place. */
export function promoteEmptyPhotos(roles) {
	const list = Array.isArray(roles) ? roles : [];
	if (!list.some((role) => role === "person")) return list.slice();
	return list.map((role) => (role === "noface" ? "plate" : role));
}

export function backgroundPlatePrompt(background, extras) {
	let scene = String(background ?? "")
		.replace(/\bno people\b\.?/gi, "")
		.replace(/\s{2,}/g, " ")
		.replace(/\s+\./g, ".")
		.trim();
	if (!scene) {
		scene = "A wide photograph of this place. Continue the floor, furniture, and light.";
	}
	const extra = String(extras ?? "")
		.trim()
		.replace(/[.\s]+$/, "");
	if (extra) return `${scene} Include ${extra}. Leave the foreground empty.`;
	return `${scene} Leave the foreground empty.`;
}

/** The new edge continues the named place. Unnamed edges stay a surface, not a wall. */
export function outpaintContinuePrompt(scene, background) {
	const vague = /^(outdoor|outside|indoor)$/;
	const places = scenePlaces(`${scene ?? ""} ${background ?? ""}`).filter(
		(place) => !vague.test(place),
	);
	const surface = places.length ? places.join(", ") : "surface";
	return `Continue this photo outward. Same ${surface}, same light.`;
}

const CLOSE_FEET = 0.92;
const HORIZON = 0.62;
const STAND_FRAC = 0.72;

/**
 * Draw size and anchor for one trimmed person.
 * `box` is the opaque pixels: x, y, width, height, plus frameW/frameH of the photo.
 */
export function cutoutDraw(box, frameH) {
	const bw = Math.max(1, Number(box?.width) || 1);
	const bh = Math.max(1, Number(box?.height) || 1);
	if (box?.kind === "animal") {
		const drawH = Math.max(8, Math.round(frameH * 0.36));
		const drawW = Math.max(8, Math.round(drawH * (bw / bh)));
		const sourceFrameW = Math.max(1, Number(box?.frameW) || bw);
		const sourceCenter = ((Number(box?.x) || 0) + bw / 2) / sourceFrameW;
		return { drawW, drawH, anchor: "feet", depth: 1, sourceCenter };
	}
	const frameHeight = Math.max(1, Number(box?.frameH) || bh);
	const ratio = bh / bw;
	const fill = Math.min(1, bh / frameHeight);
	const reachesBottom = box.y + bh >= frameHeight * 0.82;
	const depth = Math.min(1, Math.max(0.35, fill / 0.85));
	let heightFrac = STAND_FRAC;
	let anchor = "feet";
	let placeDepth = 1;
	if (!reachesBottom && ratio >= 1.7) {
		heightFrac = Math.min(STAND_FRAC, fill * 0.95);
		placeDepth = depth;
	} else if (!reachesBottom) {
		heightFrac = Math.min(0.5, Math.max(0.32, fill * 0.95));
	} else if (reachesBottom && ratio >= 1.55) {
		heightFrac = STAND_FRAC;
		placeDepth = 1;
		anchor = "feet";
	} else if (ratio >= 2) {
		heightFrac = STAND_FRAC * depth;
		placeDepth = depth;
	} else if (ratio >= 1.45) {
		heightFrac = 0.45;
		anchor = "head";
	} else {
		heightFrac = 0.28;
		anchor = "head";
	}
	const drawH = Math.max(8, Math.round(frameH * heightFrac));
	const drawW = Math.max(8, Math.round(drawH * (bw / bh)));
	const sourceFrameW = Math.max(1, Number(box?.frameW) || bw);
	const sourceCenter = ((Number(box?.x) || 0) + bw / 2) / sourceFrameW;
	return { drawW, drawH, anchor, depth: placeDepth, sourceCenter };
}

/** Pixel boxes for trimmed cutouts. One person keeps their place in the photo. A group shares the width. */
export function layoutCutouts(frameW, frameH, boxes) {
	const width = Math.max(1, Math.round(frameW));
	const height = Math.max(1, Math.round(frameH));
	const items = (boxes ?? []).map((box) => cutoutDraw(box, height));
	if (!items.length) return [];
	const gap = Math.max(8, Math.round(width * 0.03));
	const margin = Math.round(width * 0.04);
	const available = Math.max(1, width - margin * 2);
	let total =
		items.reduce((sum, item) => sum + item.drawW, 0) +
		gap * Math.max(0, items.length - 1);
	if (total > available) {
		const fit = available / total;
		for (const item of items) {
			item.drawW = Math.max(8, Math.round(item.drawW * fit));
			item.drawH = Math.max(8, Math.round(item.drawH * fit));
		}
		total =
			items.reduce((sum, item) => sum + item.drawW, 0) +
			gap * Math.max(0, items.length - 1);
	}
	const closeFeet = Math.round(height * CLOSE_FEET);
	const horizon = Math.round(height * HORIZON);
	const headTop = Math.round(height * (CLOSE_FEET - STAND_FRAC));
	const yFor = (item) => {
		if (item.anchor === "head") {
			return Math.max(0, Math.min(headTop, height - item.drawH));
		}
		const feet = horizon + (closeFeet - horizon) * item.depth;
		return Math.max(0, Math.min(Math.round(feet - item.drawH), height - item.drawH));
	};
	if (items.length === 1) {
		const item = items[0];
		let x = Math.round(item.sourceCenter * width - item.drawW / 2);
		x = Math.max(margin, Math.min(x, width - margin - item.drawW));
		return [{ x, y: yFor(item), width: item.drawW, height: item.drawH }];
	}
	let x = Math.max(0, Math.round((width - total) / 2));
	const placed = items.map((item) => {
		const spot = { x, y: yFor(item), width: item.drawW, height: item.drawH };
		x += item.drawW + gap;
		return spot;
	});
	const last = placed[placed.length - 1];
	const overflow = last.x + last.width - width;
	if (overflow > 0) {
		for (const spot of placed) spot.x = Math.max(0, spot.x - overflow);
	}
	return placed;
}

export function poseFromLayout(opts) {
	const frameW = Number(opts.frameW) || 1;
	const frameH = Number(opts.frameH) || 1;
	const person = opts.person;
	const face = opts.face;
	if (face) {
		const frac = (face.width * face.height) / (frameW * frameH);
		if (frac > 0.18) return "closeup";
	}
	if (!person) return face ? "upright" : "unknown";
	const tall = person.height > person.width * 1.15;
	const faceY = face ? (face.y + face.height / 2) / frameH : 0.25;
	if (!tall || faceY > 0.55) return "reclining";
	if (faceY > 0.42 && person.height < frameH * 0.72) return "seated";
	return "upright";
}

export function assignFaceGroups(photos) {
	const groups = [];
	for (const photo of photos) {
		let placed = false;
		if (photo.embed) {
			for (const group of groups) {
				if (!group.embed) continue;
				if (cosine(photo.embed, group.embed) >= FACE_MATCH) {
					photo.faceGroup = group.id;
					placed = true;
					break;
				}
			}
		}
		if (!placed) {
			const id = `face-${groups.length}`;
			groups.push({ id, embed: photo.embed ?? null });
			photo.faceGroup = id;
		}
	}
	return photos;
}

function cosine(a, b) {
	if (!a?.length || !b?.length || a.length !== b.length) return 0;
	let na = 0;
	let nb = 0;
	let dot = 0;
	for (let i = 0; i < a.length; i++) {
		na += a[i] * a[i];
		nb += b[i] * b[i];
		dot += a[i] * b[i];
	}
	const d = Math.sqrt(na) * Math.sqrt(nb);
	return d < 1e-12 ? 0 : dot / d;
}

function rank(prompt, group) {
	const wanted = wantedPose(prompt);
	return [...group].sort((a, b) => {
		const pose = poseScore(b.pose, wanted) - poseScore(a.pose, wanted);
		if (pose) return pose;
		const setting = settingScore(prompt, b.setting) - settingScore(prompt, a.setting);
		if (setting) return setting;
		const area = (b.faceArea || 0) - (a.faceArea || 0);
		if (area) return area;
		return (b.faceScore || 0) - (a.faceScore || 0);
	});
}

export function groupsNeedingSetting(prompt, photos) {
	const wanted = wantedPose(prompt);
	const byFace = new Map();
	for (const photo of photos) {
		const key = photo.faceGroup ?? `solo-${photo.index}`;
		if (!byFace.has(key)) byFace.set(key, []);
		byFace.get(key).push(photo);
	}
	const indexes = [];
	for (const group of byFace.values()) {
		if (group.length < 2) continue;
		const best = Math.max(...group.map((p) => poseScore(p.pose, wanted)));
		const tied = group.filter((p) => poseScore(p.pose, wanted) === best);
		if (tied.length > 1) indexes.push(...tied.map((p) => p.index));
	}
	return indexes;
}

const COMPANION =
	/\b(?:talking to|speaking to|with|beside|next to|meeting|facing)\s+(?:an?\s+|the\s+)?([a-z]+(?:\s+[a-z]+){0,4})/i;
const CHILD =
	/\b(child|children|kid|kids|toddler|infant|baby|babies|minor|underage|teen|teenager)\b/i;
const COUNT_WORD = {
	a: 1,
	an: 1,
	one: 1,
	two: 2,
	three: 3,
	four: 4,
	five: 5,
	six: 6,
};
const PERSON_WORD =
	/^(people|persons|person|men|women|man|woman|guys|guy|friends|friend|strangers|stranger|adults|adult)$/i;
const ANIMAL_WORD =
	/^(dog|dogs|cat|cats|horse|horses|bird|birds|puppy|puppies|kitten|kittens)$/i;
const GARMENT_WORD =
	/\b(jacket|shirt|t-?shirt|dress|gown|pants|skirt|coat|shoes|hat|top|outfit|clothes|clothing|legging|corset)\b/i;
const PROP_WORD =
	/^(tray|table|car|bike|bicycle|flower|flowers|bouquet|drink|coffee|bag|umbrella|cake|bench|chair|sofa|couch)$/i;
const MAX_INVENTED_PEOPLE = 6;

function countWord(word) {
	if (word === "a couple of") return 2;
	return COUNT_WORD[word] ?? 1;
}

/** People to generate as cutouts, and animals/objects/crowds to paint into the background. */
export function sceneCast(prompt, sourcePeople = 1) {
	const text = String(prompt ?? "");
	const lower = text.toLowerCase();
	const extras = [];
	const descriptions = [];
	let additional = 0;
	let total = null;
	const crowd = /\bcrowd\b/.test(lower) ? 5 : 0;
	const re =
		/\b(a couple of|one|two|three|four|five|six|a|an)\s+([a-z]+(?:\s+[a-z]+){0,3}?)(?=\s+(?:on|in|at|with|and)\b|[.,]|$)/g;
	let match;
	while ((match = re.exec(lower))) {
		const count = countWord(match[1]);
		const rest = match[2].replace(/\b(on|in|at|with|and)\b[\s\S]*$/, "").trim();
		const head = rest.split(/\s+/)[0] ?? "";
		if (ANIMAL_WORD.test(head)) {
			extras.push(count > 1 ? `${count} ${rest}` : `a ${rest}`);
			continue;
		}
		if (GARMENT_WORD.test(rest)) continue;
		const tail = rest.split(/\s+/).pop() ?? "";
		if (!PERSON_WORD.test(head) && !PERSON_WORD.test(tail)) {
			if (PROP_WORD.test(head) || PROP_WORD.test(tail)) extras.push(count > 1 ? `${count} ${rest}` : `a ${rest}`);
			continue;
		}
		if (CHILD.test(rest)) continue;
		const before = lower.slice(Math.max(0, match.index - 16), match.index);
		const isExtra = /\b(with|to|and|beside|meeting|facing)\s*$/.test(before);
		if (isExtra) {
			additional += count;
			for (let i = 0; i < count; i++) descriptions.push(rest);
		} else if (/people|persons|person/.test(rest)) {
			total = count;
			for (let i = 0; i < count; i++) descriptions.push("adult");
		} else {
			additional += count;
			for (let i = 0; i < count; i++) descriptions.push(rest);
		}
	}
	const digitRe =
		/\b(\d{1,2})\s+(women|men|people|persons|person|guys|friends|dogs|cats|horses|birds|puppies|kittens)\b/g;
	while ((match = digitRe.exec(lower))) {
		const count = Math.min(6, Math.max(1, Number(match[1]) || 1));
		const word = match[2];
		if (ANIMAL_WORD.test(word)) {
			extras.push(`${count} ${word}`);
			continue;
		}
		if (CHILD.test(word)) continue;
		if (/people|persons|person/.test(word)) {
			total = count;
			for (let i = 0; i < count; i++) descriptions.push("adult");
			continue;
		}
		additional += count;
		for (let i = 0; i < count; i++) descriptions.push(word.replace(/s$/, "") || "adult");
	}
	const friend = /\b(?:her|his|their|my)\s+(friend|boyfriend|girlfriend|husband|wife|partner)\b/.exec(lower);
	if (friend && !descriptions.some((item) => friend[1] === item || item.includes(friend[1]))) {
		additional += 1;
		descriptions.push(friend[1]);
	}
	if (
		/\bwith\s+(?:him|her|them)\b(?!\s+(?:blue|red|black|white|green|jacket|shirt|dress|coat|hat|hair|face|eyes|hand|hands)\b)/.test(
			lower,
		) &&
		additional === 0
	) {
		additional = 1;
		descriptions.push("adult");
	}
	if (/\b(another person|someone else|a stranger|a friend|another man|another woman)\b/.test(lower) && additional === 0) {
		additional = 1;
		descriptions.push("adult");
	}
	let invent = additional;
	if (total != null) invent = Math.max(invent, Math.max(0, total - sourcePeople));
	if (invent > MAX_INVENTED_PEOPLE) {
		extras.push("more people visible farther back");
		invent = MAX_INVENTED_PEOPLE;
	}
	return {
		people: descriptions.slice(0, invent).filter((person) => !CHILD.test(person)),
		extras: extras.filter((extra) => !CHILD.test(extra)).join(", "),
		crowd,
	};
}

/** Words that must be spelled exactly. Quotes, or a sign / title / caption. */
export function requiredText(prompt) {
	const text = String(prompt ?? "");
	const found = [];
	const push = (raw) => {
		const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
		if (clean.length < 1 || clean.length > 80) return;
		if (found.some((item) => item.toLowerCase() === clean.toLowerCase())) return;
		found.push(clean);
	};
	for (const match of text.matchAll(/[“"]([^"”\n]{1,80})[”"]/g)) push(match[1]);
	for (const match of text.matchAll(
		/\b(?:sign|title|caption|label)\s+(?:that\s+)?says\s+([A-Za-z0-9][^.,\n]{0,40})/gi,
	)) {
		push(match[1]);
	}
	return found;
}

/** Where replacement words go: the band that already has letters, otherwise the top. */
export function textAnchor(region) {
	if (region === "middle") return 0.42;
	if (region === "bottom") return 0.62;
	return 0.04;
}

/** Small distant people, in a row above the foreground. */
export function layoutCrowd(frameW, frameH, count) {
	const n = Math.max(0, Math.min(5, Math.round(Number(count) || 0)));
	const width = Math.max(1, Math.round(frameW));
	const height = Math.max(1, Math.round(frameH));
	const h = Math.max(8, Math.round(height * 0.16));
	const w = Math.max(8, Math.round(h * 0.42));
	const gap = Math.max(4, Math.round(width * 0.02));
	const total = n * w + Math.max(0, n - 1) * gap;
	let x = Math.max(0, Math.round((width - total) / 2));
	const y = Math.round(height * 0.06);
	const spots = [];
	for (let i = 0; i < n; i++) {
		spots.push({ x, y, width: w, height: h });
		x += w + gap;
	}
	return spots;
}

/** A second person named in the prompt, when no other reference photo was named. */
export function inventedCompanion(prompt) {
	return sceneCast(prompt, 1).people[0] ?? null;
}

const COMPANION_LOOKS = [
	"long dark hair, black coat, olive skin",
	"short light hair, white shirt, fair skin",
	"curly hair, navy jacket, brown skin",
	"tied-back hair, gray sweater, tan skin",
	"a bob haircut, green coat, deep skin",
	"wavy hair, brown leather jacket, light skin",
];

export function requestedPosture(prompt) {
	const text = String(prompt ?? "").toLowerCase();
	if (/\b(lying|lie down|lies down|reclining|on (?:her|his|their) back|on (?:her|his|their) side)\b/.test(text)) {
		return "reclining";
	}
	if (/\b(sitting|seated|sits down|sit down)\b/.test(text)) return "seated";
	return "upright";
}

export function poseEditPrompt(posture) {
	if (posture === "seated") {
		return "The same person sitting in a chair, full body, three-quarter view, plain gray background. Keep this exact face. Do not change identity, age, or features. Keep their clothes.";
	}
	if (posture === "reclining") {
		return "The same person lying down, full body, plain gray background. Keep this exact face. Do not change identity, age, or features. Keep their clothes.";
	}
	return null;
}

export function companionStillPrompt(who, index = 0, posture = "upright") {
	const person = String(who ?? "adult").trim() || "adult";
	const look = COMPANION_LOOKS[Math.abs(Number(index) || 0) % COMPANION_LOOKS.length];
	const pose =
		posture === "seated"
			? "sitting in a chair, full body, three-quarter view"
			: posture === "reclining"
				? "lying down, full body, three-quarter view"
				: "standing, full body, feet and shoes visible, three-quarter view, turned slightly";
	return `One adult, ${pose}, plain gray background, soft natural daylight, photorealistic. ${person}. ${look}. A different person from any other in the scene. No other people, no text.`;
}

export function animalStillPrompt(kind) {
	const animal = String(kind ?? "dog").trim() || "dog";
	return `One ${animal}, full body, plain gray background, soft natural daylight, photorealistic. No people, no text.`;
}

const ANIMAL_LABEL = /^(dog|cat|horse|bird)$/;

/** Animal boxes from a detector. A dog is not given a person box. */
export function animalRegions(objects, frameW, frameH) {
	const width = Math.max(1, Number(frameW) || 1);
	const height = Math.max(1, Number(frameH) || 1);
	const boxes = [];
	for (const hit of objects ?? []) {
		if (!ANIMAL_LABEL.test(hit?.label) || !hit.box) continue;
		const padX = width * 0.04;
		const padY = height * 0.04;
		const x = Math.max(0, Math.floor(hit.box.x - padX));
		const y = Math.max(0, Math.floor(hit.box.y - padY));
		const right = Math.min(width, Math.ceil(hit.box.x + hit.box.width + padX));
		const bottom = Math.min(height, Math.ceil(hit.box.y + hit.box.height + padY));
		const boxW = right - x;
		const boxH = bottom - y;
		if (boxW < 8 || boxH < 8) continue;
		boxes.push({
			x,
			y,
			width: boxW,
			height: boxH,
			frameW: width,
			frameH: height,
			kind: "animal",
			label: hit.label,
		});
	}
	return boxes;
}

/** Place new cutouts on the open side of a photo so they do not cover the person already in it. */
export function layoutBeside(frameW, frameH, boxes, avoidCenter = 0.5) {
	const placed = layoutCutouts(frameW, frameH, boxes);
	if (!placed.length) return placed;
	const width = Math.max(1, Math.round(frameW));
	const onRight = avoidCenter < 0.5;
	const freeStart = Math.round(onRight ? width * 0.48 : width * 0.04);
	const freeEnd = Math.round(onRight ? width * 0.96 : width * 0.52);
	const freeW = Math.max(8, freeEnd - freeStart);
	const rowStart = placed[0].x;
	const rowEnd = placed[placed.length - 1].x + placed[placed.length - 1].width;
	const rowW = Math.max(1, rowEnd - rowStart);
	const scale = rowW > freeW ? freeW / rowW : 1;
	return placed.map((spot) => {
		const drawW = Math.max(8, Math.round(spot.width * scale));
		const drawH = Math.max(8, Math.round(spot.height * scale));
		const x = Math.round(freeStart + (spot.x - rowStart) * scale);
		const y = Math.max(0, Math.min(spot.y + (spot.height - drawH), frameH - drawH));
		return { x, y, width: drawW, height: drawH };
	});
}

function boxIou(a, b) {
	const x1 = Math.max(a.x, b.x);
	const y1 = Math.max(a.y, b.y);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
	const union = a.width * a.height + b.width * b.height - inter;
	return union <= 0 ? 0 : inter / union;
}

function boxUnion(a, b) {
	const x = Math.min(a.x, b.x);
	const y = Math.min(a.y, b.y);
	return {
		x,
		y,
		width: Math.max(a.x + a.width, b.x + b.width) - x,
		height: Math.max(a.y + a.height, b.y + b.height) - y,
	};
}

/** One box per person. A photo of only a dog or a tray returns none. */
export function separatePersonBoxes(objects, frameW, frameH) {
	const width = Math.max(1, Number(frameW) || 1);
	const height = Math.max(1, Number(frameH) || 1);
	const groups = [];
	for (const hit of objects ?? []) {
		if (hit?.label !== "person" || !hit.box) continue;
		const box = { ...hit.box };
		const same = groups.find((group) => boxIou(group, box) > 0.45);
		if (same) Object.assign(same, boxUnion(same, box));
		else groups.push(box);
	}
	for (const hit of objects ?? []) {
		if (!hit?.box || hit.label === "person") continue;
		let best = null;
		let bestArea = 0;
		for (const group of groups) {
			const x1 = Math.max(group.x, hit.box.x);
			const y1 = Math.max(group.y, hit.box.y);
			const x2 = Math.min(group.x + group.width, hit.box.x + hit.box.width);
			const y2 = Math.min(group.y + group.height, hit.box.y + hit.box.height);
			const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
			if (area > bestArea) {
				best = group;
				bestArea = area;
			}
		}
		if (best) Object.assign(best, boxUnion(best, hit.box));
	}
	const padX = width * 0.04;
	const padY = height * 0.04;
	const boxes = [];
	for (const group of groups) {
		const x = Math.max(0, Math.floor(group.x - padX));
		const y = Math.max(0, Math.floor(group.y - padY));
		const right = Math.min(width, Math.ceil(group.x + group.width + padX));
		const bottom = Math.min(height, Math.ceil(group.y + group.height + padY));
		const boxW = right - x;
		const boxH = bottom - y;
		if (boxW < 8 || boxH < 8) continue;
		if (boxW * boxH > width * height * 0.92 && groups.length === 1) continue;
		boxes.push({ x, y, width: boxW, height: boxH, frameW: width, frameH: height });
	}
	return boxes;
}

/** Indexes to keep, in left-to-right order. */
export function pickReferencePhotos({ prompt, photos }) {
	const list = [...(photos ?? [])].sort((a, b) => a.index - b.index);
	if (list.length <= 1) return list.map((p) => p.index);
	const named = new Set(namedIndexes(prompt, list.length));
	const every = keepEveryCopy(prompt);
	const byFace = new Map();
	for (const photo of list) {
		const key = photo.faceGroup ?? `solo-${photo.index}`;
		if (!byFace.has(key)) byFace.set(key, []);
		byFace.get(key).push(photo);
	}
	const chosen = [];
	for (const group of byFace.values()) {
		const namedIn = group.filter((p) => named.has(p.index));
		if (namedIn.length && !every) {
			chosen.push(...namedIn);
			continue;
		}
		if (every) {
			chosen.push(...group);
			continue;
		}
		chosen.push(rank(prompt, group)[0]);
	}
	chosen.sort((a, b) => a.index - b.index);
	return chosen.map((p) => p.index);
}
