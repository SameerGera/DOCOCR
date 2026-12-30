"""Dual-mode async SQLite persistence layer (local aiosqlite + Turso Hrana HTTP)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import aiosqlite
import httpx

from app.config import (
    get_db_path,
    get_turso_auth_token,
    get_turso_url,
    is_turso_enabled,
)
from app.schemas import (
    PrescriptionExtractionResponse,
    PrescriptionRecord,
    PrescriptionSummary,
)
from app.utils_phone import normalize_phone

_CREATE_PROVIDER_SETTINGS_SQL = """
CREATE TABLE IF NOT EXISTS provider_settings (
    provider TEXT PRIMARY KEY,
    encrypted_api_key TEXT NOT NULL,
    model_name TEXT NOT NULL,
    base_url TEXT,
    is_active INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
)
"""

_CREATE_PRESCRIPTIONS_SQL = """
CREATE TABLE IF NOT EXISTS prescriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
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
_CREATE_PHONE_INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_prescriptions_phone ON prescriptions(patient_phone)"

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
    if cleaned.startswith("libsql://"):
        cleaned = "https://" + cleaned[len("libsql://") :]
    elif cleaned.startswith("turso://"):
        cleaned = "https://" + cleaned[len("turso://") :]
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


async def _turso_pipeline(statements: list[tuple[str, list[Any]]]) -> list[dict[str, Any]]:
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


@asynccontextmanager
async def _open_db() -> AsyncIterator[aiosqlite.Connection]:
    db_path = get_db_path()
    Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    async with aiosqlite.connect(db_path) as conn:
        conn.row_factory = aiosqlite.Row
        yield conn


async def _create_tables() -> None:
    if is_turso_enabled():
        await _turso_pipeline(
            [
                (_CREATE_PROVIDER_SETTINGS_SQL, []),
                (_CREATE_PRESCRIPTIONS_SQL, []),
            ]
        )
        try:
            await _turso_pipeline([(_ALTER_ADD_PHONE_SQL, [])])
        except Exception:
            # Column already exists on migrated databases.
            pass
        await _turso_pipeline([(_CREATE_PHONE_INDEX_SQL, [])])
        return

    async with _open_db() as conn:
        await conn.execute(_CREATE_PROVIDER_SETTINGS_SQL)
        await conn.execute(_CREATE_PRESCRIPTIONS_SQL)
        try:
            await conn.execute(_ALTER_ADD_PHONE_SQL)
        except Exception:
            # Column already exists on migrated databases.
            pass
        await conn.execute(_CREATE_PHONE_INDEX_SQL)
        await conn.commit()


async def ensure_db_initialized() -> None:
    """Guarantee tables exist for the active backend/path (safe on serverless cold starts)."""
    global _init_cache_key
    target_key = _current_cache_key()
    if _init_cache_key == target_key:
        return
    async with _get_init_lock():
        target_key = _current_cache_key()
        if _init_cache_key == target_key:
            return
        await _create_tables()
        _init_cache_key = target_key


async def init_db() -> None:
    """Create provider_settings and prescriptions tables if they do not exist."""
    global _init_cache_key
    async with _get_init_lock():
        target_key = _current_cache_key()
        await _create_tables()
        _init_cache_key = target_key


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


