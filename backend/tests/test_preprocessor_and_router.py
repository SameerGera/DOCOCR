"""Unit tests for RGB-preserving preprocessor and multi-provider LLM router."""

from __future__ import annotations

import json
from io import BytesIO
from typing import Any

import httpx
import pytest
from PIL import Image, ImageDraw

from app.schemas import PrescriptionExtractionResponse
from app.services.llm_router import (
    LLMProviderError,
    extract_prescription,
    reset_model_feature_flags,
)
from app.services.preprocessor import ImageValidationError, preprocess_image


@pytest.fixture(autouse=True)
def _reset_llm_model_cache() -> None:
    reset_model_feature_flags()


def _opd_fixture() -> dict[str, Any]:
    return {
        "raw_transcription": (
            "City Diabetes Clinic\n"
            "Dr. A. Mehta (Reg: DMC-4412)\n"
            "Patient: Rajesh Kumar 54/M Date: 2026-12-30\n"
            "BP 132/84, RBS 194 mg/dL, c/o fatigue\n"
            "Dx: T2DM\n"
            "Tab Glycomet 500mg 1-0-1 PC x 30d\n"
            "Tab Atorva 10mg 0-0-1 HS x 30d\n"
            "Inv: HbA1c, Lipid profile\n"
            "Adv: Diabetic diet, RBS monitoring at home"
        ),
        "overall_confidence": "medium",
        "doctor_info": {
            "doctor_name": "Dr. A. Mehta",
            "clinic_name": "City Diabetes Clinic",
            "registration_no": "DMC-4412",
        },
        "patient": {
            "name": "Rajesh Kumar",
            "age_sex": "54/M",
            "date": "2026-12-30",
        },
        "clinical": {
            "vitals_and_complaints": "BP 132/84, RBS 194 mg/dL, c/o fatigue",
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
                "instructions": "After meals",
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
                "uncertainty_note": "Strength digit smudged; verify 10 mg vs 20 mg.",
            },
        ],
        "investigations_ordered": ["HbA1c", "Lipid profile"],
        "advice_and_followup": "Diabetic diet\nRBS monitoring at home",
        "unclear_or_missed_notes": ["Confirm Atorva strength with prescribing doctor."],
    }


def _make_rgb_png(width: int, height: int) -> bytes:
    img = Image.new("RGB", (width, height), (250, 248, 240))
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 0, width, max(10, height // 12)], fill=(190, 30, 30))
    draw.line([(20, height // 2), (width - 20, height // 2)], fill=(20, 60, 210), width=6)
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _install_mock_httpx(monkeypatch: pytest.MonkeyPatch, handler) -> None:
    real_async_client = httpx.AsyncClient
    transport = httpx.MockTransport(handler)

    def factory(*args, **kwargs):
        kwargs["transport"] = transport
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)


def test_preprocessor_resizes_3000x2000_rgb_preserving_aspect_and_mode() -> None:
    raw = _make_rgb_png(3000, 2000)
    out_bytes, mime_type, b64_str = preprocess_image(raw, "image/png")

    assert mime_type == "image/jpeg"
    assert len(b64_str) > 0
    with Image.open(BytesIO(out_bytes)) as img:
        assert img.mode == "RGB"
        assert max(img.size) == 1280
        assert img.size == (1280, 853)


def test_preprocessor_rejects_oversized_payload_413() -> None:
    oversized = b"\x00" * (15 * 1024 * 1024 + 1)
    with pytest.raises(ImageValidationError) as exc_info:
        preprocess_image(oversized, "image/jpeg")
    assert exc_info.value.status_code == 413


def test_preprocessor_rejects_corrupted_bytes_422() -> None:
    with pytest.raises(ImageValidationError) as exc_info:
        preprocess_image(b"not-a-valid-image", "image/jpeg")
    assert exc_info.value.status_code == 422


@pytest.mark.asyncio
async def test_markdown_fenced_json_validates_cleanly(monkeypatch: pytest.MonkeyPatch) -> None:
    fixture = _opd_fixture()
    fenced = f"```json\n{json.dumps(fixture)}\n```"
    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        captured["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": fenced}]}}]},
        )

    _install_mock_httpx(monkeypatch, handler)
    secret_key = "AIzaSyUnitTestSecretKey123456789"
    result = await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key=secret_key,
    )

    assert isinstance(result, PrescriptionExtractionResponse)
    assert result.patient.name == "Rajesh Kumar"
    assert result.medications[0].name == "Glycomet"
    assert result.medications[1].needs_review is True
    assert "key=" not in captured["url"]
    assert captured["headers"].get("x-goog-api-key") == secret_key
    gen_config = captured["body"].get("generationConfig", {})
    assert "temperature" not in gen_config
    assert "thinking_budget" not in gen_config


