"""Async SQLite persistence layer via aiosqlite."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Optional

import aiosqlite

from app.config import get_db_path
from app.schemas import (
    PrescriptionExtractionResponse,
    PrescriptionRecord,
    PrescriptionSummary,
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


@asynccontextmanager
async def _open_db() -> AsyncIterator[aiosqlite.Connection]:
    db_path = get_db_path()
    Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    async with aiosqlite.connect(db_path) as conn:
        conn.row_factory = aiosqlite.Row
        yield conn


async def init_db() -> None:
    """Create provider_settings and prescriptions tables if they do not exist."""
    async with _open_db() as conn:
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS provider_settings (
                provider TEXT PRIMARY KEY,
                encrypted_api_key TEXT NOT NULL,
                model_name TEXT NOT NULL,
                base_url TEXT,
                is_active INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            )
            """
        )
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS prescriptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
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
        )
        await conn.commit()


async def upsert_provider_setting(
    provider: str,
    encrypted_api_key: str,
    model_name: str,
    base_url: Optional[str],
    set_active: bool = True,
) -> dict[str, Any]:
    """Upsert an encrypted provider setting and optionally mark it active."""
    now = _utc_now()
    async with _open_db() as conn:
        if set_active:
            await conn.execute("UPDATE provider_settings SET is_active = 0")

        is_active_val = 1 if set_active else 0
        await conn.execute(
            """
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
            """,
            (provider, encrypted_api_key, model_name, base_url, is_active_val, now),
        )
        await conn.commit()

        cursor = await conn.execute(
            """
            SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
            FROM provider_settings
            WHERE provider = ?
            """,
            (provider,),
        )
        row = await cursor.fetchone()

    assert row is not None
    return {
        "provider": row["provider"],
        "encrypted_api_key": row["encrypted_api_key"],
        "model_name": row["model_name"],
        "base_url": row["base_url"],
        "is_active": bool(row["is_active"]),
        "updated_at": row["updated_at"],
    }


async def list_provider_settings() -> list[dict[str, Any]]:
    """List all stored provider settings."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            """
            SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
            FROM provider_settings
            ORDER BY is_active DESC, updated_at DESC, provider ASC
            """
        )
        rows = await cursor.fetchall()
    return [
        {
            "provider": row["provider"],
            "encrypted_api_key": row["encrypted_api_key"],
            "model_name": row["model_name"],
            "base_url": row["base_url"],
            "is_active": bool(row["is_active"]),
            "updated_at": row["updated_at"],
        }
        for row in rows
    ]


async def get_provider_setting(provider: Optional[str] = None) -> Optional[dict[str, Any]]:
    """Fetch a specific provider setting, or the active/most recently updated one."""
    async with _open_db() as conn:
        if provider is not None:
            cursor = await conn.execute(
                """
                SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
                FROM provider_settings
                WHERE provider = ?
                """,
                (provider,),
            )
        else:
            cursor = await conn.execute(
                """
                SELECT provider, encrypted_api_key, model_name, base_url, is_active, updated_at
                FROM provider_settings
                ORDER BY is_active DESC, updated_at DESC
                LIMIT 1
                """
            )
        row = await cursor.fetchone()

    if row is None:
        return None
    return {
        "provider": row["provider"],
        "encrypted_api_key": row["encrypted_api_key"],
        "model_name": row["model_name"],
        "base_url": row["base_url"],
        "is_active": bool(row["is_active"]),
        "updated_at": row["updated_at"],
    }


def _row_to_record(row: aiosqlite.Row) -> PrescriptionRecord:
    payload = json.loads(row["payload_json"])
    validated = PrescriptionExtractionResponse.model_validate(payload)
    return PrescriptionRecord(
        id=int(row["id"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        **validated.model_dump(),
    )


async def create_prescription(data: PrescriptionExtractionResponse) -> PrescriptionRecord:
    """Insert a new prescription record and return it."""
    now = _utc_now()
    payload_json = data.model_dump_json()
    async with _open_db() as conn:
        cursor = await conn.execute(
            """
            INSERT INTO prescriptions (
                patient_name, visit_date, diagnosis, overall_confidence,
                medication_count, payload_json, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                data.patient.name,
                data.patient.date,
                data.clinical.diagnosis,
                data.overall_confidence,
                len(data.medications),
                payload_json,
                now,
                now,
            ),
        )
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
    async with _open_db() as conn:
        cursor = await conn.execute(
            """
            SELECT
                id, patient_name, visit_date, diagnosis, overall_confidence,
                medication_count, created_at, updated_at
            FROM prescriptions
            ORDER BY updated_at DESC, id DESC
            """
        )
        rows = await cursor.fetchall()

    return [
        PrescriptionSummary(
            id=int(row["id"]),
            patient_name=row["patient_name"],
            visit_date=row["visit_date"],
            diagnosis=row["diagnosis"],
            overall_confidence=row["overall_confidence"],
            medication_count=int(row["medication_count"]),
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )
        for row in rows
    ]


async def get_prescription(prescription_id: int) -> Optional[PrescriptionRecord]:
    """Fetch a single prescription record by integer ID."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            "SELECT * FROM prescriptions WHERE id = ?",
            (prescription_id,),
        )
        row = await cursor.fetchone()
    if row is None:
        return None
    return _row_to_record(row)


async def update_prescription(
    prescription_id: int,
    data: PrescriptionExtractionResponse,
) -> Optional[PrescriptionRecord]:
    """Update an existing prescription record by ID, or return None if missing."""
    now = _utc_now()
    payload_json = data.model_dump_json()
    async with _open_db() as conn:
        cursor = await conn.execute(
            "SELECT created_at FROM prescriptions WHERE id = ?",
            (prescription_id,),
        )
        existing = await cursor.fetchone()
        if existing is None:
            return None

        await conn.execute(
            """
            UPDATE prescriptions SET
                patient_name = ?,
                visit_date = ?,
                diagnosis = ?,
                overall_confidence = ?,
                medication_count = ?,
                payload_json = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (
                data.patient.name,
                data.patient.date,
                data.clinical.diagnosis,
                data.overall_confidence,
                len(data.medications),
                payload_json,
                now,
                prescription_id,
            ),
        )
        await conn.commit()

    return PrescriptionRecord(
        id=prescription_id,
        created_at=existing["created_at"],
        updated_at=now,
        **data.model_dump(),
    )


async def delete_prescription(prescription_id: int) -> bool:
    """Delete a prescription record by ID."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            "DELETE FROM prescriptions WHERE id = ?",
            (prescription_id,),
        )
        await conn.commit()
        return cursor.rowcount > 0
