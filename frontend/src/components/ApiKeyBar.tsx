import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, Loader2, RefreshCw } from 'lucide-react';
import { ApiError, fetchProviderModels, updateSavedModel } from '../api/client';
import type { MaskedProviderSetting, ModelInfo, ProviderType } from '../types/prescription';

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const CUSTOM_MODEL_VALUE = '__custom__';

export const PROVIDER_OPTIONS: { value: ProviderType; label: string }[] = [
  { value: 'gemini', label: 'Gemini' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openrouter', label: 'OpenRouter' },
];

interface ApiKeyBarProps {
  provider: ProviderType;
  modelName: string;
  baseUrl: string;
  savedSetting: MaskedProviderSetting | undefined;
  settingsLoaded: boolean;
  isSaving: boolean;
  isTesting: boolean;
  onProviderChange: (provider: ProviderType) => void;
  onModelNameChange: (modelName: string) => void;
  onBaseUrlChange: (baseUrl: string) => void;
  onSaveKey: (apiKey: string) => Promise<MaskedProviderSetting | null>;
  onTestKey: (apiKey?: string) => Promise<void>;
  onSavedSettingUpdate: (updated: MaskedProviderSetting) => void;
  onNotifyError: (message: string) => void;
}

export default function ApiKeyBar({
  provider,
  modelName,
  baseUrl,
  savedSetting,
  settingsLoaded,
  isSaving,
  isTesting,
  onProviderChange,
  onModelNameChange,
  onBaseUrlChange,
  onSaveKey,
  onTestKey,
  onSavedSettingUpdate,
  onNotifyError,
}: ApiKeyBarProps) {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [customMode, setCustomMode] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [isLoadingModels, setIsLoadingModels] = useState(false);
  const fetchSeqRef = useRef(0);
  const skipNextAutoFetchRef = useRef(false);

  const persistModelIfSaved = useCallback(
    async (targetProvider: ProviderType, nextModel: string) => {
      const cleaned = nextModel.trim();
      if (!savedSetting || savedSetting.provider !== targetProvider || !cleaned) {
        return;
      }
      try {
        const updated = await updateSavedModel({
          provider: targetProvider,
          model_name: cleaned,
          base_url:
            targetProvider === 'openrouter'
              ? baseUrl.trim() || OPENROUTER_DEFAULT_BASE_URL
              : undefined,
          set_active: true,
        });
        onSavedSettingUpdate(updated);
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : 'Failed to save selected model.';
        onNotifyError(msg);
      }
    },
    [savedSetting, baseUrl, onSavedSettingUpdate, onNotifyError]
  );

  const loadModels = useCallback(
    async (
      targetProvider: ProviderType,
      options?: {
        explicitKey?: string;
        preferredModel?: string;
        persistRecommended?: boolean;
        silentOnError?: boolean;
      }
    ) => {
      const seq = fetchSeqRef.current + 1;
      fetchSeqRef.current = seq;
      setIsLoadingModels(true);

      try {
        const response = await fetchProviderModels({
          provider: targetProvider,
          api_key: options?.explicitKey || undefined,
          base_url:
            targetProvider === 'openrouter'
              ? baseUrl.trim() || OPENROUTER_DEFAULT_BASE_URL
              : undefined,
        });

        if (fetchSeqRef.current !== seq) {
          return;
        }

        setModels(response.models);

        const currentModel = options?.preferredModel ?? modelName;
        const modelExists = response.models.some((m) => m.id === currentModel);

        if (!currentModel && response.recommended_model) {
          onModelNameChange(response.recommended_model);
          setCustomMode(false);
          if (options?.persistRecommended) {
            void persistModelIfSaved(targetProvider, response.recommended_model);
          }
        } else if (currentModel && !modelExists && response.models.length > 0 && options?.preferredModel === undefined) {
          // Keep current saved/custom model visible without clobbering it
          setCustomMode(false);
        }
      } catch (err) {
        if (fetchSeqRef.current !== seq) {
          return;
        }
        if (!options?.silentOnError) {
          const msg =
            err instanceof ApiError ? err.message : 'Unable to load models from provider API.';
          onNotifyError(msg);
        }
      } finally {
        if (fetchSeqRef.current === seq) {
          setIsLoadingModels(false);
        }
      }
    },
    [baseUrl, modelName, onModelNameChange, onNotifyError, persistModelIfSaved]
  );

  const hasSavedKeyForProvider = Boolean(savedSetting && savedSetting.provider === provider);

  // Auto-load live models when settings finish loading or provider switches
  useEffect(() => {
    if (!settingsLoaded) {
      return;
    }
    if (skipNextAutoFetchRef.current) {
      skipNextAutoFetchRef.current = false;
      return;
    }

    const typedKey = apiKeyInput.trim();
    const shouldFetch =
      hasSavedKeyForProvider || provider === 'openrouter' || typedKey.length >= 4;

    if (!shouldFetch) {
      fetchSeqRef.current += 1;
      setModels([]);
      setIsLoadingModels(false);
      return;
    }

    void loadModels(provider, {
      explicitKey: typedKey.length >= 4 ? typedKey : undefined,
      preferredModel: savedSetting?.model_name ?? modelName,
      silentOnError: !hasSavedKeyForProvider && typedKey.length < 4,
    });
    // Trigger only when initial settings settle or provider / saved-key presence changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsLoaded, provider, hasSavedKeyForProvider]);

  const handleProviderSelect = (nextProvider: ProviderType) => {
    fetchSeqRef.current += 1;
    setModels([]);
    setCustomMode(false);
    onProviderChange(nextProvider);
  };

  const handleModelSelect = (value: string) => {
    if (value === CUSTOM_MODEL_VALUE) {
      setCustomMode(true);
      return;
    }
    setCustomMode(false);
    onModelNameChange(value);
    if (hasSavedKeyForProvider && value) {
      void persistModelIfSaved(provider, value);
    }
  };

  const handleCustomModelApply = () => {
    const cleaned = modelName.trim();
    if (hasSavedKeyForProvider && cleaned) {
      void persistModelIfSaved(provider, cleaned);
    }
  };

  const handleRefreshClick = () => {
    const typedKey = apiKeyInput.trim();
    void loadModels(provider, {
      explicitKey: typedKey.length >= 4 ? typedKey : undefined,
      preferredModel: modelName,
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = apiKeyInput.trim();
    if (!trimmed) {
      return;
    }
    skipNextAutoFetchRef.current = true;
    const saved = await onSaveKey(trimmed);
    if (saved) {
      setApiKeyInput('');
      setCustomMode(false);
      void loadModels(saved.provider, {
        preferredModel: saved.model_name,
        persistRecommended: false,
      });
    } else {
      skipNextAutoFetchRef.current = false;
    }
  };

  const handleTestClick = () => {
    const trimmed = apiKeyInput.trim();
    void onTestKey(trimmed.length > 0 ? trimmed : undefined);
  };

  const modelInList = models.some((m) => m.id === modelName);
  const showingCustom = customMode;
  const selectModelValue = showingCustom
    ? CUSTOM_MODEL_VALUE
    : modelName
    ? modelName
    : '';
  const canRefresh = hasSavedKeyForProvider || provider === 'openrouter' || apiKeyInput.trim().length >= 4;

  return (
    <section className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="LLM Provider"
          value={provider}
          onChange={(e) => handleProviderSelect(e.target.value as ProviderType)}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {PROVIDER_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <select
            aria-label="LLM Model"
            disabled={isLoadingModels}
            value={isLoadingModels ? '' : selectModelValue}
            onChange={(e) => handleModelSelect(e.target.value)}
            className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50 disabled:text-slate-500"
          >
            {isLoadingModels ? (
              <option value="">Loading models from API...</option>
            ) : (
              <>
                {models.length === 0 && !modelName && (
                  <option value="" disabled>
                    Save API key to load live models
                  </option>
                )}
                {modelName && !modelInList && !showingCustom && (
                  <option value={modelName} title={modelName}>
                    {modelName}
                    {models.length > 0 ? ' (saved)' : ''}
                  </option>
                )}
                {models.map((m) => {
                  const label =
                    m.display_name && m.display_name !== m.id
                      ? `${m.display_name} (${m.id})`
                      : m.id;
                  return (
                    <option key={m.id} value={m.id} title={m.id}>
                      {label}
                    </option>
                  );
                })}
                <option value={CUSTOM_MODEL_VALUE}>Custom model ID...</option>
              </>
            )}
          </select>

          <button
            type="button"
            onClick={handleRefreshClick}
            disabled={isLoadingModels || !canRefresh}
            title="Refresh live models from provider API"
            aria-label="Refresh Models"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoadingModels ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {savedSetting && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700"
            title={`Saved model: ${savedSetting.model_name}`}
          >
            <CheckCircle2 className="h-3 w-3 shrink-0" />
            Saved: {savedSetting.masked_key}
          </span>
        )}
      </div>

      {(showingCustom || provider === 'openrouter') && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {showingCustom && (
            <div className={`flex gap-1.5 ${provider === 'openrouter' ? '' : 'sm:col-span-2'}`}>
              <input
                type="text"
                aria-label="Custom Model Slug"
                value={modelName}
                onChange={(e) => onModelNameChange(e.target.value)}
                onBlur={handleCustomModelApply}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleCustomModelApply();
                  }
                }}
                placeholder="Enter exact API model ID"
                className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              {hasSavedKeyForProvider && (
                <button
                  type="button"
                  onClick={handleCustomModelApply}
                  disabled={!modelName.trim()}
                  className="shrink-0 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                >
                  Save
                </button>
              )}
            </div>
          )}
          {provider === 'openrouter' && (
            <input
              type="url"
              aria-label="OpenRouter Base URL"
              value={baseUrl}
              onChange={(e) => onBaseUrlChange(e.target.value)}
              placeholder={OPENROUTER_DEFAULT_BASE_URL}
              className={`w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                showingCustom ? '' : 'sm:col-span-2'
              }`}
            />
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="password"
            name="api_key"
            autoComplete="off"
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
            placeholder="Paste API Key (saved encrypted on server)"
            className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-8 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        <button
          type="submit"
          disabled={isSaving || apiKeyInput.trim().length < 4}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-slate-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Save Key
        </button>

        <button
          type="button"
          onClick={handleTestClick}
          disabled={isTesting || (!savedSetting && apiKeyInput.trim().length < 4)}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isTesting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Test
        </button>
      </form>
    </section>
  );
}
