import assert from "node:assert/strict";
import { loadPublicTourSet, mapSetRow, setRoleSatisfies } from "../lib/sets/access";
import { firstBakedRoomId } from "../lib/sets/parse";

{
	assert.equal(setRoleSatisfies("owner", "user"), true);
	assert.equal(setRoleSatisfies("user", "owner"), false);
	assert.equal(setRoleSatisfies("user", "user"), true);
}

{
	const row = mapSetRow({
		id: "s1",
		user_id: "u1",
		name: "Listing",
		cover_url: null,
		rooms: [
			{
				id: "r1",
				name: "Hall",
				kind: "room",
				storey: 0,
				originMeters: { x: 0, y: 0, z: 0 },
				sizeMeters: { x: 4, y: 2.5, z: 3 },
				photos: [],
				glbUrl: "https://example.com/r1.glb",
				portals: [],
			},
		],
		placements: [],
		walker_avatar_id: null,
		start_room_id: null,
		tour_enabled: false,
		generating_room_ids: [],
		created_at: "2026-01-01",
		updated_at: "2026-01-01",
	});
	assert.equal(row.tour_enabled, false);
	assert.equal(firstBakedRoomId(row.rooms), "r1");
}

async function tourCases() {
	const supabaseOff = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				async maybeSingle() {
					return {
						data: {
							id: "s1",
							user_id: "u1",
							name: "Off",
							rooms: [],
							placements: [],
							tour_enabled: false,
						},
					};
				},
			};
		},
	};
	const hidden = await loadPublicTourSet(supabaseOff as never, "s1");
	assert.equal(hidden, null);

	const supabaseOn = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				async maybeSingle() {
					return {
						data: {
							id: "s2",
							user_id: "u1",
							name: "On",
							rooms: [],
							placements: [],
							tour_enabled: true,
						},
					};
				},
			};
		},
	};
	const shown = await loadPublicTourSet(supabaseOn as never, "s2");
	assert.equal(shown?.id, "s2");
	assert.equal(shown?.tour_enabled, true);
}

tourCases()
	.then(() => console.log("set-access: ok"))
	.catch((e) => {
		console.error(e);
		process.exit(1);
	});