async def upsert_provider_setting(
    provider: str,
    encrypted_api_key: str,
    model_name: str,
    base_url: Optional[str],
    set_active: bool = True,
) -> dict[str, Any]:
    """Upsert an encrypted provider setting and optionally mark it active."""
    await ensure_db_initialized()
    now = _utc_now()
    is_active_val = 1 if set_active else 0

    upsert_sql = """
        INSERT INTO provider_settings (
            provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET
            encrypted_api_key = excluded.encrypted_api_key,
            model_name = excluded.model_name,
            base_url = excluded.base_url,
            is_active = excluded.is_active,
            updated_at = excluded.updated_at
    """
    select_sql = """
        SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        FROM provider_settings
        WHERE provider = ?
    """

    if is_turso_enabled():
        statements: list[tuple[str, list[Any]]] = []
        if set_active:
            statements.append(("UPDATE provider_settings SET is_active = 0", []))
        statements.append(
            (
                upsert_sql,
                [provider, encrypted_api_key, model_name, base_url, is_active_val, now],
            )
        )
        statements.append((select_sql, [provider]))
        results = await _turso_pipeline(statements)
        rows = results[-1]["rows"]
        if not rows:
            raise RuntimeError("Failed to read back saved provider setting from Turso")
        return _row_to_provider_dict(rows[0])

    async with _open_db() as conn:
        if set_active:
            await conn.execute("UPDATE provider_settings SET is_active = 0")
        await conn.execute(
            upsert_sql,
            (provider, encrypted_api_key, model_name, base_url, is_active_val, now),
        )
        await conn.commit()

        cursor = await conn.execute(select_sql, (provider,))
        row = await cursor.fetchone()

    assert row is not None
    return _row_to_provider_dict(row)


async def list_provider_settings() -> list[dict[str, Any]]:
    """List all stored provider settings."""
    await ensure_db_initialized()
    sql = """
        SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        FROM provider_settings
        ORDER BY is_active DESC, updated_at DESC, provider ASC
    """

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [])])
        return [_row_to_provider_dict(row) for row in results[0]["rows"]]

    async with _open_db() as conn:
        cursor = await conn.execute(sql)
        rows = await cursor.fetchall()
    return [_row_to_provider_dict(row) for row in rows]


async def update_provider_model(
    provider: str,
    model_name: str,
    base_url: Optional[str] = None,
    set_active: bool = True,
) -> Optional[dict[str, Any]]:
    """Update the selected model (and optional base_url/active flag) on a saved provider row."""
    await ensure_db_initialized()
    existing = await get_provider_setting(provider)
    if existing is None:
        return None

    now = _utc_now()
    resolved_base_url = base_url if base_url is not None else existing["base_url"]
    is_active_val = 1 if set_active else (1 if existing["is_active"] else 0)

    update_sql = """
        UPDATE provider_settings SET
            model_name = ?,
            base_url = ?,
            is_active = ?,
            updated_at = ?
        WHERE provider = ?
    """
    select_sql = """
        SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
        FROM provider_settings
        WHERE provider = ?
    """

    if is_turso_enabled():
        statements: list[tuple[str, list[Any]]] = []
        if set_active:
            statements.append(("UPDATE provider_settings SET is_active = 0", []))
        statements.append(
            (update_sql, [model_name, resolved_base_url, is_active_val, now, provider])
        )
        statements.append((select_sql, [provider]))
        results = await _turso_pipeline(statements)
        rows = results[-1]["rows"]
        if not rows:
            return None
        return _row_to_provider_dict(rows[0])

    async with _open_db() as conn:
        if set_active:
            await conn.execute("UPDATE provider_settings SET is_active = 0")
        await conn.execute(
            update_sql,
            (model_name, resolved_base_url, is_active_val, now, provider),
        )
        await conn.commit()
        cursor = await conn.execute(select_sql, (provider,))
        row = await cursor.fetchone()

    if row is None:
        return None
    return _row_to_provider_dict(row)


async def get_provider_setting(provider: Optional[str] = None) -> Optional[dict[str, Any]]:
    """Fetch a specific provider setting, or the active/most recently updated one."""
    await ensure_db_initialized()
    if provider is not None:
        sql = """
            SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
            FROM provider_settings
            WHERE provider = ?
        """
        args: list[Any] = [provider]
    else:
        sql = """
            SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
            FROM provider_settings
            ORDER BY is_active DESC, updated_at DESC
            LIMIT 1
        """
        args = []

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


async def delete_provider_setting(provider: str) -> bool:
    """Delete a stored provider API key row by provider name."""
    await ensure_db_initialized()
    sql = "DELETE FROM provider_settings WHERE provider = ?"

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [provider])])
        return results[0]["affected_row_count"] > 0

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (provider,))
        await conn.commit()
        return cursor.rowcount > 0


