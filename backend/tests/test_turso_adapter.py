"""Unit tests for the Turso Hrana HTTP adapter inside app.database."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from app import database
from app.schemas import MedicationItem, PrescriptionExtractionResponse


class _FakeResponse:
    def __init__(self, payload: dict[str, Any], status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            req = httpx.Request("POST", "https://demo-org.turso.io/v2/pipeline")
            resp = httpx.Response(self.status_code, request=req)
            raise httpx.HTTPStatusError("HTTP error", request=req, response=resp)

    def json(self) -> dict[str, Any]:
        return self._payload


def _sample_prescription() -> PrescriptionExtractionResponse:
    return PrescriptionExtractionResponse(
        raw_transcription="Tab Paracetamol 500mg 1-0-1 x 3 days",
        overall_confidence="high",
        medications=[
            MedicationItem(
                form="Tab",
                name="Paracetamol",
                strength="500mg",
                dosage_pattern="1-0-1",
                duration="3 days",
                confidence="high",
                needs_review=False,
            )
        ],
        advice_and_followup="Review in 3 days",
    )


def _ok_execute(
    *,
    cols: list[str] | None = None,
    rows: list[list[dict[str, Any]]] | None = None,
    affected_row_count: int = 0,
    last_insert_rowid: str | None = None,
) -> dict[str, Any]:
    return {
        "type": "ok",
        "response": {
            "type": "execute",
            "result": {
                "cols": [{"name": name} for name in (cols or [])],
                "rows": rows or [],
                "affected_row_count": affected_row_count,
                "last_insert_rowid": last_insert_rowid,
            },
        },
    }


def _configure_turso(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://demo-org.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "test-token")
    monkeypatch.setattr(database, "_init_cache_key", None)


@pytest.mark.asyncio
async def test_turso_create_and_get_prescription(monkeypatch: pytest.MonkeyPatch) -> None:
    _configure_turso(monkeypatch)
    sample = _sample_prescription()
    sample_json = sample.model_dump_json()
    captured: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> _FakeResponse:
        body = json.loads(request.content.decode("utf-8"))
        captured.append(
            {
                "url": str(request.url),
                "auth": request.headers.get("Authorization"),
                "body": body,
            }
        )
        req_list = body["requests"]
        sql_0 = req_list[0]["stmt"]["sql"]
        if "CREATE TABLE" in sql_0:
            return _FakeResponse(
                {
                    "results": [
                        _ok_execute()
                        for _ in range(len(req_list) - 1)
                    ]
                    + [{"type": "ok", "response": {"type": "close"}}]
                }
            )
        if "ALTER TABLE" in sql_0 or "CREATE INDEX" in sql_0:
            return _FakeResponse(
                {
                    "results": [
                        _ok_execute()
                        for _ in range(len(req_list) - 1)
                    ]
                    + [{"type": "ok", "response": {"type": "close"}}]
                }
            )
        if "INSERT INTO prescriptions" in sql_0:
            return _FakeResponse(
                {
                    "results": [
                        _ok_execute(affected_row_count=1, last_insert_rowid="42"),
                        {"type": "ok", "response": {"type": "close"}},
                    ]
                }
            )
        return _FakeResponse(
            {
                "results": [
                    _ok_execute(
                        cols=[
                            "id",
                            "patient_name",
                            "visit_date",
                            "diagnosis",
                            "overall_confidence",
                            "medication_count",
                            "payload_json",
                            "created_at",
                            "updated_at",
                        ],
                        rows=[
                            [
                                {"type": "integer", "value": "42"},
                                {"type": "null"},
                                {"type": "null"},
                                {"type": "text", "value": ""},
                                {"type": "text", "value": "high"},
                                {"type": "integer", "value": "1"},
                                {"type": "text", "value": sample_json},
                                {"type": "text", "value": "2026-12-30T10:00:00+00:00"},
                                {"type": "text", "value": "2026-12-30T10:00:00+00:00"},
                            ]
                        ],
                    ),
                    {"type": "ok", "response": {"type": "close"}},
                ]
            }
        )

    class _MockAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockAsyncClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(
            self,
            url: str,
            headers: dict[str, str] | None = None,
            json: dict[str, Any] | None = None,
        ) -> _FakeResponse:
            req = httpx.Request("POST", url, headers=headers, json=json)
            return handler(req)

    monkeypatch.setattr(httpx, "AsyncClient", _MockAsyncClient)

    created = await database.create_prescription(1, sample)
    assert created.id == 42
    assert created.medications[0].name == "Paracetamol"

    fetched = await database.get_prescription(1, 42)
    assert fetched is not None
    assert fetched.id == 42
    assert fetched.medications[0].name == "Paracetamol"
    assert fetched.created_at == "2026-12-30T10:00:00+00:00"

    # Assert URL conversion, auth header, close op, and string-encoded int args
    for call in captured:
        assert call["url"] == "https://demo-org.turso.io/v2/pipeline"
        assert call["auth"] == "Bearer test-token"
        assert call["body"]["requests"][-1] == {"type": "close"}

    insert_call = next(
        c for c in captured if "INSERT INTO prescriptions" in c["body"]["requests"][0]["stmt"]["sql"]
    )
    insert_args = insert_call["body"]["requests"][0]["stmt"]["args"]
    # user_id (0), patient_phone (1), patient_name (2), visit_date (3), diagnosis (4), overall_confidence (5), medication_count (6)
    assert insert_args[0] == {"type": "integer", "value": "1"}
    assert insert_args[6] == {"type": "integer", "value": "1"}

    get_call = next(
        c for c in captured if "SELECT * FROM prescriptions" in c["body"]["requests"][0]["stmt"]["sql"]
    )
    get_args = get_call["body"]["requests"][0]["stmt"]["args"]
    assert get_args == [
        {"type": "integer", "value": "42"},
        {"type": "integer", "value": "1"},
    ]


@pytest.mark.asyncio
async def test_turso_upsert_provider_setting_single_pipeline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_turso(monkeypatch)
    captured: list[dict[str, Any]] = []

    class _MockAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockAsyncClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(
            self,
            url: str,
            headers: dict[str, str] | None = None,
            json: dict[str, Any] | None = None,
        ) -> _FakeResponse:
            captured.append({"url": url, "headers": headers or {}, "body": json or {}})
            reqs = (json or {})["requests"]
            sql_0 = reqs[0]["stmt"]["sql"]
            if "CREATE TABLE" in sql_0 or "ALTER TABLE" in sql_0 or "CREATE INDEX" in sql_0:
                return _FakeResponse(
                    {
                        "results": [_ok_execute() for _ in range(len(reqs) - 1)]
                        + [{"type": "ok", "response": {"type": "close"}}]
                    }
                )
            return _FakeResponse(
                {
                    "results": [
                        _ok_execute(affected_row_count=1),
                        _ok_execute(affected_row_count=1),
                        _ok_execute(
                            cols=[
                                "provider",
                                "encrypted_api_key",
                                "model_name",
                                "base_url",
                                "is_active",
                                "updated_at",
                            ],
                            rows=[
                                [
                                    {"type": "text", "value": "gemini"},
                                    {"type": "text", "value": "enc-tok"},
                                    {"type": "text", "value": "gemini-2.5-flash"},
                                    {"type": "null"},
                                    {"type": "integer", "value": "1"},
                                    {"type": "text", "value": "2026-12-30T10:00:00+00:00"},
                                ]
                            ],
                        ),
                        {"type": "ok", "response": {"type": "close"}},
                    ]
                }
            )

    monkeypatch.setattr(httpx, "AsyncClient", _MockAsyncClient)

    saved = await database.upsert_provider_setting(
        user_id=7,
        provider="gemini",
        encrypted_api_key="enc-tok",
        model_name="gemini-2.5-flash",
        base_url=None,
        set_active=True,
    )
    assert saved["provider"] == "gemini"
    assert saved["is_active"] is True
    assert saved["base_url"] is None

    # Init runs CREATE TABLE x3, idempotent ALTER TABLE x2, and CREATE INDEX x3; upsert runs in 1 pipeline.
    upsert_calls = [
        c
        for c in captured
        if "UPDATE user_provider_settings SET is_active = 0 WHERE user_id = ?"
        in c["body"]["requests"][0]["stmt"]["sql"]
    ]
    assert len(upsert_calls) == 1
    upsert_reqs = upsert_calls[0]["body"]["requests"]
    assert len(upsert_reqs) == 4
    assert "UPDATE user_provider_settings SET is_active = 0 WHERE user_id = ?" in upsert_reqs[0]["stmt"]["sql"]
    assert upsert_reqs[0]["stmt"]["args"] == [{"type": "integer", "value": "7"}]
    assert "INSERT INTO user_provider_settings" in upsert_reqs[1]["stmt"]["sql"]
    assert upsert_reqs[1]["stmt"]["args"][0] == {"type": "integer", "value": "7"}
    assert upsert_reqs[1]["stmt"]["args"][5] == {"type": "integer", "value": "1"}
    assert "SELECT provider" in upsert_reqs[2]["stmt"]["sql"]
    assert upsert_reqs[2]["stmt"]["args"] == [
        {"type": "integer", "value": "7"},
        {"type": "text", "value": "gemini"},
    ]
    assert upsert_reqs[3] == {"type": "close"}


@pytest.mark.asyncio
async def test_turso_error_raises_runtime_error(monkeypatch: pytest.MonkeyPatch) -> None:
    _configure_turso(monkeypatch)

    class _MockAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockAsyncClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(
            self,
            url: str,
            headers: dict[str, str] | None = None,
            json: dict[str, Any] | None = None,
        ) -> _FakeResponse:
            return _FakeResponse(
                {
                    "results": [
                        {
                            "type": "error",
                            "error": {"message": "SQLite syntax error near X"},
                        },
                        {"type": "ok", "response": {"type": "close"}},
                    ]
                }
            )

    monkeypatch.setattr(httpx, "AsyncClient", _MockAsyncClient)

    with pytest.raises(RuntimeError, match="SQLite syntax error near X"):
        await database.ensure_db_initialized()


@pytest.mark.asyncio
async def test_turso_create_tables_batched_into_at_most_two_pipeline_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_turso(monkeypatch)
    pipeline_calls: list[list[str]] = []

    class _MockAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockAsyncClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(
            self,
            url: str,
            headers: dict[str, str] | None = None,
            json: dict[str, Any] | None = None,
        ) -> _FakeResponse:
            reqs = (json or {})["requests"]
            sqls = [r["stmt"]["sql"] for r in reqs if r["type"] == "execute"]
            pipeline_calls.append(sqls)
            results: list[dict[str, Any]] = []
            for sql in sqls:
                if sql.strip().upper().startswith("ALTER TABLE"):
                    results.append(
                        {
                            "type": "error",
                            "error": {"message": "duplicate column name: patient_phone"},
                        }
                    )
                else:
                    results.append(_ok_execute())
            results.append({"type": "ok", "response": {"type": "close"}})
            return _FakeResponse({"results": results})

    monkeypatch.setattr(httpx, "AsyncClient", _MockAsyncClient)

    await database.ensure_db_initialized()
    assert len(pipeline_calls) == 2
    assert any("CREATE TABLE IF NOT EXISTS users" in s for s in pipeline_calls[0])
    assert any("CREATE INDEX IF NOT EXISTS idx_prescriptions_phone" in s for s in pipeline_calls[0])
    assert all("ALTER TABLE" in s for s in pipeline_calls[1])
