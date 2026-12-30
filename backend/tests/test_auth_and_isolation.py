"""Unit tests for multi-user authentication, session revocation, and strict per-user isolation."""

from __future__ import annotations

import sqlite3
from io import BytesIO
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.deps import SESSION_COOKIE_NAME
from app.main import app, reset_rate_limiter


def _rx_payload(phone: str, name: str, diagnosis: str = "T2DM") -> dict[str, Any]:
    return {
        "raw_transcription": "",
        "overall_confidence": "high",
        "doctor_info": {
            "doctor_name": "Dr. Mehta",
            "clinic_name": "City Clinic",
            "registration_no": "DMC-100",
        },
        "patient": {
            "phone": phone,
            "name": name,
            "age_sex": "45/M",
            "date": "2026-12-30",
        },
        "clinical": {
            "vitals_and_complaints": "BP 120/80",
            "diagnosis": diagnosis,
        },
        "medications": [
            {
                "form": "Tab",
                "name": "Metformin",
                "strength": "500mg",
                "dosage_pattern": "1-0-1",
                "confidence": "high",
                "needs_review": False,
            }
        ],
        "investigations_ordered": [],
        "advice_and_followup": "Follow up in 14 days",
        "unclear_or_missed_notes": [],
    }


def _sample_jpeg_bytes() -> bytes:
    img = Image.new("RGB", (64, 64), (255, 255, 255))
    buf = BytesIO()
    img.save(buf, format="JPEG")
    return buf.getvalue()


