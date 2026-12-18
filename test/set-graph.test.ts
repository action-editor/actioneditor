import assert from "node:assert/strict";
import {
	addDoorPortal,
	addElevator,
	addRoom,
	addStairwell,
	assignPhotoFaces,
	canStartGenerate,
	fillWallPrompt,
	missingRoomFaces,
	rectifyWallPrompt,
	deleteRoom,
	upsertPlacement,
} from "../lib/sets/graph";
import { oppositeWall, wallNeighbors } from "../lib/sets/types";
import { buildTourPath, tourDurationSec } from "../lib/sets/tour-path";
import { nearPortal, pointInAabb, resolveMove, roomAabb } from "../lib/sets/collision";

{
	let graph = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph;
	const hall = graph.rooms[0];
	const door = addDoorPortal(graph, hall.id, { wall: "PosZ", name: "Dining" });
	graph = door.graph;
	assert.equal(graph.rooms.length, 2);
	const from = graph.rooms.find((r) => r.id === hall.id);
	const to = graph.rooms.find((r) => r.id === door.toRoom.id);
	assert.ok(from && to);
	assert.equal(from.portals[0].toRoomId, to.id);
	assert.equal(to.portals[0].toRoomId, from.id);
	assert.equal(to.portals[0].wall, oppositeWall("PosZ"));
}

{
	let graph = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph;
	graph = addStairwell(graph, graph.rooms[0].id).graph;
	assert.ok(graph.rooms.some((r) => r.kind === "stairwell"));
	assert.ok(graph.rooms.some((r) => r.storey === 1));
	const hall = graph.rooms.find((r) => r.name === "Hall");
	assert.ok(hall?.portals.some((p) => p.kind === "stairs" && p.toRoomId));
}

{
	let graph = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph;
	graph = addElevator(graph, graph.rooms[0].id).graph;
	assert.ok(graph.rooms.some((r) => r.kind === "shaft"));
	assert.ok(graph.rooms[0].portals.some((p) => p.kind === "elevator"));
}

{
	let graph = addRoom({ rooms: [], placements: [] }, { name: "A" }).graph;
	const a = graph.rooms[0].id;
	graph = addDoorPortal(graph, a).graph;
	const b = graph.rooms.find((r) => r.id !== a);
	assert.ok(b);
	const next = deleteRoom(graph, b.id);
	const remain = next.rooms.find((r) => r.id === a);
	assert.ok(remain);
	assert.ok(remain.portals.every((p) => p.toRoomId !== b.id));
}

{
	assert.equal(canStartGenerate(["r1"], "r1"), false);
	assert.equal(canStartGenerate(["r1"], "r2"), true);
}

{
	const photos = assignPhotoFaces([{ url: "a.jpg" }, { url: "b.jpg" }, { url: "c.jpg" }]);
	assert.equal(photos[0].face, "PosZ");
	assert.equal(photos[1].face, "NegX");
	assert.equal(photos[2].face, "PosX");
}

{
	let graph = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph;
	graph = upsertPlacement(graph, {
		kind: "object",
		refId: "ob1",
		roomId: graph.rooms[0].id,
		x: 1,
		y: 0,
		z: 1,
		rotationY: 0,
		scale: 1,
	}).graph;
	assert.equal(graph.placements.length, 1);
}

{
	let graph = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph;
	const hallId = graph.rooms[0].id;
	graph = addDoorPortal(graph, hallId, { name: "Dining" }).graph;
	const path = buildTourPath(graph, hallId);
	assert.ok(path.length >= 2);
	assert.ok(tourDurationSec(path) > 0);
	assert.ok(path.some((w) => w.kind === "door"));
	assert.ok(path.every((w) => w.position.y > 0));
}

{
	const room = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph.rooms[0];
	const box = roomAabb(room);
	assert.equal(pointInAabb({ x: 2, y: 1, z: 1.5 }, box), true);
	assert.equal(pointInAabb({ x: -1, y: 1, z: 1 }, box), false);
	const moved = resolveMove(room, { x: 2, y: 0, z: 1.5 }, { x: 20, y: 0, z: 1.5 });
	assert.ok(moved.x < 4);
}

{
	let graph = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph;
	graph = addDoorPortal(graph, graph.rooms[0].id, { wall: "PosZ" }).graph;
	const hall = graph.rooms[0];
	const hit = nearPortal(hall, {
		x: hall.originMeters.x + hall.sizeMeters.x / 2,
		y: hall.originMeters.y,
		z: hall.originMeters.z + hall.sizeMeters.z,
	});
	assert.ok(hit?.toRoomId);
}

{
	const hall = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph.rooms[0];
	assert.deepEqual(missingRoomFaces(hall), [
		"PosZ",
		"NegZ",
		"PosX",
		"NegX",
		"floor",
		"ceiling",
	]);
	const one = { ...hall, photos: [{ url: "https://x/a.jpg" }] };
	assert.deepEqual(missingRoomFaces(one), ["NegZ", "PosX", "NegX", "floor", "ceiling"]);
	assert.match(fillWallPrompt("NegX"), /left wall/);
	assert.match(fillWallPrompt("floor"), /top-down/);
	assert.match(fillWallPrompt("ceiling"), /looking-up/);
	assert.deepEqual(wallNeighbors("NegZ"), { left: "NegX", right: "PosX" });
	assert.deepEqual(wallNeighbors("PosZ"), { left: "PosX", right: "NegX" });
	assert.match(rectifyWallPrompt("PosZ"), /Picture 2/);
	assert.match(rectifyWallPrompt("PosZ"), /left-adjacent/);
	assert.match(rectifyWallPrompt("PosZ"), /Picture 3/);
}

console.log("set-graph: ok");
