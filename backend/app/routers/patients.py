"""Phone-number-first patient history grouping, search, and lookup endpoints."""

from __future__ import annotations

import re
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from app.database import list_all_prescription_records
from app.deps import get_current_user
from app.schemas import PatientHistoryGroup, PatientVisitsResponse, PrescriptionRecord, UserPublic
from app.utils_phone import UNNAMED_PATIENT_KEY, build_patient_key, normalize_phone

router = APIRouter(prefix="/api/v1/patients", tags=["patients"])

UNNAMED_PATIENT_DISPLAY = "Unnamed Patient"
MAX_MED_PREVIEW = 6
_NON_DIGITS_RE = re.compile(r"\D+")


def normalize_patient_key(name: Optional[str]) -> str:
    """Backwards-compatible helper normalizing a name key."""
    return build_patient_key(None, name)


def _display_patient_name(name: Optional[str], phone: Optional[str]) -> str:
    if name:
        collapsed = " ".join(name.strip().split())
        if collapsed:
            return collapsed
    if phone:
        return phone
    return UNNAMED_PATIENT_DISPLAY


def _parse_visit_date(raw_date: Optional[str]) -> Optional[date]:
    if not raw_date:
        return None
    cleaned = raw_date.strip()
    if not cleaned:
        return None
    try:
        return date.fromisoformat(cleaned[:10])
    except ValueError:
        return None


def _date_fallback(record: PrescriptionRecord) -> Optional[str]:
    if record.patient.date and record.patient.date.strip():
        return record.patient.date.strip()
    if record.updated_at and len(record.updated_at) >= 10:
        return record.updated_at[:10]
    return None


def _group_phone(visits: list[PrescriptionRecord]) -> Optional[str]:
    for visit in visits:
        norm = normalize_phone(visit.patient.phone)
        if norm:
            return norm
    return None


def _phone_match_rank(q_digits: str, phone: Optional[str], visits: list[PrescriptionRecord]) -> int:
    """Return 0 for exact normalized phone match, 1 for prefix/substring match, 2 otherwise."""
    if len(q_digits) < 3:
        return 2
    norm_q = normalize_phone(q_digits) or q_digits
    candidates: list[str] = []
    if phone:
        candidates.append(phone)
    for visit in visits:
        vp = normalize_phone(visit.patient.phone)
        if vp:
            candidates.append(vp)
        elif visit.patient.phone:
            raw_d = _NON_DIGITS_RE.sub("", visit.patient.phone)
            if raw_d:
                candidates.append(raw_d)

    for cand in candidates:
        if cand == norm_q or cand == q_digits:
            return 0
    for cand in candidates:
        if norm_q in cand or q_digits in cand:
            return 1
    return 2


def _matches_text_query(needle: str, patient_name: str, visits: list[PrescriptionRecord]) -> bool:
    if needle in patient_name.lower():
        return True
    for visit in visits:
        if needle in (visit.patient.name or "").lower():
            return True
        if needle in (visit.clinical.diagnosis or "").lower():
            return True
        if needle in (visit.clinical.vitals_and_complaints or "").lower():
            return True
        for med in visit.medications:
            if needle in (med.name or "").lower():
                return True
            if needle in (med.generic_composition or "").lower():
                return True
    return False


def _build_medications_preview(visits: list[PrescriptionRecord]) -> list[str]:
    seen: set[str] = set()
    preview: list[str] = []
    for visit in visits:
        for med in visit.medications:
            name = (med.name or "").strip()
            if not name:
                continue
            key = name.lower()
            if key in seen:
                continue
            seen.add(key)
            preview.append(name)
            if len(preview) >= MAX_MED_PREVIEW:
                return preview
    return preview


def _visit_sort_key(record: PrescriptionRecord) -> tuple[int, date, str, int]:
    parsed = _parse_visit_date(record.patient.date)
    if parsed is not None:
        return (1, parsed, record.updated_at, record.id)
    return (0, date.min, record.updated_at, record.id)


