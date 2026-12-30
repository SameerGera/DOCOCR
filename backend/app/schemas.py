"""Pydantic v2 schemas matching the finalized prescription scanner contract."""

from __future__ import annotations

from typing import Annotated, Any, Literal, Optional

from pydantic import BaseModel, BeforeValidator, Field, model_validator

ProviderType = Literal["gemini", "openai", "anthropic", "openrouter"]
CorrectionFieldType = Literal["medication", "diagnosis", "investigation", "general"]
PaperSizeType = Literal["A4", "A5", "Letter", "Custom"]
CompactPadLayoutType = Literal["auto", "compact", "wide"]

_PAPER_DIMENSIONS_MM: dict[str, tuple[float, float]] = {
    "A4": (210.0, 297.0),
    "A5": (148.0, 210.0),
    "Letter": (215.9, 279.4),
}


def _normalize_confidence(value: Any) -> str:
    if value is None:
        return "high"
    cleaned = str(value).strip().lower()
    if not cleaned:
        return "high"
    if cleaned in ("high", "medium", "low"):
        return cleaned
    return "medium"


def _none_to_empty_str(value: Any) -> str:
    if value is None:
        return ""
    return str(value)


def _none_to_empty_list(value: Any) -> Any:
    if value is None:
        return []
    return value


def _none_to_empty_dict(value: Any) -> Any:
    if value is None:
        return {}
    return value


def _none_to_false(value: Any) -> Any:
    if value is None:
        return False
    return value


def _normalize_med_name(value: Any) -> str:
    if value is None:
        return "[ILLEGIBLE]"
    cleaned = str(value).strip()
    return cleaned or "[ILLEGIBLE]"


def _blank_to_none(value: Any) -> Optional[str]:
    if value is None:
        return None
    cleaned = str(value).strip()
    return cleaned or None


ConfidenceLevel = Annotated[
    Literal["high", "medium", "low"],
    BeforeValidator(_normalize_confidence),
]


class DoctorInfo(BaseModel):
    doctor_name: Optional[str] = None
    clinic_name: Optional[str] = None
    registration_no: Optional[str] = None


class PatientInfo(BaseModel):
    phone: Annotated[Optional[str], BeforeValidator(_blank_to_none)] = None
    name: Optional[str] = None
    age_sex: Optional[str] = None
    date: Optional[str] = None


class ClinicalInfo(BaseModel):
    vitals_and_complaints: Annotated[str, BeforeValidator(_none_to_empty_str)] = ""
    diagnosis: Annotated[str, BeforeValidator(_none_to_empty_str)] = ""


class MedicationItem(BaseModel):
    form: Optional[str] = None
    name: Annotated[str, BeforeValidator(_normalize_med_name)] = "[ILLEGIBLE]"
    generic_composition: Optional[str] = None
    strength: Optional[str] = None
    dosage_pattern: Optional[str] = None
    frequency: Optional[str] = None
    timing: Optional[str] = None
    duration: Optional[str] = None
    instructions: Optional[str] = None
    confidence: ConfidenceLevel = "high"
    needs_review: Annotated[bool, BeforeValidator(_none_to_false)] = False
    uncertainty_note: Optional[str] = None


class AppliedAutoFix(BaseModel):
    field_type: CorrectionFieldType
    target_index: Optional[int] = None
    original_text: str
    corrected_text: str
    match_kind: Literal["exact", "fuzzy"] = "exact"


class FollowUpInfo(BaseModel):
    interval_days: Optional[int] = Field(default=None, ge=1, le=365)
    interval_label: Annotated[Optional[str], BeforeValidator(_blank_to_none)] = None
    follow_up_date: Annotated[Optional[str], BeforeValidator(_blank_to_none)] = None
    notes: Annotated[Optional[str], BeforeValidator(_blank_to_none)] = None
    source: Literal["extracted", "manual", "none"] = "none"
    sunday_adjusted: Annotated[bool, BeforeValidator(_none_to_false)] = False


class PrescriptionExtractionResponse(BaseModel):
    raw_transcription: Annotated[str, BeforeValidator(_none_to_empty_str)] = ""
    overall_confidence: ConfidenceLevel = "high"
    doctor_info: Annotated[DoctorInfo, BeforeValidator(_none_to_empty_dict)] = Field(
        default_factory=DoctorInfo
    )
    patient: Annotated[PatientInfo, BeforeValidator(_none_to_empty_dict)] = Field(
        default_factory=PatientInfo
    )
    clinical: Annotated[ClinicalInfo, BeforeValidator(_none_to_empty_dict)] = Field(
        default_factory=ClinicalInfo
    )
    medications: Annotated[list[MedicationItem], BeforeValidator(_none_to_empty_list)] = Field(
        default_factory=list,
        max_length=60,
    )
    investigations_ordered: Annotated[list[str], BeforeValidator(_none_to_empty_list)] = Field(
        default_factory=list,
        max_length=50,
    )
    advice_and_followup: Annotated[str, BeforeValidator(_none_to_empty_str)] = Field(
        default="",
        max_length=10_000,
    )
    follow_up: Annotated[FollowUpInfo, BeforeValidator(_none_to_empty_dict)] = Field(
        default_factory=FollowUpInfo
    )
    unclear_or_missed_notes: Annotated[list[str], BeforeValidator(_none_to_empty_list)] = Field(
        default_factory=list
    )
    applied_auto_fixes: Annotated[
        list[AppliedAutoFix], BeforeValidator(_none_to_empty_list)
    ] = Field(default_factory=list)


class PrescriptionRecord(PrescriptionExtractionResponse):
    id: int
    created_at: str
    updated_at: str


