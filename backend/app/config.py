"""Dynamic runtime configuration helpers.

All environment variables are resolved inside helper functions rather than frozen
as module-level globals so tests can isolate DB_PATH, FERNET_KEY, and limits via
pytest's ``monkeypatch.setenv``.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Final

from dotenv import load_dotenv

BACKEND_ROOT: Final[Path] = Path(__file__).resolve().parent.parent

# Load .env without overriding already-set process/test environment variables.
load_dotenv(BACKEND_ROOT / ".env", override=False)

APP_VERSION: Final[str] = "1.0.0"

SUPPORTED_PROVIDERS: Final[tuple[str, ...]] = (
    "gemini",
    "openai",
    "anthropic",
    "openrouter",
)

DEFAULT_MODELS: Final[dict[str, str]] = {
    "gemini": "gemini-2.5-flash",
    "openai": "gpt-4o",
    "anthropic": "claude-sonnet-4-20250514",
    "openrouter": "google/gemini-2.5-flash",
}

DEFAULT_CORS_ORIGINS: Final[list[str]] = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]


def get_db_path() -> Path:
    """Return the active SQLite database path from DB_PATH or the default location."""
    raw = os.getenv("DB_PATH", "").strip()
    if raw:
        path = Path(raw)
        if not path.is_absolute():
            return (BACKEND_ROOT / path).resolve()
        return path
    return (BACKEND_ROOT / "data" / "prescriptions.db").resolve()


def get_fernet_key() -> str | None:
    """Return FERNET_KEY if explicitly configured in the environment."""
    raw = os.getenv("FERNET_KEY", "").strip()
    return raw or None


def get_cors_origins() -> list[str]:
    """Return the list of allowed CORS origins."""
    raw = os.getenv("CORS_ORIGINS", "").strip()
    if not raw:
        return list(DEFAULT_CORS_ORIGINS)
    origins = [item.strip() for item in raw.split(",") if item.strip()]
    return origins or list(DEFAULT_CORS_ORIGINS)


def get_max_upload_bytes() -> int:
    """Return maximum allowed upload size in bytes."""
    raw = os.getenv("MAX_UPLOAD_MB", "").strip()
    if not raw:
        return 15 * 1024 * 1024
    try:
        mb = float(raw)
    except ValueError:
        mb = 15.0
    if mb <= 0:
        mb = 15.0
    return int(mb * 1024 * 1024)


def get_llm_timeout_seconds() -> float:
    """Return outbound Vision LLM HTTP request timeout in seconds."""
    raw = os.getenv("LLM_TIMEOUT_SECONDS", "").strip()
    if not raw:
        return 90.0
    try:
        timeout = float(raw)
    except ValueError:
        timeout = 90.0
    return timeout if timeout > 0 else 90.0


def get_default_model(provider: str) -> str:
    """Return the configured or built-in default Vision LLM model ID for a provider."""
    normalized = provider.strip().lower()
    if normalized not in DEFAULT_MODELS:
        raise ValueError(
            f"Unsupported provider '{provider}'. Expected one of: {', '.join(SUPPORTED_PROVIDERS)}."
        )
    env_override = os.getenv(f"{normalized.upper()}_MODEL", "").strip()
    return env_override or DEFAULT_MODELS[normalized]
