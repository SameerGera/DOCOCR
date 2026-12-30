"""Multi-provider Vision LLM router using httpx (Gemini, OpenAI, Anthropic, OpenRouter).

Security & API invariants:
- Never pass API keys in URL query strings (Gemini uses the `x-goog-api-key` header).
- Never pass `temperature` overrides or deprecated `thinking_budget` parameters to Gemini.
- Always validate Vision LLM JSON output through Pydantic v2 (`PrescriptionData`).
- Always sanitize error messages before raising or returning them.
"""

from __future__ import annotations

import json
import re
from typing import Any

import httpx
from pydantic import ValidationError

from app.config import get_default_model, get_llm_timeout_seconds
from app.schemas import PrescriptionData, ProviderName
from app.security import sanitize_error_message
from app.services.preprocessor import PreprocessedImage
from app.services.prompts import SYSTEM_PROMPT, USER_PROMPT

_CODE_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL | re.IGNORECASE)

ANTHROPIC_VERSION = "2023-06-01"


class LLMRouterError(RuntimeError):
    """Structured error raised when an upstream Vision LLM call or parse fails."""

    def __init__(self, message: str, *, status_code: int = 502) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def extract_json_object(raw_text: str) -> dict[str, Any]:
    """Extract the first valid JSON object from model output text."""
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("Model returned an empty response.")

    # Attempt direct parse first.
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    # Check fenced markdown code blocks.
    for match in _CODE_FENCE_RE.finditer(text):
        candidate = match.group(1).strip()
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue

    # Fall back to scanning for the first balanced JSON object.
    decoder = json.JSONDecoder()
    for idx, ch in enumerate(text):
        if ch != "{":
            continue
        try:
            parsed, _ = decoder.raw_decode(text, idx)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue

    raise ValueError("Model response did not contain a valid JSON object.")


def _extract_provider_error_detail(response: httpx.Response) -> str:
    try:
        body = response.json()
    except ValueError:
        return response.text.strip()[:300]

    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            msg = err.get("message")
            if isinstance(msg, str) and msg.strip():
                return msg.strip()[:300]
        elif isinstance(err, str) and err.strip():
            return err.strip()[:300]
        msg = body.get("message")
        if isinstance(msg, str) and msg.strip():
            return msg.strip()[:300]
    return response.text.strip()[:300]


def _raise_for_provider_status(
    provider: ProviderName,
    response: httpx.Response,
    api_key: str,
) -> None:
    if response.is_success:
        return

    detail = sanitize_error_message(
        _extract_provider_error_detail(response),
        secrets=(api_key,),
    )
    code = response.status_code
    if code in (401, 403):
        raise LLMRouterError(
            f"{provider} rejected the API key ({code}): {detail or 'Unauthorized'}",
            status_code=401,
        )
    if code == 404:
        raise LLMRouterError(
            f"{provider} model or endpoint was not found (404): {detail or 'Not found'}",
            status_code=404,
        )
    if code == 429:
        raise LLMRouterError(
            f"{provider} rate limit exceeded (429): {detail or 'Too many requests'}",
            status_code=429,
        )
    if code >= 500:
        raise LLMRouterError(
            f"{provider} upstream server error ({code}): {detail or 'Server error'}",
            status_code=502,
        )
    raise LLMRouterError(
        f"{provider} request failed ({code}): {detail or 'Bad request'}",
        status_code=502,
    )


def _extract_gemini_text(payload: dict[str, Any]) -> str:
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise ValueError("Gemini response contained no candidates.")
    first = candidates[0] if isinstance(candidates[0], dict) else {}
    content = first.get("content") if isinstance(first.get("content"), dict) else {}
    parts = content.get("parts")
    if not isinstance(parts, list):
        raise ValueError("Gemini response contained no content parts.")
    texts = [
        part["text"]
        for part in parts
        if isinstance(part, dict) and isinstance(part.get("text"), str) and not part.get("thought")
    ]
    if not texts:
        texts = [
            part["text"]
            for part in parts
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        ]
    joined = "\n".join(texts).strip()
    if not joined:
        raise ValueError("Gemini returned empty text content.")
    return joined


