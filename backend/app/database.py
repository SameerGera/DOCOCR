"""Async SQLite persistence layer for encrypted API keys and saved prescriptions."""

from __future__ import annotations

import json
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any, AsyncIterator

import aiosqlite

from app.config import get_db_path
from app.schemas import PrescriptionData


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


@asynccontextmanager
async def _open_db() -> AsyncIterator[aiosqlite.Connection]:
    db_path = get_db_path()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    async with aiosqlite.connect(str(db_path)) as conn:
        conn.row_factory = aiosqlite.Row
        await conn.execute("PRAGMA foreign_keys = ON;")
        await conn.execute("PRAGMA journal_mode = WAL;")
        yield conn


async def init_db() -> None:
    """Create database tables and indexes if they do not already exist."""
    async with _open_db() as conn:
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS provider_settings (
                provider TEXT PRIMARY KEY,
                api_key_encrypted TEXT NOT NULL,
                key_hint TEXT NOT NULL,
                model TEXT NOT NULL,
                is_default INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            )
            """
        )
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS prescriptions (
                id TEXT PRIMARY KEY,
                patient_name TEXT,
                doctor_name TEXT,
                clinic_name TEXT,
                prescription_date TEXT,
                diagnosis_summary TEXT,
                medication_count INTEGER NOT NULL DEFAULT 0,
                needs_review_count INTEGER NOT NULL DEFAULT 0,
                provider TEXT,
                model TEXT,
                raw_transcription TEXT NOT NULL,
                structured_json TEXT NOT NULL,
                notes TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        await conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_prescriptions_created_at ON prescriptions(created_at DESC)"
        )
        await conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_prescriptions_patient_name ON prescriptions(patient_name)"
        )
        await conn.commit()


# ---------------------------------------------------------------------------
# Provider API key vault CRUD
# ---------------------------------------------------------------------------


async def upsert_provider_setting(
    *,
    provider: str,
    api_key_encrypted: str,
    key_hint: str,
    model: str,
    is_default: bool,
) -> dict[str, Any]:
    """Insert or update an encrypted provider configuration."""
    now = _utc_now()
    async with _open_db() as conn:
        cursor = await conn.execute(
            "SELECT COUNT(*) AS cnt FROM provider_settings WHERE is_default = 1"
        )
        row = await cursor.fetchone()
        has_existing_default = bool(row and row["cnt"] > 0)

        effective_default = is_default or not has_existing_default
        if effective_default:
            await conn.execute("UPDATE provider_settings SET is_default = 0")

        await conn.execute(
            """
            INSERT INTO provider_settings (
                provider, api_key_encrypted, key_hint, model, is_default, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(provider) DO UPDATE SET
                api_key_encrypted = excluded.api_key_encrypted,
                key_hint = excluded.key_hint,
                model = excluded.model,
                is_default = excluded.is_default,
                updated_at = excluded.updated_at
            """,
            (
                provider,
                api_key_encrypted,
                key_hint,
                model,
                1 if effective_default else 0,
                now,
            ),
        )
        await conn.commit()

    return {
        "provider": provider,
        "key_hint": key_hint,
        "model": model,
        "is_default": effective_default,
        "updated_at": now,
    }


async def list_provider_settings_public() -> list[dict[str, Any]]:
    """Return all stored provider metadata without encrypted or raw keys."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            """
            SELECT provider, key_hint, model, is_default, updated_at
            FROM provider_settings
            ORDER BY provider ASC
            """
        )
        rows = await cursor.fetchall()
    return [
        {
            "provider": row["provider"],
            "key_hint": row["key_hint"],
            "model": row["model"],
            "is_default": bool(row["is_default"]),
            "updated_at": row["updated_at"],
        }
        for row in rows
    ]


async def get_provider_setting(provider: str) -> dict[str, Any] | None:
    """Return a single provider row including ciphertext for internal backend use."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            """
            SELECT provider, api_key_encrypted, key_hint, model, is_default, updated_at
            FROM provider_settings
            WHERE provider = ?
            """,
            (provider,),
        )
        row = await cursor.fetchone()
    if row is None:
        return None
    return {
        "provider": row["provider"],
        "api_key_encrypted": row["api_key_encrypted"],
        "key_hint": row["key_hint"],
        "model": row["model"],
        "is_default": bool(row["is_default"]),
        "updated_at": row["updated_at"],
    }


async def get_default_provider_setting() -> dict[str, Any] | None:
    """Return the default configured provider row, falling back to the most recent."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            """
            SELECT provider, api_key_encrypted, key_hint, model, is_default, updated_at
            FROM provider_settings
            ORDER BY is_default DESC, updated_at DESC
            LIMIT 1
            """
        )
        row = await cursor.fetchone()
    if row is None:
        return None
    return {
        "provider": row["provider"],
        "api_key_encrypted": row["api_key_encrypted"],
        "key_hint": row["key_hint"],
        "model": row["model"],
        "is_default": bool(row["is_default"]),
        "updated_at": row["updated_at"],
    }


async def set_default_provider(provider: str) -> bool:
    """Mark an already-configured provider as the default. Returns False if missing."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            "SELECT provider FROM provider_settings WHERE provider = ?",
            (provider,),
        )
        if await cursor.fetchone() is None:
            return False
        await conn.execute("UPDATE provider_settings SET is_default = 0")
        await conn.execute(
            "UPDATE provider_settings SET is_default = 1, updated_at = ? WHERE provider = ?",
            (_utc_now(), provider),
        )
        await conn.commit()
    return True


