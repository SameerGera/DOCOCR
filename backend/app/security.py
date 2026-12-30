"""Fernet encryption, masking, and redaction helpers for BYOK API keys."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

from cryptography.fernet import Fernet

from app.config import get_fernet_key_env, get_fernet_key_file


def get_fernet() -> Fernet:
    """Return a Fernet instance from FERNET_KEY env, key file, or newly generated file."""
    env_key = get_fernet_key_env()
    if env_key:
        return Fernet(env_key.encode("utf-8"))

    key_path = Path(get_fernet_key_file())
    if key_path.exists():
        return Fernet(key_path.read_bytes().strip())

    key = Fernet.generate_key()
    key_path.parent.mkdir(parents=True, exist_ok=True)
    key_path.write_bytes(key)
    if os.name == "posix":
        try:
            os.chmod(key_path, 0o600)
        except OSError:
            pass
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