def _extract_openai_like_text(payload: dict[str, Any], provider: str) -> str:
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        raise ValueError(f"{provider} response contained no choices.")
    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    if not isinstance(message, dict):
        raise ValueError(f"{provider} response contained no message object.")
    content = message.get("content")
    if isinstance(content, str) and content.strip():
        return content.strip()
    if isinstance(content, list):
        parts = [
            item["text"]
            for item in content
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        ]
        joined = "\n".join(parts).strip()
        if joined:
            return joined
    raise ValueError(f"{provider} returned empty message content.")


def _extract_anthropic_text(payload: dict[str, Any]) -> str:
    blocks = payload.get("content")
    if not isinstance(blocks, list) or not blocks:
        raise ValueError("Anthropic response contained no content blocks.")
    parts = [
        block["text"]
        for block in blocks
        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
    ]
    joined = "\n".join(parts).strip()
    if not joined:
        raise ValueError("Anthropic returned empty text content.")
    return joined


async def _call_gemini(
    client: httpx.AsyncClient,
    *,
    api_key: str,
    model: str,
    image: PreprocessedImage,
) -> str:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    headers = {
        "x-goog-api-key": api_key,
        "Content-Type": "application/json",
    }
    # Do NOT send `temperature` overrides or deprecated `thinking_budget` parameters.
    body = {
        "systemInstruction": {
            "parts": [{"text": SYSTEM_PROMPT}],
        },
        "contents": [
            {
                "role": "user",
                "parts": [
                    {"text": USER_PROMPT},
                    {
                        "inlineData": {
                            "mimeType": image.mime_type,
                            "data": image.base64_data,
                        }
                    },
                ],
            }
        ],
        "generationConfig": {
            "responseMimeType": "application/json",
        },
    }
    response = await client.post(url, headers=headers, json=body)
    _raise_for_provider_status("gemini", response, api_key)
    return _extract_gemini_text(response.json())


async def _call_openai(
    client: httpx.AsyncClient,
    *,
    api_key: str,
    model: str,
    image: PreprocessedImage,
) -> str:
    url = "https://api.openai.com/v1/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    body = {
        "model": model,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": USER_PROMPT},
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": f"data:{image.mime_type};base64,{image.base64_data}",
                            "detail": "high",
                        },
                    },
                ],
            },
        ],
    }
    response = await client.post(url, headers=headers, json=body)
    _raise_for_provider_status("openai", response, api_key)
    return _extract_openai_like_text(response.json(), "openai")


async def _call_anthropic(
    client: httpx.AsyncClient,
    *,
    api_key: str,
    model: str,
    image: PreprocessedImage,
) -> str:
    url = "https://api.anthropic.com/v1/messages"
    headers = {
        "x-api-key": api_key,
        "anthropic-version": ANTHROPIC_VERSION,
        "Content-Type": "application/json",
    }
    body = {
        "model": model,
        "max_tokens": 4096,
        "system": SYSTEM_PROMPT,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": image.mime_type,
                            "data": image.base64_data,
                        },
                    },
                    {"type": "text", "text": USER_PROMPT},
                ],
            }
        ],
    }
    response = await client.post(url, headers=headers, json=body)
    _raise_for_provider_status("anthropic", response, api_key)
    return _extract_anthropic_text(response.json())


async def _call_openrouter(
    client: httpx.AsyncClient,
    *,
    api_key: str,
    model: str,
    image: PreprocessedImage,
) -> str:
    url = "https://openrouter.ai/api/v1/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "X-Title": "Prescription Scanner & Digitizer",
    }
    body = {
        "model": model,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": USER_PROMPT},
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": f"data:{image.mime_type};base64,{image.base64_data}",
                        },
                    },
                ],
            },
        ],
    }
    response = await client.post(url, headers=headers, json=body)
    _raise_for_provider_status("openrouter", response, api_key)
    return _extract_openai_like_text(response.json(), "openrouter")


