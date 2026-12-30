"""Unit tests for patient-grouped past-records endpoints (/api/v1/patients)."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.main import app


def _make_rx(
    *,
    name: str | None,
    age_sex: str | None = "54/M",
    visit_date: str | None = "2026-12-30",
    diagnosis: str = "T2DM",
    vitals: str = "BP 130/80",
    meds: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "raw_transcription": "",
        "overall_confidence": "high",
        "doctor_info": {
            "doctor_name": "Dr. A. Mehta",
            "clinic_name": "City Clinic",
            "registration_no": "DMC-4412",
        },
        "patient": {
            "name": name,
            "age_sex": age_sex,
            "date": visit_date,
        },
        "clinical": {
            "vitals_and_complaints": vitals,
            "diagnosis": diagnosis,
        },
        "medications": meds
        if meds is not None
        else [
            {
                "form": "Tab",
                "name": "Glycomet",
                "generic_composition": "Metformin",
                "strength": "500mg",
                "dosage_pattern": "1-0-1",
                "frequency": "BD",
                "timing": "PC",
                "duration": "30 days",
                "instructions": None,
                "confidence": "high",
                "needs_review": False,
                "uncertainty_note": None,
            }
        ],
        "investigations_ordered": ["HbA1c"],
        "advice_and_followup": "Diabetic diet",
        "unclear_or_missed_notes": [],
    }


@pytest.fixture
def api_client(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "test_patients.db"))
    monkeypatch.setenv("FERNET_KEY", "")
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    with TestClient(app) as client:
        yield client


def test_patients_grouping_normalization_and_preview(api_client: TestClient) -> None:
    r1 = api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            name="Rajesh Kumar",
            age_sex="54/M",
            visit_date="2026-11-10",
            diagnosis="T2DM",
            meds=[
                {"name": "Glycomet", "generic_composition": "Metformin", "confidence": "high", "needs_review": False},
                {"name": "Atorva", "generic_composition": "Atorvastatin", "confidence": "high", "needs_review": False},
            ],
        ),
    )
    assert r1.status_code == 201

    r2 = api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            name="  rajesh   kumar ",
            age_sex="55/M",
            visit_date="2026-12-20",
            diagnosis="T2DM Follow-up",
            meds=[
                {"name": "glycomet", "generic_composition": "Metformin", "confidence": "high", "needs_review": False},
                {"name": "Ecosprin", "generic_composition": "Aspirin", "confidence": "high", "needs_review": False},
            ],
        ),
    )
    assert r2.status_code == 201

    r3 = api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            name="Anita Verma",
            age_sex="32/F",
            visit_date="2026-12-15",
            diagnosis="URTI",
            meds=[
                {"name": "Azithral", "generic_composition": "Azithromycin", "confidence": "high", "needs_review": False}
            ],
        ),
    )
    assert r3.status_code == 201

    res = api_client.get("/api/v1/patients")
    assert res.status_code == 200
    groups = res.json()
    assert len(groups) == 2

    rajesh = next(g for g in groups if g["patient_key"] == "rajesh kumar")
    assert rajesh["visit_count"] == 2
    assert rajesh["age_sex"] == "55/M"
    # Deduped case-insensitively while preserving newest-first casing/order
    assert [m.lower() for m in rajesh["medications_preview"]] == [
        "glycomet",
        "ecosprin",
        "atorva",
    ]


def test_patients_search_by_medicine_and_diagnosis(api_client: TestClient) -> None:
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            name="Rajesh Kumar",
            diagnosis="T2DM",
            meds=[{"name": "Glycomet", "generic_composition": "Metformin", "confidence": "high", "needs_review": False}],
        ),
    )
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            name="Anita Verma",
            diagnosis="URTI",
            meds=[{"name": "Azithral", "generic_composition": "Azithromycin", "confidence": "high", "needs_review": False}],
        ),
    )

    by_med = api_client.get("/api/v1/patients", params={"q": "Metformin"})
    assert by_med.status_code == 200
    assert [g["patient_key"] for g in by_med.json()] == ["rajesh kumar"]

    by_dx = api_client.get("/api/v1/patients", params={"q": "T2DM"})
    assert by_dx.status_code == 200
    assert [g["patient_key"] for g in by_dx.json()] == ["rajesh kumar"]


def test_patient_visits_newest_first_and_404_when_missing(api_client: TestClient) -> None:
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            name="Rajesh Kumar",
            age_sex="54/M",
            visit_date="2026-10-01",
            diagnosis="Initial",
        ),
    )
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            name="Rajesh Kumar",
            age_sex="55/M",
            visit_date="2026-12-25",
            diagnosis="Follow-up",
        ),
    )

    res = api_client.get("/api/v1/patients/visits", params={"patient_key": "rajesh kumar"})
    assert res.status_code == 200
    body = res.json()
    assert body["patient_key"] == "rajesh kumar"
    assert body["visit_count"] == 2
    assert body["visits"][0]["clinical"]["diagnosis"] == "Follow-up"
    assert body["visits"][1]["clinical"]["diagnosis"] == "Initial"
    assert len(body["visits"][0]["medications"]) == 1

    missing = api_client.get("/api/v1/patients/visits", params={"patient_key": "nobody here"})
    assert missing.status_code == 404


def test_unnamed_patient_groups_under_sentinel_key(api_client: TestClient) -> None:
    api_client.post("/api/v1/prescriptions", json=_make_rx(name="   "))
    api_client.post("/api/v1/prescriptions", json=_make_rx(name=None))

    res = api_client.get("/api/v1/patients")
    assert res.status_code == 200
    groups = res.json()
    assert len(groups) == 1
    assert groups[0]["patient_key"] == "__unnamed__"
    assert groups[0]["patient_name"] == "Unnamed Patient"
    assert groups[0]["visit_count"] == 2
