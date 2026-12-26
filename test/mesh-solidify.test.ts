import assert from "node:assert/strict";
import { test } from "node:test";
import { huskRejectsJob, solidifyMesh } from "../workers/ai-image-video/src/mesh-solidify.mjs";

function box(missing: "none" | "back" | "front" | "card") {
	const p = [
		[0, 0, 0],
		[1, 0, 0],
		[1, 1, 0],
		[0, 1, 0],
		[0, 0, 1],
		[1, 0, 1],
		[1, 1, 1],
		[0, 1, 1],
	];
	const faces: number[][] = [
		[0, 1, 2, 0, 2, 3],
		[4, 6, 5, 4, 7, 6],
		[0, 4, 5, 0, 5, 1],
		[1, 5, 6, 1, 6, 2],
		[2, 6, 7, 2, 7, 3],
		[3, 7, 4, 3, 4, 0],
	];
	if (missing === "back") faces.splice(0, 1);
	if (missing === "front") faces.splice(1, 1);
	if (missing === "card") {
		return {
			positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
			indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
		};
	}
	const positions = new Float32Array(p.flat());
	const indices = new Uint32Array(faces.flat());
	return { positions, indices };
}

test("a closed mesh stays the curved surface and is not a husk", () => {
	const src = box("none");
	const out = solidifyMesh(src.positions, src.indices, { grid: 16 });
	assert.equal(out.husk, false);
	assert.equal(out.capped, false);
	assert.ok(out.normals.length === out.positions.length);
});

test("a closed mesh split along UV seams (one vertex copy per face) is not a husk", () => {
	// TRELLIS's GLB gives each atlas chart its own vertices; the surface is still closed.
	// A cube, 60 cells a side (edges under the chord-split length), each face its own vertices.
	const n = 60;
	const pos: number[] = [];
	const idx: number[] = [];
	const faces: [number, number, number, number][] = [
		[2, 0, 1, 0], [2, 1, 0, 1], [0, 1, 2, 0], [0, 2, 1, 1], [1, 2, 0, 0], [1, 0, 2, 1],
	];
	for (const [axis, ua, va, side] of faces) {
		const base = pos.length / 3;
		for (let j = 0; j <= n; j++) {
			for (let i = 0; i <= n; i++) {
				const v = [0, 0, 0];
				v[axis] = side;
				v[ua] = i / n;
				v[va] = j / n;
				pos.push(v[0], v[1], v[2]);
			}
		}
		for (let j = 0; j < n; j++) {
			for (let i = 0; i < n; i++) {
				const a = base + j * (n + 1) + i;
				const b = a + 1;
				const c = a + n + 1;
				const d = c + 1;
				if (side) idx.push(a, b, d, a, d, c);
				else idx.push(a, d, b, a, c, d);
			}
		}
	}
	const out = solidifyMesh(new Float32Array(pos), new Uint32Array(idx), { grid: 16 });
	assert.equal(out.open, false);
	assert.equal(out.husk, false);
	assert.equal(huskRejectsJob(out, false), false);
});

test("UVs follow their vertices through the re-ordering", () => {
	// A closed box whose UV is a function of position: every output vertex must keep it.
	const src = box("none");
	const uvOf = (x: number, y: number, z: number) => [x * 0.5 + z * 0.25, y * 0.5 + z * 0.25];
	const uvs = new Float32Array((src.positions.length / 3) * 2);
	for (let i = 0; i < src.positions.length / 3; i++) {
		const [u, v] = uvOf(src.positions[i * 3], src.positions[i * 3 + 1], src.positions[i * 3 + 2]);
		uvs[i * 2] = u;
		uvs[i * 2 + 1] = v;
	}
	const out = solidifyMesh(src.positions, src.indices, { grid: 16, uvs });
	assert.ok(out.uvs);
	assert.equal(out.uvs!.length, (out.positions.length / 3) * 2);
	for (let i = 0; i < out.positions.length / 3; i++) {
		const [u, v] = uvOf(out.positions[i * 3], out.positions[i * 3 + 1], out.positions[i * 3 + 2]);
		assert.ok(Math.abs(out.uvs![i * 2] - u) < 1e-5 && Math.abs(out.uvs![i * 2 + 1] - v) < 1e-5, `vertex ${i}`);
	}
});

