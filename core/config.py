"""全局配置：默认从项目根目录 .env 加载，容器可指定独立的配置文件。"""
from __future__ import annotations

import os
import subprocess
import sys
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = Path(os.getenv("WORKBENCH_ENV_FILE") or ROOT / ".env")


def _load_settings():
    for name, value in dotenv_values(ENV_FILE).items():
        if value is not None and not name.endswith("API_KEY"):
            os.environ.setdefault(name, value)


_load_settings()

# 密钥仅属于发起请求的浏览器。旧版 .env 中的 Key 不作为默认值。
PLATFORM_GATE = os.getenv("WORKBENCH_PLATFORM_GATE", "0") == "1"
TRIPO_MOCK = os.getenv("TRIPO_MOCK", "0").strip() == "1"
TRIPO_REGIONS = {"cn": "https://openapi.tripo3d.com/v3", "intl": "https://openapi.tripo3d.ai/v3"}
TRIPO_CHAT_MODEL = os.getenv("TRIPO_CHAT_MODEL", "").strip() or "gpt-6-astra"
TRIPO_PROXY = os.getenv("TRIPO_PROXY", "").strip()


@dataclass(frozen=True)
class TripoSession:
    region: str = "cn"
    key: str = field(default="", repr=False)
    workspace: str = ""

    @property
    def base_url(self) -> str:
        return TRIPO_REGIONS[self.region]

    def redact(self, text: str) -> str:
        return text.replace(self.key, "[redacted]") if self.key else text


_session = ContextVar("tripo_session", default=TripoSession())


def tripo_session() -> TripoSession:
    return _session.get()


@contextmanager
def use_tripo(session: TripoSession):
    token = _session.set(session)
    try:
        yield
    finally:
        _session.reset(token)


# 工作台森林边框背景：可在 .env 指向本地 PNG/JPG/WebP 文件。
FOREST_BACKGROUND_PATH: str = os.getenv("FOREST_BACKGROUND_PATH", "").strip()

JOBS_DIR: Path = Path(os.getenv("JOBS_DIR", "").strip() or ROOT / "jobs")

BLENDER_PATH: str = os.getenv("BLENDER_PATH", "").strip()

POLL_INITIAL_S: float = float(os.getenv("POLL_INITIAL_S", "2"))
POLL_MAX_S: float = float(os.getenv("POLL_MAX_S", "8"))
POLL_TIMEOUT_S: float = float(os.getenv("POLL_TIMEOUT_S", "1800"))


def resolve_proxy() -> str | None:
    """解析 Tripo 请求应使用的代理，优先级：

    1. TRIPO_PROXY（.env 显式配置）；
    2. HTTP_PROXY/HTTPS_PROXY 环境变量——httpx trust_env 自身会读，这里返回 None；
    3. 操作系统的系统代理（Clash 等代理软件的「系统代理」开关）；
    4. 都没有则直连。
    """
    if TRIPO_PROXY:
        return TRIPO_PROXY
    if os.getenv("HTTPS_PROXY") or os.getenv("HTTP_PROXY"):
        return None
    return system_proxy()


def system_proxy() -> str | None:
    """读操作系统的系统代理设置；未开启或平台不支持返回 None。

    避免浏览器能连（走系统代理）而本后端直连超时的不一致。
    """
    if os.name == "nt":
        return _windows_proxy()
    if sys.platform == "darwin":
        return _macos_proxy()
    return None


def _macos_proxy() -> str | None:
    """读 macOS 网络设置里的 HTTP(S) 代理。"""
    try:
        out = subprocess.run(
            ["scutil", "--proxy"], capture_output=True, text=True, timeout=5
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    # 输出为每行一个 "键 : 值"，如 HTTPSEnable : 1 / HTTPSProxy : 127.0.0.1
    fields = {
        k.strip(): v.strip()
        for k, _, v in (line.partition(":") for line in out.splitlines())
        if k.strip() and v.strip()
    }
    for scheme in ("HTTPS", "HTTP"):
        if fields.get(f"{scheme}Enable") != "1":
            continue
        host, port = fields.get(f"{scheme}Proxy"), fields.get(f"{scheme}Port")
        if host and port:
            return f"http://{host}:{port}"
    return None


def _windows_proxy() -> str | None:
    """读 Windows 注册表 WinINET 系统代理。"""
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ) as key:
            if winreg.QueryValueEx(key, "ProxyEnable")[0] != 1:
                return None
            server = str(winreg.QueryValueEx(key, "ProxyServer")[0]).strip()
    except OSError:
        return None
    if not server:
        return None
    # 形式可能是 "host:port" 或 "http=host:port;https=host:port;..."
    if "=" in server:
        entries = dict(p.split("=", 1) for p in server.split(";") if "=" in p)
        server = entries.get("https") or entries.get("http") or ""
    return f"http://{server}" if server else None
