"""Server-side LLM env config, OpenRouter vision routing, and fallback retry tests."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from app.config import (
    get_fallback_llm_api_key,
    get_fallback_llm_base_url,
    get_fallback_llm_model,
    get_fallback_llm_provider,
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


def test_server_llm_defaults_and_openrouter_alias(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_PROVIDER", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_MODEL", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_API_KEY", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_BASE_URL", raising=False)

    assert get_llm_provider() == "openrouter"
    assert get_llm_model() == "nvidia/nemotron-3.5-super-vl:free"
    assert get_llm_base_url() == "https://openrouter.ai/api/v1"
    assert get_llm_api_key() == ""
    assert get_fallback_llm_model() == "google/gemma-4-26b-a4b-it:free"
    assert get_fallback_llm_provider() == "openrouter"
    assert get_fallback_llm_api_key() == ""
    assert get_fallback_llm_base_url() == "https://openrouter.ai/api/v1"
    assert get_fallback_llm_config() is None

    monkeypatch.setenv("OPENROUTER_API_KEY", "openrouter-alias-key-123456")
    assert get_llm_api_key() == "openrouter-alias-key-123456"
    primary = get_primary_llm_config()
    assert primary["provider"] == "openrouter"
    assert primary["model"] == "nvidia/nemotron-3.5-super-vl:free"
    assert primary["api_key"] == "openrouter-alias-key-123456"
    assert primary["base_url"] == "https://openrouter.ai/api/v1"

    fallback = get_fallback_llm_config()
    assert fallback is not None
    assert fallback["provider"] == "openrouter"
    assert fallback["api_key"] == "openrouter-alias-key-123456"
    assert fallback["model"] == "google/gemma-4-26b-a4b-it:free"
    assert fallback["base_url"] == "https://openrouter.ai/api/v1"

    monkeypatch.setenv("LLM_API_KEY", "primary-llm-key-abcdef")
    assert get_llm_api_key() == "primary-llm-key-abcdef"
    assert get_fallback_llm_api_key() == "primary-llm-key-abcdef"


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
async def test_openrouter_openai_compatible_vision_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}
    real_async_client = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["authorization"] = request.headers.get("authorization")
        captured["http_referer"] = request.headers.get("http-referer")
        captured["x_title"] = request.headers.get("x-title")
        captured["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": _rx_json()}, "finish_reason": "stop"}]},
        )

    def factory(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)
    monkeypatch.delenv("APP_URL", raising=False)

    result = await extract_prescription(
        image_b64="ZmFrZS1pbWFnZQ==",
        mime_type="image/jpeg",
        provider="openrouter",
        api_key="openrouter-test-key-123456",
        model="nvidia/nemotron-3.5-super-vl:free",
        base_url="https://openrouter.ai/api/v1",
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
    assert captured["url"] == "https://openrouter.ai/api/v1/chat/completions"
    assert captured["authorization"] == "Bearer openrouter-test-key-123456"
    assert captured["http_referer"] == "https://dococr.vercel.app"
    assert captured["x_title"] == "SukhSaans"
    body = captured["body"]
    assert body["model"] == "nvidia/nemotron-3.5-super-vl:free"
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
    monkeypatch.setenv("LLM_PROVIDER", "openrouter")
    monkeypatch.setenv("LLM_MODEL", "nvidia/nemotron-3.5-super-vl:free")
    monkeypatch.setenv("LLM_API_KEY", "primary-llm-key-abcdef")
    monkeypatch.setenv("LLM_BASE_URL", "https://openrouter.ai/api/v1")
    monkeypatch.delenv("FALLBACK_LLM_PROVIDER", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_MODEL", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_API_KEY", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_BASE_URL", raising=False)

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
        if kwargs["model"] == "nvidia/nemotron-3.5-super-vl:free":
            raise LLMProviderError(404, "Model unavailable")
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
    assert [call["model"] for call in calls] == [
        "nvidia/nemotron-3.5-super-vl:free",
        "google/gemma-4-26b-a4b-it:free",
    ]
    assert calls[0]["provider"] == "openrouter"
    assert calls[1]["provider"] == "openrouter"
    assert calls[0]["api_key"] == "primary-llm-key-abcdef"
    assert calls[1]["api_key"] == "primary-llm-key-abcdef"
    assert calls[1]["base_url"] == "https://openrouter.ai/api/v1"


@pytest.mark.asyncio
async def test_fallback_is_not_used_for_non_transient_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LLM_API_KEY", "primary-llm-key-abcdef")
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_PROVIDER", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_API_KEY", raising=False)

    calls: list[str] = []

    async def fake_extract_with_meta(**kwargs: Any):
        calls.append(str(kwargs["model"]))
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
    assert calls == ["nvidia/nemotron-3.5-super-vl:free"]


def test_gemini_provider_config_ignores_openrouter_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    monkeypatch.delenv("LLM_MODEL", raising=False)
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setenv("LLM_BASE_URL", "https://openrouter.ai/api/v1")

    assert get_llm_provider() == "gemini"
    assert get_llm_model() == "gemini-2.5-flash"
    assert get_llm_base_url() == "https://generativelanguage.googleapis.com/v1beta"
    assert get_llm_api_key() == ""

    monkeypatch.setenv("GEMINI_API_KEY", "AQ.GeminiAliasKey123456")
    assert get_llm_api_key() == "AQ.GeminiAliasKey123456"
    primary = get_primary_llm_config()
    assert primary["provider"] == "gemini"
    assert primary["model"] == "gemini-2.5-flash"
    assert primary["api_key"] == "AQ.GeminiAliasKey123456"
    assert primary["base_url"] == "https://generativelanguage.googleapis.com/v1beta"

    monkeypatch.setenv("LLM_API_KEY", "AQ.PrimaryGeminiKey123")
    assert get_llm_api_key() == "AQ.PrimaryGeminiKey123"


@pytest.mark.asyncio
async def test_gemini_native_generate_content_uses_goog_api_key_header(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}
    real_async_client = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["goog_key"] = request.headers.get("x-goog-api-key")
        captured["authorization"] = request.headers.get("authorization")
        captured["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": _rx_json()}]}}]},
        )

    def factory(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)

    result = await extract_prescription(
        image_b64="ZmFrZS1pbWFnZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AQ.NativeGeminiKey123456",
        model="gemini-2.5-flash",
        base_url="https://openrouter.ai/api/v1",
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
    assert captured["url"] == (
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
    )
    assert "key=" not in captured["url"]
    assert captured["goog_key"] == "AQ.NativeGeminiKey123456"
    assert captured["authorization"] is None
    body = captured["body"]
    assert body["systemInstruction"] == {
        "parts": [{"text": body["systemInstruction"]["parts"][0]["text"]}]
    }
    assert "<spelling_memory_data>" in body["systemInstruction"]["parts"][0]["text"]
    parts = body["contents"][0]["parts"]
    assert parts[1]["inlineData"] == {"mimeType": "image/jpeg", "data": "ZmFrZS1pbWFnZQ=="}
    assert body["generationConfig"]["temperature"] == 0.1
    assert body["generationConfig"]["responseMimeType"] == "application/json"
    assert body["generationConfig"]["maxOutputTokens"] == 4096
    assert body["generationConfig"]["thinkingConfig"] == {"thinkingLevel": "low"}
    assert "thinkingBudget" not in body["generationConfig"]
    assert "thinkingBudget" not in body["generationConfig"]["thinkingConfig"]


@pytest.mark.asyncio
async def test_gemini_falls_back_to_fallback_model_on_transient_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    monkeypatch.setenv("LLM_MODEL", "gemini-2.5-flash")
    monkeypatch.setenv("LLM_API_KEY", "AQ.PrimaryGeminiKey123")
    monkeypatch.setenv("LLM_BASE_URL", "https://openrouter.ai/api/v1")
    monkeypatch.setenv("FALLBACK_LLM_PROVIDER", "gemini")
    monkeypatch.setenv("FALLBACK_LLM_MODEL", "gemini-2.5-pro")
    monkeypatch.delenv("FALLBACK_LLM_API_KEY", raising=False)
    monkeypatch.delenv("FALLBACK_LLM_BASE_URL", raising=False)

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
        if kwargs["model"] == "gemini-2.5-flash":
            raise LLMProviderError(429, "Rate limit reached")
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
    assert [call["model"] for call in calls] == ["gemini-2.5-flash", "gemini-2.5-pro"]
    assert calls[0]["provider"] == "gemini"
    assert calls[1]["provider"] == "gemini"
    assert calls[0]["api_key"] == "AQ.PrimaryGeminiKey123"
    assert calls[1]["api_key"] == "AQ.PrimaryGeminiKey123"
    assert calls[1]["base_url"] == "https://generativelanguage.googleapis.com/v1beta"


def test_gemini_thinking_level_defaults_to_low(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.config import get_gemini_thinking_level, resolve_gemini_thinking_level

    monkeypatch.delenv("GEMINI_THINKING_LEVEL", raising=False)
    assert get_gemini_thinking_level() == "LOW"
    assert resolve_gemini_thinking_level("gemini-helium") == "LOW"
    assert resolve_gemini_thinking_level("gemini-4-hydrogen") == "LOW"


@pytest.mark.asyncio
async def test_gemini_sends_thinking_level_and_maps_minimal_on_hydrogen(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: list[dict[str, Any]] = []
    real_async_client = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": _rx_json()}]}}]},
        )

    def factory(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)
    monkeypatch.setenv("GEMINI_THINKING_LEVEL", "MINIMAL")

    helium = await extract_prescription(
        image_b64="ZmFrZS1pbWFnZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AQ.NativeGeminiKey123456",
        model="gemini-helium",
    )
    hydrogen = await extract_prescription(
        image_b64="ZmFrZS1pbWFnZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AQ.NativeGeminiKey123456",
        model="gemini-4-hydrogen",
    )
    assert helium.medications[0].name == "Dolo 650"
    assert hydrogen.medications[0].name == "Dolo 650"
    helium_cfg = captured[0]["generationConfig"]
    hydrogen_cfg = captured[1]["generationConfig"]
    assert helium_cfg["thinkingConfig"]["thinkingLevel"] == "minimal"
    assert hydrogen_cfg["thinkingConfig"]["thinkingLevel"] == "low"
    assert "thinkingBudget" not in helium_cfg
    assert "thinkingBudget" not in hydrogen_cfg
    assert "thinkingBudget" not in helium_cfg["thinkingConfig"]
    assert "thinkingBudget" not in hydrogen_cfg["thinkingConfig"]
    assert helium_cfg["maxOutputTokens"] == 4096
    assert hydrogen_cfg["maxOutputTokens"] == 4096
