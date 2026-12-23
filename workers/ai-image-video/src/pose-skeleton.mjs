/**
 * Room to stand, read from where the head sits in a picture.
 *
 * This file held the body-skeleton reader (YOLOX-m HumanArt and RTMPose-m
 * body7). Both were trained on research-only data and
 * were removed from every machine on 3 December 2026 (D17), so no machine
 * has a skeleton reader: comfy-jobs.mjs reads posture from the box shape, and
 * a caller may pass a reader of its own. What is left is the one rule that
 * needs no model.
 */

/** A seated person's nose at least this far down the picture leaves room to stand inside it. */
export const STAND_ROOM_NOSE_MIN = 0.3;

/**
 * Is there room above a seated or lying person for them to stand up inside
 * the frame? Wan animates the frame it is given and never reframes: from a
 * tight seated crop the head leaves the top (job 207e1a78), and from a wide
 * shot with a third of the picture above her she stands up in one move (job
 * df00ba75, nose at 0.42 of the height). The nose is used and not the person
 * box, which YOLOX draws to the picture's edges on a wide seated shot.
 *
 * @param {{ noseY?: number | null } | null | undefined} framing nose height as a fraction of the picture
 */
export function hasRoomToStand(framing) {
	return Number.isFinite(framing?.noseY) && framing.noseY >= STAND_ROOM_NOSE_MIN;
}
