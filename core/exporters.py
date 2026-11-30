"""导出：GLB / OBJ 本地写出，FBX 走 Blender 无头转换（兜底 Tripo convert）。

所有导出均为装配位姿，Three.js 分离偏移不写入文件。
"""
from __future__ import annotations

import glob
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from . import config
from .errors import ExportError
from .mesh_ops import Part, combined_scene, merged_mesh

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"

# ---------------- GLB ----------------


def export_glb_merged(parts: list[Part], dest: Path) -> Path:
    # include_normals：DCC/渲染器无需自行补法线
    merged_mesh(parts).export(dest, include_normals=True)
    return dest


def export_glb_combined(
    parts: list[Part], dest: Path, *, include_normals: bool = True
) -> Path:
    """导出多部件 GLB。

    分割验收预览可传 include_normals=False，避免高模在 95% 后处理阶段逐部件
    重算法线；正式补全与导出仍使用默认 True。
    """
    combined_scene(parts).export(dest, include_normals=include_normals)
    return dest


# ---------------- OBJ（顶点色 MeshLab 扩展）----------------


def export_obj(parts: list[Part], dest: Path, merged: bool = False) -> Path:
    """自写 OBJ：顶点行 `v x y z r g b`（r/g/b 0-1，MeshLab 扩展）。

    merged=True 时不分组；否则每部件一个 `o 部件名` 分组。
    """
    lines = [
        "# exported by segment-explode pipeline",
        "# vertex colors as 'v x y z r g b' (MeshLab extension)",
    ]
    offset = 1
    for part in parts:
        if not merged:
            lines.append(f"o {part.name}")
        colors = part.mesh.visual.vertex_colors  # Nx4 uint8
        for v, c in zip(part.mesh.vertices, colors):
            lines.append(
                f"v {v[0]:.6f} {v[1]:.6f} {v[2]:.6f} "
                f"{c[0] / 255:.4f} {c[1] / 255:.4f} {c[2] / 255:.4f}"
            )
        for f in part.mesh.faces:
            lines.append(f"f {f[0] + offset} {f[1] + offset} {f[2] + offset}")
        offset += len(part.mesh.vertices)
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return dest


# ---------------- FBX ----------------


def _install_globs() -> list[str]:
    """本平台 Blender 的常见安装位置。"""
    if os.name == "nt":
        return [r"C:\Program Files\Blender Foundation\Blender*\blender.exe"]
    if sys.platform == "darwin":
        # 官方 dmg 装到 /Applications；带版本号的并存安装也一并覆盖
        return [
            "/Applications/Blender.app/Contents/MacOS/Blender",
            "/Applications/Blender*/Blender.app/Contents/MacOS/Blender",
            str(Path.home() / "Applications/Blender.app/Contents/MacOS/Blender"),
        ]
    return ["/usr/bin/blender", "/usr/local/bin/blender", "/opt/blender*/blender"]


def find_blender() -> str | None:
    """BLENDER_PATH env > PATH > 本平台默认安装目录（取版本号最大者）。"""
    if config.BLENDER_PATH and Path(config.BLENDER_PATH).exists():
        return config.BLENDER_PATH
    on_path = shutil.which("blender")
    if on_path:
        return on_path
    candidates = sorted(
        (p for pattern in _install_globs() for p in glob.glob(pattern)), reverse=True
    )
    return candidates[0] if candidates else None


def glb_to_fbx_blender(glb: Path, fbx: Path, blender: str) -> None:
    script = SCRIPTS_DIR / "blender_glb_to_fbx.py"
    cmd = [
        blender, "-b", "--factory-startup", "-noaudio",
        "--python", str(script), "--", str(glb), str(fbx),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if proc.returncode != 0 or not fbx.exists():
        raise ExportError(
            f"Blender FBX 转换失败（exit {proc.returncode}）：{proc.stderr[-500:] or proc.stdout[-500:]}"
        )


def export_fbx(parts: list[Part], dest: Path, merged: bool = False, tripo_client=None) -> tuple[Path, str | None]:
    """返回 (文件路径, 警告文本或 None)。

    首选本机 Blender（保留顶点色）；否则 Tripo convert 兜底（顶点色会丢，返回警告）。
    """
    with tempfile.TemporaryDirectory() as tmp:
        glb = Path(tmp) / "export.glb"
        (export_glb_merged if merged else export_glb_combined)(parts, glb)

        blender = find_blender()
        if blender:
            glb_to_fbx_blender(glb, dest, blender)
            return dest, None

        if tripo_client is not None and not config.TRIPO_MOCK:
            token = tripo_client.upload_file(glb)
            task_id = tripo_client.convert(token, "FBX", fbx_preset="blender")
            task = tripo_client.wait(task_id)
            tripo_client.download(task["output"]["model_url"], dest)
            return dest, "FBX 由 Tripo 转换，顶点色已丢失；如需部件配色请同时下载 GLB"

    raise ExportError(
        "FBX 导出不可用：本机未找到 Blender，且无 Tripo 转换通道。"
        "请安装 Blender 或在 .env 配置 BLENDER_PATH，或改用 GLB/OBJ 格式。"
    )


# ---------------- 组合入口 ----------------


def export_parts_zip(parts: list[Part], fmt: str, dest_zip: Path, tripo_client=None) -> tuple[Path, str | None]:
    """每部件一个文件打 zip。返回 (zip 路径, 警告或 None)。"""
    warning = None
    with tempfile.TemporaryDirectory() as tmp:
        files: list[Path] = []
        for part in parts:
            out = Path(tmp) / f"{part.name}.{fmt}"
            if fmt == "glb":
                export_glb_combined([part], out)
            elif fmt == "obj":
                export_obj([part], out)
            elif fmt == "fbx":
                _, warning = export_fbx([part], out, tripo_client=tripo_client)
            else:
                raise ExportError(f"不支持的格式: {fmt}")
            files.append(out)
        with zipfile.ZipFile(dest_zip, "w", zipfile.ZIP_DEFLATED) as zf:
            for f in files:
                zf.write(f, arcname=f.name)
    return dest_zip, warning


def export_model(
    parts: list[Part],
    form: str,
    fmt: str,
    dest: Path,
    part_name: str | None = None,
    tripo_client=None,
) -> tuple[Path, str | None]:
    """统一导出入口。

    form: merged（单个合并模型）| single（单个部件）| combined（多部件组合）| parts（zip 打包）
    fmt:  glb | obj | fbx
    返回 (文件路径, 警告或 None)。
    """
    if fmt not in ("glb", "obj", "fbx"):
        raise ExportError(f"不支持的格式: {fmt}")

    if form == "single":
        if not part_name:
            raise ExportError("导出单个部件需要指定 part_name")
        matched = [p for p in parts if p.name == part_name]
        if not matched:
            raise ExportError(f"找不到部件: {part_name}")
        parts = matched
        form = "combined"

    if form == "parts":
        return export_parts_zip(parts, fmt, dest, tripo_client)
    if form == "merged":
        if fmt == "glb":
            return export_glb_merged(parts, dest), None
        if fmt == "obj":
            return export_obj(parts, dest, merged=True), None
        return export_fbx(parts, dest, merged=True, tripo_client=tripo_client)
    if form == "combined":
        if fmt == "glb":
            return export_glb_combined(parts, dest), None
        if fmt == "obj":
            return export_obj(parts, dest), None
        return export_fbx(parts, dest, tripo_client=tripo_client)
    raise ExportError(f"不支持的形态: {form}")
