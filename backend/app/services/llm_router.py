"""Multi-provider Vision LLM router supporting Gemini, OpenAI, Anthropic, and OpenRouter."""

from __future__ import annotations

import json
import re
from typing import Any, Optional

import httpx
from pydantic import ValidationError

from app.schemas import PrescriptionExtractionResponse
from app.security import redact_secret
from app.services.prompts import REPAIR_PROMPT, SYSTEM_PROMPT, USER_PROMPT

DEFAULT_MODELS: dict[str, str] = {
    "gemini": "gemini-2.5-flash",
    "openai": "gpt-4o",
    "anthropic": "claude-sonnet-4-5",
    "openrouter": "google/gemini-2.5-flash",
}

OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"
OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1"
ANTHROPIC_VERSION = "2023-06-01"

_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*(.*?)\s*```$", re.DOTALL | re.IGNORECASE)
_VERSION_RE = re.compile(r"(\d+)(?:\.(\d+))?")
_SNAPSHOT_RE = re.compile(r"-\d{3}$")

_GEMINI_EXCLUDED_SUBSTRINGS = (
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


def _strip_markdown_fences(text: str) -> str:
    cleaned = (text or "").strip()
    match = _CODE_FENCE_RE.match(cleaned)
    if match:
        return match.group(1).strip()
    return cleaned


def _extract_error_message(response: httpx.Response) -> str:
    try:
        body = response.json()
    except ValueError:
        return response.text.strip()[:300]
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict) and isinstance(err.get("message"), str):
            return err["message"].strip()[:300]
        if isinstance(err, str) and err.strip():
            return err.strip()[:300]
        if isinstance(body.get("message"), str):
            return body["message"].strip()[:300]
    return response.text.strip()[:300]


def _raise_for_status(response: httpx.Response, api_key: str) -> None:
    if response.is_success:
        return
    code = response.status_code
    if code in (401, 403):
        raise LLMProviderError(
            401,
            "Invalid or unauthorized API key for provider",
            secret=api_key,
        )
    if code == 429:
        raise LLMProviderError(
            429,
            "Provider rate limit or quota exceeded",
            secret=api_key,
        )
    if code in (400, 404):
        message = _extract_error_message(response) or f"Provider rejected request ({code})"
        raise LLMProviderError(400, message, secret=api_key)
    raise LLMProviderError(
        502,
        "Upstream LLM provider error or timeout",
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
    return "\n".join(texts).strip()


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
) -> str:
    normalized = provider.strip().lower()

    try:
        async with httpx.AsyncClient(timeout=90.0) as client:
            if normalized == "gemini":
                url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
                headers = {
                    "x-goog-api-key": api_key,
                    "Content-Type": "application/json",
                }
                user_parts: list[dict[str, Any]] = [{"text": user_text}]
                if image_b64 and mime_type:
                    user_parts.append(
                        {"inlineData": {"mimeType": mime_type, "data": image_b64}}
                    )
                body: dict[str, Any] = {
                    "systemInstruction": {"parts": [{"text": system_prompt}]},
                    "contents": [{"role": "user", "parts": user_parts}],
                }
                if json_mode:
                    # Do NOT send temperature or thinking_budget on Gemini calls.
                    body["generationConfig"] = {"responseMimeType": "application/json"}
                response = await client.post(url, headers=headers, json=body)
                _raise_for_status(response, api_key)
                return _extract_gemini_text(response.json())

            if normalized in ("openai", "openrouter"):
                resolved_base = (
                    (base_url or "").strip().rstrip("/")
                    or (OPENROUTER_DEFAULT_BASE_URL if normalized == "openrouter" else OPENAI_DEFAULT_BASE_URL)
                )
                url = f"{resolved_base}/chat/completions"
                headers = {
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                }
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
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_content},
                    ],
                }
                if json_mode:
                    body["response_format"] = {"type": "json_object"}
                response = await client.post(url, headers=headers, json=body)
                _raise_for_status(response, api_key)
                return _extract_openai_text(response.json())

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
                    "max_tokens": 4096,
                    "system": system_prompt,
                    "messages": [{"role": "user", "content": content_blocks}],
                }
                response = await client.post(url, headers=headers, json=body)
                _raise_for_status(response, api_key)
                return _extract_anthropic_text(response.json())

            raise LLMProviderError(400, f"Unsupported provider '{provider}'", secret=api_key)
    except LLMProviderError:
        raise
    except httpx.HTTPError as exc:
        raise LLMProviderError(
            502,
            "Upstream LLM provider error or timeout",
            secret=api_key,
        ) from exc
    except ValueError as exc:
        raise LLMProviderError(
            502,
            f"Invalid JSON envelope from provider: {exc}",
            secret=api_key,
        ) from exc


def _parse_prescription(raw_text: str) -> PrescriptionExtractionResponse:
    cleaned = _strip_markdown_fences(raw_text)
    parsed = json.loads(cleaned)
    return PrescriptionExtractionResponse.model_validate(parsed)


async def extract_prescription(
    image_b64: str,
    mime_type: str,
    provider: str,
    api_key: str,
    model: Optional[str] = None,
    base_url: Optional[str] = None,
) -> PrescriptionExtractionResponse:
    """Extract and validate a structured prescription with at most 1 repair retry."""
    resolved_model = resolve_default_model(provider, model)
    raw_output = await _invoke_provider(
        provider=provider,
        api_key=api_key,
        model=resolved_model,
        base_url=base_url,
        system_prompt=SYSTEM_PROMPT,
        user_text=USER_PROMPT,
        image_b64=image_b64,
        mime_type=mime_type,
        json_mode=True,
    )

    try:
        return _parse_prescription(raw_output)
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
            system_prompt=SYSTEM_PROMPT,
            user_text=repair_text,
            image_b64=None,
            mime_type=None,
            json_mode=True,
        )
        try:
            return _parse_prescription(repaired_output)
        except (json.JSONDecodeError, ValidationError) as second_exc:
            raise LLMProviderError(
                422,
                "Could not parse structured prescription from model output",
                secret=api_key,
            ) from second_exc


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
    )
    return resolved_model


def _gemini_sort_key(model_id: str) -> tuple[int, int, int, int, int, tuple[int, int], str]:
    lower = model_id.lower()
    is_gemini = 0 if lower.startswith("gemini") else 1
    is_snapshot = 1 if _SNAPSHOT_RE.search(lower) else 0
    is_exp = 1 if "-exp" in lower else 0
    is_lite = 1 if "-lite" in lower else 0
    is_flash_or_pro = 0 if ("flash" in lower or "pro" in lower) else 1
    ver_match = _VERSION_RE.search(lower)
    if ver_match:
        major = int(ver_match.group(1))
        minor = int(ver_match.group(2) or 0)
        neg_version = (-major, -minor)
    else:
        neg_version = (0, 0)
    return (is_gemini, is_snapshot, is_exp, is_lite, is_flash_or_pro, neg_version, lower)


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

    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            if normalized == "gemini":
                url = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200"
                headers = {"x-goog-api-key": cleaned_key}
                response = await client.get(url, headers=headers)
                _raise_for_status(response, cleaned_key)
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
                _raise_for_status(response, cleaned_key)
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
                _raise_for_status(response, cleaned_key)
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
                resolved_base = (base_url or "").strip().rstrip("/") or OPENROUTER_DEFAULT_BASE_URL
                url = f"{resolved_base}/models"
                headers = {"Authorization": f"Bearer {cleaned_key}"} if cleaned_key else {}
                response = await client.get(url, headers=headers)
                _raise_for_status(response, cleaned_key)
                payload = response.json()
                raw_models = payload.get("data") if isinstance(payload, dict) else []
                model_dicts = [m for m in (raw_models if isinstance(raw_models, list) else []) if isinstance(m, dict)]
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
    except httpx.HTTPError as exc:
        raise LLMProviderError(
            502,
            "Upstream LLM provider error or timeout while listing models",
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
