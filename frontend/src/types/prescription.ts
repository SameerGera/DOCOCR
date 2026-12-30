export type ProviderType = 'gemini' | 'openai' | 'anthropic' | 'openrouter';

export type ConfidenceLevel = 'high' | 'medium' | 'low';

export type CorrectionFieldType = 'medication' | 'diagnosis' | 'investigation' | 'general';

export type PaperSizeType = 'A4' | 'A5' | 'Letter' | 'Custom';

export type CompactPadLayoutType = 'auto' | 'compact' | 'wide';

export interface DoctorInfo {
  doctor_name: string | null;
  clinic_name: string | null;
  registration_no: string | null;
}

export interface PatientInfo {
  phone?: string | null;
  name: string | null;
  age_sex: string | null;
  date: string | null;
}

export interface ClinicalInfo {
  vitals_and_complaints: string;
  diagnosis: string;
}

export interface MedicationItem {
  form: string | null;
  name: string;
  generic_composition: string | null;
  strength: string | null;
  dosage_pattern: string | null;
  frequency: string | null;
  timing: string | null;
  duration: string | null;
  instructions: string | null;
  confidence: ConfidenceLevel;
  needs_review: boolean;
  uncertainty_note: string | null;
}

export interface AppliedAutoFix {
  field_type: CorrectionFieldType;
  target_index: number | null;
  original_text: string;
  corrected_text: string;
  match_kind: 'exact' | 'fuzzy';
}

export interface FollowUpInfo {
  interval_days: number | null;
  interval_label: string | null;
  follow_up_date: string | null;
  notes: string | null;
  source: 'extracted' | 'manual' | 'none';
  sunday_adjusted: boolean;
}

export interface PrescriptionExtractionResponse {
  raw_transcription: string;
  overall_confidence: ConfidenceLevel;
  doctor_info: DoctorInfo;
  patient: PatientInfo;
  clinical: ClinicalInfo;
  medications: MedicationItem[];
  investigations_ordered: string[];
  advice_and_followup: string;
  follow_up?: FollowUpInfo;
  unclear_or_missed_notes: string[];
  applied_auto_fixes?: AppliedAutoFix[];
}

export interface PrescriptionRecord extends PrescriptionExtractionResponse {
  id: number;
  created_at: string;
  updated_at: string;
}

export interface PrescriptionSummary {
  id: number;
  patient_phone?: string | null;
  patient_name: string | null;
  visit_date: string | null;
  diagnosis: string;
  overall_confidence: ConfidenceLevel;
  medication_count: number;
  created_at: string;
  updated_at: string;
}

export interface SaveApiKeyRequest {
  provider: ProviderType;
  api_key: string;
  model_name?: string | null;
  base_url?: string | null;
  set_active?: boolean;
  verify?: boolean;
}

export interface MaskedProviderSetting {
  provider: ProviderType;
  model_name: string;
  base_url: string | null;
  masked_key: string;
  is_active: boolean;
  updated_at: string;
  needs_resave?: boolean;
}

export interface SaveApiKeyResponse extends MaskedProviderSetting {
  models: ModelInfo[];
}

export interface DeleteApiKeyResponse {
  deleted: boolean;
  provider: ProviderType;
}

export interface HealthStatus {
  status: 'ok' | 'blocked';
  ready: boolean;
  environment: 'vercel' | 'local';
  db_mode: 'turso' | 'sqlite' | 'unconfigured';
  db_ready: boolean;
  db_error: string | null;
  fernet_source: 'env' | 'file' | 'missing';
  auth_mode: 'accounts';
  registration_code_required: boolean;
  missing_requirements: string[];
}

export type HealthResponse = HealthStatus;

export interface UserPublic {
  id: number;
  username: string;
  display_name: string | null;
  created_at: string;
}

export interface RegisterRequest {
  username: string;
  password: string;
  display_name?: string | null;
  invite_code?: string | null;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
}

export interface LogoutResponse {
  logged_out: boolean;
}

export interface TimeSyncResponse {
  unix_ms: number;
  utc_iso: string;
  source: 'google' | 'server';
}

export interface OcrCorrectionInput {
  field_type: CorrectionFieldType;
  wrong_text: string;
  corrected_text: string;
}

export interface LearnCorrectionsRequest {
  corrections: OcrCorrectionInput[];
}