test("a flat card is a husk and is not thickened", () => {
	const src = box("card");
	const out = solidifyMesh(src.positions, src.indices, { grid: 16 });
	assert.equal(out.husk, true);
	assert.equal(out.capped, false);
});

test("a missing back is capped and a camera opening is left open", () => {
	const back = solidifyMesh(box("back").positions, box("back").indices, { grid: 16 });
	assert.equal(back.capped, true);
	assert.equal(back.husk, false);
	const front = box("front");
	const open = solidifyMesh(front.positions, front.indices, { grid: 16 });
	assert.equal(open.capped, false);
	assert.equal(open.husk, false);
	assert.equal(open.open, true);
});

test("a mouth hole stays open and is not a husk", () => {
	const p = [
		[0, 0, 0],
		[1, 0, 0],
		[1, 1, 0],
		[0, 1, 0],
		[0, 0, 1],
		[1, 0, 1],
		[1, 1, 1],
		[0, 1, 1],
		[0.4, 0.55, 1],
		[0.6, 0.55, 1],
		[0.6, 0.7, 1],
		[0.4, 0.7, 1],
	];
	const faces = [
		[0, 1, 2, 0, 2, 3],
		[0, 4, 5, 0, 5, 1],
		[1, 5, 6, 1, 6, 2],
		[2, 6, 7, 2, 7, 3],
		[3, 7, 4, 3, 4, 0],
		[4, 8, 5, 5, 8, 9],
		[5, 9, 6, 6, 9, 10],
		[6, 10, 7, 7, 10, 11],
		[7, 11, 4, 4, 11, 8],
	];
	const out = solidifyMesh(new Float32Array(p.flat()), new Uint32Array(faces.flat()), { grid: 16 });
	assert.equal(out.capped, false);
	assert.equal(out.husk, false);
});

test("a deep character shell is kept and a flat card is still rejected", () => {
	const deep = {
		husk: true,
		score: { box: { minX: 0, maxX: 1, minY: 0, maxY: 2, minZ: 0, maxZ: 0.4 } },
	};
	const card = {
		husk: true,
		score: { box: { minX: 0, maxX: 1, minY: 0, maxY: 2, minZ: 0, maxZ: 0.01 } },
	};
	assert.equal(huskRejectsJob(deep, true), false);
	assert.equal(huskRejectsJob(card, true), true);
	assert.equal(huskRejectsJob(deep, false), true);
	assert.equal(huskRejectsJob({ husk: false }, true), false);
});

type Shape = { pos: number[]; idx: number[] };

/** A sheet of nu × nv cells through `at`, closed around u. `inward` turns its faces round. */
function sheet(nu: number, nv: number, inward: boolean, at: (u: number, v: number) => number[]): Shape {
	const pos: number[] = [];
	const idx: number[] = [];
	for (let j = 0; j <= nv; j++) for (let i = 0; i < nu; i++) pos.push(...at((i / nu) * Math.PI * 2, j / nv));
	for (let j = 0; j < nv; j++) {
		for (let i = 0; i < nu; i++) {
			const a = j * nu + i;
			const b = j * nu + ((i + 1) % nu);
			idx.push(...(inward ? [b, a, a + nu, a + nu, b + nu, b] : [a, b, a + nu, b, b + nu, a + nu]));
		}
	}
	return { pos, idx };
}

function mesh(parts: Shape[], missing: number) {
	const pos = parts.flatMap((p) => p.pos);
	let base = 0;
	const idx = parts.flatMap((p) => {
		const from = base;
		base += p.pos.length / 3;
		return p.idx.map((i) => i + from);
	});
	const every = Math.floor(idx.length / 3 / (missing + 1));
	const out = idx.filter((_, i) => { const t = Math.floor(i / 3); return !(t % every === 0 && t > 0 && t / every <= missing); });
	return { positions: new Float32Array(pos), indices: new Uint32Array(out) };
}