@pytest.fixture
def isolated_env(tmp_path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "multi_user.db"
    monkeypatch.setenv("DB_PATH", str(db_file))
    monkeypatch.setenv("FERNET_KEY", "")
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    reset_rate_limiter()
    return db_file


def test_unauthenticated_requests_return_401_auth_required(isolated_env) -> None:
    with TestClient(app) as client:
        checks = [
            client.get("/api/v1/auth/me"),
            client.get("/api/v1/settings/api-key"),
            client.post("/api/v1/settings/models", json={"provider": "gemini"}),
            client.get("/api/v1/prescriptions"),
            client.post("/api/v1/prescriptions", json=_rx_payload("9876543210", "Anon")),
            client.get("/api/v1/patients"),
            client.get("/api/v1/patients/visits", params={"phone": "9876543210"}),
            client.post(
                "/api/v1/prescriptions/extract",
                files={"file": ("rx.jpg", _sample_jpeg_bytes(), "image/jpeg")},
            ),
        ]
        for res in checks:
            assert res.status_code == 401
            assert res.json() == {"detail": "Authentication required", "code": "AUTH_REQUIRED"}


def test_register_cookie_me_logout_and_duplicate_conflict(isolated_env) -> None:
    with TestClient(app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={
                "username": "Dr.Alice",
                "password": "AlicePassword123!",
                "display_name": "Dr. Alice",
            },
        )
        assert reg.status_code == 201
        assert reg.json()["username"] == "dr.alice"
        assert "password" not in reg.text.lower()
        set_cookie = reg.headers.get("set-cookie", "").lower()
        assert f"{SESSION_COOKIE_NAME}=" in set_cookie
        assert "httponly" in set_cookie
        assert "samesite=lax" in set_cookie

        me = client.get("/api/v1/auth/me")
        assert me.status_code == 200
        assert me.json()["username"] == "dr.alice"

        logout = client.post("/api/v1/auth/logout")
        assert logout.status_code == 200
        assert logout.json() == {"logged_out": True}

        me_after = client.get("/api/v1/auth/me")
        assert me_after.status_code == 401
        assert me_after.json()["code"] == "AUTH_REQUIRED"

        dup = client.post(
            "/api/v1/auth/register",
            json={"username": "DR.ALICE", "password": "AnotherPassword123!"},
        )
        assert dup.status_code == 409

        wrong_pw = client.post(
            "/api/v1/auth/login",
            json={"username": "dr.alice", "password": "WrongPassword!"},
        )
        unknown_user = client.post(
            "/api/v1/auth/login",
            json={"username": "nonexistent", "password": "WrongPassword!"},
        )
        assert wrong_pw.status_code == 401
        assert unknown_user.status_code == 401
        assert wrong_pw.json() == unknown_user.json() == {"detail": "Invalid username or password"}


def test_strict_two_user_data_and_settings_isolation(
    isolated_env,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_list_models(provider: str, api_key: str, base_url: str | None = None):
        return [{"id": "gemini-2.5-flash", "display_name": "Gemini 2.5 Flash"}]

    monkeypatch.setattr("app.routers.settings.list_provider_models", fake_list_models)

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

        # Save distinct provider keys
        a_key = alice.post(
            "/api/v1/settings/api-key",
            json={"provider": "gemini", "api_key": "AQ.AliceSecretKey1111"},
        )
        assert a_key.status_code == 200
        b_key = bob.post(
            "/api/v1/settings/api-key",
            json={"provider": "gemini", "api_key": "AQ.BobSecretKey2222"},
        )
        assert b_key.status_code == 200

        assert alice.get("/api/v1/settings/api-key").json()["providers"][0]["masked_key"] == "AQ.A...1111"
        assert bob.get("/api/v1/settings/api-key").json()["providers"][0]["masked_key"] == "AQ.B...2222"

        # Alice creates a prescription for phone 9876543210
        a_rx = alice.post(
            "/api/v1/prescriptions",
            json=_rx_payload("9876543210", "Alice Patient", diagnosis="Hypertension"),
        )
        assert a_rx.status_code == 201
        a_rx_id = a_rx.json()["id"]

        # Bob cannot see, modify, or delete Alice's prescription or patient lookup
        assert bob.get("/api/v1/prescriptions").json() == []
        assert bob.get(f"/api/v1/prescriptions/{a_rx_id}").status_code == 404
        assert (
            bob.put(
                f"/api/v1/prescriptions/{a_rx_id}",
                json=_rx_payload("9876543210", "Hacked"),
            ).status_code
            == 404
        )
        assert bob.delete(f"/api/v1/prescriptions/{a_rx_id}").status_code == 404
        assert bob.get("/api/v1/patients").json() == []
        assert bob.get("/api/v1/patients/visits", params={"phone": "9876543210"}).status_code == 404

        # Bob creates an independent record for the SAME phone number
        b_rx = bob.post(
            "/api/v1/prescriptions",
            json=_rx_payload("9876543210", "Bob Patient", diagnosis="URTI"),
        )
        assert b_rx.status_code == 201

        a_visits = alice.get("/api/v1/patients/visits", params={"phone": "9876543210"}).json()
        b_visits = bob.get("/api/v1/patients/visits", params={"phone": "9876543210"}).json()
        assert a_visits["visit_count"] == 1
        assert a_visits["patient_name"] == "Alice Patient"
        assert b_visits["visit_count"] == 1
        assert b_visits["patient_name"] == "Bob Patient"

        # Legacy row with user_id IS NULL must NEVER leak to Alice or Bob
        with sqlite3.connect(str(isolated_env)) as conn:
            conn.execute(
                """
                INSERT INTO prescriptions (
                    user_id, patient_phone, patient_name, visit_date, diagnosis,
                    overall_confidence, medication_count, payload_json, created_at, updated_at
                )
                VALUES (NULL, '9876543210', 'Legacy Row', '2025-01-01', 'Legacy', 'high', 0, '{}', '2025-01-01', '2025-01-01')
                """
            )
            conn.commit()

        assert len(alice.get("/api/v1/prescriptions").json()) == 1
        assert len(bob.get("/api/v1/prescriptions").json()) == 1


def test_change_password_revokes_old_session_cookie(isolated_env) -> None:
    with TestClient(app) as client_old, TestClient(app) as client_active:
        reg = client_active.post(
            "/api/v1/auth/register",
            json={"username": "carol", "password": "OldPassword123!"},
        )
        assert reg.status_code == 201

        # Simulate a second device logged in with the old password
        login_old = client_old.post(
            "/api/v1/auth/login",
            json={"username": "carol", "password": "OldPassword123!"},
        )
        assert login_old.status_code == 200
        assert client_old.get("/api/v1/auth/me").status_code == 200

        # Active device changes password -> rotates session_version and refreshes cookie
        changed = client_active.post(
            "/api/v1/auth/change-password",
            json={
                "current_password": "OldPassword123!",
                "new_password": "NewPassword456!",
            },
        )
        assert changed.status_code == 200

        # Active device remains authenticated; old device cookie is revoked
        assert client_active.get("/api/v1/auth/me").status_code == 200
        revoked = client_old.get("/api/v1/auth/me")
        assert revoked.status_code == 401
        assert revoked.json()["code"] == "AUTH_REQUIRED"
