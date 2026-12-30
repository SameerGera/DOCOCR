import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertTriangle, CheckCircle2, Eye, EyeOff, KeyRound, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { ApiError, deleteApiKey, fetchProviderModels, updateSavedModel } from '../api/client';
import type {
  MaskedProviderSetting,
  ModelInfo,
  ProviderType,
  SaveApiKeyResponse,
} from '../types/prescription';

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
  onSaveKey: (apiKey: string) => Promise<SaveApiKeyResponse | null>;
  onTestKey: (apiKey?: string) => Promise<void>;
  onSavedSettingUpdate: (updated: MaskedProviderSetting) => void;
  onSavedSettingDelete: (provider: ProviderType) => void;
  onNotifyError: (message: string) => void;
  onNotifySuccess: (message: string) => void;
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
  onSavedSettingDelete,
  onNotifyError,
  onNotifySuccess,
}: ApiKeyBarProps) {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isDeletingKey, setIsDeletingKey] = useState(false);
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
        if (!currentModel && response.recommended_model) {
          onModelNameChange(response.recommended_model);
          setCustomMode(false);
          if (options?.persistRecommended) {
            void persistModelIfSaved(targetProvider, response.recommended_model);
          }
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
  const needsResaveForProvider = Boolean(hasSavedKeyForProvider && savedSetting?.needs_resave);

  useEffect(() => {
    if (!settingsLoaded) {
      return;
    }
    if (skipNextAutoFetchRef.current) {
      skipNextAutoFetchRef.current = false;
      return;
    }

    setConfirmDelete(false);
    const typedKey = apiKeyInput.trim();
    const shouldFetch =
      (hasSavedKeyForProvider && !needsResaveForProvider) ||
      provider === 'openrouter' ||
      typedKey.length >= 12;

    if (!shouldFetch) {
      fetchSeqRef.current += 1;
      setModels([]);
      setIsLoadingModels(false);
      return;
    }

    void loadModels(provider, {
      explicitKey: typedKey.length >= 12 ? typedKey : undefined,
      preferredModel: savedSetting?.model_name ?? modelName,
      silentOnError: !hasSavedKeyForProvider && typedKey.length < 12,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsLoaded, provider, hasSavedKeyForProvider, needsResaveForProvider]);

  const handleProviderSelect = (nextProvider: ProviderType) => {
    fetchSeqRef.current += 1;
    setModels([]);
    setCustomMode(false);
    setConfirmDelete(false);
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
      explicitKey: typedKey.length >= 12 ? typedKey : undefined,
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
      setShowKey(false);
      setCustomMode(false);
      setConfirmDelete(false);
      if (saved.models && saved.models.length > 0) {
        setModels(saved.models);
      } else {
        void loadModels(saved.provider, {
          preferredModel: saved.model_name,
          persistRecommended: false,
        });
      }
    } else {
      skipNextAutoFetchRef.current = false;
    }
  };

  const handleDeleteSavedKey = async () => {
    setIsDeletingKey(true);
    try {
      await deleteApiKey(provider);
      setConfirmDelete(false);
      setModels([]);
      onModelNameChange('');
      onSavedSettingDelete(provider);
      onNotifySuccess(`Removed saved API key for ${provider}.`);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to remove saved API key.';
      onNotifyError(msg);
    } finally {
      setIsDeletingKey(false);
    }
  };

  const handleTestClick = () => {
    const trimmed = apiKeyInput.trim();
    void onTestKey(trimmed.length > 0 ? trimmed : undefined);
  };

  const modelInList = models.some((m) => m.id === modelName);
  const showingCustom = customMode;
  const selectModelValue = showingCustom ? CUSTOM_MODEL_VALUE : modelName ? modelName : '';
  const canRefresh =
    hasSavedKeyForProvider || provider === 'openrouter' || apiKeyInput.trim().length >= 12;

  return (
    <section className="space-y-2.5">
      <div className="flex flex-col gap-2 min-[420px]:flex-row min-[420px]:flex-wrap min-[420px]:items-center">
        <select
          aria-label="LLM Provider"
          value={provider}
          onChange={(e) => handleProviderSelect(e.target.value as ProviderType)}
          className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base font-medium text-slate-700 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 min-[420px]:w-auto sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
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
            className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base font-medium text-slate-700 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50 disabled:text-slate-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:disabled:bg-slate-800/60 dark:disabled:text-slate-400"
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
                    {models.length > 0 ? ' — Saved (unlisted)' : ''}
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
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-[34px] sm:min-w-[34px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
          >
            <RefreshCw className={`h-4 w-4 sm:h-3.5 sm:w-3.5 ${isLoadingModels ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {savedSetting && (
          <div className="flex flex-wrap items-center gap-1.5">
            {savedSetting.needs_resave ? (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200"
                title="Stored encrypted key could not be decrypted. Paste and save your API key again."
              >
                <AlertTriangle className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
                Saved key expired — paste &amp; save again
              </span>
            ) : (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
                title={`Encrypted per-account storage on server • Model: ${savedSetting.model_name}`}
              >
                <CheckCircle2 className="h-3 w-3 shrink-0" />
                Saved · {savedSetting.masked_key}
              </span>
            )}

            {confirmDelete ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={isDeletingKey}
                  onClick={() => void handleDeleteSavedKey()}
                  className="inline-flex min-h-[36px] items-center gap-1 rounded-md bg-red-600 px-2.5 py-0.5 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-60 sm:min-h-[28px]"
                >
                  {isDeletingKey && <Loader2 className="h-3 w-3 animate-spin" />}
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="inline-flex min-h-[36px] items-center rounded-md border border-slate-300 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 sm:min-h-[28px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                aria-label={`Remove saved ${provider} API key`}
                title="Remove saved key"
                className="inline-flex min-h-[36px] items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-red-600 hover:border-red-300 hover:bg-red-50 sm:min-h-[28px] dark:border-slate-700 dark:bg-slate-800 dark:text-red-400 dark:hover:border-red-800 dark:hover:bg-red-950/40"
              >
                <Trash2 className="h-3 w-3" />
                <span>Remove</span>
              </button>
            )}
          </div>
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
                className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-base text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
              />
              {hasSavedKeyForProvider && (
                <button
                  type="button"
                  onClick={handleCustomModelApply}
                  disabled={!modelName.trim()}
                  className="min-h-[44px] shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 sm:min-h-[34px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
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
              className={`min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-base text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 ${
                showingCustom ? '' : 'sm:col-span-2'
              }`}
            />
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} className="flex flex-col gap-2 min-[420px]:flex-row min-[420px]:items-center">
        <div className="relative min-w-0 flex-1">
          <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type={showKey ? 'text' : 'password'}
            name="api_key"
            autoComplete="off"
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
            placeholder="Paste API Key (saved encrypted on server)"
            className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white py-2 pl-8 pr-10 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[40px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
          />
          <button
            type="button"
            onClick={() => setShowKey((prev) => !prev)}
            aria-label={showKey ? 'Hide API key' : 'Show API key'}
            className="absolute right-1 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
          >
            {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2 min-[420px]:flex min-[420px]:shrink-0">
          <button
            type="submit"
            disabled={isSaving || apiKeyInput.trim().length === 0}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg bg-slate-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-[40px] dark:bg-slate-700 dark:hover:bg-slate-600"
          >
            {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Key
          </button>

          <button
            type="button"
            onClick={handleTestClick}
            disabled={isTesting || (!savedSetting && apiKeyInput.trim().length === 0)}
            className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[40px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {isTesting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Test
          </button>
        </div>
      </form>
    </section>
  );
}
