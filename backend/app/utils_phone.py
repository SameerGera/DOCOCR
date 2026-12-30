"""Canonical phone-number normalization and phone-first patient identity helpers."""

from __future__ import annotations

import re
from typing import Optional

_NON_DIGITS_RE = re.compile(r"\D+")

UNNAMED_PATIENT_KEY = "__unnamed__"


def normalize_phone(raw: Optional[str]) -> Optional[str]:
    """Normalize a phone number to canonical digits (10-digit Indian mobile when applicable)."""
    if not raw:
        return None
    digits = _NON_DIGITS_RE.sub("", str(raw))
    if len(digits) < 7:
        return None
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 13 and digits.startswith("091"):
        digits = digits[3:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    if len(digits) > 15:
        digits = digits[:15]
    return digits or None


def build_patient_key(phone: Optional[str], name: Optional[str]) -> str:
    """Return canonical patient key: phone-first, else normalized name, else __unnamed__."""
    norm_phone = normalize_phone(phone)
    if norm_phone:
        return f"phone:{norm_phone}"
    if name:
        collapsed = " ".join(name.strip().split()).lower()
        if collapsed:
            return f"name:{collapsed}"
    return UNNAMED_PATIENT_KEY
