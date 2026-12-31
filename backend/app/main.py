"""FastAPI application entrypoint with fail-closed production gate, security headers, and rate limits."""

from __future__ import annotations

import ipaddress
import logging
import math
import os
import sys
import time
from collections import defaultdict, deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Optional

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import (
    HardRequirementError,
    get_allowed_origins,
    get_fernet_source,
    get_missing_hard_requirements,
    get_registration_code,
    is_strict_prod,
    is_turso_enabled,
    is_vercel,
)
from app.database import check_db_health, consume_auth_rate_limit, init_db
from app.deps import AuthRequiredError
from app.routers import auth, corrections, patients, prescriptions, settings
from app.schemas import HealthResponse
from app.services.llm_router import LLMProviderError
from app.services.preprocessor import ImageValidationError

app_logger = logging.getLogger("app")
app_logger.setLevel(logging.INFO)
if not app_logger.handlers:
    _stdout_handler = logging.StreamHandler(sys.stdout)
    _stdout_handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    )
    app_logger.addHandler(_stdout_handler)
app_logger.propagate = False

logger = logging.getLogger(__name__)

_TIME_CACHE_TTL_SECONDS = 900.0
_google_time_cache: Optional[tuple[int, float]] = None


def reset_time_cache() -> None:
    """Clear the cached Google HTTP Date offset (used by unit tests)."""
    global _google_time_cache
    _google_time_cache = None


_RATE_LIMIT_RULES: dict[str, tuple[int, float]] = {
    "/api/v1/prescriptions/extract": (45, 60.0),
    "/api/v1/auth/login": (10, 60.0),
    "/api/v1/auth/register": (5, 60.0),
}
_AUTH_RATE_LIMIT_PATHS = frozenset({"/api/v1/auth/login", "/api/v1/auth/register"})
_rate_buckets: dict[tuple[str, str], deque[float]] = defaultdict(deque)


def reset_rate_limiter() -> None:
    """Clear in-memory rate-limit counters (used by unit tests)."""
    _rate_buckets.clear()


def _parse_ip(raw: str) -> Optional[str]:
    candidate = (raw or "").strip()
    if not candidate:
        return None
    if candidate.startswith("[") and "]" in candidate:
        candidate = candidate[1 : candidate.index("]")]
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return None


