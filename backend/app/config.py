"""Dynamic runtime configuration helpers."""

from __future__ import annotations

import os

from dotenv import load_dotenv

load_dotenv()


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


def get_turso_url() -> str:
    """Return Turso libSQL/HTTP database URL from env (supports prefixed Vercel Marketplace vars)."""
    return _find_env_var("TURSO_DATABASE_URL", ("LIBSQL_URL",), suffix="_TURSO_DATABASE_URL")


def get_turso_auth_token() -> str:
    """Return Turso authentication token from env (supports prefixed Vercel Marketplace vars)."""
    return _find_env_var("TURSO_AUTH_TOKEN", ("LIBSQL_AUTH_TOKEN",), suffix="_TURSO_AUTH_TOKEN")


def is_turso_enabled() -> bool:
    """Return True when both Turso URL and auth token are configured."""
    return bool(get_turso_url() and get_turso_auth_token())


def get_db_path() -> str:
    """Return SQLite database path from DB_PATH or serverless-safe default."""
    env_path = _clean_env_value(os.getenv("DB_PATH", ""))
    if env_path:
        return env_path
    if is_vercel() and not is_turso_enabled():
        return "/tmp/prescriptions.db"
    return "./prescriptions.db"


def get_fernet_key_env() -> str:
    """Return FERNET_KEY from environment, or empty string if unset."""
    return _clean_env_value(os.getenv("FERNET_KEY", ""))


def get_fernet_key_file() -> str:
    """Return local Fernet key file path from FERNET_KEY_FILE or serverless-safe default."""
    env_path = _clean_env_value(os.getenv("FERNET_KEY_FILE", ""))
    if env_path:
        return env_path
    if is_vercel():
        return "/tmp/.fernet.key"
    return "./.fernet.key"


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
    """Return optional HMAC signing secret for session cookies from AUTH_SECRET."""
    return _clean_env_value(os.getenv("AUTH_SECRET", ""))


def get_registration_code() -> str:
    """Return optional invite code required to register (falls back to APP_ACCESS_PIN)."""
    code = _clean_env_value(os.getenv("REGISTRATION_CODE", ""))
    if code:
        return code
    return get_app_access_pin()


def get_storage_status() -> dict[str, object]:
    """Return zero-secret persistence diagnostics for /api/v1/health."""
    db_mode = "turso" if is_turso_enabled() else "sqlite"
    fernet_source = "env" if get_fernet_key_env() else "file"
    issues: list[str] = []

    if is_vercel():
        if db_mode != "turso":
            issues.append(
                "Database is using temporary /tmp SQLite (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing on Vercel) — accounts and records will reset on cold start."
            )
        if fernet_source != "env":
            issues.append(
                "FERNET_KEY env var is missing on Vercel — sessions and saved API keys will reset on cold start."
            )

    return {
        "db_mode": db_mode,
        "fernet_source": fernet_source,
        "ephemeral_storage_warning": len(issues) > 0,
        "persistence_issues": issues,
    }
