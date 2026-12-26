# 3D scenes and objects

A `scene3d` track is a rectangle of the canvas that a live Three.js world is
drawn into. An `object3d` track holds the things inside it: primitives, GLB
models, and rigged avatars that can talk.

A **Set** (pipeline Sources, `user_sets`) is a different library: photo-mapped
cuboid rooms you attach with `pipeline_attach_sets` and film with
`set_build_tour`. Do not invent `scene_*` tools. See
[sets](./sets.md). `editor_add_object3d` `node:` still takes an *imported
environment GLB* apart — that is not the Sets library.

**There is no bake and no separate 3D render.** The same renderer runs in the
editor preview and inside the export encoder, so the frame you get back from
`editor_render_preview` is the frame that gets encoded. You do not need to
"finalize" or "commit" a scene before saving or generating.

## Two coordinate systems, and mixing them up is the usual mistake

| | Measured in | Set with |
|---|---|---|
| The scene's **viewport** — where the 3D rectangle sits on the canvas | fractions of the canvas, `0..1` | `editor_add_scene3d` `x`, `y`, `width`, `height` |
| The **world** inside it — where things are | metres | `editor_add_object3d` `x`, `y`, `z` |

`width: 1, height: 1` fills the frame. `width: 0.4, height: 0.4, x: 0.75, y: 0.75`
is a picture-in-picture in the bottom-right corner. Neither has anything to do
with how big the objects are — that is the camera's job.

In the world, **1 unit = 1 metre**, the ground is `y = 0`, `+x` is right and
`+z` is toward the camera. A person is about 1.7 m tall, so a camera at
`cameraY: 1.6` is eye level and `cameraZ: 4` stands four metres back.

## Sizing objects against each other

`scale` is a **multiplier on the model's authored size**, not a size in metres.
`scale: 2` is "twice as big as the file says", which is only useful if you know
what the file says.

So: place the object, then read it back.

```
editor_add_object3d op:"list"
→ { clipId, boundsMeters: { x: 0.02, y: 0.05, z: 0.02 }, rigging: {...} }
```

`boundsMeters` is the measured size after scale, filled in once the asset has
actually loaded. A "building" that measures 0.05 m was authored in centimetres
and needs `scale: 100`, not a new position — it is rendering, just too small to
see. Check this before concluding that a model failed to load.

Sizes worth keeping in mind: a person 1.7 m, a door 2 m, a car 4.5 m long, a
storefront 3–4 m wide.

## Changing something already in the shot

`op:"update"` edits an object in place, and the `clipId` survives — so the
speech turns, queued actions and keyframes attached to it are kept. Removing
and re-adding loses all of that along with the id other calls refer to.

```
editor_add_object3d op:"update" clipId:CAR  start:4 duration:2   # in at 4s, gone at 6s
editor_add_object3d op:"update" clipId:CAR  x:-2 z:-6 rotationY:90
editor_add_object3d op:"update" clipId:CAR  scale:100            # authored in cm
editor_add_object3d op:"update" clipId:KERB primitive:"box" color:"#2b2b2b"
editor_add_object3d op:"update" clipId:HOST mediaId:<other.vrm>  # swap the model
```

Appearing and disappearing is just `start` and `duration`: an object is on
screen while its own span covers the playhead **and** its scene's does, so an
object outside its scene's window renders nothing no matter what its own span
says. `opacity` fades it without changing when it is there.

Swapping the source clears `boundsMeters` and `rigging`, since those described
the old asset — render a frame and read them again.

## Surfaces: colour, finish, and things that move

An object's surface is separate from its shape. `color`, `roughness` (0 mirror
→ 1 matte), `metalness`, `emissive` and `emissiveIntensity` apply to a
primitive or to a loaded model, and `targetMesh` narrows any of them to one
mesh — so the water in a woodland set can be glossy while the trees stay matte.
`op:"list"` reports `meshNames`, which is where those names come from. Without
`targetMesh` a change covers every mesh in the object, which on a multi-mesh
model paints the trees the same colour as the water, so a **texture** on a model
with several meshes is refused unless you name one.

`textureMediaId` (or `textureUrl`) paints an image or a video onto the surface.
A video texture is **seeked to the frame being drawn**, not played on its own
clock, so it scrubs and exports like everything else on the timeline.