def _is_non_public_ip(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return True
    return bool(
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


def _client_ip(request: Request) -> str:
    vercel_forwarded = request.headers.get("x-vercel-forwarded-for", "").strip()
    if vercel_forwarded:
        parsed = _parse_ip(vercel_forwarded.split(",")[0].strip())
        if parsed:
            return parsed

    real_ip = _parse_ip(request.headers.get("x-real-ip", ""))
    if real_ip:
        return real_ip

    forwarded = request.headers.get("x-forwarded-for", "").strip()
    if forwarded:
        hops = [_parse_ip(part) for part in forwarded.split(",")]
        valid_hops = [hop for hop in hops if hop]
        for hop in reversed(valid_hops):
            if not _is_non_public_ip(hop):
                return hop
        if valid_hops:
            return valid_hops[-1]

    if request.client and request.client.host:
        return request.client.host
    return "unknown"


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    try:
        missing = get_missing_hard_requirements()
        if missing:
            logger.error("Startup hard requirements unmet: %s", ", ".join(missing))
        else:
            await init_db()
    except Exception as exc:
        logger.error("Startup DB initialization skipped/failed: %s", type(exc).__name__)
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

    # Fail-closed production gate: block all /api/v1/* except health, time, and CORS preflight
    if (
        path.startswith("/api/v1/")
        and method != "OPTIONS"
        and not (method == "GET" and path in ("/api/v1/health", "/api/v1/time"))
    ):
        missing = get_missing_hard_requirements()
        if missing:
            response = JSONResponse(
                status_code=503,
                content={
                    "detail": "Server blocked: required production configuration is missing.",
                    "code": "HARD_REQUIREMENTS_UNMET",
                    "missing_requirements": missing,
                },
            )
            _apply_security_headers(response, path)
            return response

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
        client_ip = _client_ip(request)
        if path in _AUTH_RATE_LIMIT_PATHS:
            allowed, retry_after = await consume_auth_rate_limit(
                f"{path}:{client_ip}",
                max_requests=int(max_requests),
                window_seconds=int(window_seconds),
            )
            if not allowed:
                response = JSONResponse(
                    status_code=429,
                    content={"detail": "Too many requests — please wait a moment."},
                    headers={"Retry-After": str(retry_after)},
                )
                _apply_security_headers(response, path)
                return response
        else:
            now = time.monotonic()
            bucket = _rate_buckets[(path, client_ip)]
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
    expose_headers=[
        "X-Preprocess-Ms",
        "X-LLM-Ms",
        "X-Read-Mode",
        "X-Repair-Retried",
        "X-Corrections-Applied",
        "X-Auto-Fixes-Triggered",
        "X-Request-Id",
        "X-Extract-Trace",
    ],
)


@app.exception_handler(HardRequirementError)
async def hard_requirement_exception_handler(
    request: Request,
    exc: HardRequirementError,
) -> JSONResponse:
    response = JSONResponse(
        status_code=503,
        content={
            "detail": str(exc),
            "code": "HARD_REQUIREMENTS_UNMET",
            "missing_requirements": get_missing_hard_requirements(),
        },
    )
    _apply_security_headers(response, request.url.path)
    return response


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
async def health_check(response: Response):
    missing = get_missing_hard_requirements()
    db_ready = False
    db_error: Optional[str] = None
    if not missing:
        db_ready, db_error = await check_db_health()

    ready = (len(missing) == 0) and db_ready
    if not ready:
        response.status_code = 503

    if is_strict_prod():
        return {"status": "ok" if ready else "error"}

    fernet_source = get_fernet_source()
    env_label = "vercel" if is_vercel() else "local"
    if is_turso_enabled():
        db_mode = "turso"
    else:
        db_mode = "sqlite"

    return HealthResponse(
        status="ok" if ready else "blocked",
        ready=ready,
        environment=env_label,
        db_mode=db_mode,
        db_ready=db_ready,
        db_error=db_error,
        fernet_source=fernet_source,
        auth_mode="accounts",
        registration_code_required=bool(get_registration_code()),
        missing_requirements=missing,
    )


@app.get("/api/v1/time")
async def synced_time_endpoint() -> dict[str, object]:
    """Return Google-synced current UTC time (15-min cache) with local server fallback."""
    global _google_time_cache
    now_mono = time.monotonic()

    if _google_time_cache is not None:
        cached_google_ms, fetched_mono = _google_time_cache
        elapsed_s = now_mono - fetched_mono
        if 0 <= elapsed_s < _TIME_CACHE_TTL_SECONDS:
            current_ms = int(cached_google_ms + elapsed_s * 1000.0)
            utc_iso = datetime.fromtimestamp(current_ms / 1000.0, tz=timezone.utc).isoformat()
            return {"unix_ms": current_ms, "utc_iso": utc_iso, "source": "google"}

    try:
        async with httpx.AsyncClient(timeout=2.5) as client:
            resp = await client.head("https://www.google.com/generate_204")
        date_header = resp.headers.get("date") or resp.headers.get("Date")
        if date_header:
            parsed_dt = parsedate_to_datetime(date_header)
            if parsed_dt.tzinfo is None:
                parsed_dt = parsed_dt.replace(tzinfo=timezone.utc)
            google_ms = int(parsed_dt.astimezone(timezone.utc).timestamp() * 1000.0)
            _google_time_cache = (google_ms, time.monotonic())
            utc_iso = datetime.fromtimestamp(google_ms / 1000.0, tz=timezone.utc).isoformat()
            return {"unix_ms": google_ms, "utc_iso": utc_iso, "source": "google"}
    except Exception:
        pass

    server_ms = int(time.time() * 1000.0)
    utc_iso = datetime.fromtimestamp(server_ms / 1000.0, tz=timezone.utc).isoformat()
    return {"unix_ms": server_ms, "utc_iso": utc_iso, "source": "server"}


app.include_router(auth.router)
app.include_router(corrections.router)
app.include_router(settings.router)
app.include_router(prescriptions.router)
app.include_router(patients.router)
