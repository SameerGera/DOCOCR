"""Dual-mode async SQLite persistence layer (local aiosqlite + Turso Hrana HTTP)."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import aiosqlite
import httpx

from app.config import (
    HardRequirementError,
    get_db_path,
    get_turso_auth_token,
    get_turso_url,
    is_strict_prod,
    is_turso_enabled,
)
from app.schemas import (
    PrescriptionExtractionResponse,
    PrescriptionRecord,
    PrescriptionSummary,
    PrintSettings,
)
from app.utils_phone import normalize_phone


class UsernameTakenError(Exception):
    """Raised when creating a user with a username that already exists."""


_CREATE_USERS_SQL = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT,
    password_hash TEXT NOT NULL,
    session_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)
"""

_CREATE_USER_PROVIDER_SETTINGS_SQL = """
CREATE TABLE IF NOT EXISTS user_provider_settings (
    user_id INTEGER NOT NULL,
    provider TEXT NOT NULL,
    encrypted_api_key TEXT NOT NULL,
    model_name TEXT NOT NULL,
    base_url TEXT,
    is_active INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, provider),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)
"""

_CREATE_PRESCRIPTIONS_SQL = """
CREATE TABLE IF NOT EXISTS prescriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    patient_phone TEXT,
    patient_name TEXT,
    visit_date TEXT,
    diagnosis TEXT NOT NULL DEFAULT '',
    overall_confidence TEXT NOT NULL DEFAULT 'medium',
    medication_count INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)
"""

_ALTER_ADD_PHONE_SQL = "ALTER TABLE prescriptions ADD COLUMN patient_phone TEXT"
_ALTER_ADD_USER_ID_SQL = "ALTER TABLE prescriptions ADD COLUMN user_id INTEGER"
_CREATE_PHONE_INDEX_SQL = (
    "CREATE INDEX IF NOT EXISTS idx_prescriptions_phone ON prescriptions(patient_phone)"
)
_CREATE_USER_UPDATED_INDEX_SQL = (
    "CREATE INDEX IF NOT EXISTS idx_prescriptions_user_updated "
    "ON prescriptions(user_id, updated_at DESC)"
)
_CREATE_USER_PHONE_INDEX_SQL = (
    "CREATE INDEX IF NOT EXISTS idx_prescriptions_user_phone "
    "ON prescriptions(user_id, patient_phone)"
)

_CREATE_USER_OCR_CORRECTIONS_SQL = """
CREATE TABLE IF NOT EXISTS user_ocr_corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    field_type TEXT NOT NULL,
    wrong_text TEXT NOT NULL,
    wrong_text_norm TEXT NOT NULL,
    corrected_text TEXT NOT NULL,
    times_seen INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(user_id, field_type, wrong_text_norm),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)
"""

_CREATE_OCR_CORRECTIONS_INDEX_SQL = (
    "CREATE INDEX IF NOT EXISTS idx_ocr_corrections_user_rank "
    "ON user_ocr_corrections(user_id, times_seen DESC, updated_at DESC)"
)

_CREATE_AUTH_RATE_LIMITS_SQL = """
CREATE TABLE IF NOT EXISTS auth_rate_limits (
    bucket_key TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    request_count INTEGER NOT NULL,
    PRIMARY KEY (bucket_key, window_start)
)
"""

_CREATE_USER_PRINT_SETTINGS_SQL = """
CREATE TABLE IF NOT EXISTS user_print_settings (
    user_id INTEGER PRIMARY KEY,
    paper_size TEXT NOT NULL DEFAULT 'A4',
    custom_width_mm REAL NOT NULL DEFAULT 210.0,
    custom_height_mm REAL NOT NULL DEFAULT 297.0,
    margin_top_mm REAL NOT NULL DEFAULT 46.0,
    margin_right_mm REAL NOT NULL DEFAULT 12.0,
    margin_bottom_mm REAL NOT NULL DEFAULT 48.0,
    margin_left_mm REAL NOT NULL DEFAULT 64.0,
    font_scale REAL NOT NULL DEFAULT 0.95,
    hide_digital_header INTEGER NOT NULL DEFAULT 1,
    include_template_bg INTEGER NOT NULL DEFAULT 0,
    compact_pad_layout TEXT NOT NULL DEFAULT 'auto',
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)
"""

_ALTER_ADD_COMPACT_PAD_LAYOUT_SQL = (
    "ALTER TABLE user_print_settings "
    "ADD COLUMN compact_pad_layout TEXT NOT NULL DEFAULT 'auto'"
)

_init_cache_key: Optional[tuple[bool, str]] = None
_init_lock: Optional[asyncio.Lock] = None
_init_lock_loop: Optional[asyncio.AbstractEventLoop] = None


def _get_init_lock() -> asyncio.Lock:
    global _init_lock, _init_lock_loop
    running_loop = asyncio.get_running_loop()
    if _init_lock is None or _init_lock_loop is not running_loop:
        _init_lock = asyncio.Lock()
        _init_lock_loop = running_loop
    return _init_lock


