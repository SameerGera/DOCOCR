"""BYOK API key vault, live model discovery, and connection test endpoints."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from app.database import (
    get_provider_setting,
    list_provider_settings,
    update_provider_model,
    upsert_provider_setting,
)
from app.schemas import (
    ListModelsRequest,
    ListModelsResponse,
    MaskedProviderSetting,
    ModelInfo,
    ProviderType,
    SaveApiKeyRequest,
    SettingsListResponse,
    TestApiKeyRequest,
    TestApiKeyResponse,
    UpdateModelRequest,
)
from app.security import decrypt_key, encrypt_key, mask_key, redact_secret
from app.services.llm_router import (
    LLMProviderError,
    OPENROUTER_DEFAULT_BASE_URL,
    list_provider_models,
    pick_recommended_model,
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
    """Encrypt and save a provider API key in SQLite, auto-picking a live model if omitted."""
    base_url = (payload.base_url or "").strip() or None
    if payload.provider == "openrouter" and base_url is None:
        base_url = OPENROUTER_DEFAULT_BASE_URL

    explicit_model = (payload.model_name or "").strip()
    if explicit_model:
        model_name = explicit_model
    else:
        model_name = ""
        try:
            live_models = await list_provider_models(
                provider=payload.provider,
                api_key=payload.api_key,
                base_url=base_url,
            )
            recommended = pick_recommended_model(payload.provider, live_models)
            if recommended:
                model_name = recommended
        except LLMProviderError:
            pass
        if not model_name:
            model_name = resolve_default_model(payload.provider)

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


@router.post("/models", response_model=ListModelsResponse)
async def list_models_endpoint(payload: ListModelsRequest) -> ListModelsResponse:
    """Discover live vision/chat models from the provider API using a submitted or saved key."""
    api_key = (payload.api_key or "").strip()
    base_url = (payload.base_url or "").strip() or None

    if not api_key:
        stored = await get_provider_setting(payload.provider)
        if stored is not None:
            api_key = decrypt_key(stored["encrypted_api_key"])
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
async def update_model_endpoint(payload: UpdateModelRequest) -> MaskedProviderSetting:
    """Persist the user's selected model on an already-saved provider row."""
    model_name = payload.model_name.strip()
    if not model_name:
        raise HTTPException(status_code=400, detail="Model name cannot be blank")

    base_url: str | None = None
    if payload.base_url is not None:
        cleaned_base = payload.base_url.strip()
        base_url = cleaned_base or None

    updated = await update_provider_model(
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
    return _to_masked(updated)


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
