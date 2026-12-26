/**
 * Movements for a humanoid whose file has none.
 *
 * A .vrm carries a skeleton with named bones and, almost always, no animation: the eight bundled
 * characters stood with their arms out whatever they were asked to do. The moves here are written
 * against the names, so every humanoid can do them; a clip the file does bring wins over the one
 * made here (character-instance.ts).
 *
 * Angles are radians, in the body's own terms: `raise` 0 is an arm straight out to the side, a
 * quarter turn below it hangs, above it points up.
 */

import * as THREE from "three";
import { GAIT_SPEED } from "@actioneditor/core";

interface Arm {
	readonly raise: number;
	readonly forward: number;
	/** The upper arm turned about itself, so a bent elbow lifts the forearm instead of pointing it forward. */
	readonly turn: number;
	readonly bend: number;
	/** The forearm turned palm up. */
	readonly roll: number;
}

interface Leg {
	readonly thigh: number;
	readonly knee: number;
}

interface Stance {
	readonly left?: Arm;
	readonly right?: Arm;
	readonly leftLeg?: Leg;
	readonly rightLeg?: Leg;
	/** The back bent forward. */
	readonly lean?: number;
	/** The chest turned to the body's left. */
	readonly twist?: number;
	readonly shoulders?: number;
	readonly nod?: number;
	readonly look?: number;
	readonly tilt?: number;
	/** The body off the floor, above where the longer leg would stand (a run's flight). */
	readonly flight?: number;
	/** The feet stay where they are and the hips move behind them. */
	readonly planted?: boolean;
	/** 0 standing, 1 flat on the back with the feet where they were. */
	readonly lying?: number;
}

/** Up and forward, metres. */
type Side = readonly [up: number, forward: number];

interface Body {
	/** Hip to knee and knee to ankle, as the character stands. */
	readonly thigh: Side;
	readonly shin: Side;
	readonly hips: number;
}

interface Move {
	/** Runs for as long as it is asked for; the others play once. */
	readonly cycle?: boolean;
	readonly seconds: number | ((body: Body) => number);
	/** The body at `p`, 0 at the start of the move and 1 at its end. */
	readonly at: (p: number) => Stance;
}

const FULL = Math.PI * 2;
const HANGING: Arm = { raise: -1.3, forward: 0.06, turn: 0, bend: 0.22, roll: 0 };
const STRAIGHT: Leg = { thigh: 0, knee: 0 };

/** 0 before `from`, 1 after `to`, and eased between. */
function ease(p: number, from = 0, to = 1): number {
	const x = Math.min(1, Math.max(0, (p - from) / (to - from)));
	return x * x * (3 - 2 * x);
}

function mixArm(from: Arm, to: Arm, k: number): Arm {
	const at = (key: keyof Arm) => from[key] + (to[key] - from[key]) * k;
	return { raise: at("raise"), forward: at("forward"), turn: at("turn"), bend: at("bend"), roll: at("roll") };
}

interface Gait {
	readonly swing: number;
	/** How far the knee bends: on the leg in the air, and on the one that carries the body. */
	readonly knee: number;
	readonly give: number;
	readonly arms: number;
	readonly bend: number;
	readonly lean: number;
	/** Metres off the floor with the legs apart. */
	readonly flight: number;
}

/** Two steps. They take as long as the ground speed needs for the legs' swing, so the feet do not slide. */
function gait(name: string, g: Gait): Move {
	return {
		cycle: true,
		seconds: (body) => ((4 * -ankleOf(STRAIGHT, body)[0] * Math.sin(g.swing)) / GAIT_SPEED[name]) * (1 + g.flight),
		at: (p) => {
			const leg = (phase: number): Leg => ({
				thigh: g.lean + g.swing * Math.cos(phase),
				knee: g.give + g.knee * Math.max(0, -Math.sin(phase + 0.35)),
			});
			const arm = (side: number): Arm => ({
				...HANGING,
				forward: 0.05 + side * g.arms * Math.cos(FULL * p),
				bend: g.bend + side * 0.15 * Math.cos(FULL * p),
			});
			return {
				leftLeg: leg(FULL * p),
				rightLeg: leg(FULL * p + Math.PI),
				left: arm(-1),
				right: arm(1),
				lean: g.lean,
				twist: 0.12 * Math.cos(FULL * p),
				flight: g.flight * Math.cos(FULL * p) ** 2,
			};
		},
	};
}

const RAISED: Arm = { raise: 1.2, forward: 0.15, turn: 0.5, bend: 0.2, roll: 0 };
const ON_LAP: Arm = { raise: -1.12, forward: 0.5, turn: 0, bend: 0.75, roll: 0 };
const HOLDING: Arm = { raise: -1.0, forward: 0.75, turn: 0, bend: 0.95, roll: 0.3 };