def _current_cache_key() -> tuple[bool, str]:
    turso_active = is_turso_enabled()
    target = get_turso_url() if turso_active else get_db_path()
    return (turso_active, target)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_turso_pipeline_url(raw_url: str) -> str:
    cleaned = raw_url.strip()
    while len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ('"', "'"):
        cleaned = cleaned[1:-1].strip()
    for scheme in ("libsql://", "turso://", "wss://", "ws://"):
        if cleaned.lower().startswith(scheme):
            cleaned = "https://" + cleaned[len(scheme) :]
            break
    return cleaned.rstrip("/") + "/v2/pipeline"


def _encode_turso_arg(value: Any) -> dict[str, Any]:
    if value is None:
        return {"type": "null"}
    if isinstance(value, bool):
        return {"type": "integer", "value": "1" if value else "0"}
    if isinstance(value, int):
        return {"type": "integer", "value": str(value)}
    if isinstance(value, float):
        return {"type": "float", "value": value}
    return {"type": "text", "value": str(value)}


def _decode_turso_cell(cell: dict[str, Any]) -> Any:
    cell_type = cell.get("type")
    if cell_type == "null":
        return None
    if cell_type == "integer":
        return int(cell["value"])
    if cell_type == "float":
        return float(cell["value"])
    if cell_type == "text":
        return str(cell["value"])
    return cell.get("value")


async def _turso_pipeline(
    statements: list[tuple[str, list[Any]]],
    *,
    ignore_error_substrings: tuple[str, ...] = (),
) -> list[dict[str, Any]]:
    """Execute one or more SQL statements against Turso Hrana HTTP /v2/pipeline."""
    url = _normalize_turso_pipeline_url(get_turso_url())
    token = get_turso_auth_token()
    requests: list[dict[str, Any]] = [
        {
            "type": "execute",
            "stmt": {
                "sql": sql,
                "args": [_encode_turso_arg(arg) for arg in args],
            },
        }
        for sql, args in statements
    ]
    requests.append({"type": "close"})

    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }

    async with httpx.AsyncClient(timeout=20.0) as client:
        response = await client.post(url, headers=headers, json={"requests": requests})
        response.raise_for_status()
        body = response.json()

    results = body.get("results", [])
    executed: list[dict[str, Any]] = []
    for item in results:
        if item.get("type") == "error":
            err = item.get("error") or {}
            message = err.get("message") if isinstance(err, dict) else str(err)
            lower_msg = (message or "").lower()
            if ignore_error_substrings and any(
                sub in lower_msg for sub in ignore_error_substrings
            ):
                executed.append(
                    {"rows": [], "affected_row_count": 0, "last_insert_rowid": None}
                )
                continue
            raise RuntimeError(message or "Turso pipeline execution error")

        resp_payload = item.get("response") or {}
        if resp_payload.get("type") != "execute":
            continue

        result_data = resp_payload.get("result") or {}
        cols = result_data.get("cols") or []
        col_names = [col["name"] for col in cols]
        raw_rows = result_data.get("rows") or []
        decoded_rows: list[dict[str, Any]] = []
        for raw_row in raw_rows:
            decoded_row = {
                col_names[idx]: _decode_turso_cell(cell)
                for idx, cell in enumerate(raw_row)
            }
            decoded_rows.append(decoded_row)

        raw_last_id = result_data.get("last_insert_rowid")
        last_insert_rowid = int(raw_last_id) if raw_last_id is not None else None
        affected_row_count = int(result_data.get("affected_row_count") or 0)
        executed.append(
            {
                "rows": decoded_rows,
                "affected_row_count": affected_row_count,
                "last_insert_rowid": last_insert_rowid,
            }
        )

    return executed


def _assert_db_configured() -> None:
    if is_strict_prod() and not is_turso_enabled():
        raise HardRequirementError(
            "Turso database (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN) is required in production; "
            "ephemeral /tmp SQLite is disabled."
        )


@asynccontextmanager
async def _open_db() -> AsyncIterator[aiosqlite.Connection]:
    _assert_db_configured()
    if is_strict_prod():
        raise HardRequirementError("Local SQLite is disabled in strict production mode.")
    db_path = get_db_path()
    Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    async with aiosqlite.connect(db_path) as conn:
        conn.row_factory = aiosqlite.Row
        yield conn


