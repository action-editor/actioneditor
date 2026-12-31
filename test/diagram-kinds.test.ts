/**
 * Diagram kinds: converge ends with every item inside the target zone; cycle
 * and flow keep every item on its path in all four ratios; arrows never cross
 * the caption band.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPTION_BAND_TOP } from "../lib/template/components/catalog";
import { compileGraphic } from "../lib/template/components/graphics-recipes";
import { COMPONENT_RATIOS } from "../lib/template/components/types";

const PICS = ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg", "https://cdn.example.com/c.jpg", "https://cdn.example.com/d.jpg", "https://cdn.example.com/e.jpg"];

function inside(p: { x: number; y: number }, z: { x: number; y: number; w: number; h: number }): boolean {
	return p.x >= z.x - 1e-6 && p.x <= z.x + z.w + 1e-6 && p.y >= z.y - 1e-6 && p.y <= z.y + z.h + 1e-6;
}

test("converge: every item ends inside the target zone, in every ratio, with two or three items, text or picture target", () => {
	for (const ratio of COMPONENT_RATIOS) {
		for (const count of [2, 3]) {
			for (const target of ["Pool", PICS[4]]) {
				const scene = compileGraphic({ kind: "converge", values: { MEDIA: PICS.slice(0, count), TARGET: target, LABELS: ["A", "B", "C"].slice(0, count) } }, ratio);
				const tz = scene.clips.find((c) => c.slotKey === "TARGET");
				assert.ok(tz, `${ratio} has a target`);
				const items = scene.clips.filter((c) => c.slotKey.startsWith("MEDIA_"));
				assert.equal(items.length, count);
				for (const item of items) {
					const path = item.pathPoints ?? [];
					assert.ok(path.length >= 2, `${ratio} ${item.slotKey} has a path`);
					assert.ok(inside(path[path.length - 1], tz.zone), `${ratio} ${item.slotKey} ends inside the target ${JSON.stringify(path[path.length - 1])} ${JSON.stringify(tz.zone)}`);
					assert.ok(item.start + item.duration >= path[path.length - 1].t, "the item is still up when it arrives");
					assert.ok(tz.start <= item.start + item.duration + 1e-6, "the target is up by the time the items arrive");
				}
				const labels = scene.clips.filter((c) => c.slotKey.startsWith("LABEL_"));
				for (const label of labels) assert.ok(label.zone.y + label.zone.h <= CAPTION_BAND_TOP + 1e-6, `${ratio} ${label.slotKey} above the caption band`);
			}
		}
	}
});

test("cycle and flow keep every item on the path in all four ratios", () => {
	for (const ratio of COMPONENT_RATIOS) {
		for (const n of [2, 3, 5]) {
			const items = ["One", "Two", "Three", "Four", "Five"].slice(0, n);
			const cycle = compileGraphic({ kind: "cycle", values: { ITEMS: items, MEDIA: PICS.slice(0, n) } }, ratio);
			const nodes = cycle.clips.filter((c) => c.slotKey.startsWith("MEDIA_"));
			assert.equal(nodes.length, n, `${ratio} cycle ${n} nodes`);
			const traveler = cycle.clips.find((c) => c.slotKey === "TRAVELER");
			assert.ok(traveler?.pathPoints && traveler.pathPoints.length === n + 1, `${ratio} cycle traveler laps every node`);
			for (const p of traveler.pathPoints) {
				assert.ok(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1, `${ratio} cycle path on canvas`);
				assert.ok(nodes.some((node) => inside(p, node.zone)), `${ratio} cycle ${n}: waypoint ${JSON.stringify(p)} sits on a node`);
			}
			for (const node of nodes) assert.ok(node.zone.x >= 0 && node.zone.x + node.zone.w <= 1 && node.zone.y >= 0 && node.zone.y + node.zone.h <= CAPTION_BAND_TOP + 1e-6, `${ratio} cycle node on canvas, above the band`);
			for (const dir of ["lr", "tb"]) {
				const flow = compileGraphic({ kind: "flow", values: { ITEMS: items, MEDIA: PICS.slice(0, n), direction: dir } }, ratio);
				const stations = flow.clips.filter((c) => c.slotKey.startsWith("MEDIA_"));
				assert.equal(stations.length, n);
				const centres = stations.map((s) => ({ x: s.zone.x + s.zone.w / 2, y: s.zone.y + s.zone.h / 2 }));
				// Stations lie on one straight line, in order, evenly spaced.
				const horizontal = Math.abs(centres[0].y - centres[n - 1].y) < 1e-6;
				const vertical = Math.abs(centres[0].x - centres[n - 1].x) < 1e-6;
				assert.ok(horizontal || vertical, `${ratio} flow ${dir} ${n} stations on one line`);
				for (let i = 1; i < n; i++) {
					const d0 = horizontal ? centres[1].x - centres[0].x : centres[1].y - centres[0].y;
					const di = horizontal ? centres[i].x - centres[i - 1].x : centres[i].y - centres[i - 1].y;
					assert.ok(di > 0 && Math.abs(di - d0) < 1e-6, `${ratio} flow ${dir}: station ${i + 1} follows in order on the path`);
					assert.ok(stations[i].start >= stations[i - 1].start, "stations arrive in order");
				}
				for (const s of stations) assert.ok(s.zone.x >= 0 && s.zone.x + s.zone.w <= 1 && s.zone.y >= 0 && s.zone.y + s.zone.h <= CAPTION_BAND_TOP + 1e-6, `${ratio} flow ${dir} station on canvas, above the band`);
			}
		}
	}
});

test("arrows never cross the caption band and sit between the nodes they join", () => {
	for (const ratio of COMPONENT_RATIOS) {
		for (const slug of ["cycle", "flow"]) {
			const scene = compileGraphic({ kind: slug, values: { ITEMS: ["One", "Two", "Three", "Four"], MEDIA: PICS.slice(0, 4) } }, ratio, { captionBand: true });
			const arrows = scene.clips.filter((c) => c.kind === "svg");
			assert.equal(arrows.length, slug === "cycle" ? 4 : 3, `${slug} ${ratio} arrow count`);
			const nodes = scene.clips.filter((c) => c.slotKey.startsWith("MEDIA_"));
			for (const [i, arrow] of arrows.entries()) {
				const z = arrow.zone;
				assert.ok(z.y + z.h <= CAPTION_BAND_TOP + 1e-6, `${slug} ${ratio} ${arrow.slotKey} stays above the caption band (${(z.y + z.h).toFixed(3)})`);
				assert.ok(z.x >= 0 && z.x + z.w <= 1 && z.y >= 0, `${slug} ${ratio} ${arrow.slotKey} on canvas`);
				const a = nodes[i];
				const b = nodes[(i + 1) % nodes.length];
				if (slug === "flow" && b.zone.y > a.zone.y + 0.01) {
					// Downwards it is in the room under a picture's words, so lower than half-way.
					assert.ok(Math.abs(z.x + z.w / 2 - 0.5) < 1e-6 && z.y >= a.zone.y + a.zone.h && z.y + z.h <= b.zone.y + 1e-6, `${slug} ${ratio} ${arrow.slotKey} sits between its nodes`);
					continue;
				}
				const mid = { x: (a.zone.x + a.zone.w / 2 + b.zone.x + b.zone.w / 2) / 2, y: (a.zone.y + a.zone.h / 2 + b.zone.y + b.zone.h / 2) / 2 };
				assert.ok(inside(mid, z), `${slug} ${ratio} ${arrow.slotKey} sits between its nodes`);
			}
		}
		// Without a caption band the diagram may use the lower part of the frame, but never leave it.
		const free = compileGraphic({ kind: "flow", values: { ITEMS: ["A", "B", "C"], MEDIA: PICS.slice(0, 3) } }, ratio, { captionBand: false });
		for (const clip of free.clips) if (clip.kind !== "sound") assert.ok(clip.zone.y + clip.zone.h <= 1 + 1e-6);
	}
});
