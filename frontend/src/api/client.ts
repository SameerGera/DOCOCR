import type {
  DeletePrescriptionResponse,
  ExtractOptions,
  ListModelsRequest,
  ListModelsResponse,
  MaskedProviderSetting,
  PrescriptionExtractionResponse,
  PrescriptionRecord,
  PrescriptionSummary,
  SaveApiKeyRequest,
  SettingsListResponse,
  TestApiKeyRequest,
  TestApiKeyResponse,
  UpdateModelRequest,
} from '../types/prescription';

export class ApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function extractDetailMessage(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null && 'detail' in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === 'string' && detail.trim().length > 0) {
      return detail.trim();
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
        return messages.join('; ');
      }
    }
  }
  return fallback;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, init);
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
    throw new ApiError(response.status, extractDetailMessage(parsedBody, fallback));
  }

  return parsedBody as T;
}

export function getApiKeySettings(): Promise<SettingsListResponse> {
  return requestJson<SettingsListResponse>('/api/v1/settings/api-key');
}

export function saveApiKey(payload: SaveApiKeyRequest): Promise<MaskedProviderSetting> {
  return requestJson<MaskedProviderSetting>('/api/v1/settings/api-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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

export function extractPrescription(
  file: File,
  options?: ExtractOptions
): Promise<PrescriptionExtractionResponse> {
  const formData = new FormData();
  formData.append('file', file);
  if (options?.provider) {
    formData.append('provider', options.provider);
  }
  if (options?.model_name) {
    formData.append('model_name', options.model_name);
  }
  if (options?.base_url) {
    formData.append('base_url', options.base_url);
  }

  return requestJson<PrescriptionExtractionResponse>('/api/v1/prescriptions/extract', {
    method: 'POST',
    body: formData,
  });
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