async def _create_tables() -> None:
    if is_turso_enabled():
        await _turso_pipeline(
            [
                (_CREATE_USERS_SQL, []),
                (_CREATE_USER_PROVIDER_SETTINGS_SQL, []),
                (_CREATE_PRESCRIPTIONS_SQL, []),
                (_CREATE_USER_OCR_CORRECTIONS_SQL, []),
                (_CREATE_USER_PRINT_SETTINGS_SQL, []),
                (_CREATE_AUTH_RATE_LIMITS_SQL, []),
                (_CREATE_PHONE_INDEX_SQL, []),
                (_CREATE_USER_UPDATED_INDEX_SQL, []),
                (_CREATE_USER_PHONE_INDEX_SQL, []),
                (_CREATE_OCR_CORRECTIONS_INDEX_SQL, []),
            ]
        )
        await _turso_pipeline(
            [
                (_ALTER_ADD_PHONE_SQL, []),
                (_ALTER_ADD_USER_ID_SQL, []),
                (_ALTER_ADD_COMPACT_PAD_LAYOUT_SQL, []),
            ],
            ignore_error_substrings=("duplicate column",),
        )
        return

    async with _open_db() as conn:
        await conn.execute(_CREATE_USERS_SQL)
        await conn.execute(_CREATE_USER_PROVIDER_SETTINGS_SQL)
        await conn.execute(_CREATE_PRESCRIPTIONS_SQL)
        await conn.execute(_CREATE_USER_OCR_CORRECTIONS_SQL)
        await conn.execute(_CREATE_USER_PRINT_SETTINGS_SQL)
        await conn.execute(_CREATE_AUTH_RATE_LIMITS_SQL)
        for alter_sql in (
            _ALTER_ADD_PHONE_SQL,
            _ALTER_ADD_USER_ID_SQL,
            _ALTER_ADD_COMPACT_PAD_LAYOUT_SQL,
        ):
            try:
                await conn.execute(alter_sql)
            except Exception:
                # Column already exists on migrated databases.
                pass
        await conn.execute(_CREATE_PHONE_INDEX_SQL)
        await conn.execute(_CREATE_USER_UPDATED_INDEX_SQL)
        await conn.execute(_CREATE_USER_PHONE_INDEX_SQL)
        await conn.execute(_CREATE_OCR_CORRECTIONS_INDEX_SQL)
        await conn.commit()


async def ensure_db_initialized() -> None:
    """Guarantee tables exist for the active backend/path (fail-closed in strict prod)."""
    global _init_cache_key
    _assert_db_configured()
    target_key = _current_cache_key()
    if _init_cache_key == target_key:
        return
    async with _get_init_lock():
        _assert_db_configured()
        target_key = _current_cache_key()
        if _init_cache_key == target_key:
            return
        await _create_tables()
        _init_cache_key = target_key


async def init_db() -> None:
    """Create users, user_provider_settings, and prescriptions tables if missing."""
    global _init_cache_key
    _assert_db_configured()
    async with _get_init_lock():
        target_key = _current_cache_key()
        await _create_tables()
        _init_cache_key = target_key


async def check_db_health() -> tuple[bool, Optional[str]]:
    """Verify database connectivity with ensure_db_initialized() + SELECT 1."""
    try:
        _assert_db_configured()
        await ensure_db_initialized()
        if is_turso_enabled():
            await _turso_pipeline([("SELECT 1", [])])
        else:
            async with _open_db() as conn:
                cursor = await conn.execute("SELECT 1")
                await cursor.fetchone()
        return (True, None)
    except Exception as exc:
        msg = str(exc).strip() or type(exc).__name__
        token = get_turso_auth_token()
        if token:
            msg = msg.replace(token, "[REDACTED]")
        return (False, msg[:240])


def _row_to_user_dict(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "username": str(row["username"]),
        "display_name": row["display_name"],
        "password_hash": str(row["password_hash"]),
        "session_version": int(row["session_version"]),
        "created_at": str(row["created_at"]),
        "updated_at": str(row["updated_at"]),
    }


def _row_to_provider_dict(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "provider": row["provider"],
        "encrypted_api_key": row["encrypted_api_key"],
        "model_name": row["model_name"],
        "base_url": row["base_url"],
        "is_active": bool(row["is_active"]),
        "updated_at": row["updated_at"],
    }


