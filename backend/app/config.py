"""Dynamic runtime configuration helpers and fail-closed production validators."""

from __future__ import annotations

import os
from typing import Literal

from cryptography.fernet import Fernet
from dotenv import load_dotenv

load_dotenv()


class HardRequirementError(RuntimeError):
    """Raised when a mandatory production configuration requirement is missing or invalid."""


def _clean_env_value(raw: str) -> str:
    cleaned = (raw or "").strip()
    while len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ('"', "'"):
        cleaned = cleaned[1:-1].strip()
    return cleaned


def _find_env_var(primary: str, fallbacks: tuple[str, ...], suffix: str = "") -> str:
    val = _clean_env_value(os.getenv(primary, ""))
    if val:
        return val
    for name in fallbacks:
        val = _clean_env_value(os.getenv(name, ""))
        if val:
            return val
    if suffix:
        for key in sorted(os.environ.keys()):
            if key.upper().endswith(suffix.upper()):
                val = _clean_env_value(os.getenv(key, ""))
                if val:
                    return val
    return ""


def is_vercel() -> bool:
    """Return True when running inside a Vercel serverless environment."""
    return bool(os.getenv("VERCEL"))


def is_strict_prod() -> bool:
    """Return True on Vercel or when STRICT_PROD_MODE is explicitly enabled."""
    if is_vercel():
        return True
    flag = _clean_env_value(os.getenv("STRICT_PROD_MODE", "")).lower()
    return flag in ("1", "true", "yes")


def get_turso_url() -> str:
    """Return Turso libSQL/HTTP database URL from env (supports prefixed Vercel Marketplace vars)."""
    return _find_env_var(
        "TURSO_DATABASE_URL",
        ("LIBSQL_URL", "TURSO_DB_URL"),
        suffix="_TURSO_DATABASE_URL",
    )


def get_turso_auth_token() -> str:
    """Return Turso authentication token from env (supports prefixed Vercel Marketplace vars)."""
    return _find_env_var(
        "TURSO_AUTH_TOKEN",
        ("LIBSQL_AUTH_TOKEN", "TURSO_TOKEN"),
        suffix="_TURSO_AUTH_TOKEN",
    )


def is_valid_turso_url(raw_url: str) -> bool:
    """Return True when raw_url uses a supported Turso/libSQL scheme."""
    lower = (raw_url or "").strip().lower()
    return (
        lower.startswith("libsql://")
        or lower.startswith("https://")
        or lower.startswith("wss://")
    ) and len(lower) > len("wss://")


def is_turso_enabled() -> bool:
    """Return True when both a valid Turso URL and auth token are configured."""
    return bool(is_valid_turso_url(get_turso_url()) and get_turso_auth_token())


def get_db_path() -> str:
    """Return SQLite database path for local development (never used in strict prod)."""
    env_path = _clean_env_value(os.getenv("DB_PATH", ""))
    if env_path:
        return env_path
    return "./prescriptions.db"


def get_fernet_key_env() -> str:
    """Return FERNET_KEY from environment, or empty string if unset."""
    return _clean_env_value(os.getenv("FERNET_KEY", ""))


def is_valid_fernet_key(raw_key: str) -> bool:
    """Return True if raw_key parses cleanly as a Fernet key."""
    if not raw_key:
        return False
    try:
        Fernet(raw_key.encode("utf-8"))
        return True
    except Exception:
        return False


def get_fernet_source() -> Literal["env", "file", "missing"]:
    """Report whether the Fernet key comes from env, local dev file, or is missing/invalid."""
    env_key = get_fernet_key_env()
    if env_key and is_valid_fernet_key(env_key):
        return "env"
    if is_strict_prod():
        return "missing"
    return "file"


def get_fernet_key_file() -> str:
    """Return local Fernet key file path for local development."""
    env_path = _clean_env_value(os.getenv("FERNET_KEY_FILE", ""))
    if env_path:
        return env_path
    return "./.fernet.key"


def get_missing_hard_requirements() -> list[str]:
    """Validate mandatory production env vars when is_strict_prod() is True."""
    if not is_strict_prod():
        return []
    missing: list[str] = []
    if not is_valid_turso_url(get_turso_url()):
        missing.append("TURSO_DATABASE_URL (missing or invalid Turso URL)")
    if not get_turso_auth_token():
        missing.append("TURSO_AUTH_TOKEN (missing)")
    secret = get_auth_secret()
    if not secret or len(secret) < 32:
        missing.append("AUTH_SECRET (missing or shorter than 32 characters)")
    if not get_registration_code():
        missing.append("REGISTRATION_CODE (or APP_ACCESS_PIN) is required")
    return missing


DEFAULT_LLM_PROVIDER = "openrouter"
DEFAULT_LLM_MODEL = "nvidia/nemotron-3.5-super-vl:free"
DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1"
DEFAULT_GEMINI_MODEL = "gemini-2.5-flash"
DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
DEFAULT_GEMINI_THINKING_LEVEL = "LOW"
_GEMINI_THINKING_LEVELS = frozenset({"MINIMAL", "LOW", "MEDIUM", "HIGH"})
DEFAULT_FALLBACK_LLM_MODEL = "google/gemma-4-26b-a4b-it:free"
DEFAULT_APP_URL = "https://dococr.vercel.app"
_OPENROUTER_DEFAULT_BASE_URLS = frozenset(
    {
        "https://openrouter.ai/api/v1",
        "https://openrouter.ai/api/v1/",
    }
)


