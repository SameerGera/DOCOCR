"""Fernet encryption, masking, and redaction helpers for BYOK API keys."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Optional

from cryptography.fernet import Fernet

from app.config import get_fernet_key_env, get_fernet_key_file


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
