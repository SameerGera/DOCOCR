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
    <section className="space-y-4">
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Provider
            </label>
            <select
              aria-label="LLM Provider"
              value={provider}
              onChange={(e) => handleProviderSelect(e.target.value as ProviderType)}
              className="min-h-[40px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 px-2.5 py-1.5 text-sm font-medium text-zinc-900 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:bg-zinc-900"
            >
              {PROVIDER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Model
            </label>
            <div className="flex min-w-0 items-center gap-1.5">
              <select
                aria-label="LLM Model"
                disabled={isLoadingModels}
                value={isLoadingModels ? '' : selectModelValue}
                onChange={(e) => handleModelSelect(e.target.value)}
                className="min-h-[40px] min-w-0 flex-1 rounded-lg border border-zinc-200 bg-zinc-100/70 px-2.5 py-1.5 text-sm font-medium text-zinc-900 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 disabled:opacity-60 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:bg-zinc-900"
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
                className="inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              >
                <RefreshCw className={`h-4 w-4 ${isLoadingModels ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>
        </div>

        {savedSetting && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-800/80 dark:bg-zinc-900/70">
            {savedSetting.needs_resave ? (
              <span
                className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300"
                title="Stored encrypted key could not be decrypted. Paste and save your API key again."
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                Saved key expired — paste &amp; save again
              </span>
            ) : (
              <span
                className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700 dark:text-teal-400"
                title={`Encrypted per-account storage on server • Model: ${savedSetting.model_name}`}
              >
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                Saved · <span className="font-mono text-[11px]">{savedSetting.masked_key}</span>
              </span>
            )}

            {confirmDelete ? (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isDeletingKey}
                  onClick={() => void handleDeleteSavedKey()}
                  className="inline-flex min-h-[30px] items-center gap-1 rounded-md bg-red-600 px-2.5 text-[11px] font-medium text-white hover:bg-red-700 disabled:opacity-60"
                >
                  {isDeletingKey && <Loader2 className="h-3 w-3 animate-spin" />}
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="inline-flex min-h-[30px] items-center rounded-md border border-zinc-200 bg-white px-2.5 text-[11px] font-medium text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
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
                className="inline-flex min-h-[30px] items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 text-[11px] font-medium text-zinc-600 transition hover:border-red-300 hover:bg-red-50 hover:text-red-700 dark:border-zinc-700/80 dark:bg-zinc-800 dark:text-zinc-400 dark:hover:border-red-500/40 dark:hover:bg-red-500/10 dark:hover:text-red-400"
              >
                <Trash2 className="h-3 w-3" />
                <span>Remove</span>
              </button>
            )}
          </div>
        )}
      </div>

      {(showingCustom || provider === 'openrouter') && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
                className="min-h-[38px] min-w-0 flex-1 rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-1.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900"
              />
              {hasSavedKeyForProvider && (
                <button
                  type="button"
                  onClick={handleCustomModelApply}
                  disabled={!modelName.trim()}
                  className="min-h-[38px] shrink-0 rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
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
              className={`min-h-[38px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-1.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900 ${
                showingCustom ? '' : 'sm:col-span-2'
              }`}
            />
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-2.5">
        <div>
          <label className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
            API Key
          </label>
          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400 dark:text-zinc-500" />
            <input
              type={showKey ? 'text' : 'password'}
              name="api_key"
              autoComplete="off"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="Paste API Key (saved encrypted on server)"
              className="min-h-[42px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 py-2 pl-9 pr-10 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900"
            />
            <button
              type="button"
              onClick={() => setShowKey((prev) => !prev)}
              aria-label={showKey ? 'Hide API key' : 'Show API key'}
              className="absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <div className="flex gap-2">
          <button
            type="submit"
            disabled={isSaving || apiKeyInput.trim().length === 0}
            className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-lg bg-teal-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Key
          </button>

          <button
            type="button"
            onClick={handleTestClick}
            disabled={isTesting || (!savedSetting && apiKeyInput.trim().length === 0)}
            className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-4 py-2 text-sm font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700/80 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
          >
            {isTesting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Test
          </button>
        </div>
      </form>
    </section>
  );
}
