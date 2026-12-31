"""Fernet encryption, key sanitization, SSRF URL validation, masking, and redaction helpers."""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import tempfile
import time
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

from cryptography.fernet import Fernet

from app.config import (
    HardRequirementError,
    get_auth_secret,
    get_fernet_key_env,
    get_fernet_key_file,
    is_strict_prod,
    is_valid_fernet_key,
)

_INVISIBLE_CHARS = ("\u200b", "\u200c", "\u200d", "\ufeff")
_BLOCKED_HOST_SUFFIXES = (".localhost", ".local", ".internal")
_BLOCKED_EXACT_HOSTS = {"localhost", "metadata.google.internal"}
_USERNAME_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{2,31}$")
_SCRYPT_N = 16384
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 32
_SCRYPT_MAXMEM = 32 * 1024 * 1024
_DEFAULT_SESSION_TTL_SECONDS = 14 * 86400


def _write_key_file(path: Path, key: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(key)
    if os.name == "posix":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def _get_fernet_key_bytes() -> bytes:
    env_key = get_fernet_key_env()
    if env_key:
        if not is_valid_fernet_key(env_key):
            if is_strict_prod():
                raise HardRequirementError("FERNET_KEY is invalid in production")
            raise ValueError("FERNET_KEY is not a valid 32-byte urlsafe-base64 Fernet key")
        return env_key.encode("utf-8")

    if is_strict_prod():
        secret = get_auth_secret()
        if secret:
            digest = hashlib.sha256(f"dococr-fernet-v1:{secret}".encode("utf-8")).digest()
            return base64.urlsafe_b64encode(digest)
        raise HardRequirementError("AUTH_SECRET is required in production")

    key_path = Path(get_fernet_key_file())
    if key_path.exists():
        return key_path.read_bytes().strip()

    fallback_path = Path(tempfile.gettempdir()) / ".fernet.key"
    key = Fernet.generate_key()
    try:
        _write_key_file(key_path, key)
        return key
    except (OSError, PermissionError):
        if fallback_path.exists():
            return fallback_path.read_bytes().strip()
        _write_key_file(fallback_path, key)
        return key


def get_fernet() -> Fernet:
    """Return a Fernet instance from FERNET_KEY env, key file, or newly generated file."""
    return Fernet(_get_fernet_key_bytes())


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


def _get_user_fernet(user_id: int) -> Fernet:
    """Derive a deterministic per-user Fernet instance anchored to the master key."""
    master_bytes = _get_fernet_key_bytes()
    info = f"dococr-user-key-v1:{int(user_id)}".encode("utf-8")
    derived_raw = hmac.new(master_bytes, info, hashlib.sha256).digest()
    return Fernet(base64.urlsafe_b64encode(derived_raw))


def encrypt_user_key(user_id: int, raw_key: str) -> str:
    """Encrypt an LLM API key cryptographically bound to user_id."""
    return _get_user_fernet(user_id).encrypt(raw_key.encode("utf-8")).decode("utf-8")


def decrypt_user_key(user_id: int, token: str) -> str:
    """Decrypt a user-bound LLM API key; raises InvalidToken for any other user_id."""
    return _get_user_fernet(user_id).decrypt(token.encode("utf-8")).decode("utf-8")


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


def normalize_and_validate_username(raw: str) -> str:
    """Normalize (strip + lowercase) and validate a username."""
    cleaned = (raw or "").strip().lower()
    if not _USERNAME_RE.match(cleaned):
        raise ValueError(
            "Username must be 3-32 characters, start with a letter or digit, and use only letters, digits, '_', '.', or '-'."
        )
    return cleaned


def hash_password(password: str) -> str:
    """Hash a password with stdlib scrypt and a random 16-byte salt."""
    if not isinstance(password, str) or len(password) < 8 or len(password) > 128:
        raise ValueError("Password must be between 8 and 128 characters.")
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        maxmem=_SCRYPT_MAXMEM,
        dklen=_SCRYPT_DKLEN,
    )
    b64_salt = base64.b64encode(salt).decode("ascii")
    b64_dk = base64.b64encode(dk).decode("ascii")
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${b64_salt}${b64_dk}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against a stored scrypt hash in constant time."""
    if not password or not stored_hash or len(password) > 128:
        return False
    try:
        parts = stored_hash.split("$")
        if len(parts) != 6 or parts[0] != "scrypt":
            return False
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
        salt = base64.b64decode(parts[4].encode("ascii"), validate=True)
        expected_dk = base64.b64decode(parts[5].encode("ascii"), validate=True)
        if n <= 0 or r <= 0 or p <= 0 or not salt or not expected_dk:
            return False
        actual_dk = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=n,
            r=r,
            p=p,
            maxmem=max(_SCRYPT_MAXMEM, 256 * n * r),
            dklen=len(expected_dk),
        )
        return hmac.compare_digest(actual_dk, expected_dk)
    except Exception:
        return False


def _get_session_signing_key() -> bytes:
    secret = get_auth_secret()
    if secret:
        return hashlib.sha256(secret.encode("utf-8")).digest()
    if is_strict_prod():
        raise HardRequirementError("AUTH_SECRET is required in production")
    return hmac.new(_get_fernet_key_bytes(), b"dococr-session-v1", hashlib.sha256).digest()


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode((text + padding).encode("ascii"))


def create_session_token(
    user_id: int,
    username: str,
    session_version: int = 1,
    ttl_seconds: int = _DEFAULT_SESSION_TTL_SECONDS,
) -> str:
    """Create an HMAC-SHA256 signed compact session token."""
    payload = {
        "uid": int(user_id),
        "u": username,
        "ver": int(session_version),
        "exp": int(time.time()) + int(ttl_seconds),
    }
    payload_bytes = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    payload_b64 = _b64url_encode(payload_bytes)
    sig = hmac.new(_get_session_signing_key(), payload_b64.encode("ascii"), hashlib.sha256).digest()
    sig_b64 = _b64url_encode(sig)
    return f"{payload_b64}.{sig_b64}"


def verify_session_token(token: Optional[str]) -> Optional[dict[str, Any]]:
    """Verify an HMAC-signed session token and return its payload if valid and unexpired."""
    if not token or "." not in token:
        return None
    parts = token.split(".")
    if len(parts) != 2:
        return None
    payload_b64, sig_b64 = parts
    if not payload_b64 or not sig_b64:
        return None
    try:
        expected_sig = hmac.new(
            _get_session_signing_key(), payload_b64.encode("ascii"), hashlib.sha256
        ).digest()
        expected_sig_b64 = _b64url_encode(expected_sig)
        if not hmac.compare_digest(sig_b64, expected_sig_b64):
            return None
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        if not isinstance(payload, dict):
            return None
        exp = int(payload["exp"])
        uid = int(payload["uid"])
        ver = int(payload["ver"])
        username = str(payload["u"])
        if exp <= int(time.time()) or uid <= 0 or ver <= 0 or not username:
            return None
        return {"uid": uid, "u": username, "ver": ver, "exp": exp}
    except Exception:
        return None