def _row_to_record(row: Mapping[str, Any]) -> PrescriptionRecord:
    payload = json.loads(row["payload_json"])
    validated = PrescriptionExtractionResponse.model_validate(payload)
    return PrescriptionRecord(
        id=int(row["id"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        **validated.model_dump(),
    )


async def create_user(
    username: str,
    password_hash: str,
    display_name: Optional[str] = None,
) -> dict[str, Any]:
    """Create a new user account; raises UsernameTakenError on duplicate username."""
    await ensure_db_initialized()
    now = _utc_now()
    cleaned_display = (display_name or "").strip() or None
    insert_sql = """
        INSERT INTO users (
            username, display_name, password_hash, session_version, created_at, updated_at
        )
        VALUES (?, ?, ?, 1, ?, ?)
    """
    params = [username, cleaned_display, password_hash, now, now]

    if is_turso_enabled():
        select_user_sql = """
            SELECT id, username, display_name, password_hash, session_version, created_at, updated_at
            FROM users
            WHERE username = ?
        """
        try:
            results = await _turso_pipeline(
                [
                    (insert_sql, params),
                    (select_user_sql, [username]),
                ]
            )
        except RuntimeError as exc:
            if "unique constraint" in str(exc).lower():
                raise UsernameTakenError(f"Username '{username}' is already taken") from exc
            raise
        if len(results) >= 2 and results[-1]["rows"]:
            return _row_to_user_dict(results[-1]["rows"][0])
        last_id = results[0]["last_insert_rowid"] if results else None
        if last_id is None:
            raise RuntimeError("Turso did not return the created user row or last_insert_rowid")
        return {
            "id": int(last_id),
            "username": username,
            "display_name": cleaned_display,
            "password_hash": password_hash,
            "session_version": 1,
            "created_at": now,
            "updated_at": now,
        }

    async with _open_db() as conn:
        try:
            cursor = await conn.execute(insert_sql, tuple(params))
            await conn.commit()
        except sqlite3.IntegrityError as exc:
            raise UsernameTakenError(f"Username '{username}' is already taken") from exc
        user_id = int(cursor.lastrowid)

    return {
        "id": user_id,
        "username": username,
        "display_name": cleaned_display,
        "password_hash": password_hash,
        "session_version": 1,
        "created_at": now,
        "updated_at": now,
    }


async def get_user_by_username(username: str) -> Optional[dict[str, Any]]:
    """Fetch a user row by normalized username."""
    await ensure_db_initialized()
    sql = """
        SELECT id, username, display_name, password_hash, session_version, created_at, updated_at
        FROM users
        WHERE username = ?
    """
    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [username])])
        rows = results[0]["rows"]
        return _row_to_user_dict(rows[0]) if rows else None

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (username,))
        row = await cursor.fetchone()
    return _row_to_user_dict(row) if row is not None else None


async def get_user_by_id(user_id: int) -> Optional[dict[str, Any]]:
    """Fetch a user row by integer ID."""
    await ensure_db_initialized()
    sql = """
        SELECT id, username, display_name, password_hash, session_version, created_at, updated_at
        FROM users
        WHERE id = ?
    """
    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [int(user_id)])])
        rows = results[0]["rows"]
        return _row_to_user_dict(rows[0]) if rows else None

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (int(user_id),))
        row = await cursor.fetchone()
    return _row_to_user_dict(row) if row is not None else None


async def update_user_password(user_id: int, new_password_hash: str) -> Optional[dict[str, Any]]:
    """Update a user's password hash and increment session_version to revoke old sessions."""
    await ensure_db_initialized()
    now = _utc_now()
    update_sql = """
        UPDATE users SET
            password_hash = ?,
            session_version = session_version + 1,
            updated_at = ?
        WHERE id = ?
    """
    select_sql = """
        SELECT id, username, display_name, password_hash, session_version, created_at, updated_at
        FROM users
        WHERE id = ?
    """
    if is_turso_enabled():
        results = await _turso_pipeline(
            [
                (update_sql, [new_password_hash, now, int(user_id)]),
                (select_sql, [int(user_id)]),
            ]
        )
        rows = results[-1]["rows"]
        return _row_to_user_dict(rows[0]) if rows else None

    async with _open_db() as conn:
        await conn.execute(update_sql, (new_password_hash, now, int(user_id)))
        await conn.commit()
        cursor = await conn.execute(select_sql, (int(user_id),))
        row = await cursor.fetchone()
    return _row_to_user_dict(row) if row is not None else None


async def upsert_provider_setting(
    user_id: int,
    provider: str,
    encrypted_api_key: str,
    model_name: str,
    base_url: Optional[str],
    set_active: bool = True,
) -> dict[str, Any]:
    """Upsert an encrypted provider setting strictly scoped to user_id."""
    await ensure_db_initialized()
    now = _utc_now()
    uid = int(user_id)
    is_active_val = 1 if set_active else 0

    upsert_sql = """
        INSERT INTO user_provider_settings (
            user_id, provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, provider) DO UPDATE SET
            encrypted_api_key = excluded.encrypted_api_key,
            model_name = excluded.model_name,
            base_url = excluded.base_url,
            is_active = excluded.is_active,
            updated_at = excluded.updated_at
    """
    select_sql = """
        SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        FROM user_provider_settings
        WHERE user_id = ? AND provider = ?
    """

    if is_turso_enabled():
        statements: list[tuple[str, list[Any]]] = []
        if set_active:
            statements.append(
                ("UPDATE user_provider_settings SET is_active = 0 WHERE user_id = ?", [uid])
            )
        statements.append(
            (
                upsert_sql,
                [uid, provider, encrypted_api_key, model_name, base_url, is_active_val, now],
            )
        )
        statements.append((select_sql, [uid, provider]))
        results = await _turso_pipeline(statements)
        rows = results[-1]["rows"]
        if not rows:
            raise RuntimeError("Failed to read back saved provider setting from Turso")
        return _row_to_provider_dict(rows[0])

    async with _open_db() as conn:
        if set_active:
            await conn.execute(
                "UPDATE user_provider_settings SET is_active = 0 WHERE user_id = ?",
                (uid,),
            )
        await conn.execute(
            upsert_sql,
            (uid, provider, encrypted_api_key, model_name, base_url, is_active_val, now),
        )
        await conn.commit()

        cursor = await conn.execute(select_sql, (uid, provider))
        row = await cursor.fetchone()

    assert row is not None
    return _row_to_provider_dict(row)


