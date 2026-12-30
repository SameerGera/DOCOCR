"""BYOK API key vault and connection test endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Header, HTTPException, Response, status

from app.config import SUPPORTED_PROVIDERS, get_default_model
from app.database import (
    delete_provider_setting,
    get_provider_setting,
    list_provider_settings_public,
    set_default_provider,
    upsert_provider_setting,
)
from app.schemas import (
    DefaultProviderRequest,
    ProviderName,
    ProviderSettingPublic,
    ProviderSettingUpsert,
    SettingsResponse,
    TestConnectionResponse,
)
from app.security import (
    SecurityConfigError,
    decrypt_secret,
    encrypt_secret,
    mask_api_key,
    sanitize_error_message,
)
from app.services.llm_router import test_provider_connection

router = APIRouter(prefix="/api/v1/settings", tags=["settings"])


def _normalize_provider(provider: str) -> ProviderName:
    normalized = provider.strip().lower()
    if normalized not in SUPPORTED_PROVIDERS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"Unsupported provider '{provider}'. "
                f"Expected one of: {', '.join(SUPPORTED_PROVIDERS)}."
            ),
        )
    return normalized  # type: ignore[return-value]


@router.get("", response_model=SettingsResponse)
async def get_settings() -> SettingsResponse:
    """List configuration status for all supported Vision LLM providers."""
    stored_rows = await list_provider_settings_public()
    by_provider = {row["provider"]: row for row in stored_rows}

    providers: list[ProviderSettingPublic] = []
    default_provider: ProviderName | None = None

    for name in SUPPORTED_PROVIDERS:
        row = by_provider.get(name)
        if row is not None:
            is_default = bool(row["is_default"])
            if is_default:
                default_provider = name  # type: ignore[assignment]
            providers.append(
                ProviderSettingPublic(
                    provider=name,  # type: ignore[arg-type]
                    configured=True,
                    key_hint=row["key_hint"],
                    model=row["model"],
                    is_default=is_default,
                    updated_at=row["updated_at"],
                )
            )
        else:
            providers.append(
                ProviderSettingPublic(
                    provider=name,  # type: ignore[arg-type]
                    configured=False,
                    key_hint=None,
                    model=get_default_model(name),
                    is_default=False,
                    updated_at=None,
                )
            )

    return SettingsResponse(providers=providers, default_provider=default_provider)


@router.put("/{provider}", response_model=ProviderSettingPublic)
async def upsert_setting(
    provider: str,
    payload: ProviderSettingUpsert,
) -> ProviderSettingPublic:
    """Encrypt and store a provider API key in the local SQLite vault."""
    normalized = _normalize_provider(provider)
    model = payload.model or get_default_model(normalized)

    try:
        encrypted = encrypt_secret(payload.api_key)
    except SecurityConfigError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=sanitize_error_message(str(exc), secrets=(payload.api_key,)),
        ) from exc

    saved = await upsert_provider_setting(
        provider=normalized,
        api_key_encrypted=encrypted,
        key_hint=mask_api_key(payload.api_key),
        model=model,
        is_default=payload.is_default,
    )
    return ProviderSettingPublic(
        provider=normalized,
        configured=True,
        key_hint=saved["key_hint"],
        model=saved["model"],
        is_default=saved["is_default"],
        updated_at=saved["updated_at"],
    )


@router.post("/default", response_model=SettingsResponse)
async def update_default_provider(payload: DefaultProviderRequest) -> SettingsResponse:
    """Set which configured provider is used by default for scans."""
    updated = await set_default_provider(payload.provider)
    if not updated:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Provider '{payload.provider}' is not configured yet.",
        )
    return await get_settings()


@router.delete("/{provider}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_setting(provider: str) -> Response:
    """Delete a stored API key from the local SQLite vault."""
    normalized = _normalize_provider(provider)
    deleted = await delete_provider_setting(normalized)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"No saved configuration found for provider '{normalized}'.",
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{provider}/test", response_model=TestConnectionResponse)
async def test_setting(
    provider: str,
    x_llm_api_key: str | None = Header(default=None, alias="X-LLM-API-Key"),
    x_llm_model: str | None = Header(default=None, alias="X-LLM-Model"),
) -> TestConnectionResponse:
    """Verify an API key from header override or the SQLite vault."""
    normalized = _normalize_provider(provider)
    api_key = ""
    model = (x_llm_model or "").strip() or None

    if x_llm_api_key and x_llm_api_key.strip():
        api_key = x_llm_api_key.strip()
        model = model or get_default_model(normalized)
    else:
        record = await get_provider_setting(normalized)
        if record is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=(
                    f"No API key configured for '{normalized}'. "
                    "Save a key first or provide the X-LLM-API-Key header."
                ),
            )
        try:
            api_key = decrypt_secret(record["api_key_encrypted"])
        except SecurityConfigError as exc:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=str(exc),
            ) from exc
        model = model or record["model"]

    ok, resolved_model, message = await test_provider_connection(
        provider=normalized,
        api_key=api_key,
        model=model,
    )
    return TestConnectionResponse(
        ok=ok,
        provider=normalized,
        model=resolved_model,
        message=sanitize_error_message(message, secrets=(api_key,)),
    )