def get_llm_provider() -> str:
    """Return the server-side Vision LLM provider (default: openrouter)."""
    return _clean_env_value(os.getenv("LLM_PROVIDER", "")) or DEFAULT_LLM_PROVIDER


def get_llm_model() -> str:
    """Return the server-side Vision LLM model for the active provider."""
    explicit = _clean_env_value(os.getenv("LLM_MODEL", ""))
    if explicit:
        return explicit
    if get_llm_provider().strip().lower() == "gemini":
        return DEFAULT_GEMINI_MODEL
    return DEFAULT_LLM_MODEL


def get_llm_api_key() -> str:
    """Return the server-side LLM API key, accepting provider-specific aliases."""
    primary = _clean_env_value(os.getenv("LLM_API_KEY", ""))
    if primary:
        return primary
    if get_llm_provider().strip().lower() == "gemini":
        return _find_env_var("GEMINI_API_KEY", ())
    return _find_env_var("OPENROUTER_API_KEY", ())


def get_llm_base_url() -> str:
    """Return the Vision LLM base URL for the active provider."""
    configured = _clean_env_value(os.getenv("LLM_BASE_URL", ""))
    if get_llm_provider().strip().lower() == "gemini":
        if not configured or configured.rstrip("/") in {
            url.rstrip("/") for url in _OPENROUTER_DEFAULT_BASE_URLS
        }:
            return DEFAULT_GEMINI_BASE_URL
        return configured
    return configured or DEFAULT_LLM_BASE_URL


def get_fallback_llm_provider() -> str:
    """Return fallback provider, defaulting to the primary LLM_PROVIDER when unset."""
    return _clean_env_value(os.getenv("FALLBACK_LLM_PROVIDER", "")) or get_llm_provider()


def get_fallback_llm_model() -> str:
    """Return fallback model (default: google/gemma-4-26b-a4b-it:free)."""
    return _clean_env_value(os.getenv("FALLBACK_LLM_MODEL", "")) or DEFAULT_FALLBACK_LLM_MODEL


def get_fallback_llm_api_key() -> str:
    """Return fallback LLM API key, defaulting to the primary LLM_API_KEY when unset."""
    return _clean_env_value(os.getenv("FALLBACK_LLM_API_KEY", "")) or get_llm_api_key()


def get_fallback_llm_base_url() -> str:
    """Return fallback LLM base URL, defaulting to the primary LLM_BASE_URL when unset."""
    configured = _clean_env_value(os.getenv("FALLBACK_LLM_BASE_URL", ""))
    if configured:
        fallback_provider = get_fallback_llm_provider().strip().lower()
        if fallback_provider == "gemini" and configured.rstrip("/") in {
            url.rstrip("/") for url in _OPENROUTER_DEFAULT_BASE_URLS
        }:
            return DEFAULT_GEMINI_BASE_URL
        return configured
    fallback_provider = get_fallback_llm_provider().strip().lower()
    if fallback_provider == "gemini":
        return DEFAULT_GEMINI_BASE_URL
    return get_llm_base_url()


def get_gemini_thinking_level() -> str:
    """Return the configured Gemini thinking level (default: LOW)."""
    raw = _clean_env_value(os.getenv("GEMINI_THINKING_LEVEL", "")).upper()
    if raw in _GEMINI_THINKING_LEVELS:
        return raw
    return DEFAULT_GEMINI_THINKING_LEVEL


def resolve_gemini_thinking_level(model: str) -> str:
    """Return a model-safe Gemini thinking level; MINIMAL is Helium-only."""
    level = get_gemini_thinking_level()
    model_id = (model or "").strip().lower()
    if level == "MINIMAL" and "gemini-helium" not in model_id:
        return "LOW"
    return level


def get_app_url() -> str:
    """Return the public app URL used for OpenRouter HTTP-Referer."""
    return _clean_env_value(os.getenv("APP_URL", "")) or DEFAULT_APP_URL


def get_allowed_origins() -> list[str]:
    """Return allowed CORS origins parsed from ALLOWED_ORIGINS."""
    raw = os.getenv("ALLOWED_ORIGINS", "").strip()
    if not raw:
        return ["http://localhost:5173", "http://127.0.0.1:5173"]
    origins = [origin.strip() for origin in raw.split(",") if origin.strip()]
    return origins or ["http://localhost:5173", "http://127.0.0.1:5173"]


def get_app_access_pin() -> str:
    """Return optional legacy clinic access PIN from APP_ACCESS_PIN."""
    return _clean_env_value(os.getenv("APP_ACCESS_PIN", ""))


def get_auth_secret() -> str:
    """Return HMAC signing secret for session cookies from AUTH_SECRET."""
    return _clean_env_value(os.getenv("AUTH_SECRET", ""))


def get_registration_code() -> str:
    """Return optional invite code required to register (falls back to APP_ACCESS_PIN)."""
    code = _clean_env_value(os.getenv("REGISTRATION_CODE", ""))
    if code:
        return code
    return get_app_access_pin()
