"""Shared FastAPI authentication dependencies."""

from __future__ import annotations

from fastapi import Request

from app.database import get_user_by_id
from app.schemas import UserPublic
from app.security import verify_session_token

SESSION_COOKIE_NAME = "dococr_session"


class AuthRequiredError(Exception):
    """Raised when a protected route is accessed without a valid authenticated session."""

    def __init__(self, detail: str = "Authentication required") -> None:
        super().__init__(detail)
        self.detail = detail


async def get_current_user(request: Request) -> UserPublic:
    """Validate the HttpOnly session cookie and return the authenticated UserPublic."""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    payload = verify_session_token(token)
    if payload is None:
        raise AuthRequiredError()

    user = await get_user_by_id(payload["uid"])
    if user is None or user["session_version"] != payload["ver"]:
        raise AuthRequiredError()

    return UserPublic(
        id=user["id"],
        username=user["username"],
        display_name=user["display_name"],
        created_at=user["created_at"],
    )