function seated(k: number): Stance {
	const leg: Leg = { thigh: 1.5 * k, knee: 1.5 * k };
	const arm = mixArm(HANGING, ON_LAP, k);
	return { leftLeg: leg, rightLeg: leg, left: arm, right: arm, lean: 0.45 * Math.sin(Math.PI * k), planted: true };
}

function raisedHand(k: number): Stance {
	return { right: mixArm(HANGING, RAISED, k), tilt: 0.05 * k };
}

/** By the verb an action asks for; "standUp" is what "stand" resolves to (character-instance.ts). */
const MOVES: Readonly<Record<string, Move>> = {
	idle: {
		cycle: true,
		seconds: 4,
		at: (p) => {
			const breath = Math.sin(FULL * p);
			const arm = { ...HANGING, raise: HANGING.raise + 0.015 * breath };
			return { left: arm, right: arm, lean: -0.02 * breath, shoulders: 0.025 * breath, look: 0.05 * Math.sin(FULL * p + 1), nod: 0.015 * Math.cos(FULL * p) };
		},
	},
	talk: {
		cycle: true,
		seconds: 4,
		at: (p) => {
			const hand = (beat: number, from: number): Arm => ({
				raise: -1.12 + 0.06 * Math.sin(FULL * p + from),
				forward: 0.32,
				turn: 0,
				bend: 1.35 + 0.28 * Math.sin(FULL * beat * p + from),
				roll: 0.9,
			});
			return {
				left: hand(3, 0),
				right: hand(2, 1.6),
				twist: 0.05 * Math.sin(FULL * p),
				nod: 0.05 * Math.sin(FULL * 3 * p),
				look: 0.08 * Math.sin(FULL * p),
				tilt: 0.04 * Math.sin(FULL * 2 * p),
			};
		},
	},
	wave: {
		seconds: 2.4,
		at: (p) => {
			const up = ease(p, 0, 0.2) * (1 - ease(p, 0.8, 1));
			const side = Math.sin(FULL * 4 * p);
			return {
				right: mixArm(HANGING, { raise: -0.25, forward: 0.3, turn: 1.25, bend: 1.75 + 0.32 * side, roll: 0 }, up),
				tilt: 0.07 * up,
				look: 0.05 * up,
			};
		},
	},
	raiseHand: { seconds: 0.8, at: (p) => raisedHand(ease(p)) },
	lowerHand: { seconds: 0.8, at: (p) => raisedHand(1 - ease(p)) },
	walk: gait("walk", { swing: 0.42, knee: 0.95, give: 0.06, arms: 0.45, bend: 0.4, lean: 0.03, flight: 0 }),
	jog: gait("jog", { swing: 0.5, knee: 1.3, give: 0.25, arms: 0.6, bend: 1.35, lean: 0.08, flight: 0.16 }),
	run: gait("run", { swing: 0.68, knee: 1.6, give: 0.35, arms: 0.85, bend: 1.55, lean: 0.16, flight: 0.3 }),
	sit: { seconds: 1.2, at: (p) => seated(ease(p)) },
	standUp: { seconds: 1.2, at: (p) => seated(1 - ease(p)) },
	lie: { seconds: 1.6, at: (p) => ({ lying: ease(p) }) },
	eat: {
		cycle: true,
		seconds: 2.4,
		at: (p) => {
			const up = (1 - Math.cos(FULL * p)) / 2;
			return {
				right: mixArm({ raise: -1.0, forward: 0.5, turn: 0, bend: 1.3, roll: 0.4 }, { raise: -0.85, forward: 0.75, turn: 0.35, bend: 2.3, roll: 0.4 }, up),
				left: { raise: -1.1, forward: 0.4, turn: 0, bend: 1.25, roll: 1 },
				nod: 0.12,
			};
		},
	},
	lift: {
		seconds: 0.9,
		at: (p) => {
			const arm = mixArm(HANGING, HOLDING, ease(p));
			return { left: arm, right: arm, lean: 0.25 * Math.sin(Math.PI * ease(p)) };
		},
	},
};

