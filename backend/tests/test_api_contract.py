"""Automated API contract & fail-closed production hard-requirement tests."""

from __future__ import annotations

import os
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app import database
from app.main import app, reset_rate_limiter
from app.security import hash_password


def _clear_turso_and_fernet(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "TURSO_DATABASE_URL",
        "TURSO_AUTH_TOKEN",
        "LIBSQL_URL",
        "LIBSQL_AUTH_TOKEN",
        "TURSO_DB_URL",
        "TURSO_TOKEN",
        "FERNET_KEY",
    ):
        monkeypatch.delenv(key, raising=False)
    for key in list(os.environ.keys()):
        if key.upper().endswith("_TURSO_DATABASE_URL") or key.upper().endswith("_TURSO_AUTH_TOKEN"):
            monkeypatch.delenv(key, raising=False)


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
    def __init__(self, payload: dict[str, Any]) -> None:
        self._payload = payload
        self.status_code = 200

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, Any]:
        return self._payload


def test_strict_prod_fail_closed_gate_blocks_all_endpoints(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VERCEL", "1")
    _clear_turso_and_fernet(monkeypatch)
    monkeypatch.setattr(database, "_init_cache_key", None)
    reset_rate_limiter()

    with TestClient(app, base_url="https://testserver") as client:
        health_res = client.get("/api/v1/health")
        assert health_res.status_code == 503
        h = health_res.json()
        assert h["status"] == "blocked"
        assert h["ready"] is False
        assert h["environment"] == "vercel"
        assert h["db_mode"] == "unconfigured"
        assert h["db_ready"] is False
        assert h["fernet_source"] == "missing"
        assert h["auth_mode"] == "accounts"
        assert len(h["missing_requirements"]) == 3

        blocked_calls = [
            client.post("/api/v1/auth/register", json={"username": "u1", "password": "Password123!"}),
            client.post("/api/v1/auth/login", json={"username": "u1", "password": "Password123!"}),
            client.get("/api/v1/settings/api-key"),
            client.get("/api/v1/prescriptions"),
            client.get("/api/v1/patients"),
        ]
        for res in blocked_calls:
            assert res.status_code == 503
            body = res.json()
            assert body["code"] == "HARD_REQUIREMENTS_UNMET"
            assert len(body["missing_requirements"]) == 3


def test_strict_prod_ready_contract_and_turso_auth_round_trip(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VERCEL", "1")
    _clear_turso_and_fernet(monkeypatch)
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://contract-org.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "contract-token")
    monkeypatch.setenv("FERNET_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    monkeypatch.delenv("AUTH_SECRET", raising=False)
    monkeypatch.delenv("REGISTRATION_CODE", raising=False)
    monkeypatch.delenv("APP_ACCESS_PIN", raising=False)
    monkeypatch.setattr(database, "_init_cache_key", None)
    reset_rate_limiter()

    users_db: dict[str, dict[str, Any]] = {}

    class _MockTurso:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _MockTurso:
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def post(self, url: str, headers=None, json=None):
            assert url == "https://contract-org.turso.io/v2/pipeline"
            out = []
            for req in json["requests"]:
                if req["type"] == "close":
                    out.append({"type": "ok", "response": {"type": "close"}})
                    continue
                sql = req["stmt"]["sql"]
                args = req["stmt"]["args"]
                if "SELECT 1" in sql:
                    out.append(_ok_exec(cols=["1"], rows=[[{"type": "integer", "value": "1"}]]))
                elif "INSERT INTO users" in sql:
                    uname = args[0]["value"]
                    users_db[uname] = {
                        "id": "1",
                        "username": uname,
                        "display_name": args[1].get("value"),
                        "password_hash": args[2]["value"],
                        "session_version": "1",
                        "created_at": args[3]["value"],
                        "updated_at": args[4]["value"],
                    }
                    out.append(_ok_exec(affected=1, last_id="1"))
                elif "FROM users" in sql and "WHERE username = ?" in sql:
                    u = users_db.get(args[0]["value"])
                    out.append(
                        _ok_exec(
                            cols=["id", "username", "display_name", "password_hash", "session_version", "created_at", "updated_at"],
                            rows=(
                                [[
                                    {"type": "integer", "value": u["id"]},
                                    {"type": "text", "value": u["username"]},
                                    {"type": "null"},
                                    {"type": "text", "value": u["password_hash"]},
                                    {"type": "integer", "value": u["session_version"]},
                                    {"type": "text", "value": u["created_at"]},
                                    {"type": "text", "value": u["updated_at"]},
                                ]]
                                if u
                                else []
                            ),
                        )
                    )
                elif "FROM users" in sql and "WHERE id = ?" in sql:
                    u = next((x for x in users_db.values() if x["id"] == args[0]["value"]), None)
                    out.append(
                        _ok_exec(
                            cols=["id", "username", "display_name", "password_hash", "session_version", "created_at", "updated_at"],
                            rows=(
                                [[
                                    {"type": "integer", "value": u["id"]},
                                    {"type": "text", "value": u["username"]},
                                    {"type": "null"},
                                    {"type": "text", "value": u["password_hash"]},
                                    {"type": "integer", "value": u["session_version"]},
                                    {"type": "text", "value": u["created_at"]},
                                    {"type": "text", "value": u["updated_at"]},
                                ]]
                                if u
                                else []
                            ),
                        )
                    )
                else:
                    out.append(_ok_exec())
            return _FakeResponse({"results": out})

    monkeypatch.setattr(httpx, "AsyncClient", _MockTurso)

    with TestClient(app, base_url="https://testserver") as client:
        h_res = client.get("/api/v1/health")
        assert h_res.status_code == 200
        h = h_res.json()
        assert h["status"] == "ok"
        assert h["ready"] is True
        assert h["db_mode"] == "turso"
        assert h["db_ready"] is True
        assert h["fernet_source"] == "env"
        assert h["missing_requirements"] == []

        reg = client.post(
            "/api/v1/auth/register",
            json={"username": "contract_user", "password": "ContractPassword123!"},
        )
        assert reg.status_code == 201
        assert reg.json()["id"] == 1

        me = client.get("/api/v1/auth/me")
        assert me.status_code == 200
        assert me.json()["username"] == "contract_user"

        assert client.post("/api/v1/auth/logout").status_code == 200
        login = client.post(
            "/api/v1/auth/login",
            json={"username": "contract_user", "password": "ContractPassword123!"},
        )
        assert login.status_code == 200


@pytest.mark.asyncio
async def test_turso_inner_error_never_returns_fake_user(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VERCEL", "1")
    _clear_turso_and_fernet(monkeypatch)
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://err-org.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "err-token")
    monkeypatch.setenv("FERNET_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    monkeypatch.setattr(database, "_init_cache_key", None)

    class _ErrClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _ErrClient:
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
                        {"type": "error", "error": {"message": "SQLITE_ERROR: disk full"}},
                        {"type": "ok", "response": {"type": "close"}},
                    ]
                }
            )

    monkeypatch.setattr(httpx, "AsyncClient", _ErrClient)

    with pytest.raises(RuntimeError, match="disk full"):
        await database.create_user("err_user", hash_password("StrongPassword123!"))


def test_full_protected_route_auth_contract_matrix(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("STRICT_PROD_MODE", raising=False)
    _clear_turso_and_fernet(monkeypatch)
    monkeypatch.setenv("DB_PATH", str(tmp_path / "contract.db"))
    monkeypatch.setenv("FERNET_KEY_FILE", str(tmp_path / ".fernet.key"))
    monkeypatch.setattr(database, "_init_cache_key", None)
    reset_rate_limiter()

    protected_gets = [
        "/api/v1/auth/me",
        "/api/v1/settings/api-key",
        "/api/v1/settings/print",
        "/api/v1/prescriptions",
        "/api/v1/patients",
        "/api/v1/corrections",
    ]
    with TestClient(app, base_url="https://testserver") as client:
        for path in protected_gets:
            res = client.get(path)
            assert res.status_code == 401, f"Expected 401 on {path}, got {res.status_code}"
            assert res.json() == {"detail": "Authentication required", "code": "AUTH_REQUIRED"}