@router.get("", response_model=list[PatientHistoryGroup])
async def list_patients_endpoint(
    q: Optional[str] = Query(default=None),
    current_user: UserPublic = Depends(get_current_user),
) -> list[PatientHistoryGroup]:
    """Return saved prescriptions grouped phone-first for the current user."""
    records = await list_all_prescription_records(current_user.id)
    grouped: dict[str, list[PrescriptionRecord]] = {}
    for record in records:
        key = build_patient_key(record.patient.phone, record.patient.name)
        grouped.setdefault(key, []).append(record)

    q_raw = (q or "").strip()
    q_lower = q_raw.lower()
    q_digits = _NON_DIGITS_RE.sub("", q_raw)

    ranked_groups: list[tuple[int, PatientHistoryGroup]] = []
    for patient_key, visits in grouped.items():
        latest = visits[0]
        phone = _group_phone(visits)
        display_name = (
            UNNAMED_PATIENT_DISPLAY
            if patient_key == UNNAMED_PATIENT_KEY
            else _display_patient_name(latest.patient.name, phone)
        )

        phone_rank = _phone_match_rank(q_digits, phone, visits)
        if q_raw:
            matched_phone = phone_rank < 2
            matched_text = _matches_text_query(q_lower, display_name, visits)
            if not matched_phone and not matched_text:
                continue

        grp = PatientHistoryGroup(
            patient_key=patient_key,
            phone=phone,
            patient_name=display_name,
            age_sex=latest.patient.age_sex,
            visit_count=len(visits),
            last_visit_date=_date_fallback(latest),
            latest_diagnosis=latest.clinical.diagnosis,
            latest_updated_at=latest.updated_at,
            medications_preview=_build_medications_preview(visits),
        )
        ranked_groups.append((phone_rank, grp))

    if len(q_digits) >= 3:
        ranked_groups.sort(key=lambda pair: (pair[0], -_iso_sort_int(pair[1].latest_updated_at)))
        # Keep deterministic updated_at DESC inside each rank bucket:
        ranked_groups.sort(key=lambda pair: pair[1].latest_updated_at, reverse=True)
        ranked_groups.sort(key=lambda pair: pair[0])
    else:
        ranked_groups.sort(key=lambda pair: pair[1].latest_updated_at, reverse=True)

    return [grp for _, grp in ranked_groups]


def _iso_sort_int(_ts: str) -> int:
    return 0


def _resolve_requested_key(patient_key: Optional[str], phone: Optional[str]) -> str:
    if phone and phone.strip():
        resolved = build_patient_key(phone, None)
        if resolved == UNNAMED_PATIENT_KEY:
            raise HTTPException(
                status_code=404,
                detail="No saved prescriptions found for this phone number",
            )
        return resolved

    cleaned = (patient_key or "").strip()
    if not cleaned:
        raise HTTPException(
            status_code=400,
            detail="Provide patient_key or phone query parameter",
        )
    if cleaned == UNNAMED_PATIENT_KEY:
        return UNNAMED_PATIENT_KEY
    if cleaned.startswith("phone:"):
        return build_patient_key(cleaned[len("phone:") :], None)
    if cleaned.startswith("name:"):
        return build_patient_key(None, cleaned[len("name:") :])
    # Backwards compatibility for legacy unprefixed name keys
    return build_patient_key(None, cleaned)


@router.get("/visits", response_model=PatientVisitsResponse)
async def get_patient_visits_endpoint(
    patient_key: Optional[str] = Query(default=None),
    phone: Optional[str] = Query(default=None),
    current_user: UserPublic = Depends(get_current_user),
) -> PatientVisitsResponse:
    """Return all full prescription records for a patient_key or phone owned by the current user."""
    target_key = _resolve_requested_key(patient_key, phone)
    records = await list_all_prescription_records(current_user.id)
    matches = [
        r for r in records if build_patient_key(r.patient.phone, r.patient.name) == target_key
    ]
    if not matches:
        raise HTTPException(
            status_code=404,
            detail="No saved prescriptions found for this patient",
        )

    matches.sort(key=_visit_sort_key, reverse=True)
    latest_by_updated = max(matches, key=lambda r: (r.updated_at, r.id))
    group_phone = _group_phone(matches)
    display_name = (
        UNNAMED_PATIENT_DISPLAY
        if target_key == UNNAMED_PATIENT_KEY
        else _display_patient_name(latest_by_updated.patient.name, group_phone)
    )
    return PatientVisitsResponse(
        patient_key=target_key,
        phone=group_phone,
        patient_name=display_name,
        age_sex=latest_by_updated.patient.age_sex,
        visit_count=len(matches),
        visits=matches,
    )
