"""Regression tests for auth persistence, Turso Hrana string integers, and ephemeral storage detection."""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app import database
from app.main import app, reset_rate_limiter
from app.security import hash_password


def _ok_exec(cols=None, rows=None, affected=0, last_id=None):
    return {
        "type": "ok",
        "response": {
            "type": "execute",
            "result": {
                "cols": [{"name": c} for c in (cols or [])],
                "rows": rows or [],
                "affected_row_count": affected,
                "last_insert_rowid": last_id,
            },
        },
    }


class _FakeResponse:
    def __init__(self, payload: dict[str, Any], status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise httpx.HTTPStatusError("HTTP error", request=None, response=None)  # type: ignore[arg-type]

    def json(self) -> dict[str, Any]:
        return self._payload


def test_turso_register_refresh_me_and_login_with_hrana_string_integers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TURSO_DATABASE_URL", '  "wss://demo-org.turso.io/"  ')
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "test-turso-token")
    monkeypatch.setenv("FERNET_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    monkeypatch.delenv("AUTH_SECRET", raising=False)
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    monkeypatch.setattr(database, "_init_cache_key", None)
    reset_rate_limiter()

    stored_users: dict[str, dict[str, Any]] = {}
    seen_urls: list[str] = []

    class _MockTursoClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockTursoClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(self, url: str, headers=None, json=None):
            seen_urls.append(url)
            reqs = json["requests"]
            results: list[dict[str, Any]] = []
            for req in reqs:
                if req["type"] == "close":
                    results.append({"type": "ok", "response": {"type": "close"}})
                    continue
                sql = req["stmt"]["sql"]
                args = req["stmt"]["args"]
                if "CREATE TABLE" in sql or "ALTER TABLE" in sql or "CREATE INDEX" in sql:
                    results.append(_ok_exec())
                elif "INSERT INTO users" in sql:
                    uname = args[0]["value"]
                    stored_users[uname] = {
                        "id": "1",  # Hrana encodes integers as JSON strings
                        "username": uname,
                        "display_name": args[1].get("value"),
                        "password_hash": args[2]["value"],
                        "session_version": "1",
                        "created_at": args[3]["value"],
                        "updated_at": args[4]["value"],
                    }
                    results.append(_ok_exec(affected=1, last_id="1"))
                elif "FROM users" in sql and "WHERE username = ?" in sql:
                    uname = args[0]["value"]
                    u = stored_users.get(uname)
                    if u:
                        results.append(
                            _ok_exec(
                                cols=[
                                    "id",
                                    "username",
                                    "display_name",
                                    "password_hash",
                                    "session_version",
                                    "created_at",
                                    "updated_at",
                                ],
                                rows=[
                                    [
                                        {"type": "integer", "value": u["id"]},
                                        {"type": "text", "value": u["username"]},
                                        (
                                            {"type": "text", "value": u["display_name"]}
                                            if u["display_name"]
                                            else {"type": "null"}
                                        ),
                                        {"type": "text", "value": u["password_hash"]},
                                        {"type": "integer", "value": u["session_version"]},
                                        {"type": "text", "value": u["created_at"]},
                                        {"type": "text", "value": u["updated_at"]},
                                    ]
                                ],
                            )
                        )
                    else:
                        results.append(_ok_exec(cols=["id"]))
                elif "FROM users" in sql and "WHERE id = ?" in sql:
                    uid_str = args[0]["value"]
                    match = next((u for u in stored_users.values() if u["id"] == uid_str), None)
                    if match:
                        results.append(
                            _ok_exec(
                                cols=[
                                    "id",
                                    "username",
                                    "display_name",
                                    "password_hash",
                                    "session_version",
                                    "created_at",
                                    "updated_at",
                                ],
                                rows=[
                                    [
                                        {"type": "integer", "value": match["id"]},
                                        {"type": "text", "value": match["username"]},
                                        (
                                            {"type": "text", "value": match["display_name"]}
                                            if match["display_name"]
                                            else {"type": "null"}
                                        ),
                                        {"type": "text", "value": match["password_hash"]},
                                        {"type": "integer", "value": match["session_version"]},
                                        {"type": "text", "value": match["created_at"]},
                                        {"type": "text", "value": match["updated_at"]},
                                    ]
                                ],
                            )
                        )
                    else:
                        results.append(_ok_exec(cols=["id"]))
                else:
                    results.append(_ok_exec())
            return _FakeResponse({"results": results})

    monkeypatch.setattr(httpx, "AsyncClient", _MockTursoClient)

    with TestClient(app) as client:
        reg = client.post(
            "/api/v1/auth/register",
            json={"username": "dr.sameer", "password": "StrongPassword123!"},
        )
        assert reg.status_code == 201
        assert reg.json()["id"] == 1
        assert isinstance(reg.json()["id"], int)

        # Verify wss:// + quotes normalized cleanly to https://.../v2/pipeline
        assert all(url == "https://demo-org.turso.io/v2/pipeline" for url in seen_urls)

        # Simulate browser refresh hitting /api/v1/auth/me with session cookie
        me = client.get("/api/v1/auth/me")
        assert me.status_code == 200
        assert me.json()["id"] == 1
        assert me.json()["username"] == "dr.sameer"

        # Log out and log back in
        assert client.post("/api/v1/auth/logout").status_code == 200
        login = client.post(
            "/api/v1/auth/login",
            json={"username": "dr.sameer", "password": "StrongPassword123!"},
        )
        assert login.status_code == 200
        assert login.json()["id"] == 1


@pytest.mark.asyncio
async def test_turso_inner_sql_error_raises_loudly(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://demo-org.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "test-turso-token")
    monkeypatch.setattr(database, "_init_cache_key", None)

    class _MockErrorClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockErrorClient:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(self, url: str, headers=None, json=None):
            sql_0 = json["requests"][0]["stmt"]["sql"]
            if "CREATE TABLE" in sql_0 or "ALTER TABLE" in sql_0 or "CREATE INDEX" in sql_0:
                return _FakeResponse(
                    {
                        "results": [_ok_exec() for _ in range(len(json["requests"]) - 1)]
                        + [{"type": "ok", "response": {"type": "close"}}]
                    }
                )
            return _FakeResponse(
                {
                    "results": [
                        {
                            "type": "error",
                            "error": {"message": "SQLITE_ERROR: no such table: users"},
                        },
                        {"type": "ok", "response": {"type": "close"}},
                    ]
                }
            )

    monkeypatch.setattr(httpx, "AsyncClient", _MockErrorClient)

    with pytest.raises(RuntimeError, match="no such table: users"):
        await database.create_user("ghost", hash_password("StrongPassword123!"))


def test_vercel_ephemeral_storage_warning_in_health(monkeypatch: pytest.MonkeyPatch) -> None:
    async def noop_init() -> None:
        return None

    async def ok_db_health():
        return (True, None)

    monkeypatch.setattr("app.main.init_db", noop_init)
    monkeypatch.setattr("app.main.check_db_health", ok_db_health)
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.delenv("TURSO_DATABASE_URL", raising=False)
    monkeypatch.delenv("TURSO_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("LIBSQL_URL", raising=False)
    monkeypatch.delenv("LIBSQL_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("TURSO_DB_URL", raising=False)
    monkeypatch.delenv("TURSO_TOKEN", raising=False)
    monkeypatch.delenv("FERNET_KEY", raising=False)
    for key in list(__import__("os").environ.keys()):
        if key.upper().endswith("_TURSO_DATABASE_URL") or key.upper().endswith("_TURSO_AUTH_TOKEN"):
            monkeypatch.delenv(key, raising=False)

    with TestClient(app) as client:
        warn_http = client.get("/api/v1/health")
        assert warn_http.status_code == 503
        warn_res = warn_http.json()
        assert warn_res["status"] == "blocked"
        assert warn_res["ready"] is False
        assert warn_res["db_mode"] == "unconfigured"
        assert warn_res["fernet_source"] == "missing"
        assert any("TURSO_DATABASE_URL" in msg for msg in warn_res["missing_requirements"])
        assert any("TURSO_AUTH_TOKEN" in msg for msg in warn_res["missing_requirements"])
        assert any("FERNET_KEY" in msg for msg in warn_res["missing_requirements"])

    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://demo-org.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "valid-token")
    monkeypatch.setenv("FERNET_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")

    with TestClient(app) as client:
        ok_http = client.get("/api/v1/health")
        assert ok_http.status_code == 200
        ok_res = ok_http.json()
        assert ok_res["status"] == "ok"
        assert ok_res["ready"] is True
        assert ok_res["db_mode"] == "turso"
        assert ok_res["db_ready"] is True
        assert ok_res["fernet_source"] == "env"
        assert ok_res["missing_requirements"] == []
