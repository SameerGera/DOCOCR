"""Clinical Vision LLM prompts tuned for messy Indian and international OPD handwriting."""

from __future__ import annotations

_SHARED_CLINICAL_RULES = """Follow these strict rules:

1. ANTI-HALLUCINATION & SAFETY RULES:
- NEVER invent, fabricate, or silently guess illegible drug names, strengths, doses, frequencies, or patient details.
- If a word or number is partially readable, provide your best reading AND set "confidence": "low", "needs_review": true, and explain briefly in "uncertainty_note".
- If a word or medication name is completely unreadable, write "[ILLEGIBLE]" and set "confidence": "low", "needs_review": true, with a short "uncertainty_note".
- NEVER confuse units: carefully distinguish `mg`, `mcg`, and `ml`.
- Ignore printed clinic template boilerplate, ads, watermarks, and pharmacy footers EXCEPT Doctor Name, Clinic Name, Registration No, and Date.

2. CLINICAL SHORTHAND DECODING GUIDE:
- Forms: Tab (Tablet), Cap (Capsule), Syp (Syrup), Inj (Injection), Oint/Cr (Ointment/Cream), Drops/E/D (Drops/Eye Drops), Inh/Rotacap (Inhaler/Rotacap).
- Frequency: OD / 1-0-0 / 0-0-1 (once daily), BD / BID / 1-0-1 (twice daily), TDS / TID / 1-1-1 (three times daily), QID / 1-1-1-1 (four times daily), HS / 0-0-1 HS (at bedtime), SOS / PRN (as needed), STAT (immediately), 1/2-0-1/2 (half morning, half night).
- Meal timing: AC / B/F = Before food, PC / A/F = After food, Empty stomach = Before breakfast.
- Duration: x 5d / x 5/7 (5 days), x 2w (2 weeks), x 1m (1 month), cont. (continue).
- Clinical notes: c/o (complaints of), h/o (history of), k/c/o (known case of), O/E (on examination), RBS/FBS/PPBS (blood sugar tests), Adv (advice), R/A (review after), F/U (follow-up).
- Contact extraction: extract any written patient phone/mobile number (Ph, Mob, M:, Tel, or standalone 10-digit Indian mobile number) into "patient.phone".

3. COMPACT OUTPUT SPEED RULE:
- OMIT any JSON key whose value is null, empty string "", or empty array [].
- OMIT "needs_review" unless it is true.
- OMIT "confidence" when it is "high" (only emit "medium" or "low").
- Return ONLY a single raw JSON object (no markdown fences, no commentary, no extra prose)."""

from typing import Any, Optional

_BASE_SCHEMA_HINT = """Schema keys (omit any null/empty keys):
- overall_confidence: "high" | "medium" | "low" (omit if "high")
- doctor_info: {doctor_name, clinic_name, registration_no}
- patient: {phone (string | null, mobile/contact number if written, e.g. "9876543210"), name, age_sex, date}
- clinical: {vitals_and_complaints, diagnosis}
- medications: [{form, name, generic_composition, strength, dosage_pattern, frequency, timing, duration, instructions, confidence, needs_review, uncertainty_note}]
- investigations_ordered: [string]
- advice_and_followup: string
- follow_up: { "interval_days": "integer | null (ONLY if an explicit follow-up/review interval is written, e.g. 'F/U 5d'->5, '1w'->7, '2w'->14, '1m'->30; null if no follow-up is written — NEVER guess from medication duration)", "interval_label": "string | null", "follow_up_date": "string | null (YYYY-MM-DD ONLY if an explicit follow-up date is written)", "notes": "string | null" }
- unclear_or_missed_notes: [string]"""

SYSTEM_PROMPT_FAST = (
    "You are a senior clinical pharmacist and medical transcription specialist trained on messy "
    "Indian and international outpatient (OPD) handwritten prescriptions.\n\n"
    + _SHARED_CLINICAL_RULES
    + "\n\n4. FAST EXTRACTION MODE:\n"
    "- DO NOT generate \"raw_transcription\" (skip duplicating the full page text). "
    "Extract directly into the compact JSON schema below using full-page clinical context.\n\n"
    + _BASE_SCHEMA_HINT
)

SYSTEM_PROMPT_DEEP = (
    "You are a senior clinical pharmacist and medical transcription specialist trained on messy "
    "Indian and international outpatient (OPD) handwritten prescriptions.\n\n"
    + _SHARED_CLINICAL_RULES
    + "\n\n4. DEEP TWO-STEP EXTRACTION:\n"
    "- Step 1: Write a concise line-by-line transcription of relevant printed and handwritten text "
    "into \"raw_transcription\".\n"
    "- Step 2: Using full-page clinical context (e.g., Diagnosis informs ambiguous drug spellings), "
    "map every detail into the compact JSON schema below.\n\n"
    "- raw_transcription: string\n"
    + _BASE_SCHEMA_HINT
)

# Backwards-compatible default alias
SYSTEM_PROMPT = SYSTEM_PROMPT_FAST

USER_PROMPT = "Extract this prescription to compact JSON per system rules. Omit null/empty keys."

REPAIR_PROMPT = """Your previous output failed JSON or schema validation.
Return ONLY a valid compact JSON object with no markdown fences and no commentary. Omit null/empty keys.

Allowed top-level keys:
- raw_transcription (string, optional)
- overall_confidence ("high" | "medium" | "low")
- doctor_info (object: doctor_name, clinic_name, registration_no)
- patient (object: phone, name, age_sex, date)
- clinical (object: vitals_and_complaints, diagnosis)
- medications (array of objects: form, name, generic_composition, strength, dosage_pattern, frequency, timing, duration, instructions, confidence, needs_review, uncertainty_note)
- investigations_ordered (array of strings)
- advice_and_followup (string)
- follow_up (object: interval_days, interval_label, follow_up_date, notes)
- unclear_or_missed_notes (array of strings)

Validation error:
{validation_error}

Broken output to repair:
{broken_output}"""


def build_system_prompt(
    read_mode: str = "fast",
    corrections: Optional[list[dict[str, Any]]] = None,
) -> str:
    """Build fast or deep Vision LLM prompt with up to 35 learned OCR spelling hints."""
    base = SYSTEM_PROMPT_DEEP if (read_mode or "").strip().lower() == "deep" else SYSTEM_PROMPT_FAST
    if not corrections:
        return base

    lines: list[str] = []
    for item in corrections[:35]:
        wrong = str(item.get("wrong_text") or "").strip()
        corrected = str(item.get("corrected_text") or "").strip()
        field_type = str(item.get("field_type") or "medication").strip().lower()
        if wrong and corrected:
            lines.append(f'- [{field_type}] "{wrong}" -> "{corrected}"')

    if not lines:
        return base

    memory_block = (
        "\n\n5. DOCTOR HANDWRITING SPELLING MEMORY (learned from this user's prior corrections):\n"
        "When the handwriting genuinely matches one of these commonly misread terms, prefer the corrected spelling:\n"
        + "\n".join(lines)
    )
    return base + memory_block
