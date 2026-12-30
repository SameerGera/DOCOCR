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


def test_settings_save_and_get_returns_masked_key(api_client: TestClient) -> None:
    raw_key = "AIzaSyApiTestSecretKey9876543210"

    save_res = api_client.post(
        "/api/v1/settings/api-key",
        json={"provider": "gemini", "api_key": raw_key, "set_active": True},
    )
    assert save_res.status_code == 200
    assert raw_key not in save_res.text
    assert save_res.json()["masked_key"] == "AIza...3210"

    get_res = api_client.get("/api/v1/settings/api-key")
    assert get_res.status_code == 200
    assert raw_key not in get_res.text
    body = get_res.json()
    assert body["active_provider"] == "gemini"
    assert len(body["providers"]) == 1
    assert body["providers"][0]["masked_key"] == "AIza...3210"


def test_extract_with_header_override_succeeds(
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
    assert captured["provider"] == "openai"
    assert captured["api_key"] == header_key
    assert res.json()["patient"]["name"] == "Rajesh Kumar"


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
        headers={"X-LLM-API-Key": "sk-test-error-map-key", "X-LLM-Provider": "openai"},
        files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
    )
    assert res.status_code == status_code
    body_detail = res.json()["detail"]
    assert body_detail.startswith(detail)
    assert "[ref:" in body_detail and body_detail.endswith("]")


def test_list_models_endpoint_uses_saved_key_and_400_when_missing(
    api_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # No saved key for Gemini -> 400
    missing_res = api_client.post("/api/v1/settings/models", json={"provider": "gemini"})
    assert missing_res.status_code == 400
    assert missing_res.json()["detail"] == "Save or paste an API key first to load models"

    captured: dict[str, Any] = {}

    async def fake_list_models(provider: str, api_key: str, base_url: str | None = None):
        captured["provider"] = provider
        captured["api_key"] = api_key
        captured["base_url"] = base_url
        return [
            {"id": "gemini-live-flash", "display_name": "Gemini Live Flash"},
            {"id": "gemini-live-pro", "display_name": "Gemini Live Pro"},
        ]

    monkeypatch.setattr("app.routers.settings.list_provider_models", fake_list_models)

    raw_key = "AIzaSyLiveDiscoverySecretKey1111"
    save_res = api_client.post(
        "/api/v1/settings/api-key",
        json={"provider": "gemini", "api_key": raw_key, "set_active": True},
    )
    assert save_res.status_code == 200
    assert save_res.json()["model_name"] == "gemini-live-flash"

    list_res = api_client.post("/api/v1/settings/models", json={"provider": "gemini"})
    assert list_res.status_code == 200
    body = list_res.json()
    assert raw_key not in list_res.text
    assert captured["api_key"] == raw_key
    assert body["recommended_model"] == "gemini-live-flash"
    assert body["models"] == [
        {"id": "gemini-live-flash", "display_name": "Gemini Live Flash"},
        {"id": "gemini-live-pro", "display_name": "Gemini Live Pro"},
    ]


def test_patch_model_persists_selected_model(
    api_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 404 when no key is saved yet
    missing_patch = api_client.patch(
        "/api/v1/settings/model",
        json={"provider": "gemini", "model_name": "gemini-live-pro"},
    )
    assert missing_patch.status_code == 404

    async def fake_list_models(provider: str, api_key: str, base_url: str | None = None):
        return [{"id": "gemini-live-flash", "display_name": "Gemini Live Flash"}]

    monkeypatch.setattr("app.routers.settings.list_provider_models", fake_list_models)

    api_client.post(
        "/api/v1/settings/api-key",
        json={"provider": "gemini", "api_key": "AIzaSyPatchModelTestKey2222", "set_active": True},
    )

    patch_res = api_client.patch(
        "/api/v1/settings/model",
        json={"provider": "gemini", "model_name": "gemini-live-pro"},
    )
    assert patch_res.status_code == 200
    assert patch_res.json()["model_name"] == "gemini-live-pro"

    get_res = api_client.get("/api/v1/settings/api-key")
    assert get_res.status_code == 200
    assert get_res.json()["providers"][0]["model_name"] == "gemini-live-pro"
