"""Multi-user account registration, login, logout, session check, and password change routes."""

from __future__ import annotations

import hmac

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from app.config import get_registration_code, is_vercel
from app.database import (
    UsernameTakenError,
    create_user,
    get_user_by_id,
    get_user_by_username,
    update_user_password,
)
from app.deps import SESSION_COOKIE_NAME, get_current_user
from app.schemas import (
    ChangePasswordRequest,
    LoginRequest,
    RegisterRequest,
    UserPublic,
)
from app.security import (
    create_session_token,
    hash_password,
    normalize_and_validate_username,
    verify_password,
)

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])

_SESSION_MAX_AGE = 14 * 86400
_INVALID_LOGIN_DETAIL = "Invalid username or password"


def _is_secure_request(request: Request) -> bool:
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    return request.url.scheme == "https" or forwarded_proto == "https" or is_vercel()


def _set_session_cookie(response: Response, request: Request, user: dict) -> None:
    token = create_session_token(
        user_id=user["id"],
        username=user["username"],
        session_version=user["session_version"],
        ttl_seconds=_SESSION_MAX_AGE,
    )
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        secure=_is_secure_request(request),
        max_age=_SESSION_MAX_AGE,
        path="/",
    )


def _to_public(user: dict) -> UserPublic:
    return UserPublic(
        id=user["id"],
        username=user["username"],
        display_name=user["display_name"],
        created_at=user["created_at"],
    )


@router.post("/register", response_model=UserPublic, status_code=201)
async def register_endpoint(
    payload: RegisterRequest,
    request: Request,
    response: Response,
) -> UserPublic:
    """Create a new user account and sign them in via an HttpOnly session cookie."""
    expected_code = get_registration_code()
    if expected_code:
        provided = (payload.invite_code or "").strip()
        if not provided or not hmac.compare_digest(provided, expected_code):
            raise HTTPException(
                status_code=403,
                detail="Valid invite code required to register",
            )

    try:
        username = normalize_and_validate_username(payload.username)
        password_hash = hash_password(payload.password)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        user = await create_user(
            username=username,
            password_hash=password_hash,
            display_name=payload.display_name,
        )
    except UsernameTakenError as exc:
        raise HTTPException(status_code=409, detail="Username is already taken") from exc

    _set_session_cookie(response, request, user)
    return _to_public(user)


@router.post("/login", response_model=UserPublic)
async def login_endpoint(
    payload: LoginRequest,
    request: Request,
    response: Response,
) -> UserPublic:
    """Verify username and password and issue an HttpOnly session cookie."""
    username = (payload.username or "").strip().lower()
    user = await get_user_by_username(username) if username else None
    if user is None or not verify_password(payload.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail=_INVALID_LOGIN_DETAIL)

    _set_session_cookie(response, request, user)
    return _to_public(user)


@router.post("/logout")
async def logout_endpoint(request: Request, response: Response) -> dict[str, bool]:
    """Clear the HttpOnly session cookie."""
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=_is_secure_request(request),
    )
    return {"logged_out": True}


@router.get("/me", response_model=UserPublic)
async def me_endpoint(current_user: UserPublic = Depends(get_current_user)) -> UserPublic:
    """Return the currently authenticated user profile."""
    return current_user


@router.post("/change-password", response_model=UserPublic)
async def change_password_endpoint(
    payload: ChangePasswordRequest,
    request: Request,
    response: Response,
    current_user: UserPublic = Depends(get_current_user),
) -> UserPublic:
    """Change the current user's password and rotate session_version to revoke old cookies."""
    user = await get_user_by_id(current_user.id)
    if user is None or not verify_password(payload.current_password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Current password is incorrect")

    try:
        new_hash = hash_password(payload.new_password)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    updated = await update_user_password(current_user.id, new_hash)
    if updated is None:
        raise HTTPException(status_code=404, detail="Account not found")

    _set_session_cookie(response, request, updated)
    return _to_public(updated)
