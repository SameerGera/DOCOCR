"""Pydantic v2 schemas matching the finalized prescription scanner contract."""

from __future__ import annotations

from typing import Annotated, Any, Literal, Optional

from pydantic import BaseModel, BeforeValidator, Field

ProviderType = Literal["gemini", "openai", "anthropic", "openrouter"]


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
    unclear_or_missed_notes: Annotated[list[str], BeforeValidator(_none_to_empty_list)] = Field(
        default_factory=list
    )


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
