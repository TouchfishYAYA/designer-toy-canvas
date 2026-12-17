"""把项目打成可拷到 macOS / Linux 直接运行的 zip。

前端已预先构建为静态文件（frontend/dist），后端会直接伺服它，因此目标机器
只需要 Python 3.10+，不需要 Node.js、不需要编译。

不打进包里：.env（本机密钥）、node_modules、jobs（运行时产物）、__pycache__。
密钥在目标浏览器的「连接设置」中输入。

    python scripts/make_bundle.py            # 产出 build/segmant-<日期>.zip
    python scripts/make_bundle.py -o out.zip
"""
from __future__ import annotations

import argparse
import zipfile
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

TREES = ["backend", "core", "scripts", "frontend", "docs", "tutorial"]
FILES = [
    "requirements.txt",
    "requirements-pose.txt",
    ".env.example",
    "README.md",
    "start.sh",
    "启动工作台.command",
]

# 任一层目录名命中即整棵跳过
SKIP_DIRS = {
    "__pycache__", "node_modules", ".git", ".venv", "venv", "build",
    ".mypy_cache", ".pytest_cache", ".ruff_cache",
}
SKIP_FILES = {".env", ".DS_Store", "Thumbs.db"}

# 换行必须是 LF：CRLF 会让 macOS 报 "bad interpreter: /usr/bin/env bash^M"
SHELL_SUFFIXES = {".sh", ".command"}
# zip 里保留可执行位，解包后才能直接双击 / bash 运行
EXEC_MODE = 0o755 << 16
DATA_MODE = 0o644 << 16


def _wanted(path: Path) -> bool:
    rel = path.relative_to(ROOT)
    if path.name in SKIP_FILES or path.suffix in {".pyc", ".pt"}:
        return False
    return not (SKIP_DIRS & set(rel.parts))


def _collect() -> list[Path]:
    found: list[Path] = []
    for name in FILES:
        path = ROOT / name
        if not path.is_file():
            raise SystemExit(f"缺少文件：{name}")
        found.append(path)
    for tree in TREES:
        root = ROOT / tree
        if not root.is_dir():
            raise SystemExit(f"缺少目录：{tree}")
        found.extend(p for p in sorted(root.rglob("*")) if p.is_file() and _wanted(p))
    return found


def _write(zf: zipfile.ZipFile, path: Path, arcname: str) -> int:
    """写入单个文件，按需转 LF 并设置权限位。返回写入字节数。"""
    data = path.read_bytes()
    if path.suffix in SHELL_SUFFIXES:
        data = data.replace(b"\r\n", b"\n")
    info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = EXEC_MODE if path.suffix in SHELL_SUFFIXES else DATA_MODE
    zf.writestr(info, data)
    return len(data)


def main() -> None:
    parser = argparse.ArgumentParser(description="打包成可拷贝运行的 zip")
    parser.add_argument("-o", "--output", type=Path, help="输出 zip 路径")
    args = parser.parse_args()

    dist = ROOT / "frontend" / "dist" / "index.html"
    if not dist.is_file():
        raise SystemExit("frontend/dist 不存在，请先在 frontend 目录执行 npm run build")

    out = args.output or ROOT / "build" / f"segmant-{date.today():%Y%m%d}.zip"
    out.parent.mkdir(parents=True, exist_ok=True)

    files = _collect()
    top = out.stem
    raw = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in files:
            raw += _write(zf, path, f"{top}/{path.relative_to(ROOT).as_posix()}")

    print(f"已打包 {len(files)} 个文件（原始 {raw / 1e6:.1f} MB）")
    print(f"输出：{out}（{out.stat().st_size / 1e6:.1f} MB）")
    print(f"解包后目录：{top}/，在其中运行 bash start.sh 或双击「启动工作台.command」")


if __name__ == "__main__":
    main()
