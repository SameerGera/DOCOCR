"""Per-user print calibration settings endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from app.database import get_print_settings, upsert_print_settings
from app.deps import get_current_user
from app.schemas import PrintSettings, UserPublic

router = APIRouter(prefix="/api/v1/settings", tags=["settings"])


@router.get("/print", response_model=PrintSettings)
async def get_print_settings_endpoint(
    current_user: UserPublic = Depends(get_current_user),
) -> PrintSettings:
    """Return per-user saved print margin/pad settings (defaults to Lung Care Clinic A4 Pad)."""
    return await get_print_settings(current_user.id)


@router.put("/print", response_model=PrintSettings)
async def save_print_settings_endpoint(
    payload: PrintSettings,
    current_user: UserPublic = Depends(get_current_user),
) -> PrintSettings:
    """Validate and save per-user print margin/pad settings."""
    return await upsert_print_settings(current_user.id, payload)