async def extract_prescription(
    *,
    provider: ProviderName,
    api_key: str,
    image: PreprocessedImage,
    model: str | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> tuple[PrescriptionData, str]:
    """Run Vision LLM extraction and validate the output via Pydantic v2."""
    cleaned_key = api_key.strip()
    if not cleaned_key:
        raise LLMRouterError("API key is missing.", status_code=401)

    resolved_model = (model or "").strip() or get_default_model(provider)
    timeout = httpx.Timeout(get_llm_timeout_seconds())

    try:
        async with httpx.AsyncClient(timeout=timeout, transport=transport) as client:
            if provider == "gemini":
                raw_text = await _call_gemini(
                    client, api_key=cleaned_key, model=resolved_model, image=image
                )
            elif provider == "openai":
                raw_text = await _call_openai(
                    client, api_key=cleaned_key, model=resolved_model, image=image
                )
            elif provider == "anthropic":
                raw_text = await _call_anthropic(
                    client, api_key=cleaned_key, model=resolved_model, image=image
                )
            elif provider == "openrouter":
                raw_text = await _call_openrouter(
                    client, api_key=cleaned_key, model=resolved_model, image=image
                )
            else:
                raise LLMRouterError(f"Unsupported provider '{provider}'.", status_code=400)
    except LLMRouterError:
        raise
    except httpx.TimeoutException as exc:
        raise LLMRouterError(
            f"Timed out waiting for {provider} Vision LLM response.",
            status_code=504,
        ) from exc
    except httpx.HTTPError as exc:
        safe = sanitize_error_message(str(exc), secrets=(cleaned_key,))
        raise LLMRouterError(
            f"Network error contacting {provider}: {safe}",
            status_code=502,
        ) from exc
    except ValueError as exc:
        safe = sanitize_error_message(str(exc), secrets=(cleaned_key,))
        raise LLMRouterError(
            f"Unexpected {provider} response format: {safe}",
            status_code=502,
        ) from exc

    try:
        parsed_json = extract_json_object(raw_text)
        validated = PrescriptionData.model_validate(parsed_json)
    except (ValueError, ValidationError) as exc:
        safe = sanitize_error_message(str(exc), secrets=(cleaned_key,))
        raise LLMRouterError(
            f"Vision LLM output failed PrescriptionData validation: {safe}",
            status_code=502,
        ) from exc

    return validated, resolved_model


async def test_provider_connection(
    *,
    provider: ProviderName,
    api_key: str,
    model: str | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> tuple[bool, str, str]:
    """Perform a lightweight authenticated metadata request to verify an API key."""
    cleaned_key = api_key.strip()
    resolved_model = (model or "").strip() or get_default_model(provider)
    timeout = httpx.Timeout(min(get_llm_timeout_seconds(), 20.0))

    try:
        async with httpx.AsyncClient(timeout=timeout, transport=transport) as client:
            if provider == "gemini":
                url = f"https://generativelanguage.googleapis.com/v1beta/models/{resolved_model}"
                response = await client.get(url, headers={"x-goog-api-key": cleaned_key})
            elif provider == "openai":
                url = "https://api.openai.com/v1/models"
                response = await client.get(
                    url,
                    headers={"Authorization": f"Bearer {cleaned_key}"},
                )
            elif provider == "anthropic":
                url = "https://api.anthropic.com/v1/models"
                response = await client.get(
                    url,
                    headers={
                        "x-api-key": cleaned_key,
                        "anthropic-version": ANTHROPIC_VERSION,
                    },
                )
            elif provider == "openrouter":
                url = "https://openrouter.ai/api/v1/key"
                response = await client.get(
                    url,
                    headers={"Authorization": f"Bearer {cleaned_key}"},
                )
            else:
                raise LLMRouterError(f"Unsupported provider '{provider}'.", status_code=400)

            _raise_for_provider_status(provider, response, cleaned_key)
    except LLMRouterError as exc:
        return False, resolved_model, sanitize_error_message(exc.message, secrets=(cleaned_key,))
    except httpx.TimeoutException:
        return False, resolved_model, f"Timed out connecting to {provider}."
    except httpx.HTTPError as exc:
        safe = sanitize_error_message(str(exc), secrets=(cleaned_key,))
        return False, resolved_model, f"Network error connecting to {provider}: {safe}"

    return True, resolved_model, f"Successfully connected to {provider} ({resolved_model})."
