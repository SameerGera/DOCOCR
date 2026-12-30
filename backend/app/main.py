"""FastAPI application entrypoint for the Prescription Scanner & Digitizer backend."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import APP_VERSION, get_cors_origins
from app.database import init_db
from app.routers import prescriptions, settings
from app.schemas import HealthResponse
from app.security import sanitize_error_message


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Initialize SQLite schema on startup."""
    await init_db()
    yield


app = FastAPI(
    title="Handwritten Medical Prescription Scanner & Digitizer API",
    version=APP_VERSION,
    description=(
        "BYOK FastAPI backend that preprocesses prescription scans in RGB color "
        "and digitizes them into Pydantic-validated JSON via Vision LLMs."
    ),
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=get_cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=[
        "Content-Type",
        "Authorization",
        "X-LLM-API-Key",
        "X-LLM-Provider",
        "X-LLM-Model",
    ],
)


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Ensure unhandled exceptions return sanitized JSON without leaking secrets."""
    header_key = request.headers.get("X-LLM-API-Key", "")
    _ = sanitize_error_message(str(exc), secrets=(header_key,))
    return JSONResponse(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        content={"detail": "An unexpected internal server error occurred."},
    )


@app.get("/health", response_model=HealthResponse, tags=["health"])
@app.get("/api/v1/health", response_model=HealthResponse, tags=["health"])
async def health_check() -> HealthResponse:
    """Simple liveness probe."""
    return HealthResponse(status="ok", version=APP_VERSION)


app.include_router(settings.router)
app.include_router(prescriptions.router)
