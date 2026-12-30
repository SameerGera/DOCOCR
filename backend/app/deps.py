"""Shared FastAPI authentication dependencies."""

from __future__ import annotations

import logging

from fastapi import Request

from app.database import get_user_by_id
from app.schemas import UserPublic
from app.security import verify_session_token

SESSION_COOKIE_NAME = "dococr_session"
logger = logging.getLogger(__name__)


class AuthRequiredError(Exception):
    """Raised when a protected route is accessed without a valid authenticated session."""

    def __init__(self, detail: str = "Authentication required") -> None:
        super().__init__(detail)
        self.detail = detail


async def get_current_user(request: Request) -> UserPublic:
    """Validate the HttpOnly session cookie and return the authenticated UserPublic."""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if not token:
        logger.warning("auth_rejected reason=missing_cookie path=%s", request.url.path)
        raise AuthRequiredError()

    payload = verify_session_token(token)
    if payload is None:
        logger.warning("auth_rejected reason=invalid_or_expired_token path=%s", request.url.path)
        raise AuthRequiredError()

    uid = int(payload["uid"])
    ver = int(payload["ver"])
    user = await get_user_by_id(uid)
    if user is None:
        logger.warning("auth_rejected reason=user_not_found_in_db uid=%s", uid)
        raise AuthRequiredError()

    if int(user["session_version"]) != ver:
        logger.warning("auth_rejected reason=session_version_mismatch uid=%s", uid)
        raise AuthRequiredError()

    return UserPublic(
        id=int(user["id"]),
        username=str(user["username"]),
        display_name=user["display_name"],
        created_at=str(user["created_at"]),
    )
