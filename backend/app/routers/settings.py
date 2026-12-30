"""BYOK API key vault, live model discovery, and connection test endpoints."""

from __future__ import annotations

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException

from app.database import (
    delete_provider_setting,
    get_print_settings,
    get_provider_setting,
    list_provider_settings,
    update_provider_model,
    upsert_print_settings,
    upsert_provider_setting,
)
from app.deps import get_current_user
from app.schemas import (
    ListModelsRequest,
    ListModelsResponse,
    MaskedProviderSetting,
    ModelInfo,
    PrintSettings,
    ProviderType,
    SaveApiKeyRequest,
    SaveApiKeyResponse,
    SettingsListResponse,
    TestApiKeyRequest,
    TestApiKeyResponse,
    UpdateModelRequest,
    UserPublic,
)
from app.security import (
    decrypt_user_key,
    encrypt_user_key,
    mask_key,
    redact_secret,
    sanitize_and_validate_api_key,
    validate_base_url,
)
from app.services.llm_router import (
    LLMProviderError,
    OPENROUTER_DEFAULT_BASE_URL,
    list_provider_models,
    pick_recommended_model,
    resolve_default_model,
    test_api_key,
)

router = APIRouter(prefix="/api/v1/settings", tags=["settings"])


_RESAVE_DETAIL = "Saved API key could not be decrypted — please re-save your API key."


def _to_masked(user_id: int, row: dict) -> MaskedProviderSetting:
    needs_resave = False
    try:
        raw_key = decrypt_user_key(user_id, row["encrypted_api_key"])
        masked_value = mask_key(raw_key)
    except InvalidToken:
        masked_value = "Key needs re-save"
        needs_resave = True
    return MaskedProviderSetting(
        provider=row["provider"],
        model_name=row["model_name"],
        base_url=row["base_url"],
        masked_key=masked_value,
        is_active=bool(row["is_active"]),
        updated_at=row["updated_at"],
        needs_resave=needs_resave,
    )


