"""Request-local Tripo credentials for sync routes, async routes and background jobs."""
import re
import threading

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from core import config


# The embedded cutting tool has a fixed import map and an embed-mode initializer.
DOVETAIL_SCRIPTS = "'sha256-dD1yLZuhUO0z3dhyS3OQo4tQMHqZFEBJDtfxFFh12v8=' 'sha256-UIiVg22PC4ABTdJ22WSTrliOLGvfsog+qnGKL+MGxbk='"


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
                    scripts = DOVETAIL_SCRIPTS if scope["path"].startswith("/dovetail/") else ""
                    headers["Content-Security-Policy"] = (
                        f"default-src 'self'; script-src 'self' {scripts}; style-src 'self' 'unsafe-inline'; "
                        "img-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; "
                        "object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'"
                    )
            await send(message)

        session = config.TripoSession()
        headers = Headers(scope=scope)
        if scope["method"] == "POST" and scope["path"].startswith("/api/") and "x-tripo-region" in headers:
            regions = headers.getlist("x-tripo-region")
            auth = headers.getlist("authorization")
            match = re.fullmatch(r"Bearer ([!-~]{1,512})", auth[0], re.I) if len(auth) == 1 else None
            if len(regions) != 1 or regions[0] not in config.TRIPO_REGIONS or not match or "," in match[1]:
                error = JSONResponse({"detail": "请检查 Tripo 站点与密钥格式"}, status_code=400)
                return await error(scope, receive, send_headers)
            session = config.TripoSession(regions[0], match[1])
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
