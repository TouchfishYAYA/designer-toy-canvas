"""Blender 无头脚本：GLB -> FBX，保留顶点色。

用法（由 core/exporters.py 调用）：
  blender -b --factory-startup -noaudio --python scripts/blender_glb_to_fbx.py -- in.glb out.fbx
"""
import sys

import bpy

argv = sys.argv[sys.argv.index("--") + 1 :]
src, dst = argv[0], argv[1]

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)

try:
    # Blender >= 3.4：显式导出 Color Attributes
    bpy.ops.export_scene.fbx(filepath=dst, use_selection=False, colors_type="SRGB")
except TypeError:
    # 老版本没有 colors_type 参数
    bpy.ops.export_scene.fbx(filepath=dst, use_selection=False)
