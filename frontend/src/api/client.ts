import type {
  ChangePasswordRequest,
  DeleteApiKeyResponse,
  DeletePrescriptionResponse,
  ExtractMeta,
  ExtractOptions,
  ExtractResult,
  HealthResponse,
  LearnCorrectionsRequest,
  LearnCorrectionsResponse,
  ListModelsRequest,
  ListModelsResponse,
  LoginRequest,
  LogoutResponse,
  MaskedProviderSetting,
  OcrCorrectionRecord,
  PatientHistoryGroup,
  PatientVisitsResponse,
  PrescriptionExtractionResponse,
  PrescriptionRecord,
  PrescriptionSummary,
  PrintSettings,
  ProviderType,
  RegisterRequest,
  SaveApiKeyRequest,
  SaveApiKeyResponse,
  SettingsListResponse,
  TestApiKeyRequest,
  TestApiKeyResponse,
  TimeSyncResponse,
  UpdateModelRequest,
  UserPublic,
} from '../types/prescription';

let onAuthRequiredHandler: (() => void) | null = null;

export function setOnAuthRequired(handler: (() => void) | null): void {
  onAuthRequiredHandler = handler;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

function extractDetailAndCode(
  body: unknown,
  fallback: string
): { message: string; code?: string } {
  let code: string | undefined;
  if (typeof body === 'object' && body !== null && 'code' in body) {
    const rawCode = (body as { code: unknown }).code;
    if (typeof rawCode === 'string' && rawCode.trim()) {
      code = rawCode.trim();
    }
  }

  if (typeof body === 'object' && body !== null && 'detail' in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === 'string' && detail.trim().length > 0) {
      return { message: detail.trim(), code };
    }
    if (Array.isArray(detail)) {
      const messages = detail
        .map((entry) => {
          if (typeof entry === 'object' && entry !== null && 'msg' in entry) {
            const msg = (entry as { msg: unknown }).msg;
            return typeof msg === 'string' ? msg : '';
          }
          return '';
        })
        .filter((msg) => msg.length > 0);
      if (messages.length > 0) {
        return { message: messages.join('; '), code };
      }
    }
  }
  return { message: fallback, code };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      credentials: 'include',
    });
  } catch {
    throw new ApiError(0, 'Network error: unable to reach backend server.');
  }

  const contentType = response.headers.get('content-type') ?? '';
  let parsedBody: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
  } else {
    try {
      const text = await response.text();
      if (text.trim().length > 0) {
        parsedBody = { detail: text.trim() };
      }
    } catch {
      parsedBody = null;
    }
  }

  if (!response.ok) {
    const fallback = `Request failed with status ${response.status}`;
    const { message, code } = extractDetailAndCode(parsedBody, fallback);
    if (response.status === 401 && code === 'AUTH_REQUIRED' && onAuthRequiredHandler) {
      onAuthRequiredHandler();
    }
    throw new ApiError(response.status, message, code);
  }

  return parsedBody as T;
}

