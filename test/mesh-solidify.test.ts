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
