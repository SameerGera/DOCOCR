"""FastAPI application entrypoint for the Handwritten Prescription Scanner backend."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import get_allowed_origins
from app.database import init_db
from app.routers import patients, prescriptions, settings
from app.services.llm_router import LLMProviderError
from app.services.preprocessor import ImageValidationError


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    await init_db()
    yield


app = FastAPI(
    title="Handwritten Medical Prescription Scanner & Digitizer API",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=get_allowed_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Preprocess-Ms", "X-LLM-Ms", "X-Read-Mode", "X-Repair-Retried"],
)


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
async def health_check() -> dict[str, str]:
    return {"status": "ok"}


app.include_router(settings.router)
app.include_router(prescriptions.router)
app.include_router(patients.router)
