"""FastAPI TestClient integration tests for settings, extract, and prescription CRUD."""

from __future__ import annotations

from io import BytesIO
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app
from app.services.llm_router import LLMProviderError


def _opd_payload(patient_name: str = "Rajesh Kumar") -> dict[str, Any]:
    return {
        "raw_transcription": (
            f"Patient: {patient_name} 54/M\nDx: T2DM\n"
            "Tab Glycomet 500mg 1-0-1 PC\nTab Atorva 10mg 0-0-1 HS"
        ),
        "overall_confidence": "medium",
        "doctor_info": {
            "doctor_name": "Dr. A. Mehta",
            "clinic_name": "City Diabetes Clinic",
            "registration_no": "DMC-4412",
        },
        "patient": {
            "name": patient_name,
            "age_sex": "54/M",
            "date": "2026-12-30",
        },
        "clinical": {
            "vitals_and_complaints": "BP 132/84, RBS 194 mg/dL",
            "diagnosis": "T2DM",
        },
        "medications": [
            {
                "form": "Tab",
                "name": "Glycomet",
                "generic_composition": "Metformin",
                "strength": "500 mg",
                "dosage_pattern": "1-0-1",
                "frequency": "BD",
                "timing": "PC",
                "duration": "30 days",
                "instructions": None,
                "confidence": "high",
                "needs_review": False,
                "uncertainty_note": None,
            },
            {
                "form": "Tab",
                "name": "Atorva",
                "generic_composition": "Atorvastatin",
                "strength": "10 mg",
                "dosage_pattern": "0-0-1",
                "frequency": "HS",
                "timing": "At bedtime",
                "duration": "30 days",
                "instructions": None,
                "confidence": "low",
                "needs_review": True,
                "uncertainty_note": "Verify dosage digit.",
            },
        ],
        "investigations_ordered": ["HbA1c", "Lipid profile"],
        "advice_and_followup": "Diabetic diet\nRBS monitoring at home",
        "unclear_or_missed_notes": ["Verify Atorva strength."],
    }


def _sample_jpeg_bytes() -> bytes:
    img = Image.new("RGB", (300, 200), (255, 255, 255))
    buf = BytesIO()
    img.save(buf, format="JPEG")
    return buf.getvalue()


@pytest.fixture
def api_client(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "test_prescriptions.db"))
    monkeypatch.setenv("FERNET_KEY", "")
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.setenv("LLM_API_KEY", "server-side-test-llm-key")
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    with TestClient(app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={"username": "testuser", "password": "TestPassword123!"},
        )
        assert reg.status_code == 201
        yield client


def test_byok_api_key_endpoints_are_removed(api_client: TestClient) -> None:
    get_res = api_client.get("/api/v1/settings/api-key")
    assert get_res.status_code == 404
    post_res = api_client.post(
        "/api/v1/settings/api-key",
        json={"provider": "gemini", "api_key": "AIzaSyApiTestSecretKey9876543210"},
    )
    assert post_res.status_code == 404
    test_res = api_client.post("/api/v1/settings/test-key", json={"provider": "gemini"})
    assert test_res.status_code == 404
    print_res = api_client.get("/api/v1/settings/print")
    assert print_res.status_code == 200


def test_extract_uses_server_side_config_and_ignores_client_headers(
    api_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}
    fixture = _opd_payload()

    async def fake_extract(image_b64, mime_type, provider, api_key, model=None, base_url=None):
        captured["mime_type"] = mime_type
        captured["provider"] = provider
        captured["api_key"] = api_key
        captured["model"] = model
        captured["base_url"] = base_url
        assert len(image_b64) > 0
        return fixture

    monkeypatch.setattr("app.routers.prescriptions.extract_prescription", fake_extract)

    header_key = "sk-header-override-secret-1234"
    res = api_client.post(
        "/api/v1/prescriptions/extract",
        headers={
            "X-LLM-API-Key": header_key,
            "X-LLM-Provider": "openai",
        },
        files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
    )
    assert res.status_code == 200
    assert header_key not in res.text
    assert "server-side-test-llm-key" not in res.text
    assert captured["provider"] == "openrouter"
    assert captured["api_key"] == "server-side-test-llm-key"
    assert captured["model"] == "nvidia/nemotron-3.5-super-vl:free"
    assert captured["base_url"] == "https://openrouter.ai/api/v1"
    assert res.json()["patient"]["name"] == "Rajesh Kumar"


def test_extract_returns_503_when_server_llm_key_missing(
    api_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    res = api_client.post(
        "/api/v1/prescriptions/extract",
        files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
    )
    assert res.status_code == 503
    assert res.json()["detail"] == "AI service not configured on server"


def test_prescriptions_full_crud_lifecycle(api_client: TestClient) -> None:
    payload = _opd_payload("Rajesh Kumar")

    create_res = api_client.post("/api/v1/prescriptions", json=payload)
    assert create_res.status_code == 201
    created = create_res.json()
    prescription_id = created["id"]
    assert created["patient"]["name"] == "Rajesh Kumar"

    list_res = api_client.get("/api/v1/prescriptions")
    assert list_res.status_code == 200
    items = list_res.json()
    assert len(items) == 1
    assert items[0]["id"] == prescription_id
    assert items[0]["medication_count"] == 2

    get_res = api_client.get(f"/api/v1/prescriptions/{prescription_id}")
    assert get_res.status_code == 200
    assert get_res.json()["clinical"]["diagnosis"] == "T2DM"

    updated_payload = _opd_payload("Rajesh K. Updated")
    put_res = api_client.put(f"/api/v1/prescriptions/{prescription_id}", json=updated_payload)
    assert put_res.status_code == 200
    assert put_res.json()["patient"]["name"] == "Rajesh K. Updated"

    del_res = api_client.delete(f"/api/v1/prescriptions/{prescription_id}")
    assert del_res.status_code == 200
    assert del_res.json() == {"deleted": True, "id": prescription_id}

    missing_res = api_client.get(f"/api/v1/prescriptions/{prescription_id}")
    assert missing_res.status_code == 404


@pytest.mark.parametrize(
    ("status_code", "detail"),
    [
        (401, "Invalid or unauthorized API key for provider"),
        (429, "Provider rate limit or quota exceeded"),
        (422, "Could not parse structured prescription from model output"),
    ],
)
def test_extract_maps_llm_provider_errors(
    api_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
    detail: str,
) -> None:
    async def failing_extract(*_args, **_kwargs):
        raise LLMProviderError(status_code, detail)

    monkeypatch.setattr("app.routers.prescriptions.extract_prescription", failing_extract)

    res = api_client.post(
        "/api/v1/prescriptions/extract",
        files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
    )
    assert res.status_code == status_code
    body_detail = res.json()["detail"]
    assert body_detail.startswith(detail)
    assert "[ref:" in body_detail and body_detail.endswith("]")
