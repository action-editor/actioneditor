/**
 * Where a tour card goes next to the element it explains. The card must never
 * sit on top of its target (the old placement assumed a 200 px card, so a
 * taller one covered the Add Track button it was pointing at).
 *
 * The step's side is tried first, then the opposite side, then the other two.
 * The first side with room for the whole card wins; along that side the card
 * is centred on the target and kept on screen. With no side that fits (a wide
 * section of a window), the card is shortened to the room above or below and
 * its text scrolls, so it covers none of the target. Where that room is too
 * small for a usable card (a target that fills most of the screen), the card
 * docks at an edge and the highlight ends where the card starts. A card never
 * covers what is highlighted.
 */

export type PopoverSide = "top" | "bottom" | "left" | "right";

export interface PlacementRect {
	left: number;
	top: number;
	right: number;
	bottom: number;
	width: number;
	height: number;
}

export interface PopoverPlacement {
	x: number;
	y: number;
	side: PopoverSide;
	/** Where the arrow sits on the card's edge facing the target, from the card's own start (px). */
	arrowOffset: number;
	/** The arrow's edge of the card: the opposite of the side the card sits on. Null when the card has to cover part of the target. */
	arrow: PopoverSide | null;
	/** The card's height limit, when it has to be shorter than its text. */
	maxHeight?: number;
	/** The part of the target to highlight, when the card takes the rest of it. */
	target?: PlacementRect;
}

/** Space between the spotlight ring and the target (GenericTour pads by 12). */
const RING_PAD = 12;
/** Gap between the ring and the card. */
const GAP = 12;
/** Distance kept from the viewport edges. */
const EDGE = 12;
/** The arrow keeps clear of the card's rounded corners. */
const ARROW_INSET = 20;
/** A card is shortened to the free room when its title, a few lines and the buttons still fit… */
const SHORTEST_CARD = 230;
/** …or when it loses no more than this share of its height (a short card a few pixels short of room). */
const MOST_CUT = 0.2;
/** A card docked over a screen-filling target takes at most this share of the screen's height. */
const DOCKED_SHARE = 0.45;

const OPPOSITE: Record<PopoverSide, PopoverSide> = {
	top: "bottom",
	bottom: "top",
	left: "right",
	right: "left",
};

function clamp(v: number, lo: number, hi: number): number {
	if (hi < lo) return lo;
	return Math.min(Math.max(v, lo), hi);
}

/** No side has room: try the screen's edges and corners and keep the spot that hides the least of the ring (often nothing, beside a wide strip). */
function leastCovering(
	ring: { left: number; top: number; right: number; bottom: number },
	card: { width: number; height: number },
	side: PopoverSide,
	at: { x: number; y: number; maxX: number; maxY: number },
): { placement: PopoverPlacement; hidden: number } {
	let best = { x: EDGE, y: EDGE, hidden: Number.POSITIVE_INFINITY };
	for (const y of [at.y, at.maxY, EDGE].map((v) => clamp(v, EDGE, at.maxY))) {
		for (const x of [at.x, at.maxX, EDGE].map((v) => clamp(v, EDGE, at.maxX))) {
			const w = Math.min(ring.right, x + card.width) - Math.max(ring.left, x);
			const h = Math.min(ring.bottom, y + card.height) - Math.max(ring.top, y);
			const hidden = Math.max(0, w) * Math.max(0, h);
			if (hidden < best.hidden) best = { x, y, hidden };
		}
	}
	return { placement: { x: best.x, y: best.y, side, arrow: null, arrowOffset: 0 }, hidden: best.hidden };
}