async def list_provider_settings(user_id: int) -> list[dict[str, Any]]:
    """List all stored provider settings belonging strictly to user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = """
        SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        FROM user_provider_settings
        WHERE user_id = ?
        ORDER BY is_active DESC, updated_at DESC, provider ASC
    """

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [uid])])
        return [_row_to_provider_dict(row) for row in results[0]["rows"]]

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (uid,))
        rows = await cursor.fetchall()
    return [_row_to_provider_dict(row) for row in rows]


async def update_provider_model(
    user_id: int,
    provider: str,
    model_name: str,
    base_url: Optional[str] = None,
    set_active: bool = True,
) -> Optional[dict[str, Any]]:
    """Update the selected model on a saved provider row belonging to user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    existing = await get_provider_setting(uid, provider)
    if existing is None:
        return None

    now = _utc_now()
    resolved_base_url = base_url if base_url is not None else existing["base_url"]
    is_active_val = 1 if set_active else (1 if existing["is_active"] else 0)

    update_sql = """
        UPDATE user_provider_settings SET
            model_name = ?,
            base_url = ?,
            is_active = ?,
            updated_at = ?
        WHERE user_id = ? AND provider = ?
    """
    select_sql = """
        SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        FROM user_provider_settings
        WHERE user_id = ? AND provider = ?
    """

    if is_turso_enabled():
        statements: list[tuple[str, list[Any]]] = []
        if set_active:
            statements.append(
                ("UPDATE user_provider_settings SET is_active = 0 WHERE user_id = ?", [uid])
            )
        statements.append(
            (update_sql, [model_name, resolved_base_url, is_active_val, now, uid, provider])
        )
        statements.append((select_sql, [uid, provider]))
        results = await _turso_pipeline(statements)
        rows = results[-1]["rows"]
        if not rows:
            return None
        return _row_to_provider_dict(rows[0])

    async with _open_db() as conn:
        if set_active:
            await conn.execute(
                "UPDATE user_provider_settings SET is_active = 0 WHERE user_id = ?",
                (uid,),
            )
        await conn.execute(
            update_sql,
            (model_name, resolved_base_url, is_active_val, now, uid, provider),
        )
        await conn.commit()
        cursor = await conn.execute(select_sql, (uid, provider))
        row = await cursor.fetchone()

    if row is None:
        return None
    return _row_to_provider_dict(row)


async def get_provider_setting(
    user_id: int,
    provider: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    """Fetch a provider setting (or active one) strictly scoped to user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    if provider is not None:
        sql = """
            SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
            FROM user_provider_settings
            WHERE user_id = ? AND provider = ?
        """
        args: list[Any] = [uid, provider]
    else:
        sql = """
            SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
            FROM user_provider_settings
            WHERE user_id = ?
            ORDER BY is_active DESC, updated_at DESC
            LIMIT 1
        """
        args = [uid]

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, args)])
        rows = results[0]["rows"]
        if not rows:
            return None
        return _row_to_provider_dict(rows[0])

    async with _open_db() as conn:
        cursor = await conn.execute(sql, tuple(args))
        row = await cursor.fetchone()

    if row is None:
        return None
    return _row_to_provider_dict(row)


async def delete_provider_setting(user_id: int, provider: str) -> bool:
    """Delete a stored provider API key row strictly belonging to user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = "DELETE FROM user_provider_settings WHERE user_id = ? AND provider = ?"

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [uid, provider])])
        return results[0]["affected_row_count"] > 0

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (uid, provider))
        await conn.commit()
        return cursor.rowcount > 0


async def create_prescription(
    user_id: int,
    data: PrescriptionExtractionResponse,
) -> PrescriptionRecord:
    """Insert a new prescription record owned by user_id and return it."""
    await ensure_db_initialized()
    now = _utc_now()
    uid = int(user_id)
    payload_json = data.model_dump_json()
    sql = """
        INSERT INTO prescriptions (
            user_id, patient_phone, patient_name, visit_date, diagnosis, overall_confidence,
            medication_count, payload_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """
    params = [
        uid,
        normalize_phone(data.patient.phone),
        data.patient.name,
        data.patient.date,
        data.clinical.diagnosis,
        data.overall_confidence,
        len(data.medications),
        payload_json,
        now,
        now,
    ]

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, params)])
        last_id = results[0]["last_insert_rowid"]
        if last_id is None:
            raise RuntimeError("Turso did not return last_insert_rowid for prescription insert")
        record_id = int(last_id)
    else:
        async with _open_db() as conn:
            cursor = await conn.execute(sql, tuple(params))
            await conn.commit()
            record_id = int(cursor.lastrowid)

    return PrescriptionRecord(
        id=record_id,
        created_at=now,
        updated_at=now,
        **data.model_dump(),
    )


