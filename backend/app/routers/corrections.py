"""Per-user hybrid OCR spelling correction memory endpoints."""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from app.database import (
    clear_ocr_corrections,
    delete_ocr_correction,
    list_ocr_corrections,
    upsert_ocr_corrections,
)
from app.deps import get_current_user
from app.schemas import (
    LearnCorrectionsRequest,
    LearnCorrectionsResponse,
    OcrCorrectionRecord,
    UserPublic,
)
from app.services.prompts import sanitize_spelling_memory_text

router = APIRouter(prefix="/api/v1/corrections", tags=["corrections"])


def _to_record(row: dict) -> OcrCorrectionRecord:
    return OcrCorrectionRecord(
        id=row["id"],
        field_type=row["field_type"],
        wrong_text=row["wrong_text"],
        corrected_text=row["corrected_text"],
        times_seen=row["times_seen"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


@router.get("", response_model=list[OcrCorrectionRecord])
async def list_corrections_endpoint(
    q: Optional[str] = Query(default=None),
    current_user: UserPublic = Depends(get_current_user),
) -> list[OcrCorrectionRecord]:
    """List learned spelling corrections belonging strictly to the current user."""
    rows = await list_ocr_corrections(current_user.id, limit=200)
    needle = (q or "").strip().lower()
    if needle:
        rows = [
            r
            for r in rows
            if needle in r["wrong_text"].lower() or needle in r["corrected_text"].lower()
        ]
    return [_to_record(row) for row in rows]


@router.post("/learn", response_model=LearnCorrectionsResponse)
async def learn_corrections_endpoint(
    payload: LearnCorrectionsRequest,
    current_user: UserPublic = Depends(get_current_user),
) -> LearnCorrectionsResponse:
    """Learn or reinforce one or more spelling corrections for the current user."""
    valid_items: list[dict[str, str]] = []
    for item in payload.corrections:
        wrong = sanitize_spelling_memory_text(item.wrong_text)
        corrected = sanitize_spelling_memory_text(item.corrected_text)
        if len(wrong) < 2 or len(corrected) < 2:
            continue
        if wrong.upper() == "[ILLEGIBLE]" or corrected.upper() == "[ILLEGIBLE]":
            continue
        if wrong.lower() == corrected.lower():
            continue
        valid_items.append(
            {
                "field_type": item.field_type,
                "wrong_text": wrong,
                "corrected_text": corrected,
            }
        )

    if not valid_items:
        return LearnCorrectionsResponse(learned_count=0, corrections=[])

    saved_rows = await upsert_ocr_corrections(current_user.id, valid_items)
    records = [_to_record(row) for row in saved_rows]
    return LearnCorrectionsResponse(learned_count=len(records), corrections=records)


@router.delete("/{correction_id}")
async def delete_correction_endpoint(
    correction_id: int,
    current_user: UserPublic = Depends(get_current_user),
) -> dict[str, object]:
    """Delete a single learned OCR correction owned by the current user."""
    deleted = await delete_ocr_correction(current_user.id, correction_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Correction not found")
    return {"deleted": True, "id": correction_id}


@router.delete("")
async def clear_corrections_endpoint(
    current_user: UserPublic = Depends(get_current_user),
) -> dict[str, int]:
    """Clear all learned OCR corrections belonging to the current user."""
    cleared = await clear_ocr_corrections(current_user.id)
    return {"cleared": cleared}
