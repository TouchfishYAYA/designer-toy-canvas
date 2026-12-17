"""Request-local Tripo credentials for sync routes, async routes and background jobs."""
import hashlib
import re
import threading

import httpx
from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from core import config


# The embedded cutting tool has a fixed import map and an embed-mode initializer.
DOVETAIL_SCRIPTS = "'sha256-dD1yLZuhUO0z3dhyS3OQo4tQMHqZFEBJDtfxFFh12v8=' 'sha256-UIiVg22PC4ABTdJ22WSTrliOLGvfsog+qnGKL+MGxbk='"


async def platform_workspace(token: str) -> str:
    # Nginx has already checked membership. Resolve the identity independently
    # through the same platform, never from a client-provided id or JWT payload.
    if not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token):
        return ""
    async with httpx.AsyncClient(trust_env=False, timeout=8, follow_redirects=False) as client:
        response = await client.get("https://wxdemo.tripolabs.com/v1/me",
                                    headers={"Authorization": "Bearer " + token})
    if response.status_code in (401, 403):
        return ""
    response.raise_for_status()
    user_id = response.json().get("id")
    if type(user_id) is not int or user_id <= 0:
        return ""
    return hashlib.sha256(f"designer-toy:{user_id}".encode()).hexdigest()[:32]


class TripoSessionMiddleware:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def send_headers(message: Message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Content-Type-Options"] = "nosniff"
                headers["Referrer-Policy"] = "no-referrer"
                if scope["path"].startswith("/api/"):
                    headers["Cache-Control"] = "no-store"
                if headers.get("content-type", "").startswith("text/html"):
                    headers["Cache-Control"] = "no-store"
                    scripts = DOVETAIL_SCRIPTS if scope["path"].startswith("/dovetail/") else ""
                    headers["Content-Security-Policy"] = (
                        f"default-src 'self'; script-src 'self' {scripts}; style-src 'self' 'unsafe-inline'; "
                        "img-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; "
                        "object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'"
                    )
            await send(message)

        headers = Headers(scope=scope)
        workspace = ""
        if config.PLATFORM_GATE and scope["path"].startswith("/api/") and scope["path"] != "/api/health":
            try:
                workspace = await platform_workspace(headers.get("x-toy-session", ""))
            except (httpx.HTTPError, ValueError, AttributeError):
                error = JSONResponse({"detail": "无法验证平台账号，请稍后重试"}, status_code=503)
                return await error(scope, receive, send_headers)
            if not workspace:
                error = JSONResponse({"detail": "请重新登录平台"}, status_code=401)
                return await error(scope, receive, send_headers)
            # Never spend a key left in an old tab after switching platform accounts.
            if "x-tripo-region" in headers and headers.get("x-workbench-scope") != workspace:
                error = JSONResponse({"detail": "登录账号已切换，请刷新工作台"}, status_code=409)
                return await error(scope, receive, send_headers)

        session = config.TripoSession(workspace=workspace)
        if scope["method"] == "POST" and scope["path"].startswith("/api/") and "x-tripo-region" in headers:
            regions = headers.getlist("x-tripo-region")
            auth = headers.getlist("authorization")
            match = re.fullmatch(r"Bearer ([!-~]{1,512})", auth[0], re.I) if len(auth) == 1 else None
            if len(regions) != 1 or regions[0] not in config.TRIPO_REGIONS or not match or "," in match[1]:
                error = JSONResponse({"detail": "请检查 Tripo 站点与密钥格式"}, status_code=400)
                return await error(scope, receive, send_headers)
            session = config.TripoSession(regions[0], match[1], workspace)
        with config.use_tripo(session):
            await self.app(scope, receive, send_headers)


def job_thread(*, target, args=(), kwargs=None):
    # New threads do not reliably inherit ContextVars. Keep only this task's
    # immutable credential, never the request, uploaded files or other contexts.
    session = config.tripo_session()

    def run():
        with config.use_tripo(session):
            target(*args, **(kwargs or {}))

    return threading.Thread(target=run, daemon=True)
