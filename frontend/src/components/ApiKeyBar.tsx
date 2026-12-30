import { useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, Loader2 } from 'lucide-react';
import type { MaskedProviderSetting, ProviderType } from '../types/prescription';

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const CUSTOM_MODEL_VALUE = '__custom__';

interface ModelPreset {
  value: string;
  label: string;
}

export const PROVIDER_OPTIONS: { value: ProviderType; label: string }[] = [
  { value: 'gemini', label: 'Gemini' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openrouter', label: 'OpenRouter' },
];

export const MODEL_PRESETS: Record<ProviderType, ModelPreset[]> = {
  gemini: [
    { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash — Fast Default' },
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro — Deep Read for Messy Handwriting' },
  ],
  openai: [{ value: 'gpt-4o', label: 'GPT-4o — Default' }],
  anthropic: [{ value: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5 — Default' }],
  openrouter: [{ value: 'google/gemini-2.5-flash', label: 'google/gemini-2.5-flash — Default' }],
};

export function isPresetModel(provider: ProviderType, modelName: string): boolean {
  return MODEL_PRESETS[provider].some((preset) => preset.value === modelName);
}

interface ApiKeyBarProps {
  provider: ProviderType;
  modelName: string;
  baseUrl: string;
  savedSetting: MaskedProviderSetting | undefined;
  isSaving: boolean;
  isTesting: boolean;
  onProviderChange: (provider: ProviderType) => void;
  onModelNameChange: (modelName: string) => void;
  onBaseUrlChange: (baseUrl: string) => void;
  onSaveKey: (apiKey: string) => Promise<boolean>;
  onTestKey: (apiKey?: string) => Promise<void>;
}

export default function ApiKeyBar({
  provider,
  modelName,
  baseUrl,
  savedSetting,
  isSaving,
  isTesting,
  onProviderChange,
  onModelNameChange,
  onBaseUrlChange,
  onSaveKey,
  onTestKey,
}: ApiKeyBarProps) {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [customMode, setCustomMode] = useState(() => !isPresetModel(provider, modelName));

  const presets = MODEL_PRESETS[provider];
  const showingCustom = customMode || !isPresetModel(provider, modelName);
  const selectModelValue = showingCustom ? CUSTOM_MODEL_VALUE : modelName;

  const handleProviderSelect = (nextProvider: ProviderType) => {
    setCustomMode(false);
    onProviderChange(nextProvider);
  };

  const handleModelSelect = (value: string) => {
    if (value === CUSTOM_MODEL_VALUE) {
      setCustomMode(true);
      if (isPresetModel(provider, modelName)) {
        onModelNameChange('');
      }
      return;
    }
    setCustomMode(false);
    onModelNameChange(value);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = apiKeyInput.trim();
    if (!trimmed) {
      return;
    }
    const ok = await onSaveKey(trimmed);
    if (ok) {
      setApiKeyInput('');
    }
  };

  const handleTestClick = () => {
    const trimmed = apiKeyInput.trim();
    void onTestKey(trimmed.length > 0 ? trimmed : undefined);
  };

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

        <select
          aria-label="LLM Model"
          value={selectModelValue}
          onChange={(e) => handleModelSelect(e.target.value)}
          className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {presets.map((preset) => (
            <option key={preset.value} value={preset.value}>
              {preset.label}
            </option>
          ))}
          <option value={CUSTOM_MODEL_VALUE}>Custom...</option>
        </select>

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
            <input
              type="text"
              aria-label="Custom Model Slug"
              value={modelName}
              onChange={(e) => onModelNameChange(e.target.value)}
              placeholder="Custom model slug (e.g. gpt-4.1)"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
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