**Animated water, without a video or a shader:** tile a still image and slide
it.

```
editor_add_object3d kind:"primitive" primitive:"plane" rotationX:-90
  scaleX:12 scaleZ:12 y:0.02 z:-3
  textureMediaId:<water.jpg> textureRepeat:6 scrollX:0.03 scrollY:0.015
  roughness:0.15 metalness:0.4
```

`scrollX`/`scrollY` are UV units per second, computed from the clip's own
elapsed time, so the same second always looks the same. Two scrolling planes
at slightly different speeds and heights read as depth in the current. The
same trick is smoke, a conveyor, drifting cloud, a starfield.

Use a video texture instead when the motion is too complex to fake — surf,
fire, a screen inside the scene playing footage. Use `textureOffset` to start
partway in and `textureLoop:false` for a one-shot. It costs more than a
scrolling image, since keeping it honest means seeking the file on every frame
drawn, so reach for the scroll when the scroll will do.

A texture with no `color` shows as itself; give it one to tint.

## Taking an imported set apart

A whole environment — a level, a room, a woodland — can be imported as one GLB
and then addressed by its parts. Once it loads, `op:"list"` reports `nodes`
(every named child) and `meshNames`.

```
editor_add_object3d mediaId:<woodland.glb>            → the whole set
editor_add_object3d op:"list"                          → nodes: [Pond, Oak_01, Rock, Debris]

editor_add_object3d mediaId:<woodland.glb> node:"Pond" # just the pond, its own clip
editor_add_object3d op:"update" clipId:SET hideNodes:["Debris"]
```

`node:` instances one child as its own object, which is what makes it
directable: it gets its own span, transform, keyframes and surface. Its
transform is an **offset from where the node sits in the file**, so a default
transform leaves it exactly where the set put it and `y:0.2` lifts it 20 cm
from there. That is the opposite of a normal object, whose position is absolute
— the difference being that a part already has a place and a prop does not.

## Presence and speech are different spans

An object is visible while **its own** `start`/`duration` covers the playhead
**and** its scene's does. That is how a character walks into a shot, stands
there, and leaves.

Speech is a separate, narrower thing. A character with no active speech turn is
**listening**: still on screen, mouth closed. Do not shorten a presenter's clip
to the length of their line — in a two-hander that makes each person vanish
whenever the other talks. Give both characters the full span of the
conversation, and give each one only their own turns.

## Dialogue: one call per line

`editor_add_presenter placement:"in-scene"` puts a talking avatar into a scene
instead of baking a flat video overlay, so it shares that world's camera and
lighting and can be positioned in metres, turned toward another character and
framed by camera moves. The first call for a character creates them and returns
the object `clipId` and `sceneId` (not a presenter clip); every call after that
passes that `clipId` back as
`objectClipId`, which **appends a line to the same character** rather than
adding a second copy of them to the shot.

```
editor_add_presenter placement:"in-scene" script:"So what brings you out here?"
  voiceId:"af_heart"                          → clipId: HOST,  speechEnd: 3.1
editor_add_presenter placement:"in-scene" script:"Honestly? The coffee."
  voiceId:"am_michael"       start:3.1        → clipId: GUEST, speechEnd: 5.4
editor_add_presenter objectClipId:HOST  start:5.4 script:"Fair enough."
                                              → turns: 2, speechEnd: 6.8
```

`start` is timeline seconds; the audio, the captions and the mouth movement all
shift together. Each response reports `speechEnd`, which is where the reply
should start — chain them and the conversation lands end to end with no gap and
no overlap. Both characters stay on screen the whole time, and each one's mouth
only moves during their own turns.

Voices are per line, so pass a different `voiceId` for each speaker. Audition
them with `ai_list_voices` and `ai_preview_voice` first.

## Who is looking at whom

`editor_add_object3d` takes `lookAt` on a rigged avatar:

- `"camera"` (default) — addresses the viewer, right for a piece to camera
- the **clipId of another object** — turns the head and eyes toward them
- `"none"` — faces straight ahead

Two characters left at the default both stare down the lens while talking to
each other, which is the single most obvious tell that a shot was assembled
rather than filmed. Point them at each other once both exist:

