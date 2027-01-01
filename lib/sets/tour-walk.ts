/**
 * How a visitor of a published room tour walks and looks around. The camera of
 * three.js looks along −z, so turned by `yaw` it looks along (−sin, −cos): walking
 * forward, the walking figure's camera and the drag of a finger all go by that.
 */

/** The steepest look up or down, in radians. */
export const MAX_PITCH = 1.2;
/** Radians per pixel a captured mouse moves. */
export const MOUSE_LOOK = 0.0022;
/** Radians per pixel a finger drags: a drag across a phone turns a visitor about halfway round. */
export const TOUCH_LOOK = 0.008;
/** How far behind a walking figure its camera stands, in metres. */
export const WALKER_CAMERA_DISTANCE = 2.2;

export interface Look {
	yaw: number;
	pitch: number;
}

/** One unit straight ahead, on the floor. */
export function lookForward(yaw: number): { x: number; z: number } {
	return { x: -Math.sin(yaw), z: -Math.cos(yaw) };
}

/** The step for `forward` (1 ahead, −1 back) and `strafe` (1 right, −1 left). */
export function walkStep(yaw: number, forward: number, strafe: number): { x: number; z: number } {
	const ahead = lookForward(yaw);
	return {
		x: ahead.x * forward - ahead.z * strafe,
		z: ahead.z * forward + ahead.x * strafe,
	};
}

/** Where the camera stands behind a walking figure at `pos`. */
export function walkerCamera(pos: { x: number; z: number }, yaw: number): { x: number; z: number } {
	const ahead = lookForward(yaw);
	return {
		x: pos.x - ahead.x * WALKER_CAMERA_DISTANCE,
		z: pos.z - ahead.z * WALKER_CAMERA_DISTANCE,
	};
}

function turned(look: Look, yaw: number, pitch: number): Look {
	return {
		yaw: look.yaw + yaw,
		pitch: Math.max(-MAX_PITCH, Math.min(MAX_PITCH, look.pitch + pitch)),
	};
}

/** A captured mouse turns the head: to the right, the view goes right. */
export function lookWithMouse(look: Look, dx: number, dy: number): Look {
	return turned(look, -dx * MOUSE_LOOK, -dy * MOUSE_LOOK);
}

/** A finger drags the picture: to the right, what was on the left comes in. */
export function lookWithFinger(look: Look, dx: number, dy: number): Look {
	return turned(look, dx * TOUCH_LOOK, dy * TOUCH_LOOK);
}
