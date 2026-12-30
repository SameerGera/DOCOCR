"""BYOK API key vault and connection test endpoints."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from app.database import (
    get_provider_setting,
    list_provider_settings,
    upsert_provider_setting,
)
from app.schemas import (
    MaskedProviderSetting,
    ProviderType,
    SaveApiKeyRequest,
    SettingsListResponse,
    TestApiKeyRequest,
    TestApiKeyResponse,
)
from app.security import decrypt_key, encrypt_key, mask_key, redact_secret
from app.services.llm_router import (
    LLMProviderError,
    OPENROUTER_DEFAULT_BASE_URL,
    resolve_default_model,
    test_api_key,
)

router = APIRouter(prefix="/api/v1/settings", tags=["settings"])


def _to_masked(row: dict) -> MaskedProviderSetting:
    raw_key = decrypt_key(row["encrypted_api_key"])
    return MaskedProviderSetting(
        provider=row["provider"],
        model_name=row["model_name"],
        base_url=row["base_url"],
        masked_key=mask_key(raw_key),
        is_active=bool(row["is_active"]),
        updated_at=row["updated_at"],
    )


@router.get("/api-key", response_model=SettingsListResponse)
async def get_api_keys() -> SettingsListResponse:
    """List saved providers with masked keys only."""
    rows = await list_provider_settings()
    providers: list[MaskedProviderSetting] = []
    active_provider: ProviderType | None = None
    for row in rows:
        masked = _to_masked(row)
        if masked.is_active and active_provider is None:
            active_provider = masked.provider
        providers.append(masked)
    return SettingsListResponse(active_provider=active_provider, providers=providers)


@router.post("/api-key", response_model=MaskedProviderSetting)
async def save_api_key(payload: SaveApiKeyRequest) -> MaskedProviderSetting:
    """Encrypt and save a provider API key in SQLite."""
    model_name = resolve_default_model(payload.provider, payload.model_name)
    base_url = (payload.base_url or "").strip() or None
    if payload.provider == "openrouter" and base_url is None:
        base_url = OPENROUTER_DEFAULT_BASE_URL

    encrypted = encrypt_key(payload.api_key)
    saved = await upsert_provider_setting(
        provider=payload.provider,
        encrypted_api_key=encrypted,
        model_name=model_name,
        base_url=base_url,
        set_active=payload.set_active,
    )
    return MaskedProviderSetting(
        provider=saved["provider"],
        model_name=saved["model_name"],
        base_url=saved["base_url"],
        masked_key=mask_key(payload.api_key),
        is_active=bool(saved["is_active"]),
        updated_at=saved["updated_at"],
    )


@router.post("/test-key", response_model=TestApiKeyResponse)
async def test_saved_or_submitted_key(payload: TestApiKeyRequest) -> TestApiKeyResponse:
    """Verify a submitted API key or the saved key for the given provider."""
    api_key = (payload.api_key or "").strip()
    model_name = payload.model_name
    base_url = (payload.base_url or "").strip() or None

    if not api_key:
        stored = await get_provider_setting(payload.provider)
        if stored is None:
            raise HTTPException(
                status_code=400,
                detail=f"No API key saved for provider '{payload.provider}'",
            )
        api_key = decrypt_key(stored["encrypted_api_key"])
        model_name = model_name or stored["model_name"]
        base_url = base_url or stored["base_url"]

    resolved_model = resolve_default_model(payload.provider, model_name)
    try:
        used_model = await test_api_key(
            provider=payload.provider,
            api_key=api_key,
            model=resolved_model,
            base_url=base_url,
        )
    except LLMProviderError as exc:
        return TestApiKeyResponse(
            ok=False,
            provider=payload.provider,
            model_name=resolved_model,
            message=redact_secret(exc.detail, api_key),
        )

    return TestApiKeyResponse(
        ok=True,
        provider=payload.provider,
        model_name=used_model,
        message="API key verified successfully",
    )
