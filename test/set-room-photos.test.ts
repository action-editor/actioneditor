/**
 * Photos on a room's walls, from an AI app (set_update_room), as the Sets page's own photo list does it.
 * A photo replaces what its wall showed and leaves the others; the next bake draws from it as from a photo
 * the person gave. The same rule serves a signed-in person's sets and a guest's, kept in the browser.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";
import { fakeTables } from "./helpers/fake-tables";
import { GUEST_LOCAL_TOOLS } from "../lib/ai-director/guest-tools";
import { setTools } from "../lib/mcp/tools/sets";
import { McpToolError } from "../lib/mcp/types";
import { validateToolArgs } from "../lib/mcp/validate-args";
import { addRoom, putRoomPhotos, SetGraphError } from "../lib/sets/graph";
import { roomEdits, roomSources } from "../lib/sets/room-walls";
import type { SetFace, SetGraph, SetPhoto, SetRoom } from "../lib/sets/types";

const pic = (n: string | number) => `https://cdn.example.com/${n}.jpg`;
const room = (photos: SetPhoto[] = []): SetGraph => addRoom({ rooms: [], placements: [] }, { name: "Hall", photos }).graph;
const shown = (r: Pick<SetRoom, "photos"> | undefined) => Object.fromEntries((r?.photos ?? []).map((p) => [p.face, p.url]));
const refused = (match: RegExp) => (e: unknown) => e instanceof SetGraphError && e.status === 400 && match.test(e.message);

test("a photo replaces what its wall showed, and one with no wall named takes the next without a photo", () => {
	const start = room([{ url: pic("far"), face: "PosZ" }, { url: pic("right"), face: "PosX" }]);
	const id = start.rooms[0].id;
	const one = putRoomPhotos(start, id, { photos: [{ url: pic("far-2"), face: "PosZ", name: "Far wall.jpg" }, { url: pic("next") }, { url: pic("after") }] });
	assert.deepEqual(one.faces, ["PosZ", "NegX", "NegZ"]);
	assert.deepEqual(shown(one.graph.rooms[0]), { PosX: pic("right"), PosZ: pic("far-2"), NegX: pic("next"), NegZ: pic("after") });
	assert.equal(one.graph.rooms[0].photos.find((p) => p.face === "PosZ")?.name, "Far wall.jpg");
	assert.deepEqual(shown(start.rooms[0]), { PosZ: pic("far"), PosX: pic("right") }, "the graph handed in is not changed");

	const off = putRoomPhotos(one.graph, id, { photos: [{ url: pic("floor"), face: "floor" }], remove: ["PosZ", "NegX"] });
	assert.deepEqual(shown(off.graph.rooms[0]), { PosX: pic("right"), NegZ: pic("after"), floor: pic("floor") });
	assert.deepEqual(putRoomPhotos(off.graph, id, { photos: [{ url: pic("back") }] }).faces, ["PosZ"], "a wall whose photo was taken off is free again");
});

test("after a bake, a wall it filled in is free, and the next bake draws from the new photo", () => {
	const baked = room([
		{ url: pic("far-made"), face: "PosZ", name: "PosZ wall", original: pic("far") },
		...(["NegZ", "PosX", "NegX"] as SetFace[]).map((face) => ({ url: pic(`${face}-made`), face, name: `${face} fill` })),
		{ url: pic("floor-made"), face: "floor", name: "floor surface" },
	]);
	const id = baked.rooms[0].id;
	// The name is one a bake gives its own pictures: kept, the next bake would take the photo for one of them.
	const { graph, faces } = putRoomPhotos(baked, id, { photos: [{ url: pic("left"), name: "NegX wall" }] });
	assert.deepEqual(faces, ["NegX"], "the far wall has the person's photo behind it; the left one was only filled in");
	const photos = graph.rooms[0].photos;
	assert.deepEqual(roomSources(photos).map((p) => [p.face, p.url]).sort(), [["NegX", pic("left")], ["PosZ", pic("far")]]);
	assert.deepEqual(
		roomEdits(roomSources(photos)).map((e) => `${e.face} ${e.kind}`),
		["PosZ rectify", "NegX rectify", "NegZ fill", "PosX fill", "floor surface", "ceiling surface"],
	);
});

test("a photo that cannot be put on is refused with the reason, not dropped", () => {
	const full = room((["PosZ", "NegZ", "PosX", "NegX", "floor", "ceiling"] as SetFace[]).map((face) => ({ url: pic(face), face })));
	const id = full.rooms[0].id;
	assert.throws(() => putRoomPhotos(full, id, { photos: [{ url: pic("extra") }] }), refused(/Name the face to replace/));
	assert.throws(() => putRoomPhotos(full, id, { photos: [{ url: "http://cdn.example.com/a.jpg", face: "PosZ" }] }), refused(/photos\[0\]\.url must be the https address/));
	assert.throws(() => putRoomPhotos(full, id, { photos: [{ url: pic(1), face: "north" }] }), refused(/No such face: north.*PosZ, NegZ/));
	assert.throws(() => putRoomPhotos(full, id, { photos: [{ url: pic(1), face: "PosZ" }, { url: pic(2), face: "PosZ" }] }), refused(/same face/));
	assert.throws(() => putRoomPhotos(full, "room_x", { photos: [] }), (e: unknown) => e instanceof SetGraphError && e.status === 404);
});

test("an AI app makes a set, adds a room and puts photos on its walls", async () => {
	const db = fakeTables({ user_sets: [] });
	const tool = (name: string) => {
		const found = setTools.find((t) => t.name === name);
		assert.ok(found, name);
		return found;
	};
	const call = async (name: string, args: Record<string, unknown>, userId = "me") => {
		const checked = validateToolArgs(tool(name), args);
		assert.ok(checked.ok, JSON.stringify(checked));
		return (await tool(name).handler?.(args, { supabase: db.client, userId } as never)) as Record<string, never>;
	};
	const setId = ((await call("set_create", { name: "House" })).set as { id: string }).id;
	const added = await call("set_add_room", { setId, name: "Hall" });
	const roomId = added.roomId as string;
	assert.ok(roomId);
	assert.equal((await call("set_add_room", { setId, op: "stairs", fromRoomId: roomId })).roomId, db.tables.user_sets[0].rooms && (db.tables.user_sets[0].rooms as SetRoom[]).find((r) => r.kind === "stairwell")?.id);

	const out = await call("set_update_room", { setId, roomId, photos: [{ url: pic("far") }, { url: pic("right"), face: "PosX" }], name: "Entrance", sizeMeters: { x: 5 } });
	assert.deepEqual(out.putOn, ["PosZ", "PosX"]);
	const saved = ((await call("set_get", { setId })).set as { rooms: SetRoom[] }).rooms.find((r) => r.id === roomId);
	assert.deepEqual(shown(saved), { PosZ: pic("far"), PosX: pic("right") });
	assert.deepEqual([saved?.name, saved?.sizeMeters], ["Entrance", { x: 5, y: 2.5, z: 3 }]);

	const status = (code: number) => (e: unknown) => e instanceof McpToolError && e.status === code;
	await assert.rejects(call("set_update_room", { setId, roomId }), status(400));
	await assert.rejects(call("set_update_room", { setId, roomId, photos: [{ url: "ftp://x/a.jpg" }] }), status(400));
	await assert.rejects(call("set_update_room", { setId, roomId, name: "Mine" }, "someone-else"), (e: unknown) => e instanceof McpToolError && e.status >= 403);
	db.tables.user_sets[0].generating_room_ids = [roomId];
	await assert.rejects(call("set_update_room", { setId, roomId, photos: [{ url: pic("late") }] }), status(409));
	assert.deepEqual(shown((db.tables.user_sets[0].rooms as SetRoom[]).find((r) => r.id === roomId)), { PosZ: pic("far"), PosX: pic("right") }, "a refused change saves nothing");
});

test("a guest's AI app does the same on a set kept in the browser", async () => {
	installMemoryIndexedDb();
	const call = async (name: string, args: Record<string, unknown>) => {
		const found = GUEST_LOCAL_TOOLS.find((t) => t.name === name);
		assert.ok(found, name);
		return (await found.run(args, new AbortController().signal)) as Record<string, never>;
	};
	const setId = (await call("set_create", { name: "House" })).setId as string;
	const roomId = ((await call("set_add_room", { setId, name: "Hall" })).set as { rooms: SetRoom[] }).rooms[0].id;
	const out = await call("set_update_room", { setId, roomId, photos: [{ url: "local://photo-1" }, { url: pic("left"), face: "NegX" }] });
	assert.deepEqual(out.putOn, ["PosZ", "NegX"]);
	const kept = ((await call("set_get", { setId })).set as { rooms: SetRoom[] }).rooms[0];
	assert.deepEqual([shown(kept), kept.name], [{ PosZ: "local://photo-1", NegX: pic("left") }, "Hall"]);
	await assert.rejects(call("set_update_room", { setId, roomId, photos: [{ url: pic(1), face: "north" }] }), /No such face/);
});
