"""Prescription extraction and saved history CRUD endpoints."""

from __future__ import annotations

import inspect
import logging
import time
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile

from app.config import get_llm_api_key, get_llm_base_url, get_llm_model, get_llm_provider
from app.database import (
    create_prescription,
    delete_prescription,
    get_prescription,
    list_ocr_corrections,
    list_prescriptions,
    update_prescription,
)
from app.deps import get_current_user
from app.schemas import (
    PrescriptionExtractionResponse,
    PrescriptionRecord,
    PrescriptionSummary,
    UserPublic,
)
from app.security import validate_base_url
from app.services.llm_router import (
    LLMProviderError,
    extract_prescription,
    extract_prescription_with_meta,
    extract_with_configured_llm,
)
from app.services.postprocess import apply_ocr_corrections, normalize_extracted_prescription
from app.services.preprocessor import MAX_FILE_BYTES, preprocess_image

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/prescriptions", tags=["prescriptions"])


@router.post("/extract", response_model=PrescriptionExtractionResponse)
async def extract_prescription_endpoint(
    response: Response,
    file: UploadFile = File(...),
    read_mode: str = Form(default="fast"),
    current_user: UserPublic = Depends(get_current_user),
) -> PrescriptionExtractionResponse:
    """Preprocess an uploaded prescription image and extract structured JSON via Vision LLM."""
    req_id = uuid.uuid4().hex[:8]
    t_start = time.monotonic()

    resolved_key = get_llm_api_key()
    if not resolved_key:
        raise HTTPException(status_code=503, detail="AI service not configured on server")

    resolved_provider = get_llm_provider()
    resolved_model = get_llm_model()
    raw_base_url = get_llm_base_url()
    try:
        resolved_base_url = validate_base_url(raw_base_url) or raw_base_url
    except ValueError as exc:
        raise HTTPException(status_code=503, detail="AI service not configured on server") from exc

    norm_mode = "deep" if (read_mode or "").strip().lower() == "deep" else "fast"
    max_dim = 2048 if norm_mode == "deep" else 1280

    raw_bytes = await file.read(MAX_FILE_BYTES + 1)
    logger.info(
        "extract_start req_id=%s mode=%s provider=%s model=%s raw_kb=%.1f",
        req_id,
        norm_mode,
        resolved_provider,
        resolved_model,
        len(raw_bytes) / 1024.0,
    )

    t_db = time.monotonic()
    corrections = await list_ocr_corrections(current_user.id, limit=100)
    db_ms = round((time.monotonic() - t_db) * 1000.0)
    logger.info(
        "extract_db_ready req_id=%s db_ms=%d corrections=%d",
        req_id,
        db_ms,
        len(corrections),
    )

    t_prep = time.monotonic()
    processed_bytes, mime_type, image_b64 = preprocess_image(
        raw_bytes,
        file.content_type,
        max_dimension=max_dim,
        read_mode=norm_mode,
    )
    prep_ms = round((time.monotonic() - t_prep) * 1000.0)
    logger.info(
        "extract_preprocessed req_id=%s prep_ms=%d out_kb=%.1f",
        req_id,
        prep_ms,
        len(processed_bytes) / 1024.0,
    )

    prompt_corrections = corrections[:35]

    t_llm = time.monotonic()
    try:
        # Keep monkeypatching extract_prescription in legacy tests working cleanly.
        if extract_prescription_with_meta.__module__ == "app.services.llm_router" and (
            extract_prescription.__module__ != "app.services.llm_router"
        ):
            sig = inspect.signature(extract_prescription)
            call_kwargs = {
                "image_b64": image_b64,
                "mime_type": mime_type,
                "provider": resolved_provider,
                "api_key": resolved_key,
                "model": resolved_model,
                "base_url": resolved_base_url,
            }
            if "corrections" in sig.parameters:
                call_kwargs["corrections"] = prompt_corrections
            if "req_id" in sig.parameters:
                call_kwargs["req_id"] = req_id
            result = await extract_prescription(**call_kwargs)
            repair_retried = False
        elif extract_with_configured_llm.__module__ != "app.services.llm_router":
            result, repair_retried = await extract_with_configured_llm(
                image_b64=image_b64,
                mime_type=mime_type,
                read_mode=norm_mode,
                corrections=prompt_corrections,
                req_id=req_id,
            )
        elif extract_prescription_with_meta.__module__ != "app.services.llm_router":
            result, repair_retried = await extract_prescription_with_meta(
                image_b64=image_b64,
                mime_type=mime_type,
                provider=resolved_provider,
                api_key=resolved_key,
                model=resolved_model,
                base_url=resolved_base_url,
                read_mode=norm_mode,
                corrections=prompt_corrections,
                req_id=req_id,
            )
        else:
            result, repair_retried = await extract_with_configured_llm(
                image_b64=image_b64,
                mime_type=mime_type,
                read_mode=norm_mode,
                corrections=prompt_corrections,
                req_id=req_id,
            )
    except LLMProviderError as exc:
        total_ms = round((time.monotonic() - t_start) * 1000.0)
        ref_tag = f"[ref:{req_id}]"
        detail = exc.detail if ref_tag in exc.detail else f"{exc.detail} {ref_tag}"
        logger.warning(
            "extract_failed req_id=%s status=%d total_ms=%d detail=%s",
            req_id,
            exc.status_code,
            total_ms,
            detail,
        )
        raise LLMProviderError(exc.status_code, detail) from exc
    except Exception as exc:
        total_ms = round((time.monotonic() - t_start) * 1000.0)
        logger.exception(
            "extract_failed req_id=%s status=500 total_ms=%d detail=%s",
            req_id,
            total_ms,
            type(exc).__name__,
        )
        raise HTTPException(
            status_code=500,
            detail=f"Unexpected error during prescription scan ({type(exc).__name__}). [ref:{req_id}]",
        ) from exc

    llm_ms = round((time.monotonic() - t_llm) * 1000.0)

    # Layer 2: deterministic clinical cleanup + per-user post-OCR auto-fix quirk
    if isinstance(result, dict):
        result = PrescriptionExtractionResponse.model_validate(result)
    result = normalize_extracted_prescription(result)
    result = apply_ocr_corrections(result, corrections)

    total_ms = round((time.monotonic() - t_start) * 1000.0)
    trace = f"db={db_ms}ms;prep={prep_ms}ms;llm={llm_ms}ms;total={total_ms}ms"
    logger.info(
        "extract_done req_id=%s total_ms=%d meds=%d auto_fixes=%d",
        req_id,
        total_ms,
        len(result.medications),
        len(result.applied_auto_fixes),
    )

    response.headers["X-Preprocess-Ms"] = str(prep_ms)
    response.headers["X-LLM-Ms"] = str(llm_ms)
    response.headers["X-Read-Mode"] = norm_mode
    response.headers["X-Repair-Retried"] = "true" if repair_retried else "false"
    response.headers["X-Corrections-Applied"] = str(len(prompt_corrections))
    response.headers["X-Auto-Fixes-Triggered"] = str(len(result.applied_auto_fixes))
    response.headers["X-Request-Id"] = req_id
    response.headers["X-Extract-Trace"] = trace
    return result