```
editor_add_object3d op:"update" clipId:HOST  lookAt:GUEST
editor_add_object3d op:"update" clipId:GUEST lookAt:HOST
```

Aim is at the other character's head, not their origin at the feet, so it works
regardless of height. Unrigged GLBs and primitives ignore it.

## Making a character move

Every `.vrm` character, the ready-made ones included, can do all the verbs:
`walk`, `run`, `jog`, `wave`, `raiseHand`, `lowerHand`, `talk`, `idle`, `sit`,
`stand`, `lie`, `eat`, `lift`. The moves are made for its skeleton here, and an
animation its own file brings for a verb is used instead. Character TRELLIS
avatars get their body clips on generate. Any other `.glb` can only do what its
file contains. `op:"list"` reports, per object, `rigging.actions` — the verbs it
can do — and `rigging.clipNames`, the raw names in its file. Ask for anything
else and the call is refused; ask for nothing and the character stands, breathing,
with their arms down.

At `rotationY: 0` a character faces `+z`, toward the default camera; `90` turns
them to `+x`.

Prefer **`op:"take"`** when the walk has corners or more than one destination.
`action` + `toX`/`toZ` is a straight slide over one clip; `take` is a list of
`path` (points are `{x, z, y?, t?}`; `lookAt` is not a path field) so a character can walk to the door, turn, and
stop without fighting keyframes.

One `take` call writes the position keyframes **and** the matching leg cycles,
picks the gait, paces the corners and turns the character to face where it is
going. Give a `t` (timeline seconds) only on points that have to hit a beat; the
gait's speed paces the rest. The knobs:

- `gait` — `walk` (default), `jog` or `run`. Also sets the pace for points with
  no `t`.
- `faceTravel` — default true. `false` keeps `rotationY`, for a character
  backing away.
- `tolerance` — how far playback may deviate from the route, in metres (default
  0.02). Larger gives fewer keyframes.
- `replace` — default true: the route replaces this object's keyframes and
  actions. `false` appends, which is only safe if the routes do not overlap in
  time.

```
editor_add_object3d op:"action" clipId:HOST action:"wave" start:2 duration:1.5
editor_add_object3d op:"action" clipId:GUEST action:"walk" toX:0.6 toZ:0
editor_add_object3d op:"action" clipId:HOST action:"sit" start:4 duration:1.2
editor_add_object3d op:"action" clipId:HOST action:"stand" start:8 duration:1.2
editor_add_object3d op:"action" clipId:HOST action:"lie" start:10 duration:1.4
editor_add_object3d op:"take" clipId:HOST
  path:[{x:-1,z:2},{x:0.4,z:0.2}]
```

To **lift or hold** another object, parent the prop to a hand and play `lift`:

```
editor_add_object3d op:"update" clipId:CUP attachClipId:HOST attachBone:RightHand
editor_add_object3d op:"action" clipId:HOST action:"lift" start:2 duration:0.9
```

`attachClipId:"none"` detaches. This is a parent constraint, not a grasp — the
prop follows the bone after the character is posed.

**`op:"speech"`** lip-syncs a rigged avatar to **existing** audio on the
timeline (a voiceover or imported WAV) by reading mouth shapes off the
waveform, which is how a real recorded voice rather than a synthesised one
drives a character. Pass the audio as `mediaId` (already in the library) or
`audioUrl`. `intensity` scales how far the mouth opens (default 1); raise it for
a quiet recording. Use it when the line is already there;
`editor_add_presenter placement:"in-scene"` is the path that synthesizes a new
line. `speech` does not invent audio.

```
editor_add_object3d op:"speech" clipId:HOST mediaId:VO_1
```

`start` and `duration` are timeline seconds. Between actions the character
returns to idle, so a one-shot wave does not leave them with an arm in the air
for the rest of the shot. `talk` moves the hands and the head for as long as it
lasts; the mouth is the speech's. The pose is taken from how far into the action's own
window the playhead is, so a given second always looks the same however you got
there — scrub, play or export. The cost of that is blending: a switch from one
body clip to another is a cut, not a crossfade, so leave a beat between actions
rather than butting them together.

Locomotion clips are authored **in place** — the legs move, the character does
not. Give `toX`/`toZ` and the root is slid from where they are to there over the
action's window, turned to face the way they are going. Leave `duration` out and
it is timed from a plausible gait speed, so a four-metre walk takes about three
seconds rather than whatever number you would have guessed.

