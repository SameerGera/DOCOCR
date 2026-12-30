"""Dynamic runtime configuration helpers."""

from __future__ import annotations

import os

from dotenv import load_dotenv

load_dotenv()


def get_db_path() -> str:
    """Return SQLite database path from DB_PATH or default."""
    return os.getenv("DB_PATH", "./prescriptions.db").strip() or "./prescriptions.db"


def get_fernet_key_env() -> str:
    """Return FERNET_KEY from environment, or empty string if unset."""
    return os.getenv("FERNET_KEY", "").strip()


def get_fernet_key_file() -> str:
    """Return local Fernet key file path from FERNET_KEY_FILE or default."""
    return os.getenv("FERNET_KEY_FILE", "./.fernet.key").strip() or "./.fernet.key"


def get_allowed_origins() -> list[str]:
    """Return allowed CORS origins parsed from ALLOWED_ORIGINS."""
    raw = os.getenv("ALLOWED_ORIGINS", "").strip()
    if not raw:
        return ["http://localhost:5173", "http://127.0.0.1:5173"]
    origins = [origin.strip() for origin in raw.split(",") if origin.strip()]
    return origins or ["http://localhost:5173", "http://127.0.0.1:5173"]