async def delete_provider_setting(provider: str) -> bool:
    """Delete a configured provider and promote another if the default was removed."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            "SELECT is_default FROM provider_settings WHERE provider = ?",
            (provider,),
        )
        row = await cursor.fetchone()
        if row is None:
            return False
        was_default = bool(row["is_default"])
        await conn.execute("DELETE FROM provider_settings WHERE provider = ?", (provider,))
        if was_default:
            cursor = await conn.execute(
                """
                SELECT provider FROM provider_settings
                ORDER BY updated_at DESC
                LIMIT 1
                """
            )
            replacement = await cursor.fetchone()
            if replacement is not None:
                await conn.execute(
                    "UPDATE provider_settings SET is_default = 1 WHERE provider = ?",
                    (replacement["provider"],),
                )
        await conn.commit()
    return True


# ---------------------------------------------------------------------------
# Prescriptions CRUD
# ---------------------------------------------------------------------------


def _extract_index_fields(data: PrescriptionData) -> dict[str, Any]:
    diagnosis_summary = ", ".join(item.strip() for item in data.diagnosis if item.strip()) or None
    return {
        "patient_name": data.patient.name,
        "doctor_name": data.doctor_clinic.doctor_name,
        "clinic_name": data.doctor_clinic.clinic_name,
        "prescription_date": data.prescription_date,
        "diagnosis_summary": diagnosis_summary,
        "medication_count": len(data.medications),
        "needs_review_count": data.count_needs_review(),
        "raw_transcription": data.raw_transcription,
        "structured_json": data.model_dump_json(),
    }


def _row_to_record(row: aiosqlite.Row) -> dict[str, Any]:
    payload = json.loads(row["structured_json"])
    data = PrescriptionData.model_validate(payload)
    return {
        "id": row["id"],
        "patient_name": row["patient_name"],
        "doctor_name": row["doctor_name"],
        "clinic_name": row["clinic_name"],
        "prescription_date": row["prescription_date"],
        "diagnosis_summary": row["diagnosis_summary"],
        "medication_count": row["medication_count"],
        "needs_review_count": row["needs_review_count"],
        "provider": row["provider"],
        "model": row["model"],
        "raw_transcription": row["raw_transcription"],
        "data": data,
        "notes": row["notes"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


async def create_prescription(
    *,
    data: PrescriptionData,
    provider: str | None = None,
    model: str | None = None,
    notes: str | None = None,
) -> dict[str, Any]:
    """Persist a validated prescription record and return the full record dict."""
    record_id = uuid.uuid4().hex
    now = _utc_now()
    fields = _extract_index_fields(data)
    async with _open_db() as conn:
        await conn.execute(
            """
            INSERT INTO prescriptions (
                id, patient_name, doctor_name, clinic_name, prescription_date,
                diagnosis_summary, medication_count, needs_review_count,
                provider, model, raw_transcription, structured_json, notes,
                created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                record_id,
                fields["patient_name"],
                fields["doctor_name"],
                fields["clinic_name"],
                fields["prescription_date"],
                fields["diagnosis_summary"],
                fields["medication_count"],
                fields["needs_review_count"],
                provider,
                model,
                fields["raw_transcription"],
                fields["structured_json"],
                notes,
                now,
                now,
            ),
        )
        await conn.commit()
    return {
        "id": record_id,
        "patient_name": fields["patient_name"],
        "doctor_name": fields["doctor_name"],
        "clinic_name": fields["clinic_name"],
        "prescription_date": fields["prescription_date"],
        "diagnosis_summary": fields["diagnosis_summary"],
        "medication_count": fields["medication_count"],
        "needs_review_count": fields["needs_review_count"],
        "provider": provider,
        "model": model,
        "raw_transcription": fields["raw_transcription"],
        "data": data,
        "notes": notes,
        "created_at": now,
        "updated_at": now,
    }


