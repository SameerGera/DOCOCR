"""Multi-provider Vision LLM router supporting OpenRouter, Gemini, OpenAI, and Anthropic."""

from __future__ import annotations

import asyncio
import json
import logging
import random
import re
import time
from typing import Any, Optional

import httpx
from pydantic import ValidationError

from app.config import (
    get_app_url,
    get_fallback_llm_api_key,
    get_fallback_llm_base_url,
    get_fallback_llm_model,
    get_fallback_llm_provider,
    get_llm_api_key,
    get_llm_base_url,
    get_llm_model,
    get_llm_provider,
    is_vercel,
    resolve_gemini_thinking_level,
)
from app.schemas import PrescriptionExtractionResponse
from app.security import redact_secret, validate_base_url
from app.services.prompts import (
    REPAIR_PROMPT,
    USER_PROMPT,
    build_system_prompt,
    build_user_prompt,
)

logger = logging.getLogger(__name__)

# Process-local compatibility cache so models that reject optional Gemini params
# with HTTP 400 don't burn an extra round-trip on subsequent scans in the warm worker.
_MODEL_FEATURE_FLAGS: dict[str, set[str]] = {}

_503_RETRY_BACKOFFS: tuple[tuple[float, float, float], ...] = (
    (1.2, 0.1, 0.4),
    (2.5, 0.1, 0.5),
)
_503_RETRY_BUDGET_FAST_SECONDS = 35.0
_503_RETRY_BUDGET_DEEP_SECONDS = 75.0

_UNSUPPORTED_GEMINI_SCHEMA_KEYS = frozenset(
    {
        "additionalProperties",
        "default",
        "minLength",
        "maxLength",
        "minimum",
        "maximum",
        "$schema",
        "title",
    }
)


def reset_model_feature_flags() -> None:
    """Clear the warm-worker Gemini feature compatibility cache (used by tests)."""
    _MODEL_FEATURE_FLAGS.clear()


def _sanitize_gemini_schema(node: Any) -> Any:
    """Recursively strip JSON Schema keywords rejected by Gemini's schema parser."""
    if isinstance(node, list):
        return [_sanitize_gemini_schema(item) for item in node]
    if not isinstance(node, dict):
        return node
    cleaned: dict[str, Any] = {}
    for key, value in node.items():
        if key in _UNSUPPORTED_GEMINI_SCHEMA_KEYS:
            continue
        if key == "type" and isinstance(value, list):
            non_null = [t for t in value if isinstance(t, str) and t.lower() != "null"]
            cleaned[key] = non_null[0] if non_null else "string"
            continue
        cleaned[key] = _sanitize_gemini_schema(value)
    return cleaned

DEFAULT_MODELS: dict[str, str] = {
    "gemini": "gemini-2.5-flash",
    "openai": "gpt-4o",
    "anthropic": "claude-sonnet-4-5",
    "openrouter": "nvidia/nemotron-3.5-super-vl:free",
}

OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"
OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1"
GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
ANTHROPIC_VERSION = "2023-06-01"
_OPENAI_COMPATIBLE_PROVIDERS = frozenset({"openai", "openrouter"})
_TRANSIENT_LLM_STATUS_CODES = frozenset({404, 429, 500, 502, 503, 504})

