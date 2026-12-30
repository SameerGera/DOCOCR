"""Pydantic v2 schemas for Vision LLM output validation and REST API contracts."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

ProviderName = Literal["gemini", "openai", "anthropic", "openrouter"]
ConfidenceLevel = Literal["high", "medium", "low"]


class DoctorClinicInfo(BaseModel):
    model_config = ConfigDict(extra="ignore")

    doctor_name: str | None = None
    qualifications: str | None = None
    registration_number: str | None = None
    clinic_name: str | None = None
    address: str | None = None
    phone: str | None = None
    needs_review: bool = False


class PatientInfo(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str | None = None
    age: str | None = None
    sex: str | None = None
    weight: str | None = None
    phone: str | None = None
    patient_id: str | None = None
    needs_review: bool = False


class VitalsInfo(BaseModel):
    model_config = ConfigDict(extra="ignore")

    blood_pressure: str | None = None
    pulse: str | None = None
    temperature: str | None = None
    spo2: str | None = None
    respiratory_rate: str | None = None
    weight: str | None = None
    rbs: str | None = None
    other: str | None = None
    needs_review: bool = False


class MedicationItem(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str
    form: str | None = None
    strength: str | None = None
    dosage: str | None = None
    frequency_expanded: str | None = None
    timing: str | None = None
    duration: str | None = None
    route: str | None = None
    instructions: str | None = None
    raw_text: str | None = None
    confidence: ConfidenceLevel = "medium"
    needs_review: bool = False
    review_reason: str | None = None

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Medication name must not be empty.")
        return cleaned


class PrescriptionData(BaseModel):
    """Structured output returned by Vision LLMs and stored in SQLite."""

    model_config = ConfigDict(extra="ignore")

    raw_transcription: str
    prescription_date: str | None = None
    doctor_clinic: DoctorClinicInfo = Field(default_factory=DoctorClinicInfo)
    patient: PatientInfo = Field(default_factory=PatientInfo)
    chief_complaints: list[str] = Field(default_factory=list)
    vitals: VitalsInfo = Field(default_factory=VitalsInfo)
    clinical_notes: str | None = None
    diagnosis: list[str] = Field(default_factory=list)
    medications: list[MedicationItem] = Field(default_factory=list)
    investigations: list[str] = Field(default_factory=list)
    advice: list[str] = Field(default_factory=list)
    follow_up: str | None = None
    overall_confidence: ConfidenceLevel = "medium"
    needs_review: bool = False
    review_notes: list[str] = Field(default_factory=list)

    @field_validator("raw_transcription")
    @classmethod
    def _validate_raw_transcription(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("raw_transcription must be a non-empty transcription of the page.")
        return cleaned

    def count_needs_review(self) -> int:
        """Count distinct sections and medication rows flagged for human review."""
        count = 0
        if self.doctor_clinic.needs_review:
            count += 1
        if self.patient.needs_review:
            count += 1
        if self.vitals.needs_review:
            count += 1
        count += sum(1 for med in self.medications if med.needs_review)
        if count == 0 and self.needs_review:
            count = 1
        return count


# ---------------------------------------------------------------------------
# Health & Settings API schemas
# ---------------------------------------------------------------------------


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"
    version: str


class ProviderSettingUpsert(BaseModel):
    api_key: str = Field(..., min_length=8, max_length=512)
    model: str | None = Field(default=None, max_length=128)
    is_default: bool = True

    @field_validator("api_key")
    @classmethod
    def _strip_api_key(cls, value: str) -> str:
        cleaned = value.strip()
        if len(cleaned) < 8:
            raise ValueError("API key must be at least 8 characters long.")
        return cleaned

    @field_validator("model")
    @classmethod
    def _strip_model(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None


class ProviderSettingPublic(BaseModel):
    provider: ProviderName
    configured: bool
    key_hint: str | None = None
    model: str
    is_default: bool = False
    updated_at: str | None = None


class SettingsResponse(BaseModel):
    providers: list[ProviderSettingPublic]
    default_provider: ProviderName | None = None


class DefaultProviderRequest(BaseModel):
    provider: ProviderName


class TestConnectionResponse(BaseModel):
    ok: bool
    provider: ProviderName
    model: str
    message: str


# ---------------------------------------------------------------------------
# Prescriptions API schemas
# ---------------------------------------------------------------------------


class ImageMetadata(BaseModel):
    original_format: str
    original_width: int
    original_height: int
    processed_width: int
    processed_height: int
    mime_type: str
    processed_bytes: int


class PrescriptionCreate(BaseModel):
    data: PrescriptionData
    provider: ProviderName | None = None
    model: str | None = None
    notes: str | None = Field(default=None, max_length=4000)


class PrescriptionUpdate(BaseModel):
    data: PrescriptionData
    notes: str | None = Field(default=None, max_length=4000)


class PrescriptionSummary(BaseModel):
    id: str
    patient_name: str | None = None
    doctor_name: str | None = None
    clinic_name: str | None = None
    prescription_date: str | None = None
    diagnosis_summary: str | None = None
    medication_count: int
    needs_review_count: int
    provider: str | None = None
    model: str | None = None
    created_at: str
    updated_at: str


class PrescriptionRecord(PrescriptionSummary):
    raw_transcription: str
    data: PrescriptionData
    notes: str | None = None


class PrescriptionListResponse(BaseModel):
    items: list[PrescriptionSummary]
    total: int
    limit: int
    offset: int


class ScanResponse(BaseModel):
    data: PrescriptionData
    provider: ProviderName
    model: str
    auth_source: Literal["header", "vault"]
    image_metadata: ImageMetadata
    needs_review_count: int
    saved_record: PrescriptionRecord | None = None