@router.post("", response_model=PrescriptionRecord, status_code=201)
async def create_prescription_endpoint(
    payload: PrescriptionExtractionResponse,
    current_user: UserPublic = Depends(get_current_user),
) -> PrescriptionRecord:
    """Save a reviewed prescription record owned by the current user."""
    return await create_prescription(current_user.id, payload)


@router.get("", response_model=list[PrescriptionSummary])
async def list_prescriptions_endpoint(
    current_user: UserPublic = Depends(get_current_user),
) -> list[PrescriptionSummary]:
    """List saved prescription summaries for the current user."""
    return await list_prescriptions(current_user.id)


@router.get("/{prescription_id}", response_model=PrescriptionRecord)
async def get_prescription_endpoint(
    prescription_id: int,
    current_user: UserPublic = Depends(get_current_user),
) -> PrescriptionRecord:
    """Fetch a single saved prescription record owned by the current user."""
    record = await get_prescription(current_user.id, prescription_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Prescription not found")
    return record


@router.put("/{prescription_id}", response_model=PrescriptionRecord)
async def update_prescription_endpoint(
    prescription_id: int,
    payload: PrescriptionExtractionResponse,
    current_user: UserPublic = Depends(get_current_user),
) -> PrescriptionRecord:
    """Update a saved prescription record owned by the current user."""
    updated = await update_prescription(current_user.id, prescription_id, payload)
    if updated is None:
        raise HTTPException(status_code=404, detail="Prescription not found")
    return updated


@router.delete("/{prescription_id}")
async def delete_prescription_endpoint(
    prescription_id: int,
    current_user: UserPublic = Depends(get_current_user),
) -> dict[str, object]:
    """Delete a saved prescription record owned by the current user."""
    deleted = await delete_prescription(current_user.id, prescription_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Prescription not found")
    return {"deleted": True, "id": prescription_id}