/** Bone → turns about its x, y and z, applied in that order. The body faces +z with its left at +x. */
function turnsOf(s: Stance): Record<string, readonly [number, number, number]> {
	const left = s.left ?? HANGING;
	const right = s.right ?? HANGING;
	const leftLeg = s.leftLeg ?? STRAIGHT;
	const rightLeg = s.rightLeg ?? STRAIGHT;
	const lean = s.lean ?? 0;
	const twist = s.twist ?? 0;
	const shoulders = s.shoulders ?? 0;
	// The sole stays level; a foot in the air drops its toes.
	const foot = (leg: Leg) => (leg.thigh - leg.knee) * (leg.knee > 0.2 && leg.knee > leg.thigh ? 0.35 : 1);
	return {
		hips: [(s.lying ?? 0) * (-Math.PI / 2), -twist / 2, 0],
		spine: [lean / 2, twist, 0],
		chest: [lean / 2, twist / 2, 0],
		neck: [-lean / 2, (s.look ?? 0) / 2 - twist, 0],
		head: [(s.nod ?? 0) - lean / 2, (s.look ?? 0) / 2, s.tilt ?? 0],
		leftShoulder: [0, 0, shoulders],
		rightShoulder: [0, 0, -shoulders],
		leftUpperArm: [-left.turn, -left.forward, left.raise],
		rightUpperArm: [-right.turn, right.forward, -right.raise],
		leftLowerArm: [-left.roll, -left.bend, 0],
		rightLowerArm: [-right.roll, right.bend, 0],
		leftUpperLeg: [-leftLeg.thigh, 0, 0],
		rightUpperLeg: [-rightLeg.thigh, 0, 0],
		leftLowerLeg: [leftLeg.knee, 0, 0],
		rightLowerLeg: [rightLeg.knee, 0, 0],
		leftFoot: [foot(leftLeg), 0, 0],
		rightFoot: [foot(rightLeg), 0, 0],
	};
}

/** Where a leg puts its ankle, from the hip. */
function ankleOf(leg: Leg, body: Body): Side {
	const swing = ([up, forward]: Side, by: number): Side => [
		up * Math.cos(by) + forward * Math.sin(by),
		forward * Math.cos(by) - up * Math.sin(by),
	];
	const knee = swing(body.thigh, leg.thigh);
	const ankle = swing(body.shin, leg.thigh - leg.knee);
	return [knee[0] + ankle[0], knee[1] + ankle[1]];
}

/** Where the hips go from where they stand: the leg that reaches lower is on the floor. */
function hipsOf(s: Stance, body: Body): [number, number, number] {
	const stands = ankleOf(STRAIGHT, body);
	const left = ankleOf(s.leftLeg ?? STRAIGHT, body);
	const right = ankleOf(s.rightLeg ?? STRAIGHT, body);
	const down = stands[0] - Math.min(left[0], right[0]);
	const back = s.planted ? stands[1] - left[1] : 0;
	const angle = ((s.lying ?? 0) * Math.PI) / 2;
	// Lying, the back is as far off the floor as the body is deep.
	const height = body.hips * Math.cos(angle) + 0.12 * Math.sin(angle);
	return [0, down + (s.flight ?? 0) + height - body.hips, back - body.hips * Math.sin(angle)];
}

export interface HumanoidMove {
	readonly clip: THREE.AnimationClip;
	readonly cycle: boolean;
}

/** The skeleton a move is made for: its bones in the T-pose with no turn of their own. */
export interface HumanoidSkeleton {
	readonly bone: (name: string) => THREE.Object3D | null;
	/** A VRM 0.x is written facing −z. */
	readonly facesAway: boolean;
}

const FRAMES_PER_SECOND = 24;

/** Every move, as a clip for this skeleton. Bones it lacks are left out. */
export function humanoidMoves({ bone, facesAway }: HumanoidSkeleton): HumanoidMove[] {
	const hips = bone("hips");
	const knee = bone("leftLowerLeg");
	const ankle = bone("leftFoot");
	if (!hips || !knee || !ankle) return [];
	const front = facesAway ? -1 : 1;
	const body: Body = {
		thigh: [knee.position.y, front * knee.position.z],
		shin: [ankle.position.y, front * ankle.position.z],
		hips: hips.position.y,
	};
	const euler = new THREE.Euler();
	const quaternion = new THREE.Quaternion();

	return Object.entries(MOVES).map(([name, move]) => {
		const seconds = typeof move.seconds === "number" ? move.seconds : move.seconds(body);
		const frames = Math.max(2, Math.ceil(seconds * FRAMES_PER_SECOND) + 1);
		const times: number[] = [];
		const places: number[] = [];
		const turns = new Map<THREE.Object3D, number[]>();
		for (let i = 0; i < frames; i++) {
			const p = i / (frames - 1);
			const stance = move.at(p);
			times.push(p * seconds);
			const [x, y, z] = hipsOf(stance, body);
			places.push(hips.position.x + front * x, hips.position.y + y, hips.position.z + front * z);
			for (const [boneName, [rx, ry, rz]] of Object.entries(turnsOf(stance))) {
				const node = bone(boneName);
				if (!node) continue;
				quaternion.setFromEuler(euler.set(rx, ry, rz, "ZYX"));
				const values = turns.get(node) ?? [];
				values.push(front * quaternion.x, quaternion.y, front * quaternion.z, quaternion.w);
				turns.set(node, values);
			}
		}
		const tracks: THREE.KeyframeTrack[] = [new THREE.VectorKeyframeTrack(`${hips.uuid}.position`, times, places)];
		for (const [node, values] of turns) tracks.push(new THREE.QuaternionKeyframeTrack(`${node.uuid}.quaternion`, times, values));
		return { clip: new THREE.AnimationClip(name, seconds, tracks), cycle: move.cycle === true };
	});
}