async def create_prescription(data: PrescriptionExtractionResponse) -> PrescriptionRecord:
    """Insert a new prescription record and return it."""
    await ensure_db_initialized()
    now = _utc_now()
    payload_json = data.model_dump_json()
    sql = """
        INSERT INTO prescriptions (
            patient_phone, patient_name, visit_date, diagnosis, overall_confidence,
            medication_count, payload_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    """
    params = [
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


async def list_prescriptions() -> list[PrescriptionSummary]:
    """List saved prescription summaries ordered by updated_at DESC, id DESC."""
    await ensure_db_initialized()
    sql = """
        SELECT
            id, patient_phone, patient_name, visit_date, diagnosis, overall_confidence,
            medication_count, payload_json, created_at, updated_at
        FROM prescriptions
        ORDER BY updated_at DESC, id DESC
    """

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [])])
        rows: list[Mapping[str, Any]] = results[0]["rows"]
    else:
        async with _open_db() as conn:
            cursor = await conn.execute(sql)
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


async def get_prescription(prescription_id: int) -> Optional[PrescriptionRecord]:
    """Fetch a single prescription record by integer ID."""
    await ensure_db_initialized()
    sql = "SELECT * FROM prescriptions WHERE id = ?"

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [prescription_id])])
        rows = results[0]["rows"]
        if not rows:
            return None
        return _row_to_record(rows[0])

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (prescription_id,))
        row = await cursor.fetchone()
    if row is None:
        return None
    return _row_to_record(row)


async def update_prescription(
    prescription_id: int,
    data: PrescriptionExtractionResponse,
) -> Optional[PrescriptionRecord]:
    """Update an existing prescription record by ID, or return None if missing."""
    await ensure_db_initialized()
    now = _utc_now()
    payload_json = data.model_dump_json()
    select_sql = "SELECT created_at FROM prescriptions WHERE id = ?"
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
        WHERE id = ?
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
        prescription_id,
    ]

    if is_turso_enabled():
        existing_results = await _turso_pipeline([(select_sql, [prescription_id])])
        existing_rows = existing_results[0]["rows"]
        if not existing_rows:
            return None
        await _turso_pipeline([(update_sql, update_params)])
        created_at = existing_rows[0]["created_at"]
    else:
        async with _open_db() as conn:
            cursor = await conn.execute(select_sql, (prescription_id,))
            existing = await cursor.fetchone()
            if existing is None:
                return None

            await conn.execute(update_sql, tuple(update_params))
            await conn.commit()
            created_at = existing["created_at"]

    return PrescriptionRecord(
        id=prescription_id,
        created_at=created_at,
        updated_at=now,
        **data.model_dump(),
    )


async def delete_prescription(prescription_id: int) -> bool:
    """Delete a prescription record by ID."""
    await ensure_db_initialized()
    sql = "DELETE FROM prescriptions WHERE id = ?"

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [prescription_id])])
        return results[0]["affected_row_count"] > 0

    async with _open_db() as conn:
        cursor = await conn.execute(sql, (prescription_id,))
        await conn.commit()
        return cursor.rowcount > 0


async def list_all_prescription_records() -> list[PrescriptionRecord]:
    """Load all full prescription records ordered newest first (updated_at DESC, id DESC)."""
    await ensure_db_initialized()
    sql = """
        SELECT id, payload_json, created_at, updated_at
        FROM prescriptions
        ORDER BY updated_at DESC, id DESC
    """

    if is_turso_enabled():
        results = await _turso_pipeline([(sql, [])])
        rows: list[Mapping[str, Any]] = results[0]["rows"]
    else:
        async with _open_db() as conn:
            cursor = await conn.execute(sql)
            rows = list(await cursor.fetchall())

    records: list[PrescriptionRecord] = []
    for row in rows:
        try:
            records.append(_row_to_record(row))
        except Exception:
            # Skip any corrupt legacy payload instead of breaking the whole directory.
            continue
    return records
