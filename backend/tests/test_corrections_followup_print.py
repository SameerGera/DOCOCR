"""Tests for hybrid OCR spelling memory, Google-synced time, follow-up persistence, and print settings."""

from __future__ import annotations

from io import BytesIO
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import database
from app.main import app, reset_rate_limiter, reset_time_cache
from app.schemas import FollowUpInfo, PrescriptionExtractionResponse


def _sample_jpeg_bytes() -> bytes:
    img = Image.new("RGB", (64, 64), (255, 255, 255))
    buf = BytesIO()
    img.save(buf, format="JPEG")
    return buf.getvalue()


def _setup_sqlite(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DB_PATH", str(tmp_path / "features.db"))
    monkeypatch.setenv("FERNET_KEY", "")
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    reset_rate_limiter()
    reset_time_cache()


def test_google_time_sync_and_offline_fallback(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _setup_sqlite(tmp_path, monkeypatch)

    class _GoodAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _GoodAsyncClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def head(self, url: str):
            assert "google.com/generate_204" in url
            return httpx.Response(204, headers={"Date": "Wed, 30 Dec 2026 11:30:00 GMT"})

    monkeypatch.setattr(httpx, "AsyncClient", _GoodAsyncClient)

    with TestClient(app) as client:
        res = client.get("/api/v1/time")
        assert res.status_code == 200
        body = res.json()
        assert body["source"] == "google"
        assert body["utc_iso"].startswith("2026-12-30T11:30:00")
        assert isinstance(body["unix_ms"], int)

    reset_time_cache()

    class _FailAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _FailAsyncClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def head(self, url: str):
            raise httpx.ConnectError("offline")

    monkeypatch.setattr(httpx, "AsyncClient", _FailAsyncClient)

    with TestClient(app) as client:
        res = client.get("/api/v1/time")
        assert res.status_code == 200
        body = res.json()
        assert body["source"] == "server"
        assert isinstance(body["unix_ms"], int)


def test_hybrid_ocr_memory_isolation_and_two_layer_auto_fix(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _setup_sqlite(tmp_path, monkeypatch)
    seen_corrections: list[Any] = []

    async def fake_extract(
        image_b64,
        mime_type,
        provider,
        api_key,
        model=None,
        base_url=None,
        corrections=None,
    ):
        seen_corrections.append(corrections)
        return PrescriptionExtractionResponse(
            raw_transcription="",
            overall_confidence="high",
            medications=[
                {"name": "Pantocidx", "strength": "40mg"},  # exact match
                {"name": "Pantocidz", "strength": "40mg"},  # fuzzy match (16/18 = 0.889 >= 0.88)
                {"name": "Abcd", "strength": "5mg"},  # len < 5 -> must NEVER fuzzy-mutate
            ],
            clinical={"vitals_and_complaints": "", "diagnosis": "Gastritis"},
        )

    monkeypatch.setattr("app.routers.prescriptions.extract_prescription", fake_extract)

    with TestClient(app) as alice, TestClient(app) as bob:
        assert (
            alice.post(
                "/api/v1/auth/register",
                json={"username": "alice", "password": "AlicePassword123!"},
            ).status_code
            == 201
        )
        assert (
            bob.post(
                "/api/v1/auth/register",
                json={"username": "bob", "password": "BobPassword123!"},
            ).status_code
            == 201
        )

        # Learn Pantocidx -> Pantocid twice for Alice
        learn_1 = alice.post(
            "/api/v1/corrections/learn",
            json={
                "corrections": [
                    {
                        "field_type": "medication",
                        "wrong_text": "Pantocidx",
                        "corrected_text": "Pantocid",
                    },
                    {
                        "field_type": "medication",
                        "wrong_text": "Abcx",
                        "corrected_text": "Abcz",
                    },
                ]
            },
        )
        assert learn_1.status_code == 200
        assert learn_1.json()["learned_count"] == 2

        learn_2 = alice.post(
            "/api/v1/corrections/learn",
            json={
                "corrections": [
                    {
                        "field_type": "medication",
                        "wrong_text": "pantocidx",
                        "corrected_text": "Pantocid",
                    }
                ]
            },
        )
        assert learn_2.status_code == 200
        pantoid_row = learn_2.json()["corrections"][0]
        assert pantoid_row["times_seen"] == 2
        pantoid_id = pantoid_row["id"]

        # Bob isolation check
        assert bob.get("/api/v1/corrections").json() == []
        assert bob.delete(f"/api/v1/corrections/{pantoid_id}").status_code == 404

        # Alice extract -> Layer 1 prompt injection + Layer 2 deterministic auto-fix
        ext_a = alice.post(
            "/api/v1/prescriptions/extract",
            headers={"X-LLM-API-Key": "AQ.TestKeyAlice1234", "X-LLM-Provider": "gemini"},
            files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
        )
        assert ext_a.status_code == 200
        assert int(ext_a.headers["X-Corrections-Applied"]) == 2
        assert int(ext_a.headers["X-Auto-Fixes-Triggered"]) == 2
        body_a = ext_a.json()
        assert body_a["medications"][0]["name"] == "Pantocid"
        assert body_a["medications"][1]["name"] == "Pantocid"
        assert body_a["medications"][2]["name"] == "Abcd"  # short name protected
        assert len(body_a["applied_auto_fixes"]) == 2
        assert body_a["applied_auto_fixes"][0]["match_kind"] == "exact"
        assert body_a["applied_auto_fixes"][1]["match_kind"] == "fuzzy"
        assert seen_corrections[0][0]["wrong_text"] == "pantocidx"

        # Bob extract -> 0 of Alice's corrections or auto-fixes
        ext_b = bob.post(
            "/api/v1/prescriptions/extract",
            headers={"X-LLM-API-Key": "AQ.TestKeyBob12345", "X-LLM-Provider": "gemini"},
            files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
        )
        assert ext_b.status_code == 200
        assert ext_b.headers["X-Corrections-Applied"] == "0"
        assert ext_b.headers["X-Auto-Fixes-Triggered"] == "0"
        assert ext_b.json()["medications"][0]["name"] == "Pantocidx"
        assert ext_b.json()["applied_auto_fixes"] == []


def test_follow_up_backwards_compat_and_round_trip(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _setup_sqlite(tmp_path, monkeypatch)

    legacy = PrescriptionExtractionResponse.model_validate(
        {
            "patient": {"phone": "9876543210", "name": "Old Patient"},
            "clinical": {"diagnosis": "Asthma"},
            "medications": [],
        }
    )
    assert legacy.follow_up == FollowUpInfo(source="none")

    with TestClient(app) as client:
        assert (
            client.post(
                "/api/v1/auth/register",
                json={"username": "doc_fu", "password": "DocPassword123!"},
            ).status_code
            == 201
        )
        created = client.post(
            "/api/v1/prescriptions",
            json={
                "patient": {"phone": "9876543210", "name": "Ravi", "date": "2026-12-30"},
                "clinical": {"vitals_and_complaints": "", "diagnosis": "Bronchitis"},
                "medications": [],
                "advice_and_followup": "Review after 14 days",
                "follow_up": {
                    "interval_days": 14,
                    "interval_label": "After 2 weeks",
                    "follow_up_date": "2027-01-13",
                    "notes": "With chest X-ray",
                    "source": "extracted",
                    "sunday_adjusted": True,
                },
            },
        )
        assert created.status_code == 201
        rx_id = created.json()["id"]

        fetched = client.get(f"/api/v1/prescriptions/{rx_id}").json()
        assert fetched["follow_up"]["interval_days"] == 14
        assert fetched["follow_up"]["follow_up_date"] == "2027-01-13"
        assert fetched["follow_up"]["sunday_adjusted"] is True

        visits = client.get("/api/v1/patients/visits", params={"phone": "9876543210"}).json()
        assert visits["visits"][0]["follow_up"]["notes"] == "With chest X-ray"


def test_per_user_print_settings_defaults_and_validation(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _setup_sqlite(tmp_path, monkeypatch)

    with TestClient(app) as alice, TestClient(app) as bob:
        assert (
            alice.post(
                "/api/v1/auth/register",
                json={"username": "alice_p", "password": "AlicePassword123!"},
            ).status_code
            == 201
        )
        assert (
            bob.post(
                "/api/v1/auth/register",
                json={"username": "bob_p", "password": "BobPassword123!"},
            ).status_code
            == 201
        )

        defaults = alice.get("/api/v1/settings/print").json()
        assert defaults["paper_size"] == "A4"
        assert defaults["margin_top_mm"] == 46.0
        assert defaults["margin_right_mm"] == 12.0
        assert defaults["margin_bottom_mm"] == 48.0
        assert defaults["margin_left_mm"] == 64.0
        assert defaults["font_scale"] == 0.95
        assert defaults["hide_digital_header"] is True
        assert defaults["compact_pad_layout"] == "auto"

        updated = alice.put(
            "/api/v1/settings/print",
            json={
                "paper_size": "A4",
                "margin_top_mm": 50.0,
                "margin_right_mm": 10.0,
                "margin_bottom_mm": 40.0,
                "margin_left_mm": 60.0,
                "font_scale": 1.0,
                "hide_digital_header": True,
                "include_template_bg": False,
                "compact_pad_layout": "compact",
            },
        )
        assert updated.status_code == 200
        assert alice.get("/api/v1/settings/print").json()["margin_top_mm"] == 50.0
        # Bob still has defaults
        assert bob.get("/api/v1/settings/print").json()["margin_top_mm"] == 46.0

        # Impossible margins rejected with 422
        bad = alice.put(
            "/api/v1/settings/print",
            json={
                "paper_size": "A4",
                "margin_top_mm": 46.0,
                "margin_right_mm": 100.0,
                "margin_bottom_mm": 48.0,
                "margin_left_mm": 100.0,
            },
        )
        assert bad.status_code == 422


@pytest.mark.asyncio
async def test_turso_corrections_and_print_settings_parity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://demo-org.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "test-token")
    monkeypatch.setattr(database, "_init_cache_key", None)
    captured: list[dict[str, Any]] = []

    class _FakeResponse:
        def __init__(self, payload: dict[str, Any]) -> None:
            self._payload = payload
            self.status_code = 200

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return self._payload

    def _ok_exec(cols=None, rows=None, affected=0):
        return {
            "type": "ok",
            "response": {
                "type": "execute",
                "result": {
                    "cols": [{"name": c} for c in (cols or [])],
                    "rows": rows or [],
                    "affected_row_count": affected,
                    "last_insert_rowid": None,
                },
            },
        }

    class _MockAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockAsyncClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(self, url: str, headers=None, json=None):
            captured.append(json)
            reqs = json["requests"]
            sql_0 = reqs[0]["stmt"]["sql"]
            if "CREATE TABLE" in sql_0 or "ALTER TABLE" in sql_0 or "CREATE INDEX" in sql_0:
                return _FakeResponse(
                    {
                        "results": [_ok_exec() for _ in range(len(reqs) - 1)]
                        + [{"type": "ok", "response": {"type": "close"}}]
                    }
                )
            if "user_ocr_corrections" in sql_0:
                return _FakeResponse(
                    {
                        "results": [
                            _ok_exec(affected=1),
                            _ok_exec(
                                cols=[
                                    "id",
                                    "field_type",
                                    "wrong_text",
                                    "wrong_text_norm",
                                    "corrected_text",
                                    "times_seen",
                                    "created_at",
                                    "updated_at",
                                ],
                                rows=[
                                    [
                                        {"type": "integer", "value": "9"},
                                        {"type": "text", "value": "medication"},
                                        {"type": "text", "value": "Pantoid"},
                                        {"type": "text", "value": "pantoid"},
                                        {"type": "text", "value": "Pantocid"},
                                        {"type": "integer", "value": "1"},
                                        {"type": "text", "value": "2026-12-30T10:00:00+00:00"},
                                        {"type": "text", "value": "2026-12-30T10:00:00+00:00"},
                                    ]
                                ],
                            ),
                            {"type": "ok", "response": {"type": "close"}},
                        ]
                    }
                )
            return _FakeResponse(
                {
                    "results": [
                        _ok_exec(affected=1),
                        {"type": "ok", "response": {"type": "close"}},
                    ]
                }
            )

    monkeypatch.setattr(httpx, "AsyncClient", _MockAsyncClient)

    saved = await database.upsert_ocr_corrections(
        user_id=5,
        items=[{"field_type": "medication", "wrong_text": "Pantoid", "corrected_text": "Pantocid"}],
    )
    assert saved[0]["corrected_text"] == "Pantocid"

    from app.schemas import PrintSettings

    await database.upsert_print_settings(5, PrintSettings())

    corr_call = next(
        c for c in captured if "INSERT INTO user_ocr_corrections" in c["requests"][0]["stmt"]["sql"]
    )
    assert corr_call["requests"][0]["stmt"]["args"][0] == {"type": "integer", "value": "5"}

    print_call = next(
        c for c in captured if "INSERT INTO user_print_settings" in c["requests"][0]["stmt"]["sql"]
    )
    assert "compact_pad_layout" in print_call["requests"][0]["stmt"]["sql"]
    assert print_call["requests"][0]["stmt"]["args"][0] == {"type": "integer", "value": "5"}