/** The target fills the screen: dock the card at the edge that leaves most of the target in sight, and highlight only that part. */
function dock(
	target: PlacementRect,
	card: { width: number; height: number },
	preferred: PopoverSide,
	viewport: { width: number; height: number },
): PopoverPlacement {
	const low = Math.floor(Math.min(card.height, Math.max(SHORTEST_CARD, viewport.height * DOCKED_SHARE)));
	const reach = EDGE + GAP + RING_PAD;
	const cuts: Record<PopoverSide, { left: number; top: number; right: number; bottom: number; height: number }> = {
		bottom: { ...edges(target), bottom: Math.min(target.bottom, viewport.height - reach - low), height: low },
		top: { ...edges(target), top: Math.max(target.top, reach + low), height: low },
		right: { ...edges(target), right: Math.min(target.right, viewport.width - reach - card.width), height: card.height },
		left: { ...edges(target), left: Math.max(target.left, reach + card.width), height: card.height },
	};
	const area = (side: PopoverSide) =>
		Math.max(0, cuts[side].right - cuts[side].left) * Math.max(0, cuts[side].bottom - cuts[side].top);
	// A tie goes to the bottom: what a panel is about is at its top.
	const side = (["bottom", "top", "right", "left"] as PopoverSide[]).reduce((best, s) => (area(s) > area(best) ? s : best));
	const { height, ...kept } = cuts[side];
	if (kept.right - kept.left < 1 || kept.bottom - kept.top < 1) return placeBeside(target, card, preferred, viewport, true);
	const part = { ...kept, width: kept.right - kept.left, height: kept.bottom - kept.top };
	return {
		...placeBeside(part, { width: card.width, height }, side, viewport, true),
		...(height < card.height ? { maxHeight: height } : {}),
		target: part,
	};
}

function edges(r: PlacementRect): { left: number; top: number; right: number; bottom: number } {
	return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

export function placePopover(
	target: PlacementRect,
	card: { width: number; height: number },
	preferred: PopoverSide,
	viewport: { width: number; height: number },
): PopoverPlacement {
	return placeBeside(target, card, preferred, viewport, false);
}

function placeBeside(
	target: PlacementRect,
	card: { width: number; height: number },
	preferred: PopoverSide,
	viewport: { width: number; height: number },
	/** Settle for the spot that hides the least, rather than dock the card. */
	settle: boolean,
): PopoverPlacement {
	const ring = {
		left: target.left - RING_PAD,
		top: target.top - RING_PAD,
		right: target.right + RING_PAD,
		bottom: target.bottom + RING_PAD,
	};
	const room: Record<PopoverSide, number> = {
		top: ring.top - GAP - EDGE,
		bottom: viewport.height - ring.bottom - GAP - EDGE,
		left: ring.left - GAP - EDGE,
		right: viewport.width - ring.right - GAP - EDGE,
	};
	const need = (side: PopoverSide) =>
		side === "top" || side === "bottom" ? card.height : card.width;

	const others = (["top", "bottom", "left", "right"] as PopoverSide[]).filter(
		(s) => s !== preferred && s !== OPPOSITE[preferred],
	);
	const order: PopoverSide[] = [preferred, OPPOSITE[preferred], ...others];
	const fits = order.find((s) => room[s] >= need(s));

	const centreX = (target.left + target.right) / 2;
	const centreY = (target.top + target.bottom) / 2;
	const maxX = viewport.width - card.width - EDGE;
	const maxY = viewport.height - card.height - EDGE;

	if (!fits) {
		const spot = leastCovering(ring, card, preferred, { x: centreX - card.width / 2, y: centreY - card.height / 2, maxX, maxY });
		const roomier: PopoverSide = room.top > room.bottom ? "top" : "bottom";
		if (settle || spot.hidden === 0) return spot.placement;
		// A shorter card whose text scrolls beats one over the thing it explains.
		if (room[roomier] >= Math.min(SHORTEST_CARD, card.height * (1 - MOST_CUT))) {
			const short = placeBeside(target, { width: card.width, height: room[roomier] }, roomier, viewport, true);
			return { ...short, maxHeight: room[roomier] };
		}
		return dock(target, card, preferred, viewport);
	}
	const side = fits;

	let x: number;
	let y: number;
	switch (side) {
		case "top":
			x = clamp(centreX - card.width / 2, EDGE, maxX);
			y = clamp(ring.top - GAP - card.height, EDGE, maxY);
			break;
		case "bottom":
			x = clamp(centreX - card.width / 2, EDGE, maxX);
			y = clamp(ring.bottom + GAP, EDGE, maxY);
			break;
		case "left":
			x = clamp(ring.left - GAP - card.width, EDGE, maxX);
			y = clamp(centreY - card.height / 2, EDGE, maxY);
			break;
		default:
			x = clamp(ring.right + GAP, EDGE, maxX);
			y = clamp(centreY - card.height / 2, EDGE, maxY);
			break;
	}

	const along = side === "top" || side === "bottom" ? centreX - x : centreY - y;
	const length = side === "top" || side === "bottom" ? card.width : card.height;
	return {
		x,
		y,
		side,
		arrow: OPPOSITE[side],
		arrowOffset: clamp(along, ARROW_INSET, length - ARROW_INSET),
	};
}