export interface OcrCorrectionRecord {
  id: number;
  field_type: CorrectionFieldType;
  wrong_text: string;
  corrected_text: string;
  times_seen: number;
  created_at: string;
  updated_at: string;
}

export interface LearnCorrectionsResponse {
  learned_count: number;
  corrections: OcrCorrectionRecord[];
}

export interface PrintSettings {
  paper_size: PaperSizeType;
  custom_width_mm: number;
  custom_height_mm: number;
  margin_top_mm: number;
  margin_right_mm: number;
  margin_bottom_mm: number;
  margin_left_mm: number;
  font_scale: number;
  hide_digital_header: boolean;
  include_template_bg: boolean;
  compact_pad_layout: CompactPadLayoutType;
}

export const DEFAULT_PRINT_SETTINGS: PrintSettings = {
  paper_size: 'A4',
  custom_width_mm: 210,
  custom_height_mm: 297,
  margin_top_mm: 46,
  margin_right_mm: 12,
  margin_bottom_mm: 48,
  margin_left_mm: 64,
  font_scale: 0.95,
  hide_digital_header: true,
  include_template_bg: false,
  compact_pad_layout: 'auto',
};

export interface SettingsListResponse {
  active_provider: ProviderType | null;
  providers: MaskedProviderSetting[];
}

export interface TestApiKeyRequest {
  provider: ProviderType;
  api_key?: string | null;
  model_name?: string | null;
  base_url?: string | null;
}

export interface TestApiKeyResponse {
  ok: boolean;
  provider: ProviderType;
  model_name: string;
  message: string;
}

export interface ModelInfo {
  id: string;
  display_name: string;
}

export interface ListModelsRequest {
  provider: ProviderType;
  api_key?: string | null;
  base_url?: string | null;
}

export interface ListModelsResponse {
  provider: ProviderType;
  models: ModelInfo[];
  recommended_model: string | null;
}

export interface UpdateModelRequest {
  provider: ProviderType;
  model_name: string;
  base_url?: string | null;
  set_active?: boolean;
}

export interface PatientHistoryGroup {
  patient_key: string;
  phone?: string | null;
  patient_name: string;
  age_sex: string | null;
  visit_count: number;
  last_visit_date: string | null;
  latest_diagnosis: string;
  latest_updated_at: string;
  medications_preview: string[];
}

export interface PatientVisitsResponse {
  patient_key: string;
  phone?: string | null;
  patient_name: string;
  age_sex: string | null;
  visit_count: number;
  visits: PrescriptionRecord[];
}

export interface DeletePrescriptionResponse {
  deleted: boolean;
  id: number;
}

export interface ExtractOptions {
  provider?: ProviderType;
  model_name?: string;
  base_url?: string;
  read_mode?: 'fast' | 'deep';
}

export interface ExtractMeta {
  preprocessMs?: number;
  llmMs?: number;
  readMode?: 'fast' | 'deep';
  repairRetried?: boolean;
  correctionsApplied?: number;
  autoFixesTriggered?: number;
  requestId?: string;
  trace?: string;
}

export interface ExtractResult {
  data: PrescriptionExtractionResponse;
  meta: ExtractMeta;
}

export function createEmptyPrescription(): PrescriptionExtractionResponse {
  return {
    raw_transcription: '',
    overall_confidence: 'high',
    doctor_info: {
      doctor_name: null,
      clinic_name: null,
      registration_no: null,
    },
    patient: {
      phone: null,
      name: null,
      age_sex: null,
      date: null,
    },
    clinical: {
      vitals_and_complaints: '',
      diagnosis: '',
    },
    medications: [],
    investigations_ordered: [],
    advice_and_followup: '',
    follow_up: {
      interval_days: null,
      interval_label: null,
      follow_up_date: null,
      notes: null,
      source: 'none',
      sunday_adjusted: false,
    },
    unclear_or_missed_notes: [],
    applied_auto_fixes: [],
  };
}

export function createEmptyMedication(): MedicationItem {
  return {
    form: '',
    name: '',
    generic_composition: null,
    strength: null,
    dosage_pattern: null,
    frequency: null,
    timing: null,
    duration: null,
    instructions: null,
    confidence: 'high',
    needs_review: false,
    uncertainty_note: null,
  };
}
