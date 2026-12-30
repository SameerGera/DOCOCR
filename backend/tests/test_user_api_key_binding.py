"""Tests for per-user cryptographic API key binding, persistence, and Turso isolation."""

from __future__ import annotations

from io import BytesIO
from typing import Any

import httpx
import pytest
from cryptography.fernet import InvalidToken
from fastapi.testclient import TestClient
from PIL import Image

from app import database
from app.main import app, reset_rate_limiter
from app.security import decrypt_user_key, encrypt_user_key


def _sample_jpeg_bytes() -> bytes:
    img = Image.new("RGB", (64, 64), (255, 255, 255))
    buf = BytesIO()
    img.save(buf, format="JPEG")
    return buf.getvalue()


def _sample_rx_payload() -> dict[str, Any]:
    return {
        "raw_transcription": "",
        "overall_confidence": "high",
        "doctor_info": {},
        "patient": {"phone": "9876543210", "name": "Test Patient", "date": "2026-12-30"},
        "clinical": {"vitals_and_complaints": "", "diagnosis": "Checkup"},
        "medications": [],
        "investigations_ordered": [],
        "advice_and_followup": "",
        "unclear_or_missed_notes": [],
    }


def _setup_sqlite(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DB_PATH", str(tmp_path / "user_keys.db"))
    monkeypatch.setenv("FERNET_KEY", "")
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    reset_rate_limiter()


def test_cryptographic_user_binding_rejects_other_user(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _setup_sqlite(tmp_path, monkeypatch)
    token = encrypt_user_key(1, "AQ.UserOneSecret12345")
    assert decrypt_user_key(1, token) == "AQ.UserOneSecret12345"
    with pytest.raises(InvalidToken):
        decrypt_user_key(2, token)


def test_same_provider_multi_user_persistence_and_extract_isolation(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _setup_sqlite(tmp_path, monkeypatch)
    used_keys: list[str] = []

    async def fake_list_models(provider: str, api_key: str, base_url: str | None = None):
        return [
            {"id": "gemini-3.8-flash", "display_name": "Gemini 3.8 Flash"},
            {"id": "gemini-2.5-flash", "display_name": "Gemini 2.5 Flash"},
        ]

    async def fake_extract(
        image_b64,
        mime_type,
        provider,
        api_key,
        model=None,
        base_url=None,
    ):
        used_keys.append(api_key)
        return _sample_rx_payload()

    monkeypatch.setattr("app.routers.settings.list_provider_models", fake_list_models)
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

        a_save = alice.post(
            "/api/v1/settings/api-key",
            json={
                "provider": "gemini",
                "api_key": "AQ.AliceKey111111111",
                "model_name": "gemini-3.8-flash",
                "set_active": True,
            },
        )
        assert a_save.status_code == 200

        b_save = bob.post(
            "/api/v1/settings/api-key",
            json={
                "provider": "gemini",
                "api_key": "AQ.BobKey22222222222",
                "model_name": "gemini-2.5-flash",
                "set_active": True,
            },
        )
        assert b_save.status_code == 200

        a_settings = alice.get("/api/v1/settings/api-key").json()
        assert a_settings["active_provider"] == "gemini"
        assert len(a_settings["providers"]) == 1
        assert a_settings["providers"][0]["masked_key"] == "AQ.A...1111"
        assert a_settings["providers"][0]["model_name"] == "gemini-3.8-flash"
        assert a_settings["providers"][0]["is_active"] is True
        assert a_settings["providers"][0]["needs_resave"] is False

        b_settings = bob.get("/api/v1/settings/api-key").json()
        assert b_settings["active_provider"] == "gemini"
        assert len(b_settings["providers"]) == 1
        assert b_settings["providers"][0]["masked_key"] == "AQ.B...2222"
        assert b_settings["providers"][0]["model_name"] == "gemini-2.5-flash"
        assert b_settings["providers"][0]["is_active"] is True

        # Bob extract MUST use Bob's key, never Alice's
        ext_res = bob.post(
            "/api/v1/prescriptions/extract",
            files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
        )
        assert ext_res.status_code == 200
        assert used_keys == ["AQ.BobKey22222222222"]

        # Bob deletes his key -> Alice remains intact, Bob gets 400 on extract
        del_res = bob.delete("/api/v1/settings/api-key/gemini")
        assert del_res.status_code == 200

        assert alice.get("/api/v1/settings/api-key").json()["providers"][0]["masked_key"] == "AQ.A...1111"
        assert bob.get("/api/v1/settings/api-key").json()["providers"] == []

        bob_ext_after = bob.post(
            "/api/v1/prescriptions/extract",
            files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
        )
        assert bob_ext_after.status_code == 400
        assert "No API key saved for your account" in bob_ext_after.json()["detail"]

        # Cross-session / new-device persistence for Alice
        assert alice.post("/api/v1/auth/logout").status_code == 200

    with TestClient(app) as alice_new_device:
        login_res = alice_new_device.post(
            "/api/v1/auth/login",
            json={"username": "alice", "password": "AlicePassword123!"},
        )
        assert login_res.status_code == 200
        persisted = alice_new_device.get("/api/v1/settings/api-key").json()
        assert persisted["active_provider"] == "gemini"
        assert persisted["providers"][0]["masked_key"] == "AQ.A...1111"
        assert persisted["providers"][0]["model_name"] == "gemini-3.8-flash"


def test_corrupted_or_mismatched_user_key_returns_needs_resave(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _setup_sqlite(tmp_path, monkeypatch)
    monkeypatch.setenv("AUTH_SECRET", "stable-session-secret-for-test")

    async def fake_list_models(provider: str, api_key: str, base_url: str | None = None):
        return [{"id": "gemini-2.5-flash", "display_name": "Gemini 2.5 Flash"}]

    monkeypatch.setattr("app.routers.settings.list_provider_models", fake_list_models)

    with TestClient(app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={"username": "dave", "password": "DavePassword123!"},
        )
        assert reg.status_code == 201
        client.post(
            "/api/v1/settings/api-key",
            json={"provider": "gemini", "api_key": "AQ.DaveOriginalKey1234"},
        )

        # Rotate FERNET_KEY while AUTH_SECRET keeps session valid so token decryption fails InvalidToken
        from cryptography.fernet import Fernet

        monkeypatch.setenv("FERNET_KEY", Fernet.generate_key().decode("utf-8"))

        get_res = client.get("/api/v1/settings/api-key")
        assert get_res.status_code == 200
        row = get_res.json()["providers"][0]
        assert row["masked_key"] == "Key needs re-save"
        assert row["needs_resave"] is True

        ext_res = client.post(
            "/api/v1/prescriptions/extract",
            files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
        )
        assert ext_res.status_code == 400
        assert "re-save" in ext_res.json()["detail"].lower()


@pytest.mark.asyncio
async def test_turso_upsert_scopes_user_id_and_conflict_target(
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
            captured.append({"url": url, "body": json})
            reqs = json["requests"]
            sql_0 = reqs[0]["stmt"]["sql"]
            if "CREATE TABLE" in sql_0 or "ALTER TABLE" in sql_0 or "CREATE INDEX" in sql_0:
                return _FakeResponse(
                    {
                        "results": [_ok_exec() for _ in range(len(reqs) - 1)]
                        + [{"type": "ok", "response": {"type": "close"}}]
                    }
                )
            return _FakeResponse(
                {
                    "results": [
                        _ok_exec(affected=1),
                        _ok_exec(affected=1),
                        _ok_exec(
                            cols=[
                                "provider",
                                "encrypted_api_key",
                                "model_name",
                                "base_url",
                                "is_active",
                                "updated_at",
                            ],
                            rows=[
                                [
                                    {"type": "text", "value": "gemini"},
                                    {"type": "text", "value": "enc-tok"},
                                    {"type": "text", "value": "gemini-2.5-flash"},
                                    {"type": "null"},
                                    {"type": "integer", "value": "1"},
                                    {"type": "text", "value": "2026-12-30T10:00:00+00:00"},
                                ]
                            ],
                        ),
                        {"type": "ok", "response": {"type": "close"}},
                    ]
                }
            )

    monkeypatch.setattr(httpx, "AsyncClient", _MockAsyncClient)

    await database.upsert_provider_setting(
        user_id=7,
        provider="gemini",
        encrypted_api_key="enc-tok",
        model_name="gemini-2.5-flash",
        base_url=None,
        set_active=True,
    )

    upsert_call = next(
        c
        for c in captured
        if "UPDATE user_provider_settings SET is_active = 0 WHERE user_id = ?"
        in c["body"]["requests"][0]["stmt"]["sql"]
    )
    reqs = upsert_call["body"]["requests"]
    assert "ON CONFLICT(user_id, provider)" in reqs[1]["stmt"]["sql"]
    assert reqs[0]["stmt"]["args"] == [{"type": "integer", "value": "7"}]
    assert reqs[1]["stmt"]["args"][0] == {"type": "integer", "value": "7"}
    assert reqs[2]["stmt"]["args"][0] == {"type": "integer", "value": "7"}