async def list_prescriptions(
    *,
    search: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[dict[str, Any]], int]:
    """List saved prescription summaries with optional text search and pagination."""
    params: list[Any] = []
    where_clause = ""
    if search and search.strip():
        like = f"%{search.strip()}%"
        where_clause = """
            WHERE (
                COALESCE(patient_name, '') LIKE ?
                OR COALESCE(doctor_name, '') LIKE ?
                OR COALESCE(clinic_name, '') LIKE ?
                OR COALESCE(diagnosis_summary, '') LIKE ?
                OR raw_transcription LIKE ?
            )
        """
        params.extend([like, like, like, like, like])

    async with _open_db() as conn:
        count_cursor = await conn.execute(
            f"SELECT COUNT(*) AS cnt FROM prescriptions {where_clause}",
            params,
        )
        count_row = await count_cursor.fetchone()
        total = int(count_row["cnt"]) if count_row else 0

        list_params = [*params, limit, offset]
        cursor = await conn.execute(
            f"""
            SELECT
                id, patient_name, doctor_name, clinic_name, prescription_date,
                diagnosis_summary, medication_count, needs_review_count,
                provider, model, created_at, updated_at
            FROM prescriptions
            {where_clause}
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
            """,
            list_params,
        )
        rows = await cursor.fetchall()

    items = [
        {
            "id": row["id"],
            "patient_name": row["patient_name"],
            "doctor_name": row["doctor_name"],
            "clinic_name": row["clinic_name"],
            "prescription_date": row["prescription_date"],
            "diagnosis_summary": row["diagnosis_summary"],
            "medication_count": row["medication_count"],
            "needs_review_count": row["needs_review_count"],
            "provider": row["provider"],
            "model": row["model"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }
        for row in rows
    ]
    return items, total


async def get_prescription(prescription_id: str) -> dict[str, Any] | None:
    """Fetch a single saved prescription record by ID."""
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
    prescription_id: str,
    *,
    data: PrescriptionData,
    notes: str | None = None,
) -> dict[str, Any] | None:
    """Update structured prescription data and notes. Returns None if not found."""
    now = _utc_now()
    fields = _extract_index_fields(data)
    async with _open_db() as conn:
        cursor = await conn.execute(
            "SELECT provider, model, created_at, notes FROM prescriptions WHERE id = ?",
            (prescription_id,),
        )
        existing = await cursor.fetchone()
        if existing is None:
            return None
        updated_notes = existing["notes"] if notes is None else notes
        await conn.execute(
            """
            UPDATE prescriptions SET
                patient_name = ?,
                doctor_name = ?,
                clinic_name = ?,
                prescription_date = ?,
                diagnosis_summary = ?,
                medication_count = ?,
                needs_review_count = ?,
                raw_transcription = ?,
                structured_json = ?,
                notes = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (
                fields["patient_name"],
                fields["doctor_name"],
                fields["clinic_name"],
                fields["prescription_date"],
                fields["diagnosis_summary"],
                fields["medication_count"],
                fields["needs_review_count"],
                fields["raw_transcription"],
                fields["structured_json"],
                updated_notes,
                now,
                prescription_id,
            ),
        )
        await conn.commit()

    return {
        "id": prescription_id,
        "patient_name": fields["patient_name"],
        "doctor_name": fields["doctor_name"],
        "clinic_name": fields["clinic_name"],
        "prescription_date": fields["prescription_date"],
        "diagnosis_summary": fields["diagnosis_summary"],
        "medication_count": fields["medication_count"],
        "needs_review_count": fields["needs_review_count"],
        "provider": existing["provider"],
        "model": existing["model"],
        "raw_transcription": fields["raw_transcription"],
        "data": data,
        "notes": updated_notes,
        "created_at": existing["created_at"],
        "updated_at": now,
    }


async def delete_prescription(prescription_id: str) -> bool:
    """Delete a saved prescription record by ID."""
    async with _open_db() as conn:
        cursor = await conn.execute(
            "DELETE FROM prescriptions WHERE id = ?",
            (prescription_id,),
        )
        await conn.commit()
        return cursor.rowcount > 0
