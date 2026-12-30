"""Dynamic runtime configuration helpers."""

from __future__ import annotations

import os

from dotenv import load_dotenv

load_dotenv()


def is_vercel() -> bool:
    """Return True when running inside a Vercel serverless environment."""
    return bool(os.getenv("VERCEL"))


def get_turso_url() -> str:
    """Return Turso libSQL/HTTP database URL from environment."""
    return os.getenv("TURSO_DATABASE_URL", "").strip()


def get_turso_auth_token() -> str:
    """Return Turso authentication token from environment."""
    return os.getenv("TURSO_AUTH_TOKEN", "").strip()


def is_turso_enabled() -> bool:
    """Return True when both Turso URL and auth token are configured."""
    return bool(get_turso_url() and get_turso_auth_token())


def get_db_path() -> str:
    """Return SQLite database path from DB_PATH or serverless-safe default."""
    env_path = os.getenv("DB_PATH", "").strip()
    if env_path:
        return env_path
    if is_vercel() and not is_turso_enabled():
        return "/tmp/prescriptions.db"
    return "./prescriptions.db"


def get_fernet_key_env() -> str:
    """Return FERNET_KEY from environment, or empty string if unset."""
    return os.getenv("FERNET_KEY", "").strip()


def get_fernet_key_file() -> str:
    """Return local Fernet key file path from FERNET_KEY_FILE or serverless-safe default."""
    env_path = os.getenv("FERNET_KEY_FILE", "").strip()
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
    return os.getenv("APP_ACCESS_PIN", "").strip()


def get_auth_secret() -> str:
    """Return optional HMAC signing secret for session cookies from AUTH_SECRET."""
    return os.getenv("AUTH_SECRET", "").strip()


def get_registration_code() -> str:
    """Return optional invite code required to register (falls back to APP_ACCESS_PIN)."""
    code = os.getenv("REGISTRATION_CODE", "").strip()
    if code:
        return code
    return get_app_access_pin()
