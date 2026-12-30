"""Deterministic post-OCR spelling auto-correction (Layer 2) using stdlib difflib."""

from __future__ import annotations

from difflib import SequenceMatcher
from typing import Any, Optional

from app.schemas import AppliedAutoFix, PrescriptionExtractionResponse

_FUZZY_MIN_LEN = 5
_FUZZY_THRESHOLD = 0.88


def _norm(text: str) -> str:
    return " ".join((text or "").strip().split()).lower()


def _find_match(
    value: str,
    target_field: str,
    corrections: list[dict[str, Any]],
) -> Optional[tuple[str, str]]:
    """Return (corrected_text, match_kind) for the best exact or strict fuzzy hit."""
    norm_val = _norm(value)
    if not norm_val or norm_val == "[illegible]":
        return None

    # Pass 1: exact normalized match (field-specific first, then general)
    for field_filter in (target_field, "general"):
        for item in corrections:
            if str(item.get("field_type") or "").strip().lower() != field_filter:
                continue
            wrong_norm = str(item.get("wrong_text_norm") or _norm(str(item.get("wrong_text") or "")))
            corrected = str(item.get("corrected_text") or "").strip()
            if not wrong_norm or not corrected:
                continue
            if norm_val == wrong_norm and norm_val != _norm(corrected):
                return (corrected, "exact")

    # Pass 2: strict fuzzy fallback only for len >= 5, matching first letter, ratio >= 0.88
    if len(norm_val) < _FUZZY_MIN_LEN:
        return None

    best_ratio = 0.0
    best_corrected: Optional[str] = None
    for field_filter in (target_field, "general"):
        for item in corrections:
            if str(item.get("field_type") or "").strip().lower() != field_filter:
                continue
            wrong_norm = str(item.get("wrong_text_norm") or _norm(str(item.get("wrong_text") or "")))
            corrected = str(item.get("corrected_text") or "").strip()
            if not wrong_norm or not corrected or len(wrong_norm) < _FUZZY_MIN_LEN:
                continue
            if wrong_norm[0] != norm_val[0]:
                continue
            if norm_val == _norm(corrected):
                continue
            ratio = SequenceMatcher(None, norm_val, wrong_norm).ratio()
            if ratio >= _FUZZY_THRESHOLD and ratio > best_ratio:
                best_ratio = ratio
                best_corrected = corrected

    if best_corrected is not None:
        return (best_corrected, "fuzzy")
    return None


def apply_ocr_corrections(
    result: PrescriptionExtractionResponse,
    corrections: list[dict[str, Any]],
) -> PrescriptionExtractionResponse:
    """Apply exact and strict-fuzzy per-user corrections deterministically."""
    if not corrections:
        return result

    applied: list[AppliedAutoFix] = []

    # 1. Medications
    for idx, med in enumerate(result.medications):
        hit = _find_match(med.name, "medication", corrections)
        if hit is None:
            continue
        corrected_text, match_kind = hit
        applied.append(
            AppliedAutoFix(
                field_type="medication",
                target_index=idx,
                original_text=med.name,
                corrected_text=corrected_text,
                match_kind=match_kind,  # type: ignore[arg-type]
            )
        )
        med.name = corrected_text

    # 2. Diagnosis
    if result.clinical.diagnosis.strip():
        hit = _find_match(result.clinical.diagnosis, "diagnosis", corrections)
        if hit is not None:
            corrected_text, match_kind = hit
            applied.append(
                AppliedAutoFix(
                    field_type="diagnosis",
                    target_index=None,
                    original_text=result.clinical.diagnosis,
                    corrected_text=corrected_text,
                    match_kind=match_kind,  # type: ignore[arg-type]
                )
            )
            result.clinical.diagnosis = corrected_text

    # 3. Investigations
    for idx, inv in enumerate(result.investigations_ordered):
        hit = _find_match(inv, "investigation", corrections)
        if hit is None:
            continue
        corrected_text, match_kind = hit
        applied.append(
            AppliedAutoFix(
                field_type="investigation",
                target_index=idx,
                original_text=inv,
                corrected_text=corrected_text,
                match_kind=match_kind,  # type: ignore[arg-type]
            )
        )
        result.investigations_ordered[idx] = corrected_text

    result.applied_auto_fixes = applied
    return result
