"""Unit tests for security hardening, key sanitization, SSRF guard, PIN lock, and edge cases."""

from __future__ import annotations

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import app, reset_rate_limiter
from app.security import sanitize_and_validate_api_key, validate_base_url
from app.services.llm_router import LLMProviderError, extract_prescription


@pytest.fixture
def api_client(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "test_security.db"))
    monkeypatch.setenv("FERNET_KEY", "")
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    reset_rate_limiter()
    with TestClient(app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={"username": "sec_user", "password": "TestPassword123!"},
        )
        assert reg.status_code == 201
        yield client


def test_key_sanitization_handles_aq_aiza_quotes_and_wrong_provider() -> None:
    assert sanitize_and_validate_api_key("gemini", '  "AQ.AbcDef1234567890"\u200b ') == "AQ.AbcDef1234567890"
    assert sanitize_and_validate_api_key("gemini", "'AIzaSyTest1234567890'") == "AIzaSyTest1234567890"

    with pytest.raises(ValueError, match="URL"):
        sanitize_and_validate_api_key("gemini", "https://aistudio.google.com/apikey")

    with pytest.raises(ValueError, match="whitespace"):
        sanitize_and_validate_api_key("gemini", "AIzaSyBad Key With Spaces")

    with pytest.raises(ValueError, match="Anthropic"):
        sanitize_and_validate_api_key("gemini", "sk-ant-api03-1234567890abcdef")

    with pytest.raises(ValueError, match="OpenRouter"):
        sanitize_and_validate_api_key("openai", "sk-or-v1-1234567890abcdef")

    with pytest.raises(ValueError, match="Gemini"):
        sanitize_and_validate_api_key("openai", "AQ.AbcDef1234567890")

    with pytest.raises(ValueError, match="OpenAI"):
        sanitize_and_validate_api_key("gemini", "sk-proj-1234567890abcdef")


def test_verify_before_save_preserves_existing_valid_key(
    api_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def good_list(provider: str, api_key: str, base_url: str | None = None):
        return [{"id": "gemini-2.5-flash", "display_name": "Gemini 2.5 Flash"}]

    monkeypatch.setattr("app.routers.settings.list_provider_models", good_list)

    save_ok = api_client.post(
        "/api/v1/settings/api-key",
        json={"provider": "gemini", "api_key": "AQ.ValidOriginalKey12345", "set_active": True},
    )
    assert save_ok.status_code == 200
    assert save_ok.json()["masked_key"] == "AQ.V...2345"
    assert save_ok.json()["models"] == [
        {"id": "gemini-2.5-flash", "display_name": "Gemini 2.5 Flash"}
    ]

    async def bad_list(provider: str, api_key: str, base_url: str | None = None):
        raise LLMProviderError(401, "Invalid or unauthorized API key for provider")

    monkeypatch.setattr("app.routers.settings.list_provider_models", bad_list)

    save_bad = api_client.post(
        "/api/v1/settings/api-key",
        json={"provider": "gemini", "api_key": "AQ.InvalidReplacement999", "set_active": True},
    )
    assert save_bad.status_code == 401

    get_res = api_client.get("/api/v1/settings/api-key")
    assert get_res.status_code == 200
    assert get_res.json()["providers"][0]["masked_key"] == "AQ.V...2345"


def test_delete_api_key_removes_stored_key(
    api_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_list(provider: str, api_key: str, base_url: str | None = None):
        return [{"id": "gemini-2.5-flash", "display_name": "Gemini 2.5 Flash"}]

    monkeypatch.setattr("app.routers.settings.list_provider_models", fake_list)

    api_client.post(
        "/api/v1/settings/api-key",
        json={"provider": "gemini", "api_key": "AIzaSyDeleteMeKey12345", "set_active": True},
    )

    del_res = api_client.delete("/api/v1/settings/api-key/gemini")
    assert del_res.status_code == 200
    assert del_res.json() == {"deleted": True, "provider": "gemini"}

    get_res = api_client.get("/api/v1/settings/api-key")
    assert get_res.status_code == 200
    assert get_res.json()["providers"] == []


@pytest.mark.parametrize(
    "bad_url",
    [
        "http://openrouter.ai/api/v1",
        "https://127.0.0.1/v1",
        "https://169.254.169.254/latest",
        "https://localhost:8000",
        "https://user:pass@openrouter.ai/api/v1",
    ],
)
def test_ssrf_guard_rejects_unsafe_urls_and_accepts_public_https(
    api_client: TestClient,
    bad_url: str,
) -> None:
    with pytest.raises(ValueError, match="public HTTPS"):
        validate_base_url(bad_url)

    res = api_client.post(
        "/api/v1/settings/models",
        json={"provider": "openrouter", "base_url": bad_url},
    )
    assert res.status_code == 400
    assert "public HTTPS" in res.json()["detail"]

    assert validate_base_url("https://openrouter.ai/api/v1") == "https://openrouter.ai/api/v1"


def test_registration_code_enforces_invite_only_signup(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DB_PATH", str(tmp_path / "test_invite.db"))
    monkeypatch.setenv("FERNET_KEY", "")
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("REGISTRATION_CODE", "4829")
    reset_rate_limiter()

    with TestClient(app) as client:
        health = client.get("/api/v1/health")
        assert health.status_code == 200
        assert health.json() == {
            "status": "ok",
            "auth_mode": "accounts",
            "registration_code_required": True,
            "ephemeral_storage_warning": False,
            "persistence_issues": [],
        }

        missing = client.post(
            "/api/v1/auth/register",
            json={"username": "invited", "password": "StrongPassword123!"},
        )
        assert missing.status_code == 403

        wrong = client.post(
            "/api/v1/auth/register",
            json={
                "username": "invited",
                "password": "StrongPassword123!",
                "invite_code": "0000",
            },
        )
        assert wrong.status_code == 403

        ok = client.post(
            "/api/v1/auth/register",
            json={
                "username": "invited",
                "password": "StrongPassword123!",
                "invite_code": "4829",
            },
        )
        assert ok.status_code == 201
        assert ok.json()["username"] == "invited"


def test_security_and_nocache_headers_present(api_client: TestClient) -> None:
    res = api_client.get("/api/v1/settings/api-key")
    assert res.status_code == 200
    assert res.headers.get("x-content-type-options") == "nosniff"
    assert res.headers.get("x-frame-options") == "DENY"
    assert res.headers.get("referrer-policy") == "no-referrer"
    assert "camera=(self)" in (res.headers.get("permissions-policy") or "")
    assert "no-store" in (res.headers.get("cache-control") or "")


@pytest.mark.asyncio
async def test_429_limit_zero_returns_free_tier_quota_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_async_client = httpx.AsyncClient
    transport = httpx.MockTransport(
        lambda _req: httpx.Response(
            429,
            json={"error": {"message": "Quota exceeded: free_tier metric limit: 0"}},
        )
    )

    def factory(*args, **kwargs):
        kwargs["transport"] = transport
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)

    with pytest.raises(LLMProviderError) as exc_info:
        await extract_prescription(
            image_b64="ZmFrZQ==",
            mime_type="image/jpeg",
            provider="gemini",
            api_key="AQ.QuotaZeroTestKey1234",
            model="gemini-2.5-pro",
        )
    assert exc_info.value.status_code == 429
    assert "limit: 0" in exc_info.value.detail
    assert "free tier" in exc_info.value.detail.lower()