`rigging` is filled in when the asset finishes loading, so an empty
`actions` list on a fresh object means "not measured yet". Render a preview
frame and read it again before concluding the model cannot move.

## Animating

Use `editor_set_keyframes` against the object's `clipId`. Values are single
numbers, so animate **one axis per keyframe**:

- `transform.position.x` / `.y` / `.z` — metres
- `transform.rotation.x` / `.y` / `.z` — degrees
- `transform.scale.x` / `.y` / `.z` — multipliers
- `transform.opacity` — `0..1`

The `transform.` prefix is optional — `position.x` resolves to the same channel.
A path that names no channel is refused rather than written, since a keyframe on
a misspelt property reads back fine and animates nothing.

Keyframes move an object as a rigid whole; actions move its limbs. Walking is
both — the action for the legs, and either `toX`/`toZ` or position keyframes for
the ground travel. Do not use both on the same window or they fight.

and on the **scene's** id, for camera moves and lighting changes:

- `camera.position.x` / `.y` / `.z`, `camera.pointOfInterest.x` / `.y` / `.z` — metres
- `camera.fov` — degrees
- `lights.ambient`, `lights.directional.intensity`
- `lights.directional.position.x` / `.y` / `.z` — metres

Light colour is not keyframeable, because these channels interpolate as numbers
and a hex string has nothing to interpolate. Fade `intensity` instead, or cut to
a new colour with an `op:"update"`.

Keyframe times are timeline seconds, not clip-local. Values interpolate per
axis, and hold at the first and last key — so an object does not drift before
its animation starts or fly off after it ends. Two keys with the same value are
how you hold a pose between them.

## Camera: angle, lens, and holding on someone

The camera lives on the scene, so every framing change is an
`editor_add_scene3d` with `op:"update"` and the `sceneId`.

- **Angle** is `cameraX/Y/Z` (where it stands) and `lookAtX/Y/Z` (what it aims
  at), both in metres. `cameraY:1.6` is eye level; drop it to 0.6 to shoot up at
  someone, raise it to 3 to look down on the scene.
- **Lens** is `fov`. Around 25° is a long lens that flattens depth and suits a
  close-up; 45° is the default; 70° and up is wide, exaggerates distance, and
  will distort a face up close.

To keep the camera on someone who moves, bind it rather than guessing their
path:

```
editor_add_scene3d op:"update" sceneId:"scene-1" followClipId:"obj-fox"
```

The follow is resolved on every frame against where the object actually is —
including the ground travel a `walk` action applies, which never appears in the
object's own transform. That is the difference between this and hand-keyframing
the camera: change the walk and the camera still holds, where keyframes would
be left aiming at the spot the character used to end up.

Two modes:

- `followMode:"aim"` (default) keeps the camera planted and pans and tilts to
  watch. This is the locked-off tripod shot.
- `followMode:"track"` rides along, holding `followOffsetX/Y/Z` between camera
  and target. Omit the offset and it keeps whatever gap the camera has now, so
  the shot you already framed is the shot that travels.

`aimHeight` is the fraction of the target's height to aim at, defaulting to
`0.9` — an object's origin is at its feet, so aiming at 0 stares at the floor.
Pass `followClipId:"none"` to unbind and go back to `pointOfInterest`.

A follow overrides `lookAtX/Y/Z` (and in `track` mode, the camera position), so
it also overrides keyframes on those channels. Keyframe `camera.fov` to push in
while following; do not keyframe `camera.pointOfInterest` and expect it to win.

There is deliberately no smoothing or damping. A damped camera depends on the
frames that came before it, and everything else in a scene is a function of its
own timestamp — that property is what makes an export match the preview and a
scrub match a play. To ease a move, keyframe it.

## Lighting

Two lights, both on the scene, both set through `editor_add_scene3d`:

- `ambient` — flat fill every surface receives. The default is 0.6. At 0,
  anything the key light misses goes black, which reads as night or as a hard
  studio look.
- The **key**, a directional light: `lightIntensity`, `lightColor`, and
  `lightX/Y/Z` for the direction it comes from. Off to one side and above
  (`3, 5, 4`) gives a face shape; straight down the camera axis flattens it.

