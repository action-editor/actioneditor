/**
 * editor_add_scene3d, editor_add_object3d and editor_add_particle. Joined into editorTools by
 * lib/mcp/tools/editor.ts.
 */
import type { ToolDef } from "../../types";
import { browserResult } from "./shared";

export const editorScene3dTools: ToolDef[] = [
	{
		name: "editor_add_scene3d",
		description:
			"Add a 3D SCENE: a rectangle of the canvas (x, y, width, height as 0..1 canvas fractions; 1 x 1 fills the frame) into which a live Three.js world is drawn, with its own camera, lights and background. The same renderer runs in preview and export, so there is no bake. The world inside is METRES: ground at y = 0, a person ~1.7 m, cameraY 1.6 is eye level. followClipId keeps the camera on a moving object. Put objects in it with editor_add_object3d; animate the camera or lights with editor_set_keyframes on the sceneId. ops: add, update (pass sceneId), remove, list. Returns { sceneId, trackId, camera, lights, viewport }. Read action-editor://skills/scene3d",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "remove", "list"],
					default: "add",
				},
				sceneId: { type: "string", description: "Required for update/remove." },
				trackId: { type: "string" },
				name: { type: "string" },
				start: { type: "number", description: "Timeline seconds.", default: 0 },
				duration: { type: "number", description: "Seconds.", default: 10 },
				x: {
					type: "number",
					description: "Viewport centre X, 0..1 of the canvas.",
					default: 0.5,
				},
				y: {
					type: "number",
					description: "Viewport centre Y, 0..1 of the canvas.",
					default: 0.5,
				},
				width: {
					type: "number",
					description: "Viewport width as a fraction of the canvas.",
					default: 1,
				},
				height: {
					type: "number",
					description: "Viewport height as a fraction of the canvas.",
					default: 1,
				},
				opacity: { type: "number", description: "0..1.", default: 1 },
				background: {
					type: "string",
					description:
						"'transparent' (composites over the layers below) or a CSS colour.",
					default: "transparent",
				},
				cameraX: { type: "number", description: "Camera position, metres." },
				cameraY: {
					type: "number",
					description: "Camera height, metres (1.6 is eye level).",
				},
				cameraZ: { type: "number", description: "Camera distance, metres." },
				lookAtX: { type: "number", description: "Point of interest, metres." },
				lookAtY: { type: "number", description: "Point of interest, metres." },
				lookAtZ: { type: "number", description: "Point of interest, metres." },
				fov: {
					type: "number",
					description: "Field of view in degrees.",
					default: 45,
				},
				followClipId: {
					type: "string",
					description:
						"Object3D clip id to keep framed. Resolved per frame against where the object actually is, so it holds on a character walking across the scene. Pass 'none' to unbind. A follow overrides lookAtX/Y/Z.",
				},
				followMode: {
					type: "string",
					enum: ["aim", "track"],
					description:
						"'aim' pans and tilts from a fixed position; 'track' keeps its distance and rides along.",
					default: "aim",
				},
				followOffsetX: {
					type: "number",
					description:
						"track only: camera position relative to the target, metres. Defaults to whatever gap the camera currently has, preserving your framing.",
				},
				followOffsetY: { type: "number", description: "track only, metres." },
				followOffsetZ: { type: "number", description: "track only, metres." },
				aimHeight: {
					type: "number",
					description:
						"Fraction of the target's height to aim at, 0..1 (0.9 is the head; an object's origin is at its feet).",
					default: 0.9,
				},
				ambient: {
					type: "number",
					description:
						"Ambient light intensity, the fill every surface gets. 0 leaves anything the key light misses black.",
					default: 0.6,
				},
				lightIntensity: {
					type: "number",
					description:
						"Directional (key) light intensity (a new scene starts at 1.2).",
				},
				lightColor: {
					type: "string",
					description:
						"Directional light CSS colour, e.g. '#ffd9a0' for warm sun.",
				},
				lightX: {
					type: "number",
					description:
						"Direction the key light comes from, metres. Off to one side and above (e.g. 3, 5, 4) gives faces shape; straight on flattens them.",
				},
				lightY: { type: "number", description: "Key light direction, metres." },
				lightZ: { type: "number", description: "Key light direction, metres." },
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				sceneId: { type: "string" },
				trackId: { type: "string" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_object3d",
		description:
			"Put an OBJECT in a 3D scene: a primitive, a GLB/GLTF model, or a rigged .vrm avatar (kind avatar, lip-syncs). Positions are METRES (ground y = 0); scale multiplies the authored size, so read boundsMeters from op:'list' once loaded to catch a model authored in cm. op:'update' edits in place and keeps the clipId with its speech, actions and keyframes. op:'action' moves a character: any .vrm can do every verb, a .glb what its file brings (rigging.actions). op:'take' walks a route and takes path [{x, z, y?, t?}], not waypoints. op:'speech' lip-syncs to existing audio (mediaId or audioUrl). ops: add, update, remove, list, action, take, speech. Returns { clipId, sceneId, transform }. Read action-editor://skills/scene3d",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "remove", "list", "action", "take", "speech"],
					default: "add",
				},
				clipId: {
					type: "string",
					description: "Required for update/remove/action/take/speech.",
				},
				audioUrl: {
					type: "string",
					description:
						"op:'speech' — audio to lip-sync to, as a URL. Use mediaId for something already in the library.",
				},
				intensity: {
					type: "number",
					description:
						"op:'speech' — scales how far the mouth opens; raise it for a quiet recording.",
					default: 1,
				},
				path: {
					type: "array",
					description:
						"op:'take' route [{x, z, y?, t?}, ...] in metres, at least 2 points (not `waypoints`). t is timeline seconds for a point that must hit a beat.",
					items: {
						type: "object",
						properties: {
							x: { type: "number" },
							y: { type: "number" },
							z: { type: "number" },
							t: { type: "number" },
						},
						required: ["x", "z"],
					},
				},
				gait: {
					type: "string",
					enum: ["walk", "jog", "run"],
					description:
						"op:'take' — locomotion cycle for the route; also sets the pace when points have no 't'.",
					default: "walk",
				},
				faceTravel: {
					type: "boolean",
					description:
						"op:'take' — turn to face the direction of travel. False keeps rotationY, e.g. for a character backing away.",
					default: true,
				},
				tolerance: {
					type: "number",
					description:
						"op:'take' — how far playback may deviate from the route, metres. Larger gives fewer keyframes.",
					default: 0.02,
				},
				replace: {
					type: "boolean",
					description:
						"op:'take' — replace this object's keyframes and actions. False appends (only safe if the routes do not overlap in time).",
					default: true,
				},
				sceneId: {
					type: "string",
					description:
						"Which scene holds this object. Optional when the project has exactly one scene.",
				},
				trackId: { type: "string" },
				name: { type: "string" },
				kind: {
					type: "string",
					enum: ["primitive", "glb", "avatar"],
					description:
						"Defaults to primitive, or glb when mediaId/modelUrl is given. Use avatar for a .vrm that should lip-sync.",
				},
				primitive: {
					type: "string",
					enum: ["box", "sphere", "plane", "cylinder", "cone"],
					description:
						"Shape of a primitive. Valid on op:'update' too, which reshapes the object in place rather than making a new one.",
				},
				color: {
					type: "string",
					description:
						"CSS colour. On a primitive this is the shape's own colour; on a model it is a material override, narrowed to one mesh with targetMesh. Valid on op:'update' to recolour in place.",
				},
				mediaId: {
					type: "string",
					description:
						"Library id of a .glb/.gltf/.vrm (preferred over modelUrl; saved with the project). On op:'update' swaps the model, keeping the clipId. op:'speech': the audio.",
				},
				modelUrl: { type: "string", description: "Remote model URL." },
				node: {
					type: "string",
					description:
						"Instance only this named child of the model (names from op:'list' nodes). Its transform is then an OFFSET from where the node sits in the file.",
				},
				hideNodes: {
					type: "array",
					items: { type: "string" },
					description:
						"Named children to drop from the model, by name from op:'list' nodes.",
				},
				targetMesh: {
					type: "string",
					description:
						"Limit a colour/texture/material change to this mesh (op:'list' meshNames). Without it every mesh changes; a texture on a multi-mesh model is refused.",
				},
				roughness: {
					type: "number",
					description:
						"0 (mirror) to 1 (matte). Applies to the object's material.",
				},
				metalness: {
					type: "number",
					description: "0 (dielectric) to 1 (metal).",
				},
				emissive: {
					type: "string",
					description:
						"CSS colour the surface gives off regardless of the scene lights — for a screen, a lamp, a firefly.",
				},
				emissiveIntensity: {
					type: "number",
					description: "Multiplier.",
					default: 1,
				},
				textureMediaId: {
					type: "string",
					description:
						"Library id of an image or video painted onto the surface. A video texture is seeked to the frame being drawn, so it scrubs and exports.",
				},
				textureUrl: {
					type: "string",
					description: "Remote image/video texture URL.",
				},
				textureRepeat: {
					type: "number",
					description:
						"Tile the texture this many times across each axis; with scrollX/scrollY a still becomes flowing water.",
					default: 1,
				},
				scrollX: {
					type: "number",
					description:
						"Slide the texture across the surface, UV units per second. 0.05 is a slow drift; combine with textureRepeat on a tiling image and a still becomes a current, with no video and no shader.",
				},
				scrollY: {
					type: "number",
					description: "Texture scroll on the other axis.",
				},
				textureLoop: {
					type: "boolean",
					description: "Video textures: restart when the file runs out.",
					default: true,
				},
				textureOffset: {
					type: "number",
					description:
						"Video textures: seconds into the file that the clip's start maps to.",
				},
				start: {
					type: "number",
					description:
						"Timeline seconds when the object appears (defaults to the scene's start). Valid on op:'update' to move it later or earlier.",
				},
				duration: {
					type: "number",
					description:
						"Seconds it stays before disappearing (defaults to the scene's duration); start + duration is when it leaves the shot. Valid on op:'update' to shorten or extend its stay.",
				},
				x: { type: "number", description: "Metres, +x is right." },
				y: { type: "number", description: "Metres, ground is 0." },
				z: { type: "number", description: "Metres, +z is toward the camera." },
				rotationX: { type: "number", description: "Degrees." },
				rotationY: {
					type: "number",
					description:
						"Degrees about Y. On add/update this is the object's facing (at 0 a newly added .vrm character looks at the camera); on op:'take' it is the heading used when not travelling, or when faceTravel is false.",
				},
				rotationZ: { type: "number", description: "Degrees." },
				scale: {
					type: "number",
					description:
						"Uniform multiplier on the authored size (1 = as authored).",
				},
				scaleX: { type: "number" },
				scaleY: { type: "number" },
				scaleZ: { type: "number" },
				opacity: { type: "number", description: "0..1.", default: 1 },
				lookAt: {
					type: "string",
					description:
						"Where a rigged avatar's head and eyes aim: 'camera', 'none' (straight ahead), or another object's clipId so two characters face each other.",
					default: "camera",
				},
				action: {
					type: "string",
					description:
						"op:'action' — a verb (walk, run, jog, wave, raiseHand, lowerHand, talk, idle, sit, stand, lie, eat, lift) or clip name the rig has (op:'list' rigging.actions).",
				},
				loop: {
					type: "boolean",
					description:
						"op:'action' — repeat for the action's window. Defaults to true for a cycle (idle, talk, walk, jog, run, eat), a walk along a path or an action with no duration, false for a timed one-shot like a wave.",
				},
				toX: {
					type: "number",
					description:
						"op:'action' — walk to this X, metres. Walk clips are authored in place, so the character is slid here; omit duration to time it from gait speed.",
				},
				toZ: {
					type: "number",
					description: "op:'action' — walk to this Z, metres.",
				},
				attachClipId: {
					type: "string",
					description:
						"Parent this object to a bone of the holder's clipId ('none' detaches); pair with action:'lift' on the holder to hold a prop.",
				},
				attachBone: {
					type: "string",
					description:
						"Bone on the attachClipId character to follow; Mixamo names like mixamorig:LeftHand also work.",
					default: "RightHand",
				},
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				sceneId: { type: "string" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_particle",
		description:
			"Attach a particle effect (dissolve, explode, implode, confetti, dust, sparkle, disintegrate, pixelate, shatter, morph — or a preset id, built in or the owner/name id of one a preset pack or plugin registered in that editor) to a clip. An unknown type or id is refused. Persists in the saved template and composites into rendered video. Returns { clipId, effectId, type }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				type: {
					type: "string",
					description: "Particle effect type, or a preset id (a registered owner/name id included).",
				},
				start: { type: "number" },
				duration: { type: "number" },
			},
			required: ["clipId", "type"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				effectId: { type: "string" },
				type: { type: "string" },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
];
