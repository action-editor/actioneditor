# Sets — photo-mapped rooms

A **Set** is a graph of rooms, not a Scene3D clip and not a storyline scene.
Do not name tools `scene_*`. Read this before `set_create` or `set_generate_room`.

## What a Set is

- Table `user_sets`, kit field `setIds`. One set can sit on many pipelines.
- Rooms are **photo-mapped cuboids** (default 4 × 3 × 2.5 m, storey 3.0 m).
  TRELLIS meshes stay furniture and walkers *inside* the room.
- Portals are bidirectional: `door` (same floor), `stairs` (stairwell room),
  `elevator` (shaft + cab). Creating A→B creates B→A.
- Owner bakes and toggles the buyer tour. A shared `user` can tick the set on a
  kit and move placements — not rebake, not enable tour.

## Tools

| Tool | Purpose |
|------|---------|
| `set_list` / `set_get` / `set_create` / `set_update` / `set_delete` | Library CRUD |
| `set_share` | Account-share invite (`/set-invite/{token}`), not the buyer link |
| `set_add_room` | `op: room \| door \| stairs \| elevator` |
| `set_update_room` | Put photos on a room's walls, floor or ceiling (`photos: [{ url, face }]`), take them off (`removePhotos`), rename it, change its size. A photo replaces what its face showed; the rest stay. Refused while the room is being built |
| `set_set_portal` | Link or clear a doorway (writes the reverse) |
| `set_generate_room` | Bake one room GLB. A Clore box runs Blender when `comfy_set_cuboid` is pass. (`usedBlender` is true only after that bake). On Clore, when `comfy_image_edit` is pass, Qwen-Image-Edit flattens each uploaded wall and locks its vertical edges to the neighbors, fills any missing wall, and paints orthographic floor/ceiling surfaces. Every bake draws from the photos the person gave (kept as `original` on each made wall), so a room can be baked again without wearing out. Concurrent generate on the same `roomId` is refused |
| `set_place_object` | Place a library object or NPC avatar (metres). The buyer walk does not draw placements yet |
| `object_bake_blender` / `object_edit_mesh` | Locked Blender recipes for **library objects** (import + named ops). Not a room editor — resize/rebake a room with `set_generate_room` |
| `set_build_tour` | Listing **video**: one Scene3D, camera path, replaces the previous tour clips |
| `set_enable_tour` | Buyer **WASD** at host-relative `/set/{id}`. Unpublished ids 404 |
| `pipeline_attach_sets` | Tick sets on this pipeline. Not `pipeline_set_sets` |

Photos of a listing on the agent's phone: mint `account_upload_link`. HEIC/AVIF
and EXIF orientation are normalized to JPEG before bake. `folder_browse` then
gives each picture's `url` for `set_update_room`. Faces are `PosZ` (far wall),
`NegZ` (near wall, the camera's side), `PosX` (right), `NegX` (left), `floor` and
`ceiling`; a photo with no face takes the next one without a photo: far, left,
right, behind, floor, ceiling. One photo of the far wall is enough to build a
room, and each more makes the made-up walls truer. On the person's own Hugging
Face each surface is drawn from one photo: its own, the nearest wall's for a wall
without one, and the first wall's for the floor and the ceiling. A photo of the
floor itself gives the truest floor.

## Two outputs

1. **Listing video** — `set_build_tour` on an open editor canvas. Duration
   follows the BFS path (room dwell ~2.5 s, door cut 0.4 s, stairs walk + Y, elevator cab Y lerp).
   Adds the catalog interior ambient bed (`ambient-interior-room-1`), not scene
   fill light. Same Set fills 9:16 and 16:9: Scene3D viewport `width:1,height:1`.
2. **Buyer walk** — owner toggles `set_enable_tour`. Anyone with the URL walks
   in a normal tab (WASD, pointer lock). No sign-in, no GPU box. Meshes load
   only through `/api/sets/{id}/file/...`.

`nextStep` after `set_enable_tour` is that `/set/{id}` path.

## Out of v1

HunyuanWorld, Depth Anything, equirect skyboxes, splats, a fused whole-house
mesh, `generate_run` per listing row, AI Image compose from set stills, Mixamo
stair-climb clips, native VR, embedding `/set` on a broker CMS, `set_edit_room`,
and a Blender session (`blender_begin` / `blender_op` / free `bpy`). The buyer
walk does not draw `set_place_object` placements yet.
