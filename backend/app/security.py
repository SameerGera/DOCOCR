"""Fernet encryption, key sanitization, SSRF URL validation, masking, and redaction helpers."""

from __future__ import annotations

import ipaddress
import os
import tempfile
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

from cryptography.fernet import Fernet

from app.config import get_fernet_key_env, get_fernet_key_file

_INVISIBLE_CHARS = ("\u200b", "\u200c", "\u200d", "\ufeff")
_BLOCKED_HOST_SUFFIXES = (".localhost", ".local", ".internal")
_BLOCKED_EXACT_HOSTS = {"localhost", "metadata.google.internal"}


def _write_key_file(path: Path, key: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(key)
    if os.name == "posix":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def get_fernet() -> Fernet:
    """Return a Fernet instance from FERNET_KEY env, key file, or newly generated file."""
    env_key = get_fernet_key_env()
    if env_key:
        return Fernet(env_key.encode("utf-8"))

    key_path = Path(get_fernet_key_file())
    if key_path.exists():
        return Fernet(key_path.read_bytes().strip())

    fallback_path = Path(tempfile.gettempdir()) / ".fernet.key"
    key = Fernet.generate_key()
    try:
        _write_key_file(key_path, key)
        return Fernet(key)
    except (OSError, PermissionError):
        if fallback_path.exists():
            return Fernet(fallback_path.read_bytes().strip())
        _write_key_file(fallback_path, key)
        return Fernet(key)


def sanitize_and_validate_api_key(provider: str, raw_key: str) -> str:
    """Clean invisible/quote wrappers and reject malformed or wrong-provider API keys."""
    cleaned = raw_key or ""
    for ch in _INVISIBLE_CHARS:
        cleaned = cleaned.replace(ch, "")
    cleaned = cleaned.strip()
    while len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ('"', "'"):
        cleaned = cleaned[1:-1].strip()

    if any(ch.isspace() or ord(ch) < 32 or ord(ch) > 126 for ch in cleaned):
        raise ValueError(
            "API key contains invalid whitespace or control characters — paste only the key string."
        )

    lower = cleaned.lower()
    if lower.startswith("http://") or lower.startswith("https://"):
        raise ValueError("Paste your API key string, not a URL.")

    if len(cleaned) < 12:
        raise ValueError("API key is too short — paste the complete key string.")
    if len(cleaned) > 512:
        raise ValueError("API key is too long — paste only the key string.")

    norm_provider = (provider or "").strip().lower()
    if cleaned.startswith("sk-ant-") and norm_provider in ("gemini", "openai"):
        raise ValueError(
            "This looks like an Anthropic key (sk-ant-...). Switch Provider to Anthropic."
        )
    if cleaned.startswith("sk-or-") and norm_provider in ("gemini", "openai", "anthropic"):
        raise ValueError(
            "This looks like an OpenRouter key (sk-or-...). Switch Provider to OpenRouter."
        )
    if (cleaned.startswith("AQ.") or cleaned.startswith("AIza")) and norm_provider in (
        "openai",
        "anthropic",
    ):
        raise ValueError("This looks like a Gemini key. Switch Provider to Gemini.")
    if (
        cleaned.startswith("sk-")
        and not cleaned.startswith("sk-ant-")
        and not cleaned.startswith("sk-or-")
        and norm_provider in ("gemini", "anthropic")
    ):
        raise ValueError("This looks like an OpenAI key. Switch Provider to OpenAI.")

    return cleaned


def validate_base_url(base_url: Optional[str]) -> Optional[str]:
    """Ensure custom LLM base URLs are public HTTPS endpoints (SSRF guard)."""
    cleaned = (base_url or "").strip()
    if not cleaned:
        return None

    parsed = urlparse(cleaned)
    if parsed.scheme.lower() != "https":
        raise ValueError("Custom Base URL must be a public HTTPS endpoint")
    if not parsed.hostname:
        raise ValueError("Custom Base URL must be a public HTTPS endpoint")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Custom Base URL must be a public HTTPS endpoint")
    if parsed.query or parsed.fragment:
        raise ValueError("Custom Base URL must be a public HTTPS endpoint")

    hostname = parsed.hostname.strip().lower().rstrip(".")
    if hostname in _BLOCKED_EXACT_HOSTS or any(
        hostname.endswith(suffix) for suffix in _BLOCKED_HOST_SUFFIXES
    ):
        raise ValueError("Custom Base URL must be a public HTTPS endpoint")

    try:
        ip = ipaddress.ip_address(hostname)
    except ValueError:
        ip = None

    if ip is not None and (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        raise ValueError("Custom Base URL must be a public HTTPS endpoint")

    return cleaned.rstrip("/")


def encrypt_key(raw_key: str) -> str:
    """Encrypt an API key and return a UTF-8 Fernet token."""
    return get_fernet().encrypt(raw_key.encode("utf-8")).decode("utf-8")


def decrypt_key(token: str) -> str:
    """Decrypt a UTF-8 Fernet token back to the raw API key."""
    return get_fernet().decrypt(token.encode("utf-8")).decode("utf-8")


def mask_key(raw_key: str) -> str:
    """Return a masked display string for an API key."""
    if len(raw_key) <= 8:
        return "***" + raw_key[-2:]
    return f"{raw_key[:4]}...{raw_key[-4:]}"


def redact_secret(text: str, secret: Optional[str]) -> str:
    """Replace any occurrence of secret within text with [REDACTED]."""
    if not secret:
        return text
    return text.replace(secret, "[REDACTED]")
