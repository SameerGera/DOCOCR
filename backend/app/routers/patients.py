"""Patient-grouped past prescription history endpoints (zero schema migration)."""

from __future__ import annotations

from datetime import date
from typing import Optional

from fastapi import APIRouter, HTTPException, Query

from app.database import list_all_prescription_records
from app.schemas import PatientHistoryGroup, PatientVisitsResponse, PrescriptionRecord

router = APIRouter(prefix="/api/v1/patients", tags=["patients"])

UNNAMED_PATIENT_KEY = "__unnamed__"
UNNAMED_PATIENT_DISPLAY = "Unnamed Patient"
MAX_MED_PREVIEW = 6


def normalize_patient_key(name: Optional[str]) -> str:
    """Collapse whitespace and lowercase a patient name, falling back to __unnamed__."""
    if not name:
        return UNNAMED_PATIENT_KEY
    collapsed = " ".join(name.strip().split()).lower()
    return collapsed or UNNAMED_PATIENT_KEY


def _display_patient_name(name: Optional[str]) -> str:
    if not name:
        return UNNAMED_PATIENT_DISPLAY
    collapsed = " ".join(name.strip().split())
    return collapsed or UNNAMED_PATIENT_DISPLAY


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


def _matches_query(needle: str, patient_name: str, visits: list[PrescriptionRecord]) -> bool:
    if needle in patient_name.lower():
        return True
    for visit in visits:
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
) -> list[PatientHistoryGroup]:
    """Return saved prescriptions grouped by normalized patient name."""
    records = await list_all_prescription_records()
    grouped: dict[str, list[PrescriptionRecord]] = {}
    for record in records:
        key = normalize_patient_key(record.patient.name)
        grouped.setdefault(key, []).append(record)

    needle = (q or "").strip().lower()
    groups: list[PatientHistoryGroup] = []
    for patient_key, visits in grouped.items():
        latest = visits[0]
        display_name = (
            UNNAMED_PATIENT_DISPLAY
            if patient_key == UNNAMED_PATIENT_KEY
            else _display_patient_name(latest.patient.name)
        )
        if needle and not _matches_query(needle, display_name, visits):
            continue

        groups.append(
            PatientHistoryGroup(
                patient_key=patient_key,
                patient_name=display_name,
                age_sex=latest.patient.age_sex,
                visit_count=len(visits),
                last_visit_date=_date_fallback(latest),
                latest_diagnosis=latest.clinical.diagnosis,
                latest_updated_at=latest.updated_at,
                medications_preview=_build_medications_preview(visits),
            )
        )

    groups.sort(key=lambda grp: grp.latest_updated_at, reverse=True)
    return groups


@router.get("/visits", response_model=PatientVisitsResponse)
async def get_patient_visits_endpoint(
    patient_key: str = Query(..., min_length=1),
) -> PatientVisitsResponse:
    """Return all full prescription records for a normalized patient key, newest first."""
    target_key = normalize_patient_key(patient_key) if patient_key != UNNAMED_PATIENT_KEY else UNNAMED_PATIENT_KEY
    records = await list_all_prescription_records()
    matches = [r for r in records if normalize_patient_key(r.patient.name) == target_key]
    if not matches:
        raise HTTPException(
            status_code=404,
            detail="No saved prescriptions found for this patient",
        )

    matches.sort(key=_visit_sort_key, reverse=True)
    latest_by_updated = max(matches, key=lambda r: (r.updated_at, r.id))
    display_name = (
        UNNAMED_PATIENT_DISPLAY
        if target_key == UNNAMED_PATIENT_KEY
        else _display_patient_name(latest_by_updated.patient.name)
    )
    return PatientVisitsResponse(
        patient_key=target_key,
        patient_name=display_name,
        age_sex=latest_by_updated.patient.age_sex,
        visit_count=len(matches),
        visits=matches,
    )
