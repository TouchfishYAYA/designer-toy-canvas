#!/usr/bin/env bash
# 分离模型工作台 —— macOS / Linux 一键启动。
# 首次运行会创建 .venv 并安装依赖；之后每次启动只需几秒。
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8000}"
URL="http://127.0.0.1:${PORT}"

find_python() {
  for candidate in python3.12 python3.11 python3.10 python3; do
    if command -v "$candidate" >/dev/null 2>&1 \
      && "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

if ! PY="$(find_python)"; then
  cat <<'MSG'
未找到 Python 3.10 或更高版本。

安装任选其一，装完重新运行本脚本：
  · 官网安装包（推荐，双击即可）：https://www.python.org/downloads/macos/
  · Homebrew：brew install python@3.12
MSG
  exit 1
fi

VENV_PY=".venv/bin/python"
[ -x "$VENV_PY" ] || "$PY" -m venv .venv

# 用实际 import 判断而非目录是否存在：上次安装中断也能自动补齐
if ! "$VENV_PY" -c 'import fastapi, uvicorn, trimesh, scipy, httpx, dotenv, PIL' 2>/dev/null; then
  echo "首次启动：正在安装依赖，约 1-3 分钟（取决于网速）…"
  "$VENV_PY" -m pip install --quiet --upgrade pip
  "$VENV_PY" -m pip install -r requirements.txt
  echo "依赖安装完成。"
fi

[ -f .env ] || cp .env.example .env

echo ""
echo "工作台地址：${URL}"
echo "关闭本窗口或按 Ctrl+C 即可停止服务。"
echo ""

# 等服务起来再开浏览器，避免打开一个白页
if command -v open >/dev/null 2>&1; then
  ( for _ in $(seq 1 40); do
      if curl -s -o /dev/null "${URL}/api/settings"; then open "${URL}"; exit 0; fi
      sleep 0.5
    done ) &
fi

exec "$VENV_PY" -m uvicorn backend.smart_app.main:app --port "${PORT}"