@pytest.mark.asyncio
async def test_malformed_json_triggers_single_repair_retry_and_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixture = _opd_fixture()
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": "{broken json"}}]},
            )
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": json.dumps(fixture)}}]},
        )

    _install_mock_httpx(monkeypatch, handler)
    result = await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="openai",
        api_key="sk-test-repair-retry-key-12345",
    )

    assert calls == 2
    assert result.patient.name == "Rajesh Kumar"


@pytest.mark.asyncio
async def test_double_malformed_json_raises_422(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "still not json"}}]},
        )

    _install_mock_httpx(monkeypatch, handler)
    with pytest.raises(LLMProviderError) as exc_info:
        await extract_prescription(
            image_b64="ZmFrZQ==",
            mime_type="image/jpeg",
            provider="openai",
            api_key="sk-test-double-bad-key-12345",
        )

    assert calls == 2
    assert exc_info.value.status_code == 422


@pytest.mark.asyncio
@pytest.mark.parametrize("upstream_status", [401, 429])
async def test_upstream_error_mapping_and_secret_redaction(
    monkeypatch: pytest.MonkeyPatch,
    upstream_status: int,
) -> None:
    secret_key = "sk-super-secret-do-not-leak-987654"

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            upstream_status,
            json={"error": {"message": f"Rejected token {secret_key}"}},
        )

    _install_mock_httpx(monkeypatch, handler)
    with pytest.raises(LLMProviderError) as exc_info:
        await extract_prescription(
            image_b64="ZmFrZQ==",
            mime_type="image/jpeg",
            provider="openai",
            api_key=secret_key,
        )

    assert exc_info.value.status_code == upstream_status
    assert secret_key not in exc_info.value.detail


@pytest.mark.asyncio
async def test_list_gemini_models_strips_prefix_and_filters_utility_models(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.llm_router import list_provider_models, pick_recommended_model

    captured: dict[str, Any] = {}
    secret_key = "AIzaSyGeminiModelsTestKey123"

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        return httpx.Response(
            200,
            json={
                "models": [
                    {
                        "name": "models/text-embedding-004",
                        "displayName": "Text Embedding 004",
                        "supportedGenerationMethods": ["embedContent"],
                    },
                    {
                        "name": "models/imagen-3.0-generate-002",
                        "displayName": "Imagen 3",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-2.5-pro",
                        "displayName": "Gemini 2.5 Pro",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-2.5-flash-lite",
                        "displayName": "Gemini 2.5 Flash-Lite",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-2.5-flash",
                        "displayName": "Gemini 2.5 Flash",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                ]
            },
        )

    _install_mock_httpx(monkeypatch, handler)
    models = await list_provider_models("gemini", secret_key)

    assert "key=" not in captured["url"]
    assert captured["headers"].get("x-goog-api-key") == secret_key
    ids = [m["id"] for m in models]
    assert "text-embedding-004" not in ids
    assert "imagen-3.0-generate-002" not in ids
    assert ids[:2] == ["gemini-2.5-flash", "gemini-2.5-pro"]
    assert models[0]["display_name"] == "Gemini 2.5 Flash"
    assert pick_recommended_model("gemini", models) == "gemini-2.5-flash"


@pytest.mark.asyncio
async def test_list_openrouter_models_filters_to_image_modality(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.llm_router import list_provider_models

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "meta-llama/text-only",
                        "name": "Text Only Model",
                        "architecture": {"input_modalities": ["text"]},
                    },
                    {
                        "id": "google/gemini-2.5-flash",
                        "name": "Google: Gemini 2.5 Flash",
                        "architecture": {"input_modalities": ["text", "image"]},
                    },
                    {
                        "id": "openai/gpt-4o",
                        "name": "OpenAI: GPT-4o",
                        "architecture": {"input_modalities": ["text", "image"]},
                    },
                ]
            },
        )

    _install_mock_httpx(monkeypatch, handler)
    models = await list_provider_models("openrouter", "")
    assert [m["id"] for m in models] == ["google/gemini-2.5-flash", "openai/gpt-4o"]
    assert models[0]["display_name"] == "Google: Gemini 2.5 Flash"


