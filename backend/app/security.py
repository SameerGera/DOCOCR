"""Encryption, masking, and redaction helpers for BYOK API keys."""

from __future__ import annotations

import os
import re
from collections.abc import Iterable
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

from app.config import get_db_path, get_fernet_key

_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"AIza[0-9A-Za-z_\-]{20,}"),
    re.compile(r"sk-ant-[0-9A-Za-z_\-]{16,}"),
    re.compile(r"sk-or-[0-9A-Za-z_\-]{16,}"),
    re.compile(r"sk-[0-9A-Za-z_\-]{16,}"),
)


class SecurityConfigError(RuntimeError):
    """Raised when encryption key configuration is invalid or decryption fails."""


def _key_file_path() -> Path:
    return get_db_path().parent / ".fernet.key"


def _load_or_create_local_key() -> bytes:
    key_path = _key_file_path()
    key_path.parent.mkdir(parents=True, exist_ok=True)
    if key_path.exists():
        data = key_path.read_text(encoding="utf-8").strip().encode("utf-8")
        if data:
            return data
    generated = Fernet.generate_key()
    key_path.write_bytes(generated)
    try:
        os.chmod(key_path, 0o600)
    except OSError:
        # Windows ACLs may ignore POSIX mode bits; safe to continue.
        pass
    return generated


def get_fernet() -> Fernet:
    """Build a Fernet instance dynamically from FERNET_KEY or local key file."""
    env_key = get_fernet_key()
    raw_key = env_key.encode("utf-8") if env_key else _load_or_create_local_key()
    try:
        return Fernet(raw_key)
    except (ValueError, TypeError) as exc:
        raise SecurityConfigError(
            "Invalid FERNET_KEY format. Expected a 32-byte url-safe base64-encoded key."
        ) from exc


def encrypt_secret(plaintext: str) -> str:
    """Encrypt an API key for storage in SQLite."""
    cleaned = plaintext.strip()
    if not cleaned:
        raise ValueError("API key must not be empty.")
    return get_fernet().encrypt(cleaned.encode("utf-8")).decode("utf-8")


def decrypt_secret(ciphertext: str) -> str:
    """Decrypt a stored API key from SQLite."""
    if not ciphertext:
        raise SecurityConfigError("Stored API key ciphertext is empty.")
    try:
        return get_fernet().decrypt(ciphertext.encode("utf-8")).decode("utf-8")
    except InvalidToken as exc:
        raise SecurityConfigError(
            "Unable to decrypt stored API key. Ensure FERNET_KEY matches the key used when saving."
        ) from exc


def mask_api_key(raw_key: str) -> str:
    """Return a non-sensitive masked display hint for an API key."""
    cleaned = raw_key.strip()
    if len(cleaned) <= 8:
        return "*" * len(cleaned)
    return f"{cleaned[:4]}...{cleaned[-4:]}"


def sanitize_error_message(message: str, secrets: Iterable[str] = ()) -> str:
    """Redact raw API keys and recognizable token patterns from error messages."""
    sanitized = str(message)
    for secret in secrets:
        cleaned = secret.strip() if secret else ""
        if cleaned and cleaned in sanitized:
            sanitized = sanitized.replace(cleaned, "[REDACTED]")
    for pattern in _SECRET_PATTERNS:
        sanitized = pattern.sub("[REDACTED]", sanitized)
    return sanitized