export async function getHealthStatus(): Promise<HealthResponse> {
  let response: Response;
  try {
    response = await fetch('/api/v1/health', {
      credentials: 'include',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'Network error: unable to reach backend server.');
  }

  let parsedBody: unknown = null;
  try {
    parsedBody = await response.json();
  } catch {
    parsedBody = null;
  }

  if ((response.status === 200 || response.status === 503) && parsedBody && typeof parsedBody === 'object') {
    return parsedBody as HealthResponse;
  }

  const { message, code } = extractDetailAndCode(
    parsedBody,
    `Request failed with status ${response.status}`
  );
  throw new ApiError(response.status, message, code);
}

export async function getCurrentUser(): Promise<UserPublic | null> {
  let response: Response;
  try {
    response = await fetch('/api/v1/auth/me', {
      credentials: 'include',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'Network error: unable to reach backend server.');
  }

  if (response.status === 401) {
    return null;
  }

  if (!response.ok) {
    let parsedBody: unknown = null;
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
    const { message, code } = extractDetailAndCode(
      parsedBody,
      `Request failed with status ${response.status}`
    );
    throw new ApiError(response.status, message, code);
  }

  return (await response.json()) as UserPublic;
}

export function registerAccount(payload: RegisterRequest): Promise<UserPublic> {
  return requestJson<UserPublic>('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function loginAccount(payload: LoginRequest): Promise<UserPublic> {
  return requestJson<UserPublic>('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function logoutAccount(): Promise<LogoutResponse> {
  return requestJson<LogoutResponse>('/api/v1/auth/logout', {
    method: 'POST',
  });
}

export function changePassword(payload: ChangePasswordRequest): Promise<UserPublic> {
  return requestJson<UserPublic>('/api/v1/auth/change-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function getApiKeySettings(): Promise<SettingsListResponse> {
  return requestJson<SettingsListResponse>('/api/v1/settings/api-key');
}

export function saveApiKey(payload: SaveApiKeyRequest): Promise<SaveApiKeyResponse> {
  return requestJson<SaveApiKeyResponse>('/api/v1/settings/api-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function deleteApiKey(provider: ProviderType): Promise<DeleteApiKeyResponse> {
  return requestJson<DeleteApiKeyResponse>(`/api/v1/settings/api-key/${provider}`, {
    method: 'DELETE',
  });
}

export function testApiKey(payload: TestApiKeyRequest): Promise<TestApiKeyResponse> {
  return requestJson<TestApiKeyResponse>('/api/v1/settings/test-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function fetchProviderModels(payload: ListModelsRequest): Promise<ListModelsResponse> {
  return requestJson<ListModelsResponse>('/api/v1/settings/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function updateSavedModel(payload: UpdateModelRequest): Promise<MaskedProviderSetting> {
  return requestJson<MaskedProviderSetting>('/api/v1/settings/model', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function extractPrescription(
  file: File,
  options?: ExtractOptions
): Promise<ExtractResult> {
  const mode = options?.read_mode === 'deep' ? 'deep' : 'fast';
  const formData = new FormData();
  formData.append('file', file);
  formData.append('read_mode', mode);
  if (options?.provider) {
    formData.append('provider', options.provider);
  }
  if (options?.model_name) {
    formData.append('model_name', options.model_name);
  }
  if (options?.base_url) {
    formData.append('base_url', options.base_url);
  }

  const timeoutMs = mode === 'deep' ? 118_000 : 85_000;
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch('/api/v1/prescriptions/extract', {
      method: 'POST',
      credentials: 'include',
      body: formData,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(
        504,
        mode === 'deep'
          ? 'Scan timed out waiting for the LLM provider (deep mode). Tap Retry or switch to Fast mode.'
          : "Scan timed out waiting for the LLM provider (fast mode). Tap Retry — the provider's servers are responding slowly right now."
      );
    }
    throw new ApiError(0, 'Network error: unable to reach backend server.');
  } finally {
    window.clearTimeout(timeoutId);
  }

  const contentType = response.headers.get('content-type') ?? '';
  let parsedBody: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
  } else {
    try {
      const text = await response.text();
      if (text.trim().length > 0) {
        parsedBody = { detail: text.trim() };
      }
    } catch {
      parsedBody = null;
    }
  }

  if (!response.ok) {
    let fallback = `Request failed with status ${response.status}`;
    if (response.status === 503) {
      fallback = 'Provider is temporarily overloaded (503). Tap Retry in a few seconds.';
    } else if (response.status === 504) {
      fallback =
        mode === 'deep'
          ? 'LLM provider timed out (deep mode). Tap Retry or switch to Fast mode.'
          : "LLM provider timed out (fast mode). Tap Retry — the provider's servers are responding slowly right now.";
    }
    const { message, code } = extractDetailAndCode(parsedBody, fallback);
    if (response.status === 401 && code === 'AUTH_REQUIRED' && onAuthRequiredHandler) {
      onAuthRequiredHandler();
    }
    throw new ApiError(response.status, message, code);
  }

  const parseOptionalInt = (headerValue: string | null): number | undefined => {
    if (!headerValue) {
      return undefined;
    }
    const parsed = Number.parseInt(headerValue, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  const rawReadMode = response.headers.get('X-Read-Mode');
  const meta: ExtractMeta = {
    preprocessMs: parseOptionalInt(response.headers.get('X-Preprocess-Ms')),
    llmMs: parseOptionalInt(response.headers.get('X-LLM-Ms')),
    readMode: rawReadMode === 'deep' ? 'deep' : rawReadMode === 'fast' ? 'fast' : mode,
    repairRetried: response.headers.get('X-Repair-Retried') === 'true',
    correctionsApplied: parseOptionalInt(response.headers.get('X-Corrections-Applied')),
    autoFixesTriggered: parseOptionalInt(response.headers.get('X-Auto-Fixes-Triggered')),
    requestId: response.headers.get('X-Request-Id') ?? undefined,
    trace: response.headers.get('X-Extract-Trace') ?? undefined,
  };

  return {
    data: parsedBody as PrescriptionExtractionResponse,
    meta,
  };
}

export function listPrescriptions(): Promise<PrescriptionSummary[]> {
  return requestJson<PrescriptionSummary[]>('/api/v1/prescriptions');
}

export function getPrescription(id: number): Promise<PrescriptionRecord> {
  return requestJson<PrescriptionRecord>(`/api/v1/prescriptions/${id}`);
}

export function savePrescription(
  payload: PrescriptionExtractionResponse
): Promise<PrescriptionRecord> {
  return requestJson<PrescriptionRecord>('/api/v1/prescriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function updatePrescription(
  id: number,
  payload: PrescriptionExtractionResponse
): Promise<PrescriptionRecord> {
  return requestJson<PrescriptionRecord>(`/api/v1/prescriptions/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function deletePrescription(id: number): Promise<DeletePrescriptionResponse> {
  return requestJson<DeletePrescriptionResponse>(`/api/v1/prescriptions/${id}`, {
    method: 'DELETE',
  });
}

export function listPatients(q?: string): Promise<PatientHistoryGroup[]> {
  const trimmed = (q ?? '').trim();
  if (trimmed.length > 0) {
    const params = new URLSearchParams({ q: trimmed });
    return requestJson<PatientHistoryGroup[]>(`/api/v1/patients?${params.toString()}`);
  }
  return requestJson<PatientHistoryGroup[]>('/api/v1/patients');
}

export function getPatientVisits(patientKey: string): Promise<PatientVisitsResponse> {
  const params = new URLSearchParams({ patient_key: patientKey });
  return requestJson<PatientVisitsResponse>(`/api/v1/patients/visits?${params.toString()}`);
}

export async function lookupPatientByPhone(
  phone: string
): Promise<PatientVisitsResponse | null> {
  const params = new URLSearchParams({ phone });
  try {
    return await requestJson<PatientVisitsResponse>(
      `/api/v1/patients/visits?${params.toString()}`
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      return null;
    }
    throw err;
  }
}

export function getSyncedTime(): Promise<TimeSyncResponse> {
  return requestJson<TimeSyncResponse>('/api/v1/time');
}

export function listOcrCorrections(q?: string): Promise<OcrCorrectionRecord[]> {
  const trimmed = (q ?? '').trim();
  if (trimmed.length > 0) {
    const params = new URLSearchParams({ q: trimmed });
    return requestJson<OcrCorrectionRecord[]>(`/api/v1/corrections?${params.toString()}`);
  }
  return requestJson<OcrCorrectionRecord[]>('/api/v1/corrections');
}

export function learnOcrCorrections(
  payload: LearnCorrectionsRequest
): Promise<LearnCorrectionsResponse> {
  return requestJson<LearnCorrectionsResponse>('/api/v1/corrections/learn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function deleteOcrCorrection(
  id: number
): Promise<{ deleted: boolean; id: number }> {
  return requestJson<{ deleted: boolean; id: number }>(`/api/v1/corrections/${id}`, {
    method: 'DELETE',
  });
}

export function clearOcrCorrections(): Promise<{ cleared: number }> {
  return requestJson<{ cleared: number }>('/api/v1/corrections', {
    method: 'DELETE',
  });
}

export function getPrintSettings(): Promise<PrintSettings> {
  return requestJson<PrintSettings>('/api/v1/settings/print');
}

export function savePrintSettings(payload: PrintSettings): Promise<PrintSettings> {
  return requestJson<PrintSettings>('/api/v1/settings/print', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}
