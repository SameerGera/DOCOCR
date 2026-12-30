"""Pydantic v2 schemas matching the finalized prescription scanner contract."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

ProviderType = Literal["gemini", "openai", "anthropic", "openrouter"]
ConfidenceLevel = Literal["high", "medium", "low"]


class DoctorInfo(BaseModel):
    doctor_name: Optional[str] = None
    clinic_name: Optional[str] = None
    registration_no: Optional[str] = None


class PatientInfo(BaseModel):
    name: Optional[str] = None
    age_sex: Optional[str] = None
    date: Optional[str] = None


class ClinicalInfo(BaseModel):
    vitals_and_complaints: str = ""
    diagnosis: str = ""


class MedicationItem(BaseModel):
    form: Optional[str] = None
    name: str
    generic_composition: Optional[str] = None
    strength: Optional[str] = None
    dosage_pattern: Optional[str] = None
    frequency: Optional[str] = None
    timing: Optional[str] = None
    duration: Optional[str] = None
    instructions: Optional[str] = None
    confidence: ConfidenceLevel = "medium"
    needs_review: bool = False
    uncertainty_note: Optional[str] = None


class PrescriptionExtractionResponse(BaseModel):
    raw_transcription: str = ""
    overall_confidence: ConfidenceLevel = "medium"
    doctor_info: DoctorInfo = Field(default_factory=DoctorInfo)
    patient: PatientInfo = Field(default_factory=PatientInfo)
    clinical: ClinicalInfo = Field(default_factory=ClinicalInfo)
    medications: list[MedicationItem] = Field(default_factory=list)
    investigations_ordered: list[str] = Field(default_factory=list)
    advice_and_followup: str = ""
    unclear_or_missed_notes: list[str] = Field(default_factory=list)


class PrescriptionRecord(PrescriptionExtractionResponse):
    id: int
    created_at: str
    updated_at: str


class PrescriptionSummary(BaseModel):
    id: int
    patient_name: Optional[str] = None
    visit_date: Optional[str] = None
    diagnosis: str = ""
    overall_confidence: ConfidenceLevel
    medication_count: int
    created_at: str
    updated_at: str


class SaveApiKeyRequest(BaseModel):
    provider: ProviderType
    api_key: str = Field(..., min_length=4)
    model_name: Optional[str] = None
    base_url: Optional[str] = None
    set_active: bool = True


class MaskedProviderSetting(BaseModel):
    provider: ProviderType
    model_name: str
    base_url: Optional[str] = None
    masked_key: str
    is_active: bool
    updated_at: str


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