@pytest.mark.asyncio
async def test_list_anthropic_models_sorted_newest_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.llm_router import list_provider_models

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("anthropic-version") == "2023-06-01"
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "claude-3-5-sonnet-20241022",
                        "display_name": "Claude 3.5 Sonnet",
                        "created_at": "2024-10-22T00:00:00Z",
                    },
                    {
                        "id": "claude-sonnet-4-5-20250929",
                        "display_name": "Claude Sonnet 4.5",
                        "created_at": "2025-09-29T00:00:00Z",
                    },
                ]
            },
        )

    _install_mock_httpx(monkeypatch, handler)
    models = await list_provider_models("anthropic", "sk-ant-test")
    assert [m["id"] for m in models] == [
        "claude-sonnet-4-5-20250929",
        "claude-3-5-sonnet-20241022",
    ]
    assert models[0]["display_name"] == "Claude Sonnet 4.5"


@pytest.mark.asyncio
async def test_list_gemini_models_filters_image_omni_customtools_argon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.llm_router import list_provider_models

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "models": [
                    {
                        "name": "models/gemini-3.1-flash-image",
                        "displayName": "Nano Banana Flash Image",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-3-pro-image",
                        "displayName": "Nano Banana Pro Image",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-omni-1.2-flash",
                        "displayName": "Gemini Omni 1.2",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-3.1-pro-preview-customtools",
                        "displayName": "Gemini 3.1 Pro Custom Tools",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-4-argon",
                        "displayName": "Gemini 4 Argon",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-2.5-pro",
                        "displayName": "Gemini 2.5 Pro",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-2.5-flash",
                        "displayName": "Gemini 2.5 Flash",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-3.8-flash",
                        "displayName": "Gemini 3.8 Flash",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                ]
            },
        )

    _install_mock_httpx(monkeypatch, handler)
    models = await list_provider_models("gemini", "AIzaSyFilterTest")
    ids = [m["id"] for m in models]
    assert ids == ["gemini-3.8-flash", "gemini-2.5-flash", "gemini-2.5-pro"]


@pytest.mark.asyncio
async def test_gemini_fast_mode_thinking_config_and_no_raw_transcription_prompt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_bodies: list[dict[str, Any]] = []
    compact_json = json.dumps({"medications": [{"name": "Dolo 650"}]})

    def handler(request: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": compact_json}]}}]},
        )

    _install_mock_httpx(monkeypatch, handler)
    await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSyFastTestKey",
        model="gemini-2.5-flash",
        read_mode="fast",
    )
    await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSyFastTestKey",
        model="gemini-2.5-flash",
        read_mode="deep",
    )
    await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSyFastTestKey",
        model="gemini-3.8-flash",
        read_mode="fast",
    )
    await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSyFastTestKey",
        model="gemini-3.8-flash",
        read_mode="deep",
    )

    cfg_25_fast = captured_bodies[0]["generationConfig"]
    assert cfg_25_fast["thinkingConfig"] == {"thinkingBudget": 0}
    assert cfg_25_fast["maxOutputTokens"] == 4096
    assert cfg_25_fast["responseMimeType"] == "application/json"
    assert "responseJsonSchema" not in cfg_25_fast
    sys_fast = captured_bodies[0]["systemInstruction"]["parts"][0]["text"]
    assert "OMIT `raw_transcription`" in sys_fast
    assert "UHID" in sys_fast
    assert "DD/MM/YYYY" in sys_fast
    assert "1-0-0" in sys_fast
    assert "follow_up" in sys_fast

    cfg_25_deep = captured_bodies[1]["generationConfig"]
    assert cfg_25_deep["thinkingConfig"] == {"thinkingBudget": 1024}
    assert cfg_25_deep["maxOutputTokens"] == 8192
    assert "responseJsonSchema" not in cfg_25_deep

    cfg_38_fast = captured_bodies[2]["generationConfig"]
    assert cfg_38_fast["thinkingConfig"] == {"thinkingLevel": "minimal"}
    assert cfg_38_fast["maxOutputTokens"] == 4096
    assert "responseJsonSchema" not in cfg_38_fast

    cfg_38_deep = captured_bodies[3]["generationConfig"]
    assert cfg_38_deep["thinkingConfig"] == {"thinkingLevel": "low"}
    assert cfg_38_deep["maxOutputTokens"] == 8192
    assert "responseJsonSchema" not in cfg_38_deep
    sys_deep = captured_bodies[3]["systemInstruction"]["parts"][0]["text"]
    assert "write `raw_transcription` FIRST" in sys_deep