async def list_prescriptions(user_id: int) -> list[PrescriptionSummary]:
    """List saved prescription summaries belonging strictly to user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = """
        SELECT
            id, patient_phone, patient_name, visit_date, diagnosis, overall_confidence,
            medication_count, payload_json, created_at, updated_at
        FROM prescriptions
        WHERE user_id = ?
        ORDER BY updated_at DESC, id DESC
    """

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [uid])])
        rows: list[Mapping[str, Any]] = results[0]["rows"]
    else:
        async with _open_db() as conn:
            cursor = await conn.execute(sql, (uid,))
            rows = list(await cursor.fetchall())

    summaries: list[PrescriptionSummary] = []
    for row in rows:
        phone = row["patient_phone"]
        if not phone and row["payload_json"]:
            try:
                raw_payload = json.loads(row["payload_json"])
                raw_phone = (raw_payload.get("patient") or {}).get("phone")
                phone = normalize_phone(raw_phone)
            except Exception:
                phone = None
        summaries.append(
            PrescriptionSummary(
                id=int(row["id"]),
                patient_phone=phone,
                patient_name=row["patient_name"],
                visit_date=row["visit_date"],
                diagnosis=row["diagnosis"],
                overall_confidence=row["overall_confidence"],
                medication_count=int(row["medication_count"]),
                created_at=row["created_at"],
                updated_at=row["updated_at"],
            )
        )
    return summaries


async def get_prescription(user_id: int, prescription_id: int) -> Optional[PrescriptionRecord]:
    """Fetch a single prescription record owned by user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = "SELECT * FROM prescriptions WHERE id = ? AND user_id = ?"

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [int(prescription_id), uid])])
        rows = results[0]["rows"]
        if not rows:
            return None
        return _row_to_record(rows[0])

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (int(prescription_id), uid))
        row = await cursor.fetchone()
    if row is None:
        return None
    return _row_to_record(row)


async def update_prescription(
    user_id: int,
    prescription_id: int,
    data: PrescriptionExtractionResponse,
) -> Optional[PrescriptionRecord]:
    """Update an existing prescription record owned by user_id."""
    await ensure_db_initialized()
    now = _utc_now()
    uid = int(user_id)
    pid = int(prescription_id)
    payload_json = data.model_dump_json()
    select_sql = "SELECT created_at FROM prescriptions WHERE id = ? AND user_id = ?"
    update_sql = """
        UPDATE prescriptions SET
            patient_phone = ?,
            patient_name = ?,
            visit_date = ?,
            diagnosis = ?,
            overall_confidence = ?,
            medication_count = ?,
            payload_json = ?,
            updated_at = ?
        WHERE id = ? AND user_id = ?
    """
    update_params = [
        normalize_phone(data.patient.phone),
        data.patient.name,
        data.patient.date,
        data.clinical.diagnosis,
        data.overall_confidence,
        len(data.medications),
        payload_json,
        now,
        pid,
        uid,
    ]

    if is_turso_enabled():
        existing_results = await _turso_pipeline([(select_sql, [pid, uid])])
        existing_rows = existing_results[0]["rows"]
        if not existing_rows:
            return None
        await _turso_pipeline([(update_sql, update_params)])
        created_at = existing_rows[0]["created_at"]
    else:
        async with _open_db() as conn:
            cursor = await conn.execute(select_sql, (pid, uid))
            existing = await cursor.fetchone()
            if existing is None:
                return None

            await conn.execute(update_sql, tuple(update_params))
            await conn.commit()
            created_at = existing["created_at"]

    return PrescriptionRecord(
        id=pid,
        created_at=created_at,
        updated_at=now,
        **data.model_dump(),
    )


