/**
 * COCO 80 class names. Worker YOLOS and browser EfficientDet both emit these.
 * Custom products / logos are not in this list — appearance search covers those.
 */

export const COCO_80_LABELS = [
	"person",
	"bicycle",
	"car",
	"motorcycle",
	"airplane",
	"bus",
	"train",
	"truck",
	"boat",
	"traffic light",
	"fire hydrant",
	"stop sign",
	"parking meter",
	"bench",
	"bird",
	"cat",
	"dog",
	"horse",
	"sheep",
	"cow",
	"elephant",
	"bear",
	"zebra",
	"giraffe",
	"backpack",
	"umbrella",
	"handbag",
	"tie",
	"suitcase",
	"frisbee",
	"skis",
	"snowboard",
	"sports ball",
	"kite",
	"baseball bat",
	"baseball glove",
	"skateboard",
	"surfboard",
	"tennis racket",
	"bottle",
	"wine glass",
	"cup",
	"fork",
	"knife",
	"spoon",
	"bowl",
	"banana",
	"apple",
	"sandwich",
	"orange",
	"broccoli",
	"carrot",
	"hot dog",
	"pizza",
	"donut",
	"cake",
	"chair",
	"couch",
	"potted plant",
	"bed",
	"dining table",
	"toilet",
	"tv",
	"laptop",
	"mouse",
	"remote",
	"keyboard",
	"cell phone",
	"microwave",
	"oven",
	"toaster",
	"sink",
	"refrigerator",
	"book",
	"clock",
	"vase",
	"scissors",
	"teddy bear",
	"hair drier",
	"toothbrush",
] as const;

export type CocoLabel = (typeof COCO_80_LABELS)[number];

const COCO_SET = new Set<string>(COCO_80_LABELS);

export function isCocoLabel(label: string): label is CocoLabel {
	return COCO_SET.has(normalizeCocoLabel(label));
}

export function normalizeCocoLabel(label: string): string {
	return label.trim().toLowerCase().replace(/_/g, " ");
}

export function filterCocoLabels(labels: string[]): CocoLabel[] {
	const out: CocoLabel[] = [];
	const seen = new Set<string>();
	for (const raw of labels) {
		const n = normalizeCocoLabel(raw);
		if (!COCO_SET.has(n) || seen.has(n)) continue;
		seen.add(n);
		out.push(n as CocoLabel);
	}
	return out;
}

/** Map a user object name ("Car", "wine_glass") to a COCO class, or null. */
export function cocoLabelForObjectName(name: string): CocoLabel | null {
	const n = normalizeCocoLabel(name);
	return COCO_SET.has(n) ? (n as CocoLabel) : null;
}
