"""The desktop app's link for the website: summaries, text, and receiving a reading desk.

``desktop_link`` mounts this at ``/link`` inside ``dd start``. Only the website's
exact origin with this app's private key may call it, and it listens on
localhost only. It never brews, ranks or sends anything on its own.
"""
from __future__ import annotations

import asyncio
import base64
from contextlib import contextmanager
from datetime import datetime
import hmac
import hashlib
import json
from pathlib import PurePosixPath
import shutil
from threading import Event, RLock
from types import SimpleNamespace
from typing import Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field


MAX_BODY = 3 * 1024 * 1024
MAX_STATE = 128 * 1024 * 1024
BACKENDS = Literal["extractive", "api", "anthropic", "claude_cli", "codex_cli"]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Article(Input):
    id: int = Field(gt=0)
    title: str = Field(max_length=2000)
    abstract: str = Field(default="", max_length=4000)
    authors: str = Field(default="", max_length=2000)
    source: str = Field(default="", max_length=500)
    section: str = Field(default="research", max_length=40)
    url: str = Field(default="", max_length=4000)
    published_at: datetime | None = None
    metadata: dict = Field(default_factory=dict)


class Reader(Input):
    bio: str = Field(default="", max_length=1000)
    keywords: list[str] = Field(default_factory=list, max_length=20)


class SummaryInput(Input):
    backend: BACKENDS = "extractive"
    items: list[Article] = Field(max_length=80)
    profile: Reader = Field(default_factory=Reader)
    timeout: float = Field(default=3600, gt=0, le=3600)


class StateInput(Input):
    snapshot: str = Field(max_length=MAX_STATE)


class TextInput(Input):
    backend: BACKENDS
    system: str = Field(max_length=8000)
    user: str = Field(max_length=32000)
    timeout: float = Field(default=90, gt=0, le=120)

@contextmanager
def _provider_lock(lock, should_cancel):
    from dailydigest.summarize import _check_cancel

    while True:
        _check_cancel(should_cancel)
        if lock.acquire(timeout=0.1):
            break
    try:
        _check_cancel(should_cancel)
        yield
    finally:
        lock.release()


async def _run_provider_request(request: Request, operation):
    """Keep ownership until a disconnected browser's provider has cleaned up."""
    stop = Event()

    async def disconnected():
        # These endpoints have already consumed their validated JSON body.
        # Await receive directly: is_disconnected() uses a cancelled scope and
        # can miss disconnects behind middleware's checkpointing receive stream.
        try:
            while True:
                message = await request.receive()
                if message['type'] == 'http.disconnect':
                    return
        finally:
            stop.set()

    work = asyncio.create_task(asyncio.to_thread(operation, stop.is_set))
    monitor = asyncio.create_task(disconnected())
    try:
        await asyncio.wait({work, monitor}, return_when=asyncio.FIRST_COMPLETED)
        # Shield the Future: cancelling to_thread would abandon its live thread.
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        stop.set()
        try:
            await asyncio.shield(work)
        except Exception:
            pass
        raise
    finally:
        stop.set()
        monitor.cancel()
        try:
            await monitor
        except asyncio.CancelledError:
            pass


def validate_snapshot(payload):
    try:
        if len(payload.encode()) > MAX_STATE:
            raise ValueError("Snapshot exceeds the transfer limit")
        snapshot = json.loads(payload)
        if not isinstance(snapshot, dict) or snapshot.get("format") != "dailydigest-browser-v1":
            raise ValueError("Unsupported snapshot format")
        files = snapshot.get("files")
        if not isinstance(files, dict) or len(files) > 10000:
            raise ValueError("Invalid snapshot files")
        paths = set()
        total = 0
        for name, value in files.items():
            path = PurePosixPath(name)
            if (not isinstance(name, str) or "\\" in name or path.is_absolute()
                    or ".." in path.parts or str(path) != name
                    or (name != ".env" and (len(path.parts) < 2 or path.parts[0] != "data"))
                    or path.name == ".compute.lock"):
                raise ValueError("Snapshot path outside private browser state")
            total += len(base64.b64decode(value, validate=True))
            if total > MAX_STATE:
                raise ValueError("Decoded snapshot too large")
            paths.add(path)
        if any(parent in paths for path in paths for parent in path.parents):
            raise ValueError("Snapshot file and directory conflict")
        return snapshot
    except (ValueError, TypeError) as exc:
        raise HTTPException(422, "Invalid browser snapshot") from exc

