"""Server-side LLM env config, DeepSeek vision routing, and fallback retry tests."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from app.config import (
    get_fallback_llm_api_key,
    get_llm_api_key,
    get_llm_base_url,
    get_llm_model,
    get_llm_provider,
    get_missing_hard_requirements,
)
from app.schemas import PrescriptionExtractionResponse
from app.services.llm_router import (
    LLMProviderError,
    extract_prescription,
    extract_with_configured_llm,
    get_fallback_llm_config,
    get_primary_llm_config,
)


def _rx_json() -> str:
    return json.dumps(
        {
            "raw_transcription": "",
            "overall_confidence": "high",
            "doctor_info": {},
            "patient": {"name": "Test Patient", "date": "2026-12-30"},
            "clinical": {"vitals_and_complaints": "", "diagnosis": "Checkup"},
            "medications": [{"name": "Dolo 650"}],
            "investigations_ordered": [],
            "advice_and_followup": "",
            "unclear_or_missed_notes": [],
        }
    )


def test_server_llm_defaults_and_deepseek_alias(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_API_KEY", raising=False)

    assert get_llm_provider() == "deepseek"
    assert get_llm_model() == "deepseek-flash"
    assert get_llm_base_url() == "https://api.deepseek.com/v1"
    assert get_llm_api_key() == ""
    assert get_fallback_llm_api_key() == ""
    assert get_fallback_llm_config() is None

    monkeypatch.setenv("DEEPSEEK_API_KEY", "deepseek-alias-key-123456")
    assert get_llm_api_key() == "deepseek-alias-key-123456"
    primary = get_primary_llm_config()
    assert primary["provider"] == "deepseek"
    assert primary["model"] == "deepseek-flash"
    assert primary["api_key"] == "deepseek-alias-key-123456"
    assert primary["base_url"] == "https://api.deepseek.com/v1"

    monkeypatch.setenv("LLM_API_KEY", "primary-llm-key-abcdef")
    assert get_llm_api_key() == "primary-llm-key-abcdef"


def test_strict_prod_does_not_require_fernet_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STRICT_PROD_MODE", "1")
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://demo-org.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "valid-token")
    monkeypatch.setenv("AUTH_SECRET", "strict-prod-auth-secret-32chars!!")
    monkeypatch.setenv("REGISTRATION_CODE", "invite-strict")
    monkeypatch.delenv("FERNET_KEY", raising=False)

    missing = get_missing_hard_requirements()
    assert missing == []
    assert all("FERNET_KEY" not in item for item in missing)


@pytest.mark.asyncio
async def test_deepseek_flash_openai_compatible_vision_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}
    real_async_client = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["authorization"] = request.headers.get("authorization")
        captured["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": _rx_json()}, "finish_reason": "stop"}]},
        )

    def factory(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)

    result = await extract_prescription(
        image_b64="ZmFrZS1pbWFnZQ==",
        mime_type="image/jpeg",
        provider="deepseek",
        api_key="deepseek-test-key-123456",
        model="deepseek-flash",
        base_url="https://api.deepseek.com/v1",
        corrections=[
            {
                "field_type": "medication",
                "wrong_text": "Pantocidx",
                "corrected_text": "Pantocid",
            }
        ],
    )
    assert isinstance(result, PrescriptionExtractionResponse)
    assert result.medications[0].name == "Dolo 650"
    assert captured["url"] == "https://api.deepseek.com/v1/chat/completions"
    assert captured["authorization"] == "Bearer deepseek-test-key-123456"
    body = captured["body"]
    assert body["model"] == "deepseek-flash"
    messages = body["messages"]
    assert messages[0]["role"] == "system"
    assert "<spelling_memory_data>" in messages[0]["content"]
    user_content = messages[1]["content"]
    assert isinstance(user_content, list)
    assert user_content[1]["type"] == "image_url"
    assert user_content[1]["image_url"]["url"].startswith("data:image/jpeg;base64,")


@pytest.mark.asyncio
async def test_fallback_retries_once_on_transient_primary_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "deepseek")
    monkeypatch.setenv("LLM_MODEL", "deepseek-flash")
    monkeypatch.setenv("LLM_API_KEY", "primary-llm-key-abcdef")
    monkeypatch.setenv("LLM_BASE_URL", "https://api.deepseek.com/v1")
    monkeypatch.setenv("FALLBACK_LLM_PROVIDER", "openai")
    monkeypatch.setenv("FALLBACK_LLM_MODEL", "gpt-4o")
    monkeypatch.setenv("FALLBACK_LLM_API_KEY", "fallback-llm-key-abcdef")
    monkeypatch.setenv("FALLBACK_LLM_BASE_URL", "https://api.openai.com/v1")

    calls: list[dict[str, Any]] = []

    async def fake_extract_with_meta(**kwargs: Any):
        calls.append(
            {
                "provider": kwargs["provider"],
                "api_key": kwargs["api_key"],
                "model": kwargs["model"],
                "base_url": kwargs["base_url"],
            }
        )
        if kwargs["provider"] == "deepseek":
            raise LLMProviderError(503, "Provider is temporarily overloaded")
        return (
            PrescriptionExtractionResponse.model_validate({"medications": [{"name": "Dolo 650"}]}),
            False,
        )

    monkeypatch.setattr(
        "app.services.llm_router.extract_prescription_with_meta",
        fake_extract_with_meta,
    )

    result, repair_retried = await extract_with_configured_llm(
        image_b64="ZmFrZS1pbWFnZQ==",
        mime_type="image/jpeg",
        read_mode="deep",
    )
    assert repair_retried is False
    assert result.medications[0].name == "Dolo 650"
    assert [call["provider"] for call in calls] == ["deepseek", "openai"]
    assert calls[0]["api_key"] == "primary-llm-key-abcdef"
    assert calls[1]["api_key"] == "fallback-llm-key-abcdef"
    assert calls[1]["model"] == "gpt-4o"


@pytest.mark.asyncio
async def test_fallback_is_not_used_for_non_transient_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LLM_API_KEY", "primary-llm-key-abcdef")
    monkeypatch.setenv("FALLBACK_LLM_API_KEY", "fallback-llm-key-abcdef")
    monkeypatch.setenv("FALLBACK_LLM_PROVIDER", "openai")

    calls: list[str] = []

    async def fake_extract_with_meta(**kwargs: Any):
        calls.append(kwargs["provider"])
        raise LLMProviderError(401, "Invalid or unauthorized API key for provider")

    monkeypatch.setattr(
        "app.services.llm_router.extract_prescription_with_meta",
        fake_extract_with_meta,
    )

    with pytest.raises(LLMProviderError) as exc_info:
        await extract_with_configured_llm(
            image_b64="ZmFrZS1pbWFnZQ==",
            mime_type="image/jpeg",
        )
    assert exc_info.value.status_code == 401
    assert calls == ["deepseek"]