def _checked_base_url(base_url: str | None) -> str | None:
    try:
        return validate_base_url(base_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api-key", response_model=SettingsListResponse)
async def get_api_keys(
    current_user: UserPublic = Depends(get_current_user),
) -> SettingsListResponse:
    """List saved providers with masked keys only for the current user."""
    rows = await list_provider_settings(current_user.id)
    providers: list[MaskedProviderSetting] = []
    active_provider: ProviderType | None = None
    for row in rows:
        masked = _to_masked(current_user.id, row)
        if masked.is_active and active_provider is None:
            active_provider = masked.provider
        providers.append(masked)
    return SettingsListResponse(active_provider=active_provider, providers=providers)


@router.post("/api-key", response_model=SaveApiKeyResponse)
async def save_api_key(
    payload: SaveApiKeyRequest,
    current_user: UserPublic = Depends(get_current_user),
) -> SaveApiKeyResponse:
    """Sanitize, verify, encrypt, and save a provider API key, returning live models."""
    try:
        clean_key = sanitize_and_validate_api_key(payload.provider, payload.api_key)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    base_url = _checked_base_url(payload.base_url)
    if payload.provider == "openrouter" and base_url is None:
        base_url = OPENROUTER_DEFAULT_BASE_URL

    raw_models: list[dict[str, str]] = []
    if payload.verify:
        try:
            raw_models = await list_provider_models(
                provider=payload.provider,
                api_key=clean_key,
                base_url=base_url,
            )
        except LLMProviderError as exc:
            if exc.status_code in (401, 403):
                raise
            # If the provider endpoint is momentarily unreachable/rate-limited,
            # propagate 429/400/503/504? Reject invalid keys strictly (401/403);
            # fall back only when listing isn't possible without overwriting on auth failure.
            if exc.status_code in (400,):
                raise

    explicit_model = (payload.model_name or "").strip()
    recommended = pick_recommended_model(payload.provider, raw_models)
    live_ids = {m["id"] for m in raw_models}

    if explicit_model and (not raw_models or explicit_model in live_ids):
        model_name = explicit_model
    elif recommended:
        model_name = recommended
    elif explicit_model:
        model_name = explicit_model
    else:
        model_name = resolve_default_model(payload.provider)

    encrypted = encrypt_user_key(current_user.id, clean_key)
    saved = await upsert_provider_setting(
        user_id=current_user.id,
        provider=payload.provider,
        encrypted_api_key=encrypted,
        model_name=model_name,
        base_url=base_url,
        set_active=payload.set_active,
    )
    models = [ModelInfo(id=item["id"], display_name=item["display_name"]) for item in raw_models]
    return SaveApiKeyResponse(
        provider=saved["provider"],
        model_name=saved["model_name"],
        base_url=saved["base_url"],
        masked_key=mask_key(clean_key),
        is_active=bool(saved["is_active"]),
        updated_at=saved["updated_at"],
        models=models,
    )


@router.delete("/api-key/{provider}")
async def delete_api_key(
    provider: ProviderType,
    current_user: UserPublic = Depends(get_current_user),
) -> dict[str, object]:
    """Delete the stored encrypted API key for the given provider."""
    await delete_provider_setting(current_user.id, provider)
    return {"deleted": True, "provider": provider}


@router.post("/models", response_model=ListModelsResponse)
async def list_models_endpoint(
    payload: ListModelsRequest,
    current_user: UserPublic = Depends(get_current_user),
) -> ListModelsResponse:
    """Discover live vision/chat models from the provider API using a submitted or saved key."""
    api_key = (payload.api_key or "").strip()
    base_url = _checked_base_url(payload.base_url)

    if api_key:
        try:
            api_key = sanitize_and_validate_api_key(payload.provider, api_key)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    else:
        stored = await get_provider_setting(current_user.id, payload.provider)
        if stored is not None:
            try:
                api_key = decrypt_user_key(current_user.id, stored["encrypted_api_key"])
            except InvalidToken as exc:
                raise HTTPException(status_code=400, detail=_RESAVE_DETAIL) from exc
            base_url = base_url or stored["base_url"]
        elif payload.provider != "openrouter":
            raise HTTPException(
                status_code=400,
                detail="Save or paste an API key first to load models",
            )

    if payload.provider == "openrouter" and base_url is None:
        base_url = OPENROUTER_DEFAULT_BASE_URL

    raw_models = await list_provider_models(
        provider=payload.provider,
        api_key=api_key,
        base_url=base_url,
    )
    models = [ModelInfo(id=item["id"], display_name=item["display_name"]) for item in raw_models]
    recommended = pick_recommended_model(payload.provider, raw_models)
    return ListModelsResponse(
        provider=payload.provider,
        models=models,
        recommended_model=recommended,
    )


@router.patch("/model", response_model=MaskedProviderSetting)
async def update_model_endpoint(
    payload: UpdateModelRequest,
    current_user: UserPublic = Depends(get_current_user),
) -> MaskedProviderSetting:
    """Persist the user's selected model on an already-saved provider row."""
    model_name = payload.model_name.strip()
    if not model_name:
        raise HTTPException(status_code=400, detail="Model name cannot be blank")

    base_url: str | None = None
    if payload.base_url is not None:
        base_url = _checked_base_url(payload.base_url)

    updated = await update_provider_model(
        user_id=current_user.id,
        provider=payload.provider,
        model_name=model_name,
        base_url=base_url,
        set_active=payload.set_active,
    )
    if updated is None:
        raise HTTPException(
            status_code=404,
            detail=f"No API key saved for provider '{payload.provider}'",
        )
    return _to_masked(current_user.id, updated)


@router.post("/test-key", response_model=TestApiKeyResponse)
async def test_saved_or_submitted_key(
    payload: TestApiKeyRequest,
    current_user: UserPublic = Depends(get_current_user),
) -> TestApiKeyResponse:
    """Verify a submitted API key or the saved key for the given provider."""
    api_key = (payload.api_key or "").strip()
    model_name = payload.model_name
    base_url = _checked_base_url(payload.base_url)

    if api_key:
        try:
            api_key = sanitize_and_validate_api_key(payload.provider, api_key)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    else:
        stored = await get_provider_setting(current_user.id, payload.provider)
        if stored is None:
            raise HTTPException(
                status_code=400,
                detail=f"No API key saved for provider '{payload.provider}'",
            )
        try:
            api_key = decrypt_user_key(current_user.id, stored["encrypted_api_key"])
        except InvalidToken as exc:
            raise HTTPException(status_code=400, detail=_RESAVE_DETAIL) from exc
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