def create_app(*, token, allowed_origin="https://antimonyleo.github.io", settings=None,
               on_state_upload=None):
    origin = urlsplit(allowed_origin)
    if (origin.scheme not in {"http", "https"} or not origin.hostname or origin.path
            or origin.query or origin.fragment or origin.username or origin.password):
        raise ValueError("Allowed origin must be an exact HTTP(S) origin without a path")
    if not token or len(token) < 32:
        raise ValueError("Link key must contain at least 32 characters")
    if settings is None:
        from dailydigest.config import get_settings

        settings = get_settings()
    lock = RLock()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(CORSMiddleware, allow_origins=[allowed_origin],
                       allow_methods=["GET", "POST", "PUT"],
                       allow_headers=["Content-Type", "X-DailyDigest-Token"],
                       allow_credentials=False, allow_private_network=True)

    @app.middleware("http")
    async def authorized(request: Request, call_next):
        if request.headers.get("origin") != allowed_origin:
            return JSONResponse({"detail": "Origin not allowed"}, status_code=403)
        if request.method != "OPTIONS":
            supplied = request.headers.get("x-dailydigest-token", "")
            if not hmac.compare_digest(supplied.encode(), token.encode()):
                return JSONResponse({"detail": "Invalid link key"}, status_code=401,
                                    headers={"Access-Control-Allow-Origin": allowed_origin,
                                             "Vary": "Origin", "Cache-Control": "no-store"})
            body = bytearray()
            limit = MAX_STATE + 1024 * 1024 if request.url.path.endswith("/state") else MAX_BODY
            async for chunk in request.stream():
                body.extend(chunk)
                if len(body) > limit:
                    return JSONResponse({"detail": "Request too large"}, status_code=413,
                                        headers={"Access-Control-Allow-Origin": allowed_origin,
                                                 "Vary": "Origin", "Cache-Control": "no-store"})
            request._body = bytes(body)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request, error):
        # Validation errors must never echo private profile/state content.
        return JSONResponse({"detail": "Invalid request fields", "errors": [
            {"loc": list(item["loc"]), "type": item["type"]} for item in error.errors()
        ]}, status_code=422)

    def backends():
        available = ["extractive"]
        configured = str(getattr(settings, "llm_backend", "extractive")).lower()
        if configured in {"api", "anthropic"} and getattr(settings, "llm_api_key", ""):
            available.append(configured)
        for name, command in (("claude_cli", "claude"), ("codex_cli", "codex")):
            if shutil.which(command):
                available.append(name)
        return available

    def uses_cli_model(backend):
        # A saved API model or another CLI's model is not a valid override.
        return settings.llm_backend == backend and "llm_model" in settings.model_fields_set

    def for_backend(backend, **updates):
        if backend in {"claude_cli", "codex_cli"} and not uses_cli_model(backend):
            updates["llm_model"] = ""
        return settings.model_copy(update={"llm_backend": backend, **updates})

    def provider_identity(backend):
        identity = {"backend": backend}
        if backend != "extractive":
            identity["model"] = getattr(settings, "llm_model", "")
        if backend in {"claude_cli", "codex_cli"}:
            identity["model_override"] = uses_cli_model(backend)
        if backend in {"api", "anthropic"}:
            base = urlsplit(getattr(settings, "llm_base_url", ""))
            # Credentials never participate: remove URL userinfo, query, and
            # fragment as well as omitting the server's API key entirely.
            identity["base_url"] = (base.scheme.lower() + "://" +
                                    base.netloc.rsplit("@", 1)[-1].lower() + base.path.rstrip("/"))
        return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()

    @app.get("/health")
    def health():
        available = backends()
        return {"ok": True, "capabilities": {"summarize": available, "state": on_state_upload is not None},
                "provider_identities": {backend: provider_identity(backend) for backend in available}}

    @app.post("/summarize")
    async def summarize(payload: SummaryInput, request: Request):
        if payload.backend not in backends():
            raise HTTPException(409, "Summary backend is not configured in the desktop app")
        if len({item.id for item in payload.items}) != len(payload.items):
            raise HTTPException(422, "Selected article IDs must be unique")
        if any(len(keyword) > 160 for keyword in payload.profile.keywords):
            raise HTTPException(422, "Reader keywords exceed the short profile limit")
        from dailydigest import summarize as native
        from dailydigest.brew import BrewCancelled
        from dailydigest.store import ItemRow

        rows = [ItemRow(**item.model_dump(exclude={"metadata"}),
                        metadata_json=json.dumps(item.metadata)) for item in payload.items]
        is_cli = payload.backend in {"claude_cli", "codex_cli"}
        diagnostics = {}

        def generate(should_cancel):
            with _provider_lock(lock, should_cancel):
                native._check_cancel(should_cancel)
                budget = min(native._CLI_TOTAL_BUDGET if is_cli else settings.llm_summary_budget_seconds,
                             payload.timeout)
                configured = for_backend(payload.backend, llm_summary_budget_seconds=budget)
                cli_budget = native._CLI_TOTAL_BUDGET
                try:
                    if is_cli:
                        native._CLI_TOTAL_BUDGET = budget
                    return native.summarize_items_with_provenance(
                        rows, SimpleNamespace(**payload.profile.model_dump()),
                        settings=configured, diagnostics=diagnostics,
                        should_cancel=should_cancel,
                    )
                finally:
                    native._CLI_TOTAL_BUDGET = cli_budget

        try:
            summaries, provenance = await _run_provider_request(request, generate)
        except BrewCancelled as exc:
            raise HTTPException(499, "Summary request stopped") from exc
        except Exception as exc:
            raise HTTPException(502, "Configured summarizer failed") from exc
        return {"summaries": summaries, "provenance": provenance,
                "diagnostics": {"fallback_items": sum(v != payload.backend for v in provenance.values()),
                                "provider_stopped": bool(diagnostics.get("provider_stopped", False))}}

    @app.post("/text")
    async def text(payload: TextInput, request: Request):
        if payload.backend not in backends():
            raise HTTPException(409, "Text backend is not configured in the desktop app")
        from dailydigest import summarize as native
        from dailydigest.brew import BrewCancelled

        configured = for_backend(payload.backend)

        def generate(should_cancel):
            with _provider_lock(lock, should_cancel):
                native._check_cancel(should_cancel)
                if payload.backend in {"claude_cli", "codex_cli"}:
                    return native._cli_text(payload.system, payload.user, payload.backend,
                                            timeout=payload.timeout, settings=configured,
                                            should_cancel=should_cancel)
                return native._llm_text(payload.system, payload.user,
                                        timeout=payload.timeout, settings=configured,
                                        should_cancel=should_cancel)

        try:
            output = await _run_provider_request(request, generate)
        except BrewCancelled as exc:
            raise HTTPException(499, "Text request stopped") from exc
        except Exception as exc:
            raise HTTPException(502, "Configured text generation failed") from exc
        return {"text": output}
    @app.put("/state")
    def write_state(payload: StateInput):
        validate_snapshot(payload.snapshot)
        if on_state_upload is None:
            raise HTTPException(409, "This app does not accept a reading desk")
        try:
            return on_state_upload(payload.snapshot)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    return app
