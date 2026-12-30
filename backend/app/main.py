"""FastAPI application entrypoint with account auth, security headers, and rate limits."""

from __future__ import annotations

import math
import os
import time
from collections import defaultdict, deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import get_allowed_origins, get_registration_code
from app.database import init_db
from app.deps import AuthRequiredError
from app.routers import auth, patients, prescriptions, settings
from app.services.llm_router import LLMProviderError
from app.services.preprocessor import ImageValidationError

_RATE_LIMIT_RULES: dict[str, tuple[int, float]] = {
    "/api/v1/prescriptions/extract": (20, 60.0),
    "/api/v1/settings/test-key": (30, 60.0),
    "/api/v1/settings/models": (30, 60.0),
    "/api/v1/auth/login": (10, 60.0),
    "/api/v1/auth/register": (5, 60.0),
}
_rate_buckets: dict[tuple[str, str], deque[float]] = defaultdict(deque)


def reset_rate_limiter() -> None:
    """Clear in-memory rate-limit counters (used by unit tests)."""
    _rate_buckets.clear()


def _client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "").strip()
    if forwarded:
        first = forwarded.split(",")[0].strip()
        if first:
            return first
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    await init_db()
    yield


app = FastAPI(
    title="Handwritten Medical Prescription Scanner & Digitizer API",
    version="1.0.0",
    lifespan=lifespan,
)


def _apply_security_headers(response, path: str) -> None:
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "camera=(self), microphone=(), geolocation=()"
    if path.startswith("/api/v1/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, private"
        response.headers["Pragma"] = "no-cache"


@app.middleware("http")
async def security_and_rate_limit_middleware(request: Request, call_next):
    path = request.url.path
    method = request.method.upper()

    # Lightweight sliding-window rate limiter on auth and expensive endpoints
    rule = _RATE_LIMIT_RULES.get(path)
    rate_limit_enabled = (
        rule is not None
        and method == "POST"
        and (
            not os.getenv("PYTEST_CURRENT_TEST")
            or os.getenv("ENABLE_RATE_LIMIT_IN_TEST") == "1"
        )
    )
    if rate_limit_enabled and rule is not None:
        max_requests, window_seconds = rule
        now = time.monotonic()
        bucket = _rate_buckets[(path, _client_ip(request))]
        while bucket and now - bucket[0] >= window_seconds:
            bucket.popleft()
        if len(bucket) >= max_requests:
            retry_after = max(1, math.ceil(window_seconds - (now - bucket[0])))
            response = JSONResponse(
                status_code=429,
                content={"detail": "Too many requests — please wait a moment."},
                headers={"Retry-After": str(retry_after)},
            )
            _apply_security_headers(response, path)
            return response
        bucket.append(now)

    response = await call_next(request)
    _apply_security_headers(response, path)
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=get_allowed_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Preprocess-Ms", "X-LLM-Ms", "X-Read-Mode", "X-Repair-Retried"],
)


@app.exception_handler(AuthRequiredError)
async def auth_required_exception_handler(
    request: Request,
    exc: AuthRequiredError,
) -> JSONResponse:
    response = JSONResponse(
        status_code=401,
        content={"detail": exc.detail, "code": "AUTH_REQUIRED"},
    )
    _apply_security_headers(response, request.url.path)
    return response


@app.exception_handler(ImageValidationError)
async def image_validation_exception_handler(
    _request: Request,
    exc: ImageValidationError,
) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})


@app.exception_handler(LLMProviderError)
async def llm_provider_exception_handler(
    _request: Request,
    exc: LLMProviderError,
) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})


@app.get("/api/v1/health")
async def health_check() -> dict[str, object]:
    return {
        "status": "ok",
        "auth_mode": "accounts",
        "registration_code_required": bool(get_registration_code()),
    }


app.include_router(auth.router)
app.include_router(settings.router)
app.include_router(prescriptions.router)
app.include_router(patients.router)