async def delete_prescription(user_id: int, prescription_id: int) -> bool:
    """Delete a prescription record owned by user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = "DELETE FROM prescriptions WHERE id = ? AND user_id = ?"

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [int(prescription_id), uid])])
        return results[0]["affected_row_count"] > 0

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (int(prescription_id), uid))
        await conn.commit()
        return cursor.rowcount > 0


async def list_all_prescription_records(user_id: int) -> list[PrescriptionRecord]:
    """Load all full prescription records belonging strictly to user_id, newest first."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = """
        SELECT id, payload_json, created_at, updated_at
        FROM prescriptions
        WHERE user_id = ?
        ORDER BY updated_at DESC, id DESC
    """

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [uid])])
        rows: list[Mapping[str, Any]] = results[0]["rows"]
    else:
        async with _open_db() as conn:
            cursor = await conn.execute(sql, (uid,))
            rows = list(await cursor.fetchall())

    records: list[PrescriptionRecord] = []
    for row in rows:
        try:
            records.append(_row_to_record(row))
        except Exception:
            # Skip any corrupt legacy payload instead of breaking the whole directory.
            continue
    return records


def _row_to_correction_dict(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "field_type": str(row["field_type"]),
        "wrong_text": str(row["wrong_text"]),
        "wrong_text_norm": str(row["wrong_text_norm"]),
        "corrected_text": str(row["corrected_text"]),
        "times_seen": int(row["times_seen"]),
        "created_at": str(row["created_at"]),
        "updated_at": str(row["updated_at"]),
    }


def _normalize_correction_key(text: str) -> str:
    return " ".join(text.strip().split()).lower()


async def upsert_ocr_corrections(
    user_id: int,
    items: list[dict[str, str]],
) -> list[dict[str, Any]]:
    """Upsert one or more per-user OCR corrections, incrementing times_seen on conflict."""
    if not items:
        return []
    await ensure_db_initialized()
    uid = int(user_id)
    now = _utc_now()

    upsert_sql = """
        INSERT INTO user_ocr_corrections (
            user_id, field_type, wrong_text, wrong_text_norm, corrected_text,
            times_seen, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(user_id, field_type, wrong_text_norm) DO UPDATE SET
            corrected_text = excluded.corrected_text,
            wrong_text = excluded.wrong_text,
            times_seen = user_ocr_corrections.times_seen + 1,
            updated_at = excluded.updated_at
    """
    select_sql = """
        SELECT id, field_type, wrong_text, wrong_text_norm, corrected_text,
               times_seen, created_at, updated_at
        FROM user_ocr_corrections
        WHERE user_id = ? AND field_type = ? AND wrong_text_norm = ?
    """

    normalized_items: list[tuple[str, str, str, str]] = []
    for item in items:
        field_type = str(item["field_type"]).strip().lower()
        wrong_text = " ".join(str(item["wrong_text"]).strip().split())
        corrected_text = " ".join(str(item["corrected_text"]).strip().split())
        wrong_norm = _normalize_correction_key(wrong_text)
        normalized_items.append((field_type, wrong_text, wrong_norm, corrected_text))

    if is_turso_enabled():
        statements: list[tuple[str, list[Any]]] = []
        for field_type, wrong_text, wrong_norm, corrected_text in normalized_items:
            statements.append(
                (
                    upsert_sql,
                    [uid, field_type, wrong_text, wrong_norm, corrected_text, now, now],
                )
            )
        for field_type, _wrong_text, wrong_norm, _corrected_text in normalized_items:
            statements.append((select_sql, [uid, field_type, wrong_norm]))
        results = await _turso_pipeline(statements)
        select_results = results[len(normalized_items) :]
        out: list[dict[str, Any]] = []
        for res in select_results:
            rows = res["rows"]
            if rows:
                out.append(_row_to_correction_dict(rows[0]))
        return out

    out = []
    async with _open_db() as conn:
        for field_type, wrong_text, wrong_norm, corrected_text in normalized_items:
            await conn.execute(
                upsert_sql,
                (uid, field_type, wrong_text, wrong_norm, corrected_text, now, now),
            )
        await conn.commit()
        for field_type, _wrong_text, wrong_norm, _corrected_text in normalized_items:
            cursor = await conn.execute(select_sql, (uid, field_type, wrong_norm))
            row = await cursor.fetchone()
            if row is not None:
                out.append(_row_to_correction_dict(row))
    return out


async def list_ocr_corrections(
    user_id: int,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """List learned OCR corrections for user_id ordered by frequency and recency."""
    await ensure_db_initialized()
    uid = int(user_id)
    capped_limit = max(1, min(int(limit), 500))
    sql = """
        SELECT id, field_type, wrong_text, wrong_text_norm, corrected_text,
               times_seen, created_at, updated_at
        FROM user_ocr_corrections
        WHERE user_id = ?
        ORDER BY times_seen DESC, updated_at DESC, id DESC
        LIMIT ?
    """
    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [uid, capped_limit])])
        return [_row_to_correction_dict(row) for row in results[0]["rows"]]

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (uid, capped_limit))
        rows = await cursor.fetchall()
    return [_row_to_correction_dict(row) for row in rows]


async def delete_ocr_correction(user_id: int, correction_id: int) -> bool:
    """Delete a single OCR correction owned by user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    cid = int(correction_id)
    sql = "DELETE FROM user_ocr_corrections WHERE id = ? AND user_id = ?"
    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [cid, uid])])
        return results[0]["affected_row_count"] > 0

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (cid, uid))
        await conn.commit()
        return cursor.rowcount > 0


