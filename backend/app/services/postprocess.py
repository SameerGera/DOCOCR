"""Deterministic post-OCR spelling auto-correction (Layer 2) using stdlib difflib."""

from __future__ import annotations

from difflib import SequenceMatcher
from datetime import date
import re
from typing import Any, Optional

from app.schemas import AppliedAutoFix, PrescriptionExtractionResponse

_FUZZY_MIN_LEN = 5
_FUZZY_THRESHOLD = 0.88

_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_DMY_DATE_RE = re.compile(r"^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$")
_STRENGTH_UNIT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(mg|mcg|ml|gm|g|iu|%)\b", re.IGNORECASE)
_CIRCLED_MAP = str.maketrans(
    {
        "①": "1",
        "②": "2",
        "③": "3",
        "④": "4",
        "⑤": "5",
        "½": "1/2",
        "—": "-",
        "–": "-",
    }
)
_PATTERN_FREQ_MAP: dict[str, str] = {
    "1-0-0": "Once daily (Morning)",
    "0-1-0": "Once daily (Afternoon)",
    "0-0-1": "Once daily (Night)",
    "1-0-1": "Twice daily (BD)",
    "1-1-0": "Twice daily (Morning & Afternoon)",
    "0-1-1": "Twice daily (Afternoon & Night)",
    "1-1-1": "Three times daily (TDS)",
    "1-1-1-1": "Four times daily (QID)",
    "1/2-0-1/2": "Half tab twice daily",
    "1/2-0-0": "Half tab once daily (Morning)",
    "0-0-1/2": "Half tab once daily (Night)",
}


def normalize_extracted_date(raw_date: Optional[str]) -> Optional[str]:
    """Normalize Indian DD/MM/YY(YY), DD-MM-YY(YY), DD.MM.YY(YY) dates into YYYY-MM-DD."""
    if raw_date is None:
        return None
    cleaned = str(raw_date).strip()
    if not cleaned:
        return None

    iso_match = _ISO_DATE_RE.match(cleaned)
    if iso_match:
        return cleaned

    dmy_match = _DMY_DATE_RE.match(cleaned)
    if not dmy_match:
        return cleaned

    day = int(dmy_match.group(1))
    month = int(dmy_match.group(2))
    raw_year = dmy_match.group(3)
    if len(raw_year) == 2:
        yy = int(raw_year)
        year = 2000 + yy if yy <= 49 else 1900 + yy
    else:
        year = int(raw_year)

    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return cleaned


def _normalize_dosage_pattern_key(pattern: str) -> str:
    translated = pattern.translate(_CIRCLED_MAP)
    return re.sub(r"\s*-\s*", "-", translated.strip())


def backfill_frequency_from_pattern(pattern: Optional[str]) -> Optional[str]:
    """Return a human-readable frequency label for common dash dosage patterns."""
    if not pattern:
        return None
    key = _normalize_dosage_pattern_key(pattern)
    return _PATTERN_FREQ_MAP.get(key)


def normalize_strength_spacing(strength: Optional[str]) -> Optional[str]:
    """Normalize compact unit spacing such as '2mg' -> '2 mg', '500mg' -> '500 mg'."""
    if strength is None:
        return None
    cleaned = str(strength).strip()
    if not cleaned:
        return None
    return _STRENGTH_UNIT_RE.sub(lambda m: f"{m.group(1)} {m.group(2).lower()}", cleaned)


def normalize_extracted_prescription(
    result: PrescriptionExtractionResponse,
) -> PrescriptionExtractionResponse:
    """Apply deterministic date, dosage->frequency, and strength-unit cleanups."""
    if result.patient.date:
        result.patient.date = normalize_extracted_date(result.patient.date)
    if result.follow_up.follow_up_date:
        result.follow_up.follow_up_date = normalize_extracted_date(
            result.follow_up.follow_up_date
        )

    for med in result.medications:
        if med.strength:
            med.strength = normalize_strength_spacing(med.strength)
        if med.dosage_pattern:
            med.dosage_pattern = _normalize_dosage_pattern_key(med.dosage_pattern)
            if not (med.frequency and med.frequency.strip()):
                inferred = backfill_frequency_from_pattern(med.dosage_pattern)
                if inferred:
                    med.frequency = inferred
    return result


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