/** A ball: hollow, with a wall of `wall`, as TRELLIS makes a teapot's body. */
const ball = (r: number, inward: boolean) =>
	sheet(200, 100, inward, (u, v) => [r * Math.sin(Math.PI * v) * Math.cos(u), r * 0.8 * Math.cos(Math.PI * v), r * Math.sin(Math.PI * v) * Math.sin(u)]);
/** A round plate `thick` thick whose middle bulges toward the camera by `bulge`. */
const plate = (thick: number, bulge: number) => {
	const face = (back: number, inward: boolean) =>
		sheet(200, 60, inward, (u, v) => [0.5 * v * Math.cos(u), 0.5 * v * Math.sin(u), bulge * Math.sqrt(1 - v * v) - back]);
	const rim = sheet(200, 2, false, (u, v) => [0.5 * Math.cos(u), 0.5 * Math.sin(u), -thick * v]);
	return [face(0, false), face(thick, true), rim];
};

test("a hollow body with thin walls is no flat card, and keeps its walls whole", () => {
	// 2026-12-26: two photos of a teapot were refused as "flat". A few open faces sent the model through the
	// floater pass, which tore some 900 pinholes in its walls, and thin walls alone scored like a card.
	for (const wall of [1 / 64, 1 / 32]) {
		const teapot = mesh([ball(0.5, false), ball(0.5 - wall, true)], 5);
		const out = solidifyMesh(teapot.positions, teapot.indices);
		assert.equal(out.open, true);
		assert.ok(out.score.loops.length <= 5, `${out.score.loops.length} holes from 5`);
		assert.equal(huskRejectsJob(out, false), false, `a wall of ${wall}`);
	}
});

test("thin and shallow is flat, thin and round is not", () => {
	const refused = (parts: Shape[]) => {
		const { positions, indices } = mesh(parts, 5);
		return huskRejectsJob(solidifyMesh(positions, indices), false);
	};
	assert.equal(refused(plate(0.02, 0)), true, "a card with a back and a rim");
	assert.equal(refused(plate(1 / 64, 0.35)), true, "a mask: one bulging wall and nothing behind it");
	assert.equal(refused(plate(0.06, 0)), false, "a phone");
	const pen = [sheet(48, 200, true, (u, v) => [0.015 * Math.cos(u), v, 0.015 * Math.sin(u)])];
	assert.equal(refused(pen), false, "a pen");
});

test("faces with no area do not count as surface", () => {
	const src = box("front");
	const indices = new Uint32Array(src.indices.length + 60);
	indices.set(src.indices);
	const plain = solidifyMesh(src.positions, src.indices, { grid: 16 });
	const out = solidifyMesh(src.positions, indices, { grid: 16 });
	assert.ok(Math.abs(out.score.thicknessRatio - plain.score.thicknessRatio) < 1e-9);
	assert.equal(out.husk, false);
});

test("the patch over a pinhole stays in the surface, no thorn and no dent", () => {
	const solid = mesh([ball(0.5, false)], 1);
	const out = solidifyMesh(solid.positions, solid.indices);
	assert.equal(out.capped, true);
	let [near, far] = [1, 0];
	for (let i = 0; i < out.positions.length; i += 3) {
		const r = Math.hypot(out.positions[i], out.positions[i + 1] / 0.8, out.positions[i + 2]);
		near = Math.min(near, r);
		far = Math.max(far, r);
	}
	assert.ok(near > 0.495 && far < 0.505, `from ${near.toFixed(4)} to ${far.toFixed(4)} on a ball of 0.5`);
});

test("a floater triangle is dropped from the largest component", () => {
	const src = box("none");
	const positions = new Float32Array(src.positions.length + 9);
	positions.set(src.positions);
	positions.set([10, 10, 10, 10.2, 10, 10, 10, 10.2, 10], src.positions.length);
	const indices = new Uint32Array(src.indices.length + 3);
	indices.set(src.indices);
	const base = src.positions.length / 3;
	indices.set([base, base + 1, base + 2], src.indices.length);
	const out = solidifyMesh(positions, indices, { grid: 24 });
	assert.equal(out.husk, false);
	let far = false;
	for (let i = 0; i < out.positions.length / 3; i++) {
		if (out.positions[i * 3] > 5) far = true;
	}
	assert.equal(far, false);
});