@pytest.mark.asyncio
async def test_gemini_sse_stream_concatenates_chunks_and_skips_thoughts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sse_payload = (
        'data: {"candidates":[{"content":{"parts":[{"text":"hidden chain","thought":true}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"text":"{\\"patient\\":{\\"name\\":\\"Anita\\"},"}]}}]}\n\n'
        'data: {"candidates":[{"content":{"parts":[{"text":"\\"medications\\":[{\\"name\\":\\"Azithral\\"}]}"}]}}]}\n\n'
        "data: [DONE]\n\n"
    )

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse_payload.encode("utf-8"),
        )

    _install_mock_httpx(monkeypatch, handler)
    result = await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSySSETestKey",
        model="gemini-2.5-flash",
        read_mode="fast",
    )
    assert result.patient.name == "Anita"
    assert result.medications[0].name == "Azithral"


@pytest.mark.asyncio
async def test_gemini_thinking_level_fallback_minimal_to_low_to_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempts: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        attempts.append(dict(body.get("generationConfig", {})))
        if len(attempts) <= 2:
            return httpx.Response(
                400,
                json={"error": {"message": "thinkingConfig is not supported for this model"}},
            )
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": '{"medications":[{"name":"Crocin"}]}'}]}}]},
        )

    _install_mock_httpx(monkeypatch, handler)
    result = await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSyFallbackTestKey",
        model="gemini-3.8-flash",
        read_mode="fast",
    )
    assert result.medications[0].name == "Crocin"
    assert attempts[0]["thinkingConfig"] == {"thinkingLevel": "minimal"}
    assert attempts[1]["thinkingConfig"] == {"thinkingLevel": "low"}
    assert "thinkingConfig" not in attempts[2]