Warm the key and lower the fill for late afternoon
(`lightColor:"#ffd9a0"`, `ambient:0.35`); cool it and raise the fill for
overcast. Both intensities are keyframeable, so a scene can go from day to dusk
across a shot, or a lamp can come up on a character.

## Models

Import a `.glb`, `.gltf` or `.vrm` and pass its `mediaId`. That is preferred
over `modelUrl`: the bytes are saved with the project, so the template still
renders after the URL it came from goes away.

A model that ships with its own animation does not have to be a character:
`op:"list"` reports `rigging.clipNames` for any GLB, and `op:"action"` with
`loop:true` plays one. That covers a windmill, a flapping banner, or waves
authored as bones or morph targets. It does **not** cover animation a game
engine did with a shader — glTF carries node, morph and skin animation only, so
a water asset that relied on a scrolling normal map arrives still, and wants
the texture scroll above instead.

`.vrm` files carry a humanoid rig and mouth shapes — use `kind: "avatar"` for
those and they can lip-sync. A plain GLB usually cannot: `op:"list"` reports
`rigging.lipSync`, and `"none"` means the mesh has no mouth to move, so an
overlay presenter (`editor_add_presenter`) is the right tool instead.

## A worked example: two people talking on a street

```
editor_add_scene3d  width:1 height:1 cameraY:1.6 cameraZ:3.5 lookAtY:1.5
  → sceneId

editor_add_object3d kind:"primitive" primitive:"plane" color:"#555"
  scaleX:20 scaleZ:20 rotationX:-90            # pavement
editor_add_object3d mediaId:<storefront.glb> z:-4 y:0

editor_add_presenter placement:"in-scene" script:<line 1> voiceId:"af_heart"
  → HOST
editor_add_presenter placement:"in-scene" script:<line 2> voiceId:"am_michael"
  start:<HOST speechEnd>  → GUEST

editor_add_object3d op:"update" clipId:HOST  x:-0.6 lookAt:GUEST
editor_add_object3d op:"update" clipId:GUEST x:0.6  lookAt:HOST

editor_add_object3d op:"list"    # read boundsMeters, fix any scale
editor_render_preview            # look at it before going further
```

Keep alternating `editor_add_presenter` with each speaker's `objectClipId` and
the previous `speechEnd` for the rest of the exchange.

Both characters get the full duration of the exchange; their lines go on as
speech turns, not as clip boundaries.

## A worked example: an animated set

Same shape, with an environment that moves. The two characters happen to be
animals rather than people; nothing about the calls changes, because what makes
a character is a rig and mouth shapes, not what it looks like.

```
editor_add_scene3d width:1 height:1 cameraY:1.1 cameraZ:3 lookAtY:0.9 → sceneId

editor_add_object3d mediaId:<woodland.glb>                → SET
editor_render_preview                                     # let it load
editor_add_object3d op:"list"                             # nodes: [Pond, Oak_01, ...]

  # the pond, pulled out of the set and given a current
editor_add_object3d mediaId:<woodland.glb> node:"Pond"
  textureMediaId:<water.jpg> textureRepeat:8 scrollX:0.04 scrollY:0.02
  roughness:0.1 metalness:0.5                             → POND

editor_add_presenter placement:"in-scene" script:<line 1> voiceId:"af_heart"
  avatarCustomGlbUrl:<fox.vrm>                            → FOX
editor_add_presenter placement:"in-scene" script:<line 2> voiceId:"am_michael"
  start:<FOX speechEnd> avatarCustomGlbUrl:<owl.vrm>      → OWL

editor_add_object3d op:"update" clipId:FOX x:-0.5 lookAt:OWL
editor_add_object3d op:"update" clipId:OWL x:0.5  lookAt:FOX
editor_add_object3d op:"action" clipId:FOX action:"wave" start:0.4 duration:1.2
```

The pond keeps flowing for the whole shot with nothing further asked of it: the
scroll is a function of time, not a thing that has to be started.

## Checking your work

`editor_state` lists scene and object clips under their tracks and warns about
objects whose `sceneId` points at nothing — those render as if they were never
added, with no other sign on the timeline. Render a frame with
`editor_render_preview` before saving: 3D is the one thing where a wrong number
is invisible in the timeline and obvious in the picture.
