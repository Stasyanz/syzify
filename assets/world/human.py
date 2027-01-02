"""The rider's bare body, made by MPFB, the MakeHuman add-on for Blender (#562). Its base mesh, shapes and
rigs are CC0; the add-on itself (GPL) is only a tool here and no part of it is kept. What this writes,
human.glb, is what rider.py dresses and seats on the bike: it is kept in the repository, so building the
rider needs no add-on.

Run, with the add-on installed and enabled for this Blender:
    blender -b --python-exit-code 1 -P assets/world/human.py -- assets/world/human.glb
"""

import sys

import bmesh
import bpy

# Who the rider is, in the add-on's own measures (each 0 to 1): a grown man, lean, with a rider's muscle.
BUILD = {"gender": 1.0, "age": 0.5, "muscle": 0.65, "weight": 0.35}
# The add-on's skeleton for games: few bones, every point of the skin on them.
RIG = "game_engine"
# What the add-on draws besides the body, to fit clothes and find joints by: not part of the skin.
HELPERS = ("HelperGeometry", "JointCubes")
# A hand's digits, and how deep at most a finger's bone lies under the skin of its finger, metres.
FINGERS = ("index", "middle", "ring", "pinky", "thumb")
FINGER_DEEP = 0.025


def build(out: str) -> None:
    bpy.ops.wm.read_homefile(use_empty=True)
    bpy.ops.preferences.addon_enable(module="bl_ext.user_default.mpfb")
    from bl_ext.user_default.mpfb.services.humanservice import HumanService
    from bl_ext.user_default.mpfb.services.targetservice import TargetService

    macro = TargetService.get_default_macro_info_dict()
    macro.update(BUILD)
    # The detailed helpers are the marks of the joints, each named: the skeleton is fitted to this body by
    # them. Without them every bone is put where the add-on's own average human has it, and this body's arms
    # are not there: its finger bones would lie a hand's breadth outside its fingers.
    body = HumanService.create_human(mask_helpers=False, detailed_helpers=True, extra_vertex_groups=True, feet_on_ground=False, scale=0.1, macro_detail_dict=macro)
    rig = HumanService.add_builtin_rig(body, RIG)
    assert rig is not None, f"the add-on has no rig {RIG}"
    bpy.context.view_layer.objects.active = body
    body.select_set(True)
    # The shapes that make this build of the body are made its own.
    if body.data.shape_keys:
        bpy.ops.object.shape_key_remove(all=True, apply_mix=True)
    # The helpers go, and the groups that only named parts of the skin: what is left is the bones' own.
    helper = {body.vertex_groups[name].index for name in HELPERS}
    cut = bmesh.new()
    cut.from_mesh(body.data)
    follows = cut.verts.layers.deform.verify()
    bmesh.ops.delete(cut, geom=[v for v in cut.verts if any(v[follows].get(g, 0) > 0 for g in helper)], context="VERTS")
    cut.to_mesh(body.data)
    cut.free()
    for group in [g for g in body.vertex_groups if g.name not in rig.data.bones]:
        body.vertex_groups.remove(group)
    for polygon in body.data.polygons:
        polygon.use_smooth = True
    # The body is stood on the ground here, with its skeleton: the add-on would stand the skin alone, and the
    # file would have the skin and the bones apart.
    bpy.context.view_layer.update()
    feet = min((body.matrix_world @ v.co).z for v in body.data.vertices)
    rig.location.z -= feet
    for one in (rig, body):
        one.select_set(True)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    bpy.context.view_layer.update()
    feet = min((body.matrix_world @ v.co).z for v in body.data.vertices)
    low = min((rig.matrix_world @ b.tail_local).z for b in rig.data.bones)
    assert abs(feet) < 0.001 and abs(low - feet) < 0.1, f"the skin stands at {feet:.3f} and the bones reach down to {low:.3f}"
    # The skeleton is this body's own: a finger's bone lies inside the finger that follows it.
    for bone in rig.data.bones:
        if bone.name.split("_")[0] in FINGERS and bone.children:
            middle = rig.matrix_world @ ((bone.head_local + bone.children[0].head_local) / 2)
            group = body.vertex_groups[bone.name].index
            own = [body.matrix_world @ v.co for v in body.data.vertices if any(g.group == group and g.weight > 0.5 for g in v.groups)]
            near = min((p - middle).length for p in own)
            assert near < FINGER_DEEP, f"the bone {bone.name} is {near * 1000:.0f} mm from the skin that follows it"
    loose = [v.index for v in body.data.vertices if not v.groups]
    assert not loose, f"{len(loose)} points of the body follow no bone"
    print(f"human: {len(body.data.vertices)} points, {sum(len(p.vertices) - 2 for p in body.data.polygons)} triangles, {len(rig.data.bones)} bones, {body.dimensions.z:.3f} m tall")
    bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_apply=False, export_skins=True, export_yup=True, export_animations=False, export_materials="NONE", export_texcoords=False, export_tangents=False)
    print("human ->", out)


if __name__ == "__main__":
    build(sys.argv[sys.argv.index("--") + 1])