class PrescriptionSummary(BaseModel):
    id: int
    patient_phone: Optional[str] = None
    patient_name: Optional[str] = None
    visit_date: Optional[str] = None
    diagnosis: str = ""
    overall_confidence: ConfidenceLevel
    medication_count: int
    created_at: str
    updated_at: str


class SaveApiKeyRequest(BaseModel):
    provider: ProviderType
    api_key: str = Field(..., min_length=1)
    model_name: Optional[str] = None
    base_url: Optional[str] = None
    set_active: bool = True
    verify: bool = True


class MaskedProviderSetting(BaseModel):
    provider: ProviderType
    model_name: str
    base_url: Optional[str] = None
    masked_key: str
    is_active: bool
    updated_at: str
    needs_resave: bool = False


class SaveApiKeyResponse(MaskedProviderSetting):
    models: list[ModelInfo] = Field(default_factory=list)


class SettingsListResponse(BaseModel):
    active_provider: Optional[ProviderType] = None
    providers: list[MaskedProviderSetting]


class TestApiKeyRequest(BaseModel):
    provider: ProviderType
    api_key: Optional[str] = None
    model_name: Optional[str] = None
    base_url: Optional[str] = None


class TestApiKeyResponse(BaseModel):
    ok: bool
    provider: ProviderType
    model_name: str
    message: str


class ModelInfo(BaseModel):
    id: str
    display_name: str


class ListModelsRequest(BaseModel):
    provider: ProviderType
    api_key: Optional[str] = None
    base_url: Optional[str] = None


class ListModelsResponse(BaseModel):
    provider: ProviderType
    models: list[ModelInfo]
    recommended_model: Optional[str] = None


class UpdateModelRequest(BaseModel):
    provider: ProviderType
    model_name: str = Field(..., min_length=1)
    base_url: Optional[str] = None
    set_active: bool = True


class PatientHistoryGroup(BaseModel):
    patient_key: str
    phone: Optional[str] = None
    patient_name: str
    age_sex: Optional[str] = None
    visit_count: int
    last_visit_date: Optional[str] = None
    latest_diagnosis: str = ""
    latest_updated_at: str
    medications_preview: list[str] = Field(default_factory=list)


class PatientVisitsResponse(BaseModel):
    patient_key: str
    phone: Optional[str] = None
    patient_name: str
    age_sex: Optional[str] = None
    visit_count: int
    visits: list[PrescriptionRecord]


class RegisterRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=8, max_length=128)
    display_name: Optional[str] = Field(default=None, max_length=80)
    invite_code: Optional[str] = Field(default=None, max_length=128)


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=1, max_length=128)


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=128)
    new_password: str = Field(..., min_length=8, max_length=128)


class UserPublic(BaseModel):
    id: int
    username: str
    display_name: Optional[str] = None
    created_at: str


class HealthResponse(BaseModel):
    status: Literal["ok", "blocked"]
    ready: bool
    environment: Literal["vercel", "local"]
    db_mode: Literal["turso", "sqlite", "unconfigured"]
    db_ready: bool
    db_error: Optional[str] = None
    fernet_source: Literal["env", "file", "missing"]
    auth_mode: Literal["accounts"] = "accounts"
    registration_code_required: bool
    missing_requirements: list[str] = Field(default_factory=list)


class OcrCorrectionInput(BaseModel):
    field_type: CorrectionFieldType = "medication"
    wrong_text: str = Field(..., min_length=2, max_length=120)
    corrected_text: str = Field(..., min_length=2, max_length=120)


class LearnCorrectionsRequest(BaseModel):
    corrections: list[OcrCorrectionInput] = Field(default_factory=list, max_length=50)


class OcrCorrectionRecord(BaseModel):
    id: int
    field_type: CorrectionFieldType
    wrong_text: str
    corrected_text: str
    times_seen: int
    created_at: str
    updated_at: str


class LearnCorrectionsResponse(BaseModel):
    learned_count: int
    corrections: list[OcrCorrectionRecord]


class PrintSettings(BaseModel):
    paper_size: PaperSizeType = "A4"
    custom_width_mm: float = Field(default=210.0, ge=80.0, le=500.0)
    custom_height_mm: float = Field(default=297.0, ge=100.0, le=600.0)
    margin_top_mm: float = Field(default=46.0, ge=0.0, le=180.0)
    margin_right_mm: float = Field(default=12.0, ge=0.0, le=180.0)
    margin_bottom_mm: float = Field(default=48.0, ge=0.0, le=180.0)
    margin_left_mm: float = Field(default=64.0, ge=0.0, le=180.0)
    font_scale: float = Field(default=0.95, ge=0.75, le=1.30)
    hide_digital_header: bool = True
    include_template_bg: bool = False
    compact_pad_layout: CompactPadLayoutType = "auto"

    @model_validator(mode="after")
    def validate_printable_area(self) -> PrintSettings:
        if self.paper_size in _PAPER_DIMENSIONS_MM:
            width_mm, height_mm = _PAPER_DIMENSIONS_MM[self.paper_size]
        else:
            width_mm, height_mm = self.custom_width_mm, self.custom_height_mm

        printable_w = width_mm - self.margin_left_mm - self.margin_right_mm
        printable_h = height_mm - self.margin_top_mm - self.margin_bottom_mm
        if printable_w < 40.0:
            raise ValueError(
                f"Printable width ({printable_w:.1f} mm) is too narrow; reduce left/right margins (minimum 40 mm)."
            )
        if printable_h < 50.0:
            raise ValueError(
                f"Printable height ({printable_h:.1f} mm) is too short; reduce top/bottom margins (minimum 50 mm)."
            )
        return self
