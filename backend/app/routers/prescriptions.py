"""Prescription extraction and saved history CRUD endpoints."""

from __future__ import annotations

import inspect
import time
from typing import Optional

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, Response, UploadFile

from app.database import (
    create_prescription,
    delete_prescription,
    get_prescription,
    get_provider_setting,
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
from app.security import decrypt_user_key, validate_base_url
from app.services.llm_router import extract_prescription, extract_prescription_with_meta
from app.services.postprocess import apply_ocr_corrections, normalize_extracted_prescription
from app.services.preprocessor import MAX_FILE_BYTES, preprocess_image

router = APIRouter(prefix="/api/v1/prescriptions", tags=["prescriptions"])


@router.post("/extract", response_model=PrescriptionExtractionResponse)
async def extract_prescription_endpoint(
    response: Response,
    file: UploadFile = File(...),
    provider: Optional[str] = Form(default=None),
    model_name: Optional[str] = Form(default=None),
    base_url: Optional[str] = Form(default=None),
    read_mode: str = Form(default="fast"),
    x_llm_api_key: Optional[str] = Header(default=None, alias="X-LLM-API-Key"),
    x_llm_provider: Optional[str] = Header(default=None, alias="X-LLM-Provider"),
    x_llm_model: Optional[str] = Header(default=None, alias="X-LLM-Model"),
    x_llm_base_url: Optional[str] = Header(default=None, alias="X-LLM-Base-Url"),
    current_user: UserPublic = Depends(get_current_user),
) -> PrescriptionExtractionResponse:
    """Preprocess an uploaded prescription image and extract structured JSON via Vision LLM."""
    req_provider = (x_llm_provider or "").strip() or (provider or "").strip() or None
    req_model = (x_llm_model or "").strip() or (model_name or "").strip() or None
    raw_base_url = (x_llm_base_url or "").strip() or (base_url or "").strip() or None
    try:
        req_base_url = validate_base_url(raw_base_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    norm_mode = "deep" if (read_mode or "").strip().lower() == "deep" else "fast"
    max_dim = 2048 if norm_mode == "deep" else 1600

    if x_llm_api_key and x_llm_api_key.strip():
        resolved_provider = req_provider or "gemini"
        resolved_key = x_llm_api_key.strip()
        resolved_model = req_model
        resolved_base_url = req_base_url
    else:
        stored = await get_provider_setting(current_user.id, req_provider)
        if stored is None:
            raise HTTPException(
                status_code=400,
                detail="No API key saved for your account. Paste and save your API key above.",
            )
        resolved_provider = stored["provider"]
        try:
            resolved_key = decrypt_user_key(current_user.id, stored["encrypted_api_key"])
        except InvalidToken as exc:
            raise HTTPException(
                status_code=400,
                detail="Saved API key could not be decrypted — please re-save your API key.",
            ) from exc
        resolved_model = req_model or stored["model_name"]
        resolved_base_url = req_base_url or stored["base_url"]

    t0 = time.perf_counter()
    raw_bytes = await file.read(MAX_FILE_BYTES + 1)
    _processed_bytes, mime_type, image_b64 = preprocess_image(
        raw_bytes,
        file.content_type,
        max_dimension=max_dim,
        read_mode=norm_mode,
    )
    preprocess_ms = (time.perf_counter() - t0) * 1000.0

    corrections = await list_ocr_corrections(current_user.id, limit=100)
    prompt_corrections = corrections[:35]

    t1 = time.perf_counter()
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
        result = await extract_prescription(**call_kwargs)
        repair_retried = False
    else:
        result, repair_retried = await extract_prescription_with_meta(
            image_b64=image_b64,
            mime_type=mime_type,
            provider=resolved_provider,
            api_key=resolved_key,
            model=resolved_model,
            base_url=resolved_base_url,
            read_mode=norm_mode,
            corrections=prompt_corrections,
        )
    llm_ms = (time.perf_counter() - t1) * 1000.0

    # Layer 2: deterministic clinical cleanup + per-user post-OCR auto-fix quirk
    if isinstance(result, dict):
        result = PrescriptionExtractionResponse.model_validate(result)
    result = normalize_extracted_prescription(result)
    result = apply_ocr_corrections(result, corrections)

    response.headers["X-Preprocess-Ms"] = str(round(preprocess_ms))
    response.headers["X-LLM-Ms"] = str(round(llm_ms))
    response.headers["X-Read-Mode"] = norm_mode
    response.headers["X-Repair-Retried"] = "true" if repair_retried else "false"
    response.headers["X-Corrections-Applied"] = str(len(prompt_corrections))
    response.headers["X-Auto-Fixes-Triggered"] = str(len(result.applied_auto_fixes))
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
