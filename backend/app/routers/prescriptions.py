"""Prescription scanning and saved history CRUD endpoints."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, File, Form, Header, HTTPException, Query, Response, UploadFile, status

from app.config import SUPPORTED_PROVIDERS, get_default_model, get_max_upload_bytes
from app.database import (
    create_prescription,
    delete_prescription,
    get_default_provider_setting,
    get_prescription,
    get_provider_setting,
    list_prescriptions,
    update_prescription,
)
from app.schemas import (
    ImageMetadata,
    PrescriptionCreate,
    PrescriptionListResponse,
    PrescriptionRecord,
    PrescriptionSummary,
    PrescriptionUpdate,
    ProviderName,
    ScanResponse,
)
from app.security import SecurityConfigError, decrypt_secret, sanitize_error_message
from app.services.llm_router import LLMRouterError, extract_prescription
from app.services.preprocessor import ImageProcessingError, preprocess_prescription_image

router = APIRouter(prefix="/api/v1/prescriptions", tags=["prescriptions"])


def _normalize_provider(raw: str) -> ProviderName:
    normalized = raw.strip().lower()
    if normalized not in SUPPORTED_PROVIDERS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"Unsupported provider '{raw}'. "
                f"Expected one of: {', '.join(SUPPORTED_PROVIDERS)}."
            ),
        )
    return normalized  # type: ignore[return-value]


async def _resolve_provider_auth(
    *,
    header_api_key: str | None,
    header_provider: str | None,
    header_model: str | None,
    form_provider: str | None,
    form_model: str | None,
) -> tuple[ProviderName, str, str, Literal["header", "vault"]]:
    requested_provider = (header_provider or "").strip() or (form_provider or "").strip() or None
    requested_model = (header_model or "").strip() or (form_model or "").strip() or None

    # Stateless override mode: X-LLM-API-Key takes precedence over SQLite vault.
    if header_api_key and header_api_key.strip():
        if not requested_provider:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="X-LLM-Provider header (or provider form field) is required when using X-LLM-API-Key.",
            )
        provider = _normalize_provider(requested_provider)
        model = requested_model or get_default_model(provider)
        return provider, header_api_key.strip(), model, "header"

    # Local vault mode: read encrypted key from SQLite.
    if requested_provider:
        provider = _normalize_provider(requested_provider)
        record = await get_provider_setting(provider)
        if record is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail=(
                    f"No API key is saved for provider '{provider}'. "
                    "Save one in Settings or send X-LLM-API-Key."
                ),
            )
    else:
        record = await get_default_provider_setting()
        if record is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail=(
                    "No LLM API key configured. Save a key in Settings or pass "
                    "X-LLM-API-Key and X-LLM-Provider headers."
                ),
            )
        provider = _normalize_provider(record["provider"])

    try:
        api_key = decrypt_secret(record["api_key_encrypted"])
    except SecurityConfigError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        ) from exc

    model = requested_model or record["model"] or get_default_model(provider)
    return provider, api_key, model, "vault"


@router.post("/scan", response_model=ScanResponse)
async def scan_prescription(
    file: UploadFile = File(...),
    provider: str | None = Form(default=None),
    model: str | None = Form(default=None),
    save: bool = Form(default=False),
    x_llm_api_key: str | None = Header(default=None, alias="X-LLM-API-Key"),
    x_llm_provider: str | None = Header(default=None, alias="X-LLM-Provider"),
    x_llm_model: str | None = Header(default=None, alias="X-LLM-Model"),
) -> ScanResponse:
    """Preprocess an uploaded prescription image and extract structured JSON via a Vision LLM."""
    resolved_provider, api_key, resolved_model, auth_source = await _resolve_provider_auth(
        header_api_key=x_llm_api_key,
        header_provider=x_llm_provider,
        header_model=x_llm_model,
        form_provider=provider,
        form_model=model,
    )

    max_bytes = get_max_upload_bytes()
    raw_bytes = await file.read(max_bytes + 1)

    try:
        processed = preprocess_prescription_image(raw_bytes, max_upload_bytes=max_bytes)
    except ImageProcessingError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    try:
        prescription_data, used_model = await extract_prescription(
            provider=resolved_provider,
            api_key=api_key,
            image=processed,
            model=resolved_model,
        )
    except LLMRouterError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=sanitize_error_message(exc.message, secrets=(api_key,)),
        ) from exc

    saved_record: PrescriptionRecord | None = None
    if save:
        saved_dict = await create_prescription(
            data=prescription_data,
            provider=resolved_provider,
            model=used_model,
        )
        saved_record = PrescriptionRecord.model_validate(saved_dict)

    return ScanResponse(
        data=prescription_data,
        provider=resolved_provider,
        model=used_model,
        auth_source=auth_source,
        image_metadata=ImageMetadata(
            original_format=processed.original_format,
            original_width=processed.original_width,
            original_height=processed.original_height,
            processed_width=processed.processed_width,
            processed_height=processed.processed_height,
            mime_type=processed.mime_type,
            processed_bytes=processed.processed_bytes,
        ),
        needs_review_count=prescription_data.count_needs_review(),
        saved_record=saved_record,
    )


@router.post("", response_model=PrescriptionRecord, status_code=status.HTTP_201_CREATED)
async def save_prescription(payload: PrescriptionCreate) -> PrescriptionRecord:
    """Save a reviewed/edited prescription record to SQLite history."""
    record = await create_prescription(
        data=payload.data,
        provider=payload.provider,
        model=payload.model,
        notes=payload.notes,
    )
    return PrescriptionRecord.model_validate(record)


@router.get("", response_model=PrescriptionListResponse)
async def get_prescriptions(
    search: str | None = Query(default=None, max_length=200),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> PrescriptionListResponse:
    """List saved prescriptions with optional text search and pagination."""
    rows, total = await list_prescriptions(search=search, limit=limit, offset=offset)
    items = [PrescriptionSummary.model_validate(row) for row in rows]
    return PrescriptionListResponse(
        items=items,
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/{prescription_id}", response_model=PrescriptionRecord)
async def get_prescription_by_id(prescription_id: str) -> PrescriptionRecord:
    """Retrieve a single saved prescription record by ID."""
    record = await get_prescription(prescription_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Prescription '{prescription_id}' was not found.",
        )
    return PrescriptionRecord.model_validate(record)


@router.put("/{prescription_id}", response_model=PrescriptionRecord)
async def edit_prescription(
    prescription_id: str,
    payload: PrescriptionUpdate,
) -> PrescriptionRecord:
    """Update an existing prescription record after human review or editing."""
    updated = await update_prescription(
        prescription_id,
        data=payload.data,
        notes=payload.notes,
    )
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Prescription '{prescription_id}' was not found.",
        )
    return PrescriptionRecord.model_validate(updated)


@router.delete("/{prescription_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_prescription(prescription_id: str) -> Response:
    """Delete a saved prescription record from history."""
    deleted = await delete_prescription(prescription_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Prescription '{prescription_id}' was not found.",
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