@pytest.mark.asyncio
async def test_timeout_raises_504(monkeypatch: pytest.MonkeyPatch) -> None:
    import logging

    logged: list[str] = []

    class _ListHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            logged.append(record.getMessage())

    llm_logger = logging.getLogger("app.services.llm_router")
    handler = _ListHandler()
    llm_logger.addHandler(handler)
    try:
        def timeout_handler(_request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("timed out")

        _install_mock_httpx(monkeypatch, timeout_handler)
        with pytest.raises(LLMProviderError) as fast_exc:
            await extract_prescription(
                image_b64="ZmFrZQ==",
                mime_type="image/jpeg",
                provider="gemini",
                api_key="AIzaSyTimeoutKey",
                model="gemini-3.8-flash",
                read_mode="fast",
                req_id="req12345",
            )
        assert fast_exc.value.status_code == 504
        assert "(fast," in fast_exc.value.detail
        assert "waiting_headers" in fast_exc.value.detail or "streaming_body" in fast_exc.value.detail
        assert "[ref:req12345]" in fast_exc.value.detail
        assert "Switch to Fast mode" not in fast_exc.value.detail

        with pytest.raises(LLMProviderError) as deep_exc:
            await extract_prescription(
                image_b64="ZmFrZQ==",
                mime_type="image/jpeg",
                provider="gemini",
                api_key="AIzaSyTimeoutKey",
                model="gemini-3.8-flash",
                read_mode="deep",
                req_id="req67890",
            )
        assert deep_exc.value.status_code == 504
        assert "(deep," in deep_exc.value.detail
        assert "[ref:req67890]" in deep_exc.value.detail
        assert "try Fast mode" in deep_exc.value.detail

        assert any(msg.startswith("llm_dispatch ") and "req_id=req12345" in msg for msg in logged)
        assert any(msg.startswith("llm_timeout ") and "req_id=req12345" in msg for msg in logged)
    finally:
        llm_logger.removeHandler(handler)


@pytest.mark.asyncio
async def test_http_503_retries_same_model_then_succeeds_or_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    sleep_calls: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleep_calls.append(seconds)

    monkeypatch.setattr(asyncio, "sleep", fake_sleep)

    seen_urls: list[str] = []
    exhaust_urls: list[str] = []
    phase = "retry_ok"

    def handler(request: httpx.Request) -> httpx.Response:
        if phase == "retry_ok":
            seen_urls.append(str(request.url))
            if len(seen_urls) <= 2:
                return httpx.Response(503, json={"error": {"message": "Service overloaded"}})
            return httpx.Response(
                200,
                json={"candidates": [{"content": {"parts": [{"text": '{"medications":[{"name":"Crocin"}]}'}]}}]},
            )
        exhaust_urls.append(str(request.url))
        return httpx.Response(503, json={"error": {"message": "Service overloaded"}})

    _install_mock_httpx(monkeypatch, handler)
    res = await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSyRetryOkKey",
        model="gemini-3.8-flash",
        read_mode="fast",
    )
    assert res.medications[0].name == "Crocin"
    assert len(seen_urls) == 3
    assert len(sleep_calls) == 2
    assert all("gemini-3.8-flash" in u for u in seen_urls)

    phase = "always_503"
    with pytest.raises(LLMProviderError) as overload_exc:
        await extract_prescription(
            image_b64="ZmFrZQ==",
            mime_type="image/jpeg",
            provider="gemini",
            api_key="AIzaSyOverloadKey",
            model="gemini-2.5-flash",
        )
    assert overload_exc.value.status_code == 503
    assert len(exhaust_urls) == 3
    assert all("gemini-2.5-flash" in u for u in exhaust_urls)
    assert "Tap Retry in a few seconds." in overload_exc.value.detail


@pytest.mark.asyncio
async def test_compact_json_omitting_nulls_and_capitalized_confidence_no_repair(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.llm_router import extract_prescription_with_meta

    calls = 0
    compact = json.dumps(
        {
            "overall_confidence": "High",
            "patient": {"name": "Suresh"},
            "clinical": {"diagnosis": None},
            "medications": [
                {"name": "Pantocid 40", "confidence": "High"},
                {"name": None},
            ],
        }
    )

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": compact}]}}]},
        )

    _install_mock_httpx(monkeypatch, handler)
    result, repair_retried = await extract_prescription_with_meta(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSyCompactKey",
        model="gemini-2.5-flash",
        read_mode="fast",
    )
    assert calls == 1
    assert repair_retried is False
    assert result.overall_confidence == "high"
    assert result.clinical.diagnosis == ""
    assert result.medications[0].confidence == "high"
    assert result.medications[1].name == "[ILLEGIBLE]"


def test_postprocess_normalizes_indian_dates_frequency_and_strength() -> None:
    from app.services.postprocess import (
        normalize_extracted_date,
        normalize_extracted_prescription,
    )

    assert normalize_extracted_date("9/07/20") == "2020-07-09"
    assert normalize_extracted_date("19-07-2024") == "2024-07-19"
    assert normalize_extracted_date("2026-12-30") == "2026-12-30"
    assert normalize_extracted_date("not-a-date") == "not-a-date"

    rx = PrescriptionExtractionResponse(
        patient={"name": "Ms. Asha", "date": "9/07/20"},
        follow_up={"follow_up_date": "19/07/20"},
        medications=[
            {"name": "Pacitane", "strength": "2mg", "dosage_pattern": "1-0-0"},
            {"name": "Metformin", "strength": "500mg", "dosage_pattern": "1-0-1"},
            {"name": "Atorva", "strength": "10mg", "dosage_pattern": "0-0-①"},
        ],
    )
    cleaned = normalize_extracted_prescription(rx)
    assert cleaned.patient.date == "2020-07-09"
    assert cleaned.follow_up.follow_up_date == "2020-07-19"
    assert cleaned.medications[0].strength == "2 mg"
    assert cleaned.medications[0].frequency == "Once daily (Morning)"
    assert cleaned.medications[1].strength == "500 mg"
    assert cleaned.medications[1].frequency == "Twice daily (BD)"
    assert cleaned.medications[2].dosage_pattern == "0-0-1"
    assert cleaned.medications[2].frequency == "Once daily (Night)"