async def clear_ocr_corrections(user_id: int) -> int:
    """Delete all learned OCR corrections belonging to user_id."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = "DELETE FROM user_ocr_corrections WHERE user_id = ?"
    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [uid])])
        return int(results[0]["affected_row_count"])

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (uid,))
        await conn.commit()
        return int(cursor.rowcount)


def _row_to_print_settings(row: Mapping[str, Any]) -> PrintSettings:
    raw_layout = row["compact_pad_layout"] if "compact_pad_layout" in row.keys() else "auto"
    layout_val = raw_layout if raw_layout in ("auto", "compact", "wide") else "auto"
    return PrintSettings(
        paper_size=row["paper_size"],
        custom_width_mm=float(row["custom_width_mm"]),
        custom_height_mm=float(row["custom_height_mm"]),
        margin_top_mm=float(row["margin_top_mm"]),
        margin_right_mm=float(row["margin_right_mm"]),
        margin_bottom_mm=float(row["margin_bottom_mm"]),
        margin_left_mm=float(row["margin_left_mm"]),
        font_scale=float(row["font_scale"]),
        hide_digital_header=bool(row["hide_digital_header"]),
        include_template_bg=bool(row["include_template_bg"]),
        compact_pad_layout=layout_val,
    )


async def get_print_settings(user_id: int) -> PrintSettings:
    """Return saved PrintSettings for user_id or Lung Care Clinic A4 Pad defaults."""
    await ensure_db_initialized()
    uid = int(user_id)
    sql = """
        SELECT paper_size, custom_width_mm, custom_height_mm,
               margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm,
               font_scale, hide_digital_header, include_template_bg, compact_pad_layout
        FROM user_print_settings
        WHERE user_id = ?
    """
    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [uid])])
        rows = results[0]["rows"]
        return _row_to_print_settings(rows[0]) if rows else PrintSettings()

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (uid,))
        row = await cursor.fetchone()
    return _row_to_print_settings(row) if row is not None else PrintSettings()


async def upsert_print_settings(user_id: int, settings: PrintSettings) -> PrintSettings:
    """Persist per-user PrintSettings in user_print_settings."""
    await ensure_db_initialized()
    uid = int(user_id)
    now = _utc_now()
    sql = """
        INSERT INTO user_print_settings (
            user_id, paper_size, custom_width_mm, custom_height_mm,
            margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm,
            font_scale, hide_digital_header, include_template_bg, compact_pad_layout,
            updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            paper_size = excluded.paper_size,
            custom_width_mm = excluded.custom_width_mm,
            custom_height_mm = excluded.custom_height_mm,
            margin_top_mm = excluded.margin_top_mm,
            margin_right_mm = excluded.margin_right_mm,
            margin_bottom_mm = excluded.margin_bottom_mm,
            margin_left_mm = excluded.margin_left_mm,
            font_scale = excluded.font_scale,
            hide_digital_header = excluded.hide_digital_header,
            include_template_bg = excluded.include_template_bg,
            compact_pad_layout = excluded.compact_pad_layout,
            updated_at = excluded.updated_at
    """
    params = [
        uid,
        settings.paper_size,
        float(settings.custom_width_mm),
        float(settings.custom_height_mm),
        float(settings.margin_top_mm),
        float(settings.margin_right_mm),
        float(settings.margin_bottom_mm),
        float(settings.margin_left_mm),
        float(settings.font_scale),
        1 if settings.hide_digital_header else 0,
        1 if settings.include_template_bg else 0,
        settings.compact_pad_layout,
        now,
    ]
    if is_turso_enabled():
        await _turso_pipeline([(sql, params)])
    else:
        async with _open_db() as conn:
            await conn.execute(sql, tuple(params))
            await conn.commit()
    return settings


async def consume_auth_rate_limit(
    bucket_key: str,
    max_requests: int,
    window_seconds: int = 60,
) -> tuple[bool, int]:
    """Increment a fixed 1-minute auth bucket and return (allowed, retry_after_seconds)."""
    await ensure_db_initialized()
    now = int(datetime.now(timezone.utc).timestamp())
    window = max(1, int(window_seconds))
    window_start = now - (now % window)
    prune_before = window_start - (window * 2)
    retry_after = max(1, window - (now - window_start))
    key = str(bucket_key)

    prune_sql = "DELETE FROM auth_rate_limits WHERE window_start < ?"
    upsert_sql = """
        INSERT INTO auth_rate_limits (bucket_key, window_start, request_count)
        VALUES (?, ?, 1)
        ON CONFLICT(bucket_key, window_start) DO UPDATE SET
            request_count = auth_rate_limits.request_count + 1
    """
    select_sql = """
        SELECT request_count FROM auth_rate_limits
        WHERE bucket_key = ? AND window_start = ?
    """

    if is_turso_enabled():
        results = await _turso_pipeline(
            [
                (prune_sql, [prune_before]),
                (upsert_sql, [key, window_start]),
                (select_sql, [key, window_start]),
            ]
        )
        rows = results[-1]["rows"] if results else []
        count = int(rows[0]["request_count"]) if rows else 1
    else:
        async with _open_db() as conn:
            await conn.execute(prune_sql, (prune_before,))
            await conn.execute(upsert_sql, (key, window_start))
            cursor = await conn.execute(select_sql, (key, window_start))
            row = await cursor.fetchone()
            await conn.commit()
        count = int(row["request_count"]) if row is not None else 1

    return (count <= int(max_requests), retry_after)