_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*(.*?)\s*```$", re.DOTALL | re.IGNORECASE)
_VERSION_RE = re.compile(r"(\d+)(?:\.(\d+))?")
_SNAPSHOT_RE = re.compile(r"-\d{3}$")

_GEMINI_EXCLUDED_SUBSTRINGS = (
    "-image",
    "omni",
    "customtools",
    "argon",
    "embedding",
    "aqa",
    "imagen",
    "veo",
    "tts",
    "lyria",
    "bison",
    "gecko",
    "gemma-2b",
    "learnlm",
    "native-audio",
    "robotics",
    "computer-use",
    "live",
)

_OPENAI_EXCLUDED_SUBSTRINGS = (
    "embedding",
    "whisper",
    "tts",
    "dall-e",
    "moderation",
    "babbage",
    "davinci",
    "realtime",
    "transcribe",
    "audio",
    "sora",
    "search",
    "codex",
    "image-",
)

_THINKING_PARAM_TOKENS = (
    "thinking",
    "thinkingconfig",
    "thinkinglevel",
    "thinkingbudget",
)

_SCHEMA_PARAM_TOKENS = (
    "schema",
    "responsejsonschema",
    "responseschema",
)

_GEMINI_PRESCRIPTION_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "raw_transcription": {"type": "string"},
        "overall_confidence": {"type": "string", "enum": ["high", "medium", "low"]},
        "doctor_info": {
            "type": "object",
            "properties": {
                "doctor_name": {"type": "string"},
                "clinic_name": {"type": "string"},
                "registration_no": {"type": "string"},
            },
        },
        "patient": {
            "type": "object",
            "properties": {
                "phone": {"type": "string"},
                "name": {"type": "string"},
                "age_sex": {"type": "string"},
                "date": {"type": "string"},
            },
        },
        "clinical": {
            "type": "object",
            "properties": {
                "vitals_and_complaints": {"type": "string"},
                "diagnosis": {"type": "string"},
            },
        },
        "medications": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "form": {"type": "string"},
                    "name": {"type": "string"},
                    "generic_composition": {"type": "string"},
                    "strength": {"type": "string"},
                    "dosage_pattern": {"type": "string"},
                    "frequency": {"type": "string"},
                    "timing": {"type": "string"},
                    "duration": {"type": "string"},
                    "instructions": {"type": "string"},
                    "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
                    "needs_review": {"type": "boolean"},
                    "uncertainty_note": {"type": "string"},
                },
                "required": ["name"],
            },
        },
        "investigations_ordered": {"type": "array", "items": {"type": "string"}},
        "advice_and_followup": {"type": "string"},
        "follow_up": {
            "type": "object",
            "properties": {
                "interval_days": {"type": "integer"},
                "interval_label": {"type": "string"},
                "follow_up_date": {"type": "string"},
                "notes": {"type": "string"},
            },
        },
        "unclear_or_missed_notes": {"type": "array", "items": {"type": "string"}},
    },
}


class LLMProviderError(Exception):
    """Structured error raised when an upstream Vision LLM request or parse fails."""

    def __init__(self, status_code: int, detail: str, secret: Optional[str] = None) -> None:
        sanitized = redact_secret(detail, secret)
        super().__init__(sanitized)
        self.status_code = status_code
        self.detail = sanitized


def resolve_default_model(provider: str, model: Optional[str] = None) -> str:
    """Return explicit model name if supplied, else provider default."""
    cleaned = (model or "").strip()
    if cleaned:
        return cleaned
    normalized = provider.strip().lower()
    if normalized not in DEFAULT_MODELS:
        raise LLMProviderError(400, f"Unsupported provider '{provider}'")
    return DEFAULT_MODELS[normalized]


def _normalize_read_mode(read_mode: Optional[str]) -> str:
    return "deep" if (read_mode or "").strip().lower() == "deep" else "fast"


def _strip_markdown_fences(text: str) -> str:
    cleaned = (text or "").strip()
    match = _CODE_FENCE_RE.match(cleaned)
    if match:
        return match.group(1).strip()
    return cleaned


def _extract_error_message_from_text(text: str) -> str:
    cleaned = (text or "").strip()
    if not cleaned:
        return ""
    try:
        body = json.loads(cleaned)
    except ValueError:
        return cleaned[:300]
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict) and isinstance(err.get("message"), str):
            return err["message"].strip()[:300]
        if isinstance(err, str) and err.strip():
            return err.strip()[:300]
        if isinstance(body.get("message"), str):
            return body["message"].strip()[:300]
    return cleaned[:300]


def _extract_error_message(response: httpx.Response) -> str:
    return _extract_error_message_from_text(response.text)


def _is_thinking_param_error(message: str) -> bool:
    lower = (message or "").lower()
    return any(token in lower for token in _THINKING_PARAM_TOKENS)


def _is_schema_param_error(message: str) -> bool:
    lower = (message or "").lower()
    return any(token in lower for token in _SCHEMA_PARAM_TOKENS)


def _raise_for_status(
    response: httpx.Response,
    api_key: str,
    *,
    model: str = "",
    error_text: Optional[str] = None,
) -> None:
    if response.is_success:
        return
    code = response.status_code
    model_label = model or "selected model"
    raw_msg = error_text if error_text is not None else _extract_error_message(response)
    snippet = redact_secret(raw_msg, api_key)

    if code in (401, 403):
        raise LLMProviderError(
            401,
            "Invalid or unauthorized API key for provider",
            secret=api_key,
        )
    if code == 429:
        lower_msg = (raw_msg or "").lower()
        if (
            "limit: 0" in lower_msg
            or "free_tier" in lower_msg
            or "billing" in lower_msg
            or "credit balance" in lower_msg
        ):
            raise LLMProviderError(
                429,
                f"{model_label} is not available on this key's free tier (quota limit: 0). Pick a Flash model or enable API billing.",
                secret=api_key,
            )
        raise LLMProviderError(
            429,
            f"Rate limit reached on {model_label}. Wait a few seconds and retry.",
            secret=api_key,
        )
    if code == 503:
        raise LLMProviderError(
            503,
            f"Provider is temporarily overloaded (503) on {model_label}. Tap Retry in a few seconds.",
            secret=api_key,
        )
    if code == 404:
        message = snippet or f"Model unavailable ({model_label})"
        raise LLMProviderError(404, message, secret=api_key)
    if code == 400:
        message = snippet or f"Provider rejected request ({code})"
        raise LLMProviderError(400, message, secret=api_key)
    raise LLMProviderError(
        502,
        f"Provider returned HTTP {code} on {model_label}: {snippet or 'upstream error'}",
        secret=api_key,
    )


def _extract_gemini_text(payload: dict[str, Any]) -> str:
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return ""
    content = candidates[0].get("content") if isinstance(candidates[0], dict) else {}
    parts = content.get("parts") if isinstance(content, dict) else []
    if not isinstance(parts, list):
        return ""
    texts = [
        p["text"]
        for p in parts
        if isinstance(p, dict) and isinstance(p.get("text"), str) and not p.get("thought")
    ]
    if not texts:
        texts = [
            p["text"]
            for p in parts
            if isinstance(p, dict) and isinstance(p.get("text"), str)
        ]
    return "".join(texts).strip()


def _extract_gemini_sse_chunk(payload: dict[str, Any]) -> str:
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return ""
    content = candidates[0].get("content") if isinstance(candidates[0], dict) else {}
    parts = content.get("parts") if isinstance(content, dict) else []
    if not isinstance(parts, list):
        return ""
    return "".join(
        p["text"]
        for p in parts
        if isinstance(p, dict) and isinstance(p.get("text"), str) and not p.get("thought")
    )


def _extract_openai_text(payload: dict[str, Any]) -> str:
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    message = choices[0].get("message") if isinstance(choices[0], dict) else {}
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        return "\n".join(
            item["text"]
            for item in content
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        ).strip()
    return ""


def _extract_anthropic_text(payload: dict[str, Any]) -> str:
    blocks = payload.get("content")
    if not isinstance(blocks, list):
        return ""
    return "\n".join(
        block["text"]
        for block in blocks
        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
    ).strip()


def _build_gemini_generation_config(
    *,
    model: str,
    read_mode: str,
    json_mode: bool,
) -> dict[str, Any]:
    lower = model.lower()
    flags = _MODEL_FEATURE_FLAGS.get(lower, set())
    config: dict[str, Any] = {
        "maxOutputTokens": 4096 if read_mode == "fast" else 8192,
    }
    if json_mode:
        # Intentionally omit responseJsonSchema/responseSchema to avoid Gemini
        # constrained-decoding waiting_headers stalls; rely on prompt + Pydantic.
        config["responseMimeType"] = "application/json"

    if "no_thinking_config" not in flags:
        if "gemini-3" in lower:
            config["thinkingConfig"] = {
                "thinkingLevel": "minimal" if read_mode == "fast" else "low"
            }
        elif "2.5-flash" in lower or "flash" in lower:
            config["thinkingConfig"] = {
                "thinkingBudget": 0 if read_mode == "fast" else 1024
            }
        elif "2.5-pro" in lower and read_mode == "fast":
            config["thinkingConfig"] = {"thinkingBudget": 256}
    return config


def _describe_thinking_config(gen_config: Any) -> str:
    if not isinstance(gen_config, dict):
        return "none"
    tc = gen_config.get("thinkingConfig")
    if not isinstance(tc, dict):
        return "default"
    if "thinkingLevel" in tc:
        return f"level:{tc['thinkingLevel']}"
    if "thinkingBudget" in tc:
        return f"budget:{tc['thinkingBudget']}"
    return "custom"


def _extract_gemini_finish_reason(payload: dict[str, Any]) -> Optional[str]:
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return None
    cand = candidates[0]
    if isinstance(cand, dict) and isinstance(cand.get("finishReason"), str):
        return cand["finishReason"]
    return None


def _extract_gemini_part_counts(payload: dict[str, Any]) -> tuple[str, int]:
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return ("", 0)
    content = candidates[0].get("content") if isinstance(candidates[0], dict) else {}
    parts = content.get("parts") if isinstance(content, dict) else []
    if not isinstance(parts, list):
        return ("", 0)
    text_pieces: list[str] = []
    thought_chars = 0
    for part in parts:
        if not isinstance(part, dict):
            continue
        text = part.get("text")
        if not isinstance(text, str):
            continue
        if part.get("thought"):
            thought_chars += len(text)
        else:
            text_pieces.append(text)
    return ("".join(text_pieces), thought_chars)


async def _call_gemini_stream(
    client: httpx.AsyncClient,
    *,
    api_key: str,
    model: str,
    body: dict[str, Any],
    read_mode: str = "fast",
    req_id: str = "-",
    img_kb: float = 0.0,
    state: Optional[dict[str, str]] = None,
) -> str:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"
    headers = {
        "x-goog-api-key": api_key,
        "Content-Type": "application/json",
    }

    stage_state = state if state is not None else {"stage": "connecting"}
    model_key = model.lower()
    gen_config = body.get("generationConfig")
    # Allow fallback: strip unsupported responseJsonSchema, or step down/strip thinkingConfig.
    for attempt_idx in range(1, 5):
        t_attempt = time.monotonic()
        stage_state["stage"] = "waiting_headers"
        thinking_label = _describe_thinking_config(gen_config)
        schema_label = (
            "on"
            if isinstance(gen_config, dict) and "responseJsonSchema" in gen_config
            else "off"
        )
        logger.info(
            "llm_dispatch req_id=%s provider=gemini model=%s mode=%s attempt=%d img_kb=%.1f thinking=%s schema=%s",
            req_id,
            model,
            read_mode,
            attempt_idx,
            img_kb,
            thinking_label,
            schema_label,
        )
        async with client.stream("POST", url, headers=headers, json=body) as response:
            ttfb_ms = round((time.monotonic() - t_attempt) * 1000.0)
            logger.info(
                "llm_headers req_id=%s model=%s status=%d ttfb_ms=%d",
                req_id,
                model,
                response.status_code,
                ttfb_ms,
            )
            if not response.is_success:
                stage_state["stage"] = "streaming_body"
                raw_err = (await response.aread()).decode("utf-8", errors="replace")
                parsed_err = _extract_error_message_from_text(raw_err)
                short_reason = " ".join(redact_secret(parsed_err, api_key).split())[:180]
                if (
                    response.status_code == 400
                    and isinstance(gen_config, dict)
                    and "responseJsonSchema" in gen_config
                    and _is_schema_param_error(parsed_err)
                ):
                    logger.warning(
                        "llm_400_retry req_id=%s model=%s reason=%s stripped=%s",
                        req_id,
                        model,
                        short_reason,
                        "responseJsonSchema",
                    )
                    _MODEL_FEATURE_FLAGS.setdefault(model_key, set()).add(
                        "no_response_json_schema"
                    )
                    gen_config.pop("responseJsonSchema", None)
                    continue
                if (
                    response.status_code == 400
                    and isinstance(gen_config, dict)
                    and "thinkingConfig" in gen_config
                    and _is_thinking_param_error(parsed_err)
                ):
                    current_tc = gen_config["thinkingConfig"]
                    if isinstance(current_tc, dict) and current_tc.get("thinkingLevel") == "minimal":
                        logger.warning(
                            "llm_400_retry req_id=%s model=%s reason=%s stripped=%s",
                            req_id,
                            model,
                            short_reason,
                            "thinkingLevel:minimal->low",
                        )
                        gen_config["thinkingConfig"] = {"thinkingLevel": "low"}
                        continue
                    logger.warning(
                        "llm_400_retry req_id=%s model=%s reason=%s stripped=%s",
                        req_id,
                        model,
                        short_reason,
                        "thinkingConfig",
                    )
                    _MODEL_FEATURE_FLAGS.setdefault(model_key, set()).add(
                        "no_thinking_config"
                    )
                    gen_config.pop("thinkingConfig", None)
                    continue
                _raise_for_status(response, api_key, model=model, error_text=parsed_err)

            stage_state["stage"] = "streaming_body"
            content_type = response.headers.get("content-type", "").lower()
            if "application/json" in content_type:
                raw_json = (await response.aread()).decode("utf-8", errors="replace")
                payload = json.loads(raw_json)
                text_piece, thought_chars = (
                    _extract_gemini_part_counts(payload)
                    if isinstance(payload, dict)
                    else ("", 0)
                )
                finish_reason = (
                    _extract_gemini_finish_reason(payload)
                    if isinstance(payload, dict)
                    else None
                ) or "unknown"
                if text_piece or thought_chars > 0:
                    logger.info(
                        "llm_first_chunk req_id=%s model=%s first_chunk_ms=%d",
                        req_id,
                        model,
                        round((time.monotonic() - t_attempt) * 1000.0),
                    )
                final_text = _extract_gemini_text(payload) if isinstance(payload, dict) else ""
                logger.info(
                    "llm_stream_done req_id=%s model=%s total_ms=%d text_chars=%d thought_chars=%d finish_reason=%s",
                    req_id,
                    model,
                    round((time.monotonic() - t_attempt) * 1000.0),
                    len(final_text),
                    thought_chars,
                    finish_reason,
                )
                return final_text

            chunks: list[str] = []
            thought_chars_total = 0
            text_chars_total = 0
            first_chunk_logged = False
            finish_reason = "unknown"
            async for line in response.aiter_lines():
                stripped = line.strip()
                if not stripped or stripped.startswith(":"):
                    continue
                if not stripped.startswith("data:"):
                    continue
                data_str = stripped[5:].strip()
                if not data_str or data_str == "[DONE]":
                    break
                chunk_payload = json.loads(data_str)
                if isinstance(chunk_payload, dict):
                    piece, piece_thought_chars = _extract_gemini_part_counts(chunk_payload)
                    chunk_finish = _extract_gemini_finish_reason(chunk_payload)
                    if chunk_finish:
                        finish_reason = chunk_finish
                    if (piece or piece_thought_chars > 0) and not first_chunk_logged:
                        logger.info(
                            "llm_first_chunk req_id=%s model=%s first_chunk_ms=%d",
                            req_id,
                            model,
                            round((time.monotonic() - t_attempt) * 1000.0),
                        )
                        first_chunk_logged = True
                    thought_chars_total += piece_thought_chars
                    if piece:
                        chunks.append(piece)
                        text_chars_total += len(piece)
            final_text = "".join(chunks).strip()
            logger.info(
                "llm_stream_done req_id=%s model=%s total_ms=%d text_chars=%d thought_chars=%d finish_reason=%s",
                req_id,
                model,
                round((time.monotonic() - t_attempt) * 1000.0),
                text_chars_total,
                thought_chars_total,
                finish_reason,
            )
            return final_text

    raise LLMProviderError(400, f"Gemini rejected thinking configuration for {model}", secret=api_key)


async def _invoke_provider(
    *,
    provider: str,
    api_key: str,
    model: str,
    base_url: Optional[str],
    system_prompt: str,
    user_text: str,
    image_b64: Optional[str] = None,
    mime_type: Optional[str] = None,
    json_mode: bool = True,
    read_mode: str = "fast",
    read_timeout: Optional[float] = None,
    req_id: str = "-",
    is_repair: bool = False,
) -> str:
    normalized = provider.strip().lower()
    mode = _normalize_read_mode(read_mode)
    on_vercel = is_vercel()
    if read_timeout is not None:
        effective_read_timeout = read_timeout
    elif on_vercel:
        effective_read_timeout = 40.0 if mode == "fast" else 90.0
    else:
        effective_read_timeout = 50.0 if mode == "fast" else 110.0

    timeout = httpx.Timeout(
        connect=12.0 if on_vercel else 15.0,
        read=effective_read_timeout,
        write=20.0,
        pool=12.0 if on_vercel else 15.0,
    )
    max_tokens = 4096 if mode == "fast" else 8192
    retry_budget_s = (
        _503_RETRY_BUDGET_FAST_SECONDS if mode == "fast" else _503_RETRY_BUDGET_DEEP_SECONDS
    )
    img_kb = (len(image_b64) * 3.0 / 4.0) / 1024.0 if image_b64 else 0.0
    started_at = time.monotonic()

    for retry_attempt in range(len(_503_RETRY_BACKOFFS) + 1):
        state: dict[str, str] = {"stage": "repairing_json" if is_repair else "connecting"}
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                if normalized == "gemini":
                    user_parts: list[dict[str, Any]] = [{"text": user_text}]
                    if image_b64 and mime_type:
                        user_parts.append(
                            {"inlineData": {"mimeType": mime_type, "data": image_b64}}
                        )
                    thinking_level = resolve_gemini_thinking_level(model).lower()
                    generation_config: dict[str, Any] = {
                        "temperature": 0.1,
                        "maxOutputTokens": 4096 if mode == "fast" else 8192,
                        "thinkingConfig": {"thinkingLevel": thinking_level},
                    }
                    if json_mode:
                        generation_config["responseMimeType"] = "application/json"
                    body: dict[str, Any] = {
                        "systemInstruction": {"parts": [{"text": system_prompt}]},
                        "contents": [{"role": "user", "parts": user_parts}],
                        "generationConfig": generation_config,
                    }
                    resolved_base = GEMINI_DEFAULT_BASE_URL
                    if base_url and "openrouter.ai" not in base_url.lower():
                        try:
                            validated_gemini_base = validate_base_url(base_url)
                        except ValueError as exc:
                            raise LLMProviderError(400, str(exc), secret=api_key) from exc
                        if validated_gemini_base:
                            resolved_base = validated_gemini_base
                    url = f"{resolved_base}/models/{model}:generateContent"
                    headers = {
                        "x-goog-api-key": api_key,
                        "Content-Type": "application/json",
                    }
                    state["stage"] = "repairing_json" if is_repair else "waiting_headers"
                    t_req = time.monotonic()
                    logger.info(
                        "llm_dispatch req_id=%s provider=gemini model=%s mode=%s attempt=%d img_kb=%.1f thinking=level:%s schema=%s",
                        req_id,
                        model,
                        mode,
                        retry_attempt + 1,
                        img_kb,
                        thinking_level,
                        "on" if json_mode else "off",
                    )
                    response = await client.post(url, headers=headers, json=body)
                    ttfb_ms = round((time.monotonic() - t_req) * 1000.0)
                    logger.info(
                        "llm_headers req_id=%s model=%s status=%d ttfb_ms=%d",
                        req_id,
                        model,
                        response.status_code,
                        ttfb_ms,
                    )
                    if not response.is_success:
                        provider_message = redact_secret(
                            _extract_error_message(response),
                            api_key,
                        )
                        logger.warning(
                            "llm_http_error req_id=%s provider=gemini model=%s status=%d message=%s",
                            req_id,
                            model,
                            response.status_code,
                            provider_message or "upstream error",
                        )
                    _raise_for_status(response, api_key, model=model)
                    state["stage"] = "streaming_body"
                    payload = response.json()
                    text_out = ""
                    if isinstance(payload, dict):
                        candidates = payload.get("candidates")
                        if isinstance(candidates, list) and candidates and isinstance(candidates[0], dict):
                            content = candidates[0].get("content")
                            parts = content.get("parts") if isinstance(content, dict) else None
                            if (
                                isinstance(parts, list)
                                and parts
                                and isinstance(parts[0], dict)
                                and isinstance(parts[0].get("text"), str)
                            ):
                                text_out = parts[0]["text"].strip()
                    logger.info(
                        "llm_stream_done req_id=%s model=%s total_ms=%d text_chars=%d thought_chars=0 finish_reason=%s",
                        req_id,
                        model,
                        round((time.monotonic() - t_req) * 1000.0),
                        len(text_out),
                        "stop",
                    )
                    return text_out

                if normalized in _OPENAI_COMPATIBLE_PROVIDERS:
                    validated_base = None
                    if base_url:
                        try:
                            validated_base = validate_base_url(base_url)
                        except ValueError as exc:
                            raise LLMProviderError(400, str(exc), secret=api_key) from exc
                    if validated_base:
                        resolved_base = validated_base
                    elif normalized == "openrouter":
                        resolved_base = OPENROUTER_DEFAULT_BASE_URL
                    else:
                        resolved_base = OPENAI_DEFAULT_BASE_URL
                    url = f"{resolved_base}/chat/completions"
                    headers = {
                        "Authorization": f"Bearer {api_key}",
                        "Content-Type": "application/json",
                    }
                    if normalized == "openrouter":
                        headers["HTTP-Referer"] = get_app_url()
                        headers["X-Title"] = "SukhSaans"
                    if image_b64 and mime_type:
                        user_content: Any = [
                            {"type": "text", "text": user_text},
                            {
                                "type": "image_url",
                                "image_url": {"url": f"data:{mime_type};base64,{image_b64}"},
                            },
                        ]
                    else:
                        user_content = user_text
                    body = {
                        "model": model,
                        "max_tokens": max_tokens,
                        "messages": [
                            {"role": "system", "content": system_prompt},
                            {"role": "user", "content": user_content},
                        ],
                    }
                    if json_mode:
                        body["response_format"] = {"type": "json_object"}
                    state["stage"] = "repairing_json" if is_repair else "waiting_headers"
                    t_req = time.monotonic()
                    logger.info(
                        "llm_dispatch req_id=%s provider=%s model=%s mode=%s attempt=%d img_kb=%.1f thinking=default schema=%s",
                        req_id,
                        normalized,
                        model,
                        mode,
                        retry_attempt + 1,
                        img_kb,
                        "on" if json_mode else "off",
                    )
                    response = await client.post(url, headers=headers, json=body)
                    ttfb_ms = round((time.monotonic() - t_req) * 1000.0)
                    logger.info(
                        "llm_headers req_id=%s model=%s status=%d ttfb_ms=%d",
                        req_id,
                        model,
                        response.status_code,
                        ttfb_ms,
                    )
                    _raise_for_status(response, api_key, model=model)
                    state["stage"] = "streaming_body"
                    payload = response.json()
                    text_out = _extract_openai_text(payload)
                    choices = payload.get("choices") if isinstance(payload, dict) else None
                    finish_reason = (
                        choices[0].get("finish_reason")
                        if isinstance(choices, list) and choices and isinstance(choices[0], dict)
                        else "unknown"
                    )
                    logger.info(
                        "llm_stream_done req_id=%s model=%s total_ms=%d text_chars=%d thought_chars=0 finish_reason=%s",
                        req_id,
                        model,
                        round((time.monotonic() - t_req) * 1000.0),
                        len(text_out),
                        finish_reason or "unknown",
                    )
                    return text_out

                if normalized == "anthropic":
                    url = "https://api.anthropic.com/v1/messages"
                    headers = {
                        "x-api-key": api_key,
                        "anthropic-version": ANTHROPIC_VERSION,
                        "Content-Type": "application/json",
                    }
                    content_blocks: list[dict[str, Any]] = []
                    if image_b64 and mime_type:
                        content_blocks.append(
                            {
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": mime_type,
                                    "data": image_b64,
                                },
                            }
                        )
                    content_blocks.append({"type": "text", "text": user_text})
                    body = {
                        "model": model,
                        "max_tokens": max_tokens,
                        "system": system_prompt,
                        "messages": [{"role": "user", "content": content_blocks}],
                    }
                    state["stage"] = "repairing_json" if is_repair else "waiting_headers"
                    t_req = time.monotonic()
                    logger.info(
                        "llm_dispatch req_id=%s provider=anthropic model=%s mode=%s attempt=%d img_kb=%.1f thinking=default schema=off",
                        req_id,
                        model,
                        mode,
                        retry_attempt + 1,
                        img_kb,
                    )
                    response = await client.post(url, headers=headers, json=body)
                    ttfb_ms = round((time.monotonic() - t_req) * 1000.0)
                    logger.info(
                        "llm_headers req_id=%s model=%s status=%d ttfb_ms=%d",
                        req_id,
                        model,
                        response.status_code,
                        ttfb_ms,
                    )
                    _raise_for_status(response, api_key, model=model)
                    state["stage"] = "streaming_body"
                    payload = response.json()
                    text_out = _extract_anthropic_text(payload)
                    finish_reason = (
                        payload.get("stop_reason") if isinstance(payload, dict) else None
                    ) or "unknown"
                    logger.info(
                        "llm_stream_done req_id=%s model=%s total_ms=%d text_chars=%d thought_chars=0 finish_reason=%s",
                        req_id,
                        model,
                        round((time.monotonic() - t_req) * 1000.0),
                        len(text_out),
                        finish_reason,
                    )
                    return text_out

                raise LLMProviderError(400, f"Unsupported provider '{provider}'", secret=api_key)
        except LLMProviderError as exc:
            if exc.status_code == 503:
                elapsed = time.monotonic() - started_at
                if (
                    retry_attempt < len(_503_RETRY_BACKOFFS)
                    and elapsed < retry_budget_s
                ):
                    base_delay, jitter_min, jitter_max = _503_RETRY_BACKOFFS[retry_attempt]
                    delay = base_delay + random.uniform(jitter_min, jitter_max)
                    logger.warning(
                        "llm_503_retry req_id=%s provider=%s model=%s attempt=%d sleep_s=%.2f elapsed_ms=%d",
                        req_id,
                        normalized,
                        model,
                        retry_attempt + 1,
                        delay,
                        round(elapsed * 1000.0),
                    )
                    await asyncio.sleep(delay)
                    continue
                raise LLMProviderError(
                    503,
                    f"Provider is temporarily overloaded (503) on {model}. Tap Retry in a few seconds. [ref:{req_id}]",
                    secret=api_key,
                ) from exc
            raise
        except httpx.TimeoutException as exc:
            elapsed_ms = round((time.monotonic() - started_at) * 1000.0)
            elapsed_s = elapsed_ms / 1000.0
            stage = state["stage"]
            logger.warning(
                "llm_timeout req_id=%s model=%s mode=%s stage=%s elapsed_ms=%d exc=%s",
                req_id,
                model,
                mode,
                stage,
                elapsed_ms,
                type(exc).__name__,
            )
            if mode == "deep":
                timeout_msg = (
                    f"Timed out on {model} (deep, {stage} after {elapsed_s:.1f}s). "
                    f"Tap Retry or try Fast mode [ref:{req_id}]"
                )
            else:
                timeout_msg = (
                    f"Timed out on {model} (fast, {stage} after {elapsed_s:.1f}s). "
                    f"Tap Retry [ref:{req_id}]"
                )
            raise LLMProviderError(504, timeout_msg, secret=api_key) from exc
        except httpx.RequestError as exc:
            elapsed_ms = round((time.monotonic() - started_at) * 1000.0)
            stage = state["stage"]
            logger.warning(
                "llm_network_error req_id=%s model=%s stage=%s elapsed_ms=%d exc=%s",
                req_id,
                model,
                stage,
                elapsed_ms,
                type(exc).__name__,
            )
            raise LLMProviderError(
                502,
                f"Network error reaching {normalized} ({type(exc).__name__} during {stage}). [ref:{req_id}]",
                secret=api_key,
            ) from exc
        except httpx.HTTPError as exc:
            elapsed_ms = round((time.monotonic() - started_at) * 1000.0)
            stage = state["stage"]
            logger.warning(
                "llm_network_error req_id=%s model=%s stage=%s elapsed_ms=%d exc=%s",
                req_id,
                model,
                stage,
                elapsed_ms,
                type(exc).__name__,
            )
            raise LLMProviderError(
                502,
                f"Network error reaching {normalized} ({type(exc).__name__}). [ref:{req_id}]",
                secret=api_key,
            ) from exc
        except ValueError as exc:
            raise LLMProviderError(
                502,
                f"Invalid JSON envelope from provider: {exc} [ref:{req_id}]",
                secret=api_key,
            ) from exc

    raise LLMProviderError(
        503,
        f"Provider is temporarily overloaded (503) on {model}. Tap Retry in a few seconds. [ref:{req_id}]",
        secret=api_key,
    )


def _parse_prescription(raw_text: str) -> PrescriptionExtractionResponse:
    cleaned = _strip_markdown_fences(raw_text)
    parsed = json.loads(cleaned)
    return PrescriptionExtractionResponse.model_validate(parsed)


async def extract_prescription_with_meta(
    image_b64: str,
    mime_type: str,
    provider: str,
    api_key: str,
    model: Optional[str] = None,
    base_url: Optional[str] = None,
    read_mode: str = "fast",
    corrections: Optional[list[dict[str, Any]]] = None,
    req_id: str = "-",
) -> tuple[PrescriptionExtractionResponse, bool]:
    """Extract and validate a structured prescription, returning (result, repair_retried)."""
    mode = _normalize_read_mode(read_mode)
    resolved_model = resolve_default_model(provider, model)
    system_prompt = build_system_prompt(mode, corrections)

    raw_output = await _invoke_provider(
        provider=provider,
        api_key=api_key,
        model=resolved_model,
        base_url=base_url,
        system_prompt=system_prompt,
        user_text=build_user_prompt(mode),
        image_b64=image_b64,
        mime_type=mime_type,
        json_mode=True,
        read_mode=mode,
        req_id=req_id,
    )

    try:
        return _parse_prescription(raw_output), False
    except (json.JSONDecodeError, ValidationError) as first_exc:
        repair_text = REPAIR_PROMPT.format(
            validation_error=str(first_exc),
            broken_output=raw_output,
        )
        repaired_output = await _invoke_provider(
            provider=provider,
            api_key=api_key,
            model=resolved_model,
            base_url=base_url,
            system_prompt=system_prompt,
            user_text=repair_text,
            image_b64=None,
            mime_type=None,
            json_mode=True,
            read_mode="fast",
            read_timeout=25.0 if is_vercel() else 35.0,
            req_id=req_id,
            is_repair=True,
        )
        try:
            return _parse_prescription(repaired_output), True
        except (json.JSONDecodeError, ValidationError) as second_exc:
            raise LLMProviderError(
                422,
                "Could not parse structured prescription from model output",
                secret=api_key,
            ) from second_exc


async def extract_prescription(
    image_b64: str,
    mime_type: str,
    provider: str,
    api_key: str,
    model: Optional[str] = None,
    base_url: Optional[str] = None,
    read_mode: str = "fast",
    corrections: Optional[list[dict[str, Any]]] = None,
    req_id: str = "-",
) -> PrescriptionExtractionResponse:
    """Extract and validate a structured prescription with at most 1 repair retry."""
    result, _repair_retried = await extract_prescription_with_meta(
        image_b64=image_b64,
        mime_type=mime_type,
        provider=provider,
        api_key=api_key,
        model=model,
        base_url=base_url,
        read_mode=read_mode,
        corrections=corrections,
        req_id=req_id,
    )
    return result


def is_transient_llm_error(exc: LLMProviderError) -> bool:
    """Return True for retryable upstream failures (429 / 5xx / 404 / timeout)."""
    return exc.status_code in _TRANSIENT_LLM_STATUS_CODES


def _resolved_server_base_url(provider: str, configured: str) -> Optional[str]:
    cleaned = (configured or "").strip()
    normalized = provider.strip().lower()
    if normalized == "gemini":
        if cleaned and "openrouter.ai" not in cleaned.lower():
            return cleaned.rstrip("/")
        return GEMINI_DEFAULT_BASE_URL
    if cleaned:
        return cleaned
    if normalized == "openrouter":
        return OPENROUTER_DEFAULT_BASE_URL
    if normalized == "openai":
        return OPENAI_DEFAULT_BASE_URL
    return None


def get_primary_llm_config() -> dict[str, Optional[str]]:
    """Return the server-side primary Vision LLM configuration."""
    provider = get_llm_provider()
    return {
        "provider": provider,
        "api_key": get_llm_api_key(),
        "model": get_llm_model() or resolve_default_model(provider),
        "base_url": _resolved_server_base_url(provider, get_llm_base_url()),
    }


def get_fallback_llm_config() -> Optional[dict[str, Optional[str]]]:
    """Return fallback config, reusing the primary OpenRouter key when fallback vars are blank."""
    model = get_fallback_llm_model()
    if not model:
        return None
    api_key = get_fallback_llm_api_key()
    if not api_key:
        return None
    provider = get_fallback_llm_provider() or get_llm_provider()
    return {
        "provider": provider,
        "api_key": api_key,
        "model": model,
        "base_url": _resolved_server_base_url(provider, get_fallback_llm_base_url()),
    }


async def extract_with_configured_llm(
    image_b64: str,
    mime_type: str,
    read_mode: str = "fast",
    corrections: Optional[list[dict[str, Any]]] = None,
    req_id: str = "-",
) -> tuple[PrescriptionExtractionResponse, bool]:
    """Extract using server-side LLM config, retrying once on a configured fallback."""
    primary = get_primary_llm_config()
    api_key = (primary.get("api_key") or "").strip()
    if not api_key:
        raise LLMProviderError(503, "AI service not configured on server")

    provider = str(primary["provider"] or "openrouter")
    model = primary.get("model")
    base_url = primary.get("base_url")
    try:
        return await extract_prescription_with_meta(
            image_b64=image_b64,
            mime_type=mime_type,
            provider=provider,
            api_key=api_key,
            model=model,
            base_url=base_url,
            read_mode=read_mode,
            corrections=corrections,
            req_id=req_id,
        )
    except LLMProviderError as exc:
        fallback = get_fallback_llm_config()
        if fallback is None or not is_transient_llm_error(exc):
            raise
        logger.warning(
            "llm_fallback req_id=%s primary=%s status=%d fallback=%s",
            req_id,
            provider,
            exc.status_code,
            fallback["provider"],
        )
        return await extract_prescription_with_meta(
            image_b64=image_b64,
            mime_type=mime_type,
            provider=str(fallback["provider"] or "openrouter"),
            api_key=str(fallback["api_key"] or ""),
            model=fallback.get("model"),
            base_url=fallback.get("base_url"),
            read_mode=read_mode,
            corrections=corrections,
            req_id=req_id,
        )


async def test_api_key(
    provider: str,
    api_key: str,
    model: Optional[str] = None,
    base_url: Optional[str] = None,
) -> str:
    """Run a tiny text-only ping to verify provider credentials and return resolved model name."""
    resolved_model = resolve_default_model(provider, model)
    await _invoke_provider(
        provider=provider,
        api_key=api_key,
        model=resolved_model,
        base_url=base_url,
        system_prompt="You are a connectivity check. Reply concisely.",
        user_text="Reply with OK",
        image_b64=None,
        mime_type=None,
        json_mode=False,
        read_mode="fast",
    )
    return resolved_model


def _gemini_sort_key(
    model_id: str,
) -> tuple[int, int, int, int, int, tuple[int, int, int], str]:
    lower = model_id.lower()
    is_gemini = 0 if lower.startswith("gemini") else 1
    if "flash" in lower:
        tier = 0
    elif "pro" in lower:
        tier = 1
    else:
        tier = 2
    is_snapshot = 1 if _SNAPSHOT_RE.search(lower) else 0
    is_exp = 1 if "-exp" in lower else 0
    is_lite = 1 if "-lite" in lower else 0
    is_latest = 1 if lower.endswith("-latest") else 0
    ver_match = _VERSION_RE.search(lower)
    if ver_match:
        major = int(ver_match.group(1))
        minor = int(ver_match.group(2) or 0)
        neg_version = (-major, -minor)
    else:
        neg_version = (0, 0)
    return (is_gemini, is_snapshot, is_exp, is_lite, tier, (is_latest, neg_version[0], neg_version[1]), lower)


def _dedupe_models(models: list[dict[str, str]]) -> list[dict[str, str]]:
    seen: set[str] = set()
    unique: list[dict[str, str]] = []
    for item in models:
        model_id = item["id"]
        if model_id in seen:
            continue
        seen.add(model_id)
        unique.append(item)
    return unique


async def list_provider_models(
    provider: str,
    api_key: str,
    base_url: Optional[str] = None,
) -> list[dict[str, str]]:
    """Fetch live vision/chat-capable models available to the given provider credentials."""
    normalized = provider.strip().lower()
    cleaned_key = (api_key or "").strip()
    timeout = httpx.Timeout(connect=10.0, read=20.0, write=10.0, pool=10.0)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            if normalized == "gemini":
                url = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200"
                headers = {"x-goog-api-key": cleaned_key}
                response = await client.get(url, headers=headers)
                _raise_for_status(response, cleaned_key, model="gemini/models")
                payload = response.json()
                raw_models = payload.get("models") if isinstance(payload, dict) else []
                filtered: list[dict[str, str]] = []
                for entry in raw_models if isinstance(raw_models, list) else []:
                    if not isinstance(entry, dict):
                        continue
                    methods = entry.get("supportedGenerationMethods") or []
                    if "generateContent" not in methods:
                        continue
                    raw_name = str(entry.get("name") or "").strip()
                    model_id = raw_name[len("models/") :] if raw_name.startswith("models/") else raw_name
                    if not model_id:
                        continue
                    lower_id = model_id.lower()
                    if any(token in lower_id for token in _GEMINI_EXCLUDED_SUBSTRINGS):
                        continue
                    display_name = str(entry.get("displayName") or "").strip() or model_id
                    filtered.append({"id": model_id, "display_name": display_name})
                filtered.sort(key=lambda item: _gemini_sort_key(item["id"]))
                return _dedupe_models(filtered)

            if normalized == "openai":
                url = f"{OPENAI_DEFAULT_BASE_URL}/models"
                headers = {"Authorization": f"Bearer {cleaned_key}"}
                response = await client.get(url, headers=headers)
                _raise_for_status(response, cleaned_key, model="openai/models")
                payload = response.json()
                raw_models = payload.get("data") if isinstance(payload, dict) else []
                entries: list[tuple[int, str]] = []
                for entry in raw_models if isinstance(raw_models, list) else []:
                    if not isinstance(entry, dict):
                        continue
                    model_id = str(entry.get("id") or "").strip()
                    if not model_id:
                        continue
                    lower_id = model_id.lower()
                    if any(token in lower_id for token in _OPENAI_EXCLUDED_SUBSTRINGS):
                        continue
                    created = int(entry.get("created") or 0)
                    entries.append((created, model_id))
                entries.sort(key=lambda item: (-item[0], item[1]))
                return _dedupe_models(
                    [{"id": model_id, "display_name": model_id} for _, model_id in entries]
                )

            if normalized == "anthropic":
                url = "https://api.anthropic.com/v1/models?limit=100"
                headers = {
                    "x-api-key": cleaned_key,
                    "anthropic-version": ANTHROPIC_VERSION,
                }
                response = await client.get(url, headers=headers)
                _raise_for_status(response, cleaned_key, model="anthropic/models")
                payload = response.json()
                raw_models = payload.get("data") if isinstance(payload, dict) else []
                anthropic_entries: list[tuple[str, str, str]] = []
                for entry in raw_models if isinstance(raw_models, list) else []:
                    if not isinstance(entry, dict):
                        continue
                    model_id = str(entry.get("id") or "").strip()
                    if not model_id:
                        continue
                    created_at = str(entry.get("created_at") or "")
                    display_name = str(entry.get("display_name") or "").strip() or model_id
                    anthropic_entries.append((created_at, model_id, display_name))
                anthropic_entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
                return _dedupe_models(
                    [
                        {"id": model_id, "display_name": display_name}
                        for _, model_id, display_name in anthropic_entries
                    ]
                )

            if normalized == "openrouter":
                validated_base = None
                if base_url:
                    try:
                        validated_base = validate_base_url(base_url)
                    except ValueError as exc:
                        raise LLMProviderError(400, str(exc), secret=cleaned_key) from exc
                resolved_base = validated_base or OPENROUTER_DEFAULT_BASE_URL
                url = f"{resolved_base}/models"
                headers = {"Authorization": f"Bearer {cleaned_key}"} if cleaned_key else {}
                response = await client.get(url, headers=headers)
                _raise_for_status(response, cleaned_key, model="openrouter/models")
                payload = response.json()
                raw_models = payload.get("data") if isinstance(payload, dict) else []
                model_dicts = [
                    m for m in (raw_models if isinstance(raw_models, list) else []) if isinstance(m, dict)
                ]
                has_architecture = any(isinstance(m.get("architecture"), dict) for m in model_dicts)
                or_filtered: list[dict[str, str]] = []
                for entry in model_dicts:
                    model_id = str(entry.get("id") or "").strip()
                    if not model_id:
                        continue
                    if has_architecture:
                        arch = entry.get("architecture")
                        modalities = arch.get("input_modalities") if isinstance(arch, dict) else []
                        if not isinstance(modalities, list) or "image" not in modalities:
                            continue
                    else:
                        lower_id = model_id.lower()
                        if any(token in lower_id for token in _OPENAI_EXCLUDED_SUBSTRINGS):
                            continue
                    display_name = str(entry.get("name") or "").strip() or model_id
                    or_filtered.append({"id": model_id, "display_name": display_name})
                return _dedupe_models(or_filtered)

            raise LLMProviderError(400, f"Unsupported provider '{provider}'", secret=cleaned_key)
    except LLMProviderError:
        raise
    except httpx.TimeoutException as exc:
        raise LLMProviderError(
            504,
            f"Timed out fetching model list from {normalized}. Please try again.",
            secret=cleaned_key,
        ) from exc
    except httpx.HTTPError as exc:
        raise LLMProviderError(
            502,
            f"Network error reaching {normalized} ({type(exc).__name__})",
            secret=cleaned_key,
        ) from exc
    except ValueError as exc:
        raise LLMProviderError(
            502,
            f"Invalid JSON envelope while listing models: {exc}",
            secret=cleaned_key,
        ) from exc


def pick_recommended_model(
    provider: str,
    models: list[dict[str, str]],
) -> Optional[str]:
    """Pick the best sensible vision-capable default model from a live provider list."""
    if not models:
        return None
    normalized = provider.strip().lower()
    if normalized == "gemini":
        for item in models:
            lower_id = item["id"].lower()
            if "flash" in lower_id and "-lite" not in lower_id and "-exp" not in lower_id:
                return item["id"]
        for item in models:
            lower_id = item["id"].lower()
            if "gemini" in lower_id and "-lite" not in lower_id:
                return item["id"]
    return models[0]["id"]
