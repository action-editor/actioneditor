#!/usr/bin/env python3
"""Photo-mapped cuboid room for Sets. Run:

  /opt/blender/blender --background --python /app/scripts/set-cuboid.py -- \\
    --spec /tmp/room.json --out /tmp/room.glb

Spec: {name, kind, sizeMeters:{x,y,z}, photos:[{url,face}], storey}
url may be http(s) or a local path the sidecar already downloaded.
No Depth Anything. Missing faces stay a dim solid.
Inward quads in the same y-up frame as lib/sets/cuboid-glb.ts.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request


def _argv_after_sep():
    if "--" in sys.argv:
        return sys.argv[sys.argv.index("--") + 1 :]
    return sys.argv[1:]


def _parse_args(argv):
    spec = None
    out = None
    i = 0
    while i < len(argv):
        if argv[i] == "--spec" and i + 1 < len(argv):
            spec = argv[i + 1]
            i += 2
            continue
        if argv[i] == "--out" and i + 1 < len(argv):
            out = argv[i + 1]
            i += 2
            continue
        i += 1
    if not spec or not out:
        raise SystemExit("usage: set-cuboid.py --spec room.json --out room.glb")
    return spec, out


def _download(url: str, dest: str) -> bool:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "OpenReelSetBake/1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as res, open(dest, "wb") as f:
            f.write(res.read())
        return os.path.isfile(dest) and os.path.getsize(dest) > 32
    except Exception:
        return False


def _as_raster(path: str) -> str | None:
    if not path or not os.path.isfile(path):
        return None
    with open(path, "rb") as f:
        head = f.read(16)
    if head.startswith(b"\xff\xd8") or head.startswith(b"\x89PNG"):
        return path
    jpg = f"{path}.jpg"
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        ran = subprocess.run(
            [ffmpeg, "-y", "-i", path, jpg],
            capture_output=True,
            check=False,
        )
        if ran.returncode == 0 and os.path.isfile(jpg) and os.path.getsize(jpg) > 32:
            return jpg
    try:
        from PIL import Image

        Image.open(path).convert("RGB").save(jpg, "JPEG", quality=90)
        if os.path.isfile(jpg):
            return jpg
    except Exception:
        pass
    return path


def _local_or_download(url: str, dest: str) -> str | None:
    if not url:
        return None
    if not url.startswith("http://") and not url.startswith("https://"):
        return _as_raster(url)
    if _download(url, dest):
        return _as_raster(dest)
    return None


def _add_quad(bpy, name: str, positions: list[float], uvs: list[float], indices: list[int]):
    """Y-up metres (same as encodeCuboidGlb) → Blender Z-up, then glTF Y-up export."""
    verts = []
    for i in range(0, len(positions), 3):
        x, y, z = positions[i], positions[i + 1], positions[i + 2]
        verts.append((x, -z, y))
    faces = [tuple(indices[i : i + 3]) for i in range(0, len(indices), 3)]
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    uv_layer = mesh.uv_layers.new(name="UVMap")
    loop_i = 0
    for poly in mesh.polygons:
        for vi in poly.vertices:
            uv_layer.data[loop_i].uv = (uvs[vi * 2], uvs[vi * 2 + 1])
            loop_i += 1
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    return obj


def _bake(spec_path: str, out_path: str) -> None:
    import bpy

    with open(spec_path, encoding="utf-8") as f:
        spec = json.load(f)
    size = spec.get("sizeMeters") or {}
    sx = float(size.get("x") or 4)
    sy = float(size.get("y") or 2.5)
    sz = float(size.get("z") or 3)
    kind = str(spec.get("kind") or "room")

    bpy.ops.wm.read_factory_settings(use_empty=True)

    photos = spec.get("photos") or []
    tmp = tempfile.mkdtemp(prefix="set-cuboid-")
    face_to_url = {}
    for i, p in enumerate(photos):
        if not isinstance(p, dict) or not p.get("url"):
            continue
        face = p.get("face") or ("PosZ" if i == 0 else None)
        if face:
            face_to_url[str(face)] = str(p["url"])

    # Each surface: corners in metres, then where they lie in its picture (u to the right, v up), so that a picture
    # reads the right way round from inside the room, as in lib/sets/cuboid-glb.ts and the walkthrough
    # (lib/sets/tour-mesh.ts). test/set-cuboid-glb.test.ts checks all three.
    quads = [
        (
            "Floor",
            "floor",
            [0, 0, 0, sx, 0, 0, sx, 0, sz, 0, 0, sz],
            [0, 1, 1, 1, 1, 0, 0, 0],
            [0, 2, 1, 0, 3, 2],
        ),
        (
            "Ceiling",
            "ceiling",
            [0, sy, 0, 0, sy, sz, sx, sy, sz, sx, sy, 0],
            [0, 0, 0, 1, 1, 1, 1, 0],
            [0, 2, 1, 0, 3, 2],
        ),
        (
            "Wall_PosZ",
            "PosZ",
            [0, 0, sz, sx, 0, sz, sx, sy, sz, 0, sy, sz],
            [1, 0, 0, 0, 0, 1, 1, 1],
            [0, 2, 1, 0, 3, 2],
        ),
        (
            "Wall_NegZ",
            "NegZ",
            [sx, 0, 0, 0, 0, 0, 0, sy, 0, sx, sy, 0],
            [1, 0, 0, 0, 0, 1, 1, 1],
            [0, 2, 1, 0, 3, 2],
        ),
        (
            "Wall_PosX",
            "PosX",
            [sx, 0, sz, sx, 0, 0, sx, sy, 0, sx, sy, sz],
            [1, 0, 0, 0, 0, 1, 1, 1],
            [0, 2, 1, 0, 3, 2],
        ),
        (
            "Wall_NegX",
            "NegX",
            [0, 0, 0, 0, 0, sz, 0, sy, sz, 0, sy, 0],
            [1, 0, 0, 0, 0, 1, 1, 1],
            [0, 2, 1, 0, 3, 2],
        ),
    ]

    for name, face, positions, uvs, indices in quads:
        obj = _add_quad(bpy, name, positions, uvs, indices)
        mat = bpy.data.materials.new(name=f"Mat_{name}")
        mat.use_nodes = True
        mat.use_backface_culling = False
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        url = face_to_url.get(face)
        if url and bsdf:
            dest = os.path.join(tmp, f"{name}.img")
            raster = _local_or_download(url, dest)
            if raster:
                img = bpy.data.images.load(raster)
                tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
                tex.image = img
                mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        elif bsdf:
            col = (0.35, 0.32, 0.28, 1) if face == "floor" else (0.22, 0.22, 0.24, 1)
            bsdf.inputs["Base Color"].default_value = col
        obj.data.materials.append(mat)

    if kind == "stairwell":
        empty = bpy.data.objects.new("Stairs", None)
        bpy.context.collection.objects.link(empty)
        empty.location = (sx * 0.25, -0.2, 0.01)
        lo = bpy.data.objects.new("Floor_Lower", None)
        bpy.context.collection.objects.link(lo)
        hi = bpy.data.objects.new("Floor_Upper", None)
        bpy.context.collection.objects.link(hi)
        hi.location = (0, 0, max(0.0, sy - 2.5))
    if kind == "shaft":
        shaft = bpy.data.objects.new("Shaft", None)
        bpy.context.collection.objects.link(shaft)
        cab = bpy.data.objects.new("Cab", None)
        bpy.context.collection.objects.link(cab)
        cab.location = (0.1, -0.1, 0.05)

    bpy.ops.export_scene.gltf(
        filepath=out_path,
        export_format="GLB",
        export_yup=True,
        export_extras=False,
    )


def main() -> None:
    spec, out = _parse_args(_argv_after_sep())
    _bake(spec, out)


if __name__ == "__main__":
    main()
