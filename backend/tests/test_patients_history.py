"""Unit tests for phone-number-first patient storage, grouping, search, and lookup."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.main import app


def _make_rx(
    *,
    phone: str | None = None,
    name: str | None = None,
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
            "phone": phone,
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
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    with TestClient(app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={"username": "clinic_user", "password": "TestPassword123!"},
        )
        assert reg.status_code == 201
        yield client


def test_phone_first_grouping_merges_different_name_spellings(api_client: TestClient) -> None:
    r1 = api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            phone="+91 98765 43210",
            name="Rajesh Kumar",
            age_sex="54/M",
            visit_date="2026-11-10",
            diagnosis="T2DM",
        ),
    )
    assert r1.status_code == 201

    r2 = api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            phone="09876543210",
            name="Rajesh K.",
            age_sex="55/M",
            visit_date="2026-12-20",
            diagnosis="T2DM Follow-up",
        ),
    )
    assert r2.status_code == 201

    res = api_client.get("/api/v1/patients")
    assert res.status_code == 200
    groups = res.json()
    assert len(groups) == 1
    assert groups[0]["patient_key"] == "phone:9876543210"
    assert groups[0]["phone"] == "9876543210"
    assert groups[0]["visit_count"] == 2
    assert groups[0]["age_sex"] == "55/M"


def test_phone_first_search_ranking_and_direct_phone_lookup(api_client: TestClient) -> None:
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            phone="9876543210",
            name="Rajesh Kumar",
            visit_date="2026-10-01",
            diagnosis="Initial",
        ),
    )
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            phone="+91-98765-43210",
            name="Rajesh Kumar",
            visit_date="2026-12-25",
            diagnosis="Follow-up",
        ),
    )
    # Name mentions digits so we verify phone match ranks ahead of text match
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(
            phone="9123400000",
            name="Other 43210",
            visit_date="2026-12-29",
            diagnosis="URTI",
        ),
    )

    by_full = api_client.get("/api/v1/patients", params={"q": "98765 43210"})
    assert by_full.status_code == 200
    assert by_full.json()[0]["patient_key"] == "phone:9876543210"

    by_suffix = api_client.get("/api/v1/patients", params={"q": "43210"})
    assert by_suffix.status_code == 200
    assert by_suffix.json()[0]["patient_key"] == "phone:9876543210"

    direct = api_client.get("/api/v1/patients/visits", params={"phone": "+91-98765-43210"})
    assert direct.status_code == 200
    body = direct.json()
    assert body["patient_key"] == "phone:9876543210"
    assert body["phone"] == "9876543210"
    assert body["visit_count"] == 2
    assert body["visits"][0]["clinical"]["diagnosis"] == "Follow-up"
    assert body["visits"][1]["clinical"]["diagnosis"] == "Initial"


def test_legacy_no_phone_and_unnamed_fallbacks(api_client: TestClient) -> None:
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(phone=None, name="Anita Verma", diagnosis="URTI"),
    )
    api_client.post(
        "/api/v1/prescriptions",
        json=_make_rx(phone="", name="   ", diagnosis="Checkup"),
    )

    res = api_client.get("/api/v1/patients")
    assert res.status_code == 200
    keys = {g["patient_key"]: g for g in res.json()}
    assert "name:anita verma" in keys
    assert "__unnamed__" in keys
    assert keys["__unnamed__"]["patient_name"] == "Unnamed Patient"

    by_name = api_client.get("/api/v1/patients/visits", params={"patient_key": "name:anita verma"})
    assert by_name.status_code == 200
    assert by_name.json()["patient_name"] == "Anita Verma"

    missing = api_client.get("/api/v1/patients/visits", params={"phone": "9999999999"})
    assert missing.status_code == 404