@pytest.mark.asyncio
async def test_gemini_retries_without_response_json_schema_on_400(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempts: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        attempts.append(dict(body.get("generationConfig", {})))
        if len(attempts) == 1:
            return httpx.Response(
                400,
                json={"error": {"message": "thinkingConfig is not supported"}},
            )
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": '{"medications":[{"name":"Dolo"}]}'}]}}]},
        )

    _install_mock_httpx(monkeypatch, handler)
    result = await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSySchemaFallbackKey",
        model="gemini-2.5-flash",
        read_mode="fast",
    )
    assert result.medications[0].name == "Dolo"
    assert "responseJsonSchema" not in attempts[0]
    assert attempts[0]["responseMimeType"] == "application/json"
    assert "thinkingConfig" in attempts[0]
    assert "thinkingConfig" not in attempts[1]

    # Warm-worker cache skips rejected thinkingConfig on Attempt 1 for the same model.
    second_result = await extract_prescription(
        image_b64="ZmFrZQ==",
        mime_type="image/jpeg",
        provider="gemini",
        api_key="AIzaSySchemaFallbackKey",
        model="gemini-2.5-flash",
        read_mode="fast",
    )
    assert second_result.medications[0].name == "Dolo"
    assert len(attempts) == 3
    assert "thinkingConfig" not in attempts[2]


def test_preprocessor_enhances_rgb_jpeg_even_in_fast_mode() -> None:
    img = Image.new("RGB", (400, 300), (210, 205, 195))
    draw = ImageDraw.Draw(img)
    draw.text((40, 120), "Tab Pacitane 2mg", fill=(90, 95, 120))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=80)
    raw = buf.getvalue()

    out_bytes, mime_type, _b64 = preprocess_image(raw, "image/jpeg", max_dimension=1280, read_mode="fast")
    assert mime_type == "image/jpeg"
    # Verify Fast mode did NOT blindly return the exact un-enhanced input bytes
    assert out_bytes != raw
    with Image.open(BytesIO(out_bytes)) as out_img:
        assert out_img.mode == "RGB"


def test_extract_endpoint_returns_request_id_and_trace_headers(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from fastapi.testclient import TestClient

    from app import database
    from app.main import app
    from app.routers import prescriptions as rx_router

    monkeypatch.setenv("DB_PATH", str(tmp_path / "trace.db"))
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.setattr(database, "_init_cache_key", None)

    async def fake_extract_with_meta(**kwargs):
        assert kwargs.get("req_id") and kwargs["req_id"] != "-"
        return (
            PrescriptionExtractionResponse.model_validate(
                {"medications": [{"name": "Dolo 650"}]}
            ),
            False,
        )

    monkeypatch.setattr(rx_router, "extract_prescription_with_meta", fake_extract_with_meta)

    with TestClient(app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={"username": "trace_user", "password": "TracePassword123!"},
        )
        assert reg.status_code == 201

        res = client.post(
            "/api/v1/prescriptions/extract",
            headers={"X-LLM-API-Key": "AIzaSyTraceTestKey1234", "X-LLM-Provider": "gemini"},
            files={"file": ("rx.png", _make_rgb_png(1200, 900), "image/png")},
        )
        assert res.status_code == 200
        req_id = res.headers.get("X-Request-Id")
        trace = res.headers.get("X-Extract-Trace")
        assert req_id and len(req_id) == 8
        assert trace
        for key in ("db=", "prep=", "llm=", "total="):
            assert key in trace
