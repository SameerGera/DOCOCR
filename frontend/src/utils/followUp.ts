import type { FollowUpInfo, PrescriptionExtractionResponse } from '../types/prescription';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EXPLICIT_TRIGGER =
  '(?:f\\s*\\/\\s*u|fu|r\\s*\\/\\s*a|follow[\\s-]*up|review|next\\s+visit|come\\s+after|revisit)';

const EXPLICIT_ISO_DATE_RE = new RegExp(
  `${EXPLICIT_TRIGGER}[^\\n\\r\\d]{0,20}(\\d{4})-(\\d{1,2})-(\\d{1,2})`,
  'i'
);
const EXPLICIT_DMY_DATE_RE = new RegExp(
  `${EXPLICIT_TRIGGER}[^\\n\\r\\d]{0,20}(\\d{1,2})[\\/\\-](\\d{1,2})[\\/\\-](\\d{2,4})`,
  'i'
);
const EXPLICIT_DURATION_RE = new RegExp(
  `${EXPLICIT_TRIGGER}[^\\n\\r\\d]{0,24}(\\d{1,3})\\s*(d|days?|w|wk|wks|weeks?|m|mo|mos|months?)\\b`,
  'i'
);

export function emptyFollowUp(): FollowUpInfo {
  return {
    interval_days: null,
    interval_label: null,
    follow_up_date: null,
    notes: null,
    source: 'none',
    sunday_adjusted: false,
  };
}

export function getSyncedNowMs(clockOffsetMs: number): number {
  return Date.now() + (Number.isFinite(clockOffsetMs) ? clockOffsetMs : 0);
}

export function formatLocalIsoDate(date: Date): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getSyncedTodayStr(clockOffsetMs: number): string {
  return formatLocalIsoDate(new Date(getSyncedNowMs(clockOffsetMs)));
}

export function parseLocalDate(dateStr?: string | null): Date | null {
  if (!dateStr) {
    return null;
  }
  const match = ISO_DATE_RE.exec(dateStr.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed;
}

export function addDaysLocal(baseDate: Date, days: number): Date {
  const next = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
  next.setDate(next.getDate() + days);
  return next;
}

export function shiftOffSunday(
  date: Date,
  skipSundays: boolean
): { date: Date; adjusted: boolean } {
  if (skipSundays && date.getDay() === 0) {
    return { date: addDaysLocal(date, 1), adjusted: true };
  }
  return { date, adjusted: false };
}

export function parseFollowUpFromText(text: string): {
  intervalDays: number | null;
  intervalLabel: string | null;
  explicitDate: string | null;
} {
  const cleaned = (text || '').trim();
  if (!cleaned) {
    return { intervalDays: null, intervalLabel: null, explicitDate: null };
  }

  const isoMatch = EXPLICIT_ISO_DATE_RE.exec(cleaned);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const candidate = new Date(y, m - 1, d);
    if (candidate.getFullYear() === y && candidate.getMonth() === m - 1 && candidate.getDate() === d) {
      return {
        intervalDays: null,
        intervalLabel: null,
        explicitDate: formatLocalIsoDate(candidate),
      };
    }
  }

  const dmyMatch = EXPLICIT_DMY_DATE_RE.exec(cleaned);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const m = Number(dmyMatch[2]);
    let y = Number(dmyMatch[3]);
    if (y < 100) {
      y += 2000;
    }
    const candidate = new Date(y, m - 1, d);
    if (candidate.getFullYear() === y && candidate.getMonth() === m - 1 && candidate.getDate() === d) {
      return {
        intervalDays: null,
        intervalLabel: null,
        explicitDate: formatLocalIsoDate(candidate),
      };
    }
  }

  const durMatch = EXPLICIT_DURATION_RE.exec(cleaned);
  if (durMatch) {
    const count = Number(durMatch[1]);
    const rawUnit = durMatch[2].toLowerCase();
    if (!Number.isFinite(count) || count < 1) {
      return { intervalDays: null, intervalLabel: null, explicitDate: null };
    }
    if (rawUnit.startsWith('w')) {
      const days = Math.min(365, count * 7);
      return {
        intervalDays: days,
        intervalLabel: `After ${count} ${count === 1 ? 'week' : 'weeks'}`,
        explicitDate: null,
      };
    }
    if (rawUnit.startsWith('m')) {
      const days = Math.min(365, count * 30);
      return {
        intervalDays: days,
        intervalLabel: `After ${count} ${count === 1 ? 'month' : 'months'}`,
        explicitDate: null,
      };
    }
    const days = Math.min(365, count);
    return {
      intervalDays: days,
      intervalLabel: `After ${count} ${count === 1 ? 'day' : 'days'}`,
      explicitDate: null,
    };
  }

  return { intervalDays: null, intervalLabel: null, explicitDate: null };
}

export function calculateFollowUpFromExisting(
  rx: PrescriptionExtractionResponse,
  baseDateStr: string | null | undefined,
  skipSundays: boolean
): FollowUpInfo {
  const existing = rx.follow_up;
  const fallbackNotes = existing?.notes ?? null;
  const baseDate = parseLocalDate(baseDateStr) ?? parseLocalDate(rx.patient.date) ?? new Date();

  // Priority 1: Explicit extracted follow_up_date
  if (existing?.follow_up_date) {
    const explicit = parseLocalDate(existing.follow_up_date);
    if (explicit) {
      const shifted = shiftOffSunday(explicit, skipSundays);
      return {
        interval_days: existing.interval_days ?? null,
        interval_label: existing.interval_label ?? null,
        follow_up_date: formatLocalIsoDate(shifted.date),
        notes: fallbackNotes,
        source: existing.source === 'manual' ? 'manual' : 'extracted',
        sunday_adjusted: shifted.adjusted,
      };
    }
  }

  // Priority 2: Explicit extracted interval_days
  if (existing?.interval_days && existing.interval_days >= 1 && existing.interval_days <= 365) {
    const target = addDaysLocal(baseDate, existing.interval_days);
    const shifted = shiftOffSunday(target, skipSundays);
    return {
      interval_days: existing.interval_days,
      interval_label:
        existing.interval_label ??
        `After ${existing.interval_days} ${existing.interval_days === 1 ? 'day' : 'days'}`,
      follow_up_date: formatLocalIsoDate(shifted.date),
      notes: fallbackNotes,
      source: 'extracted',
      sunday_adjusted: shifted.adjusted,
    };
  }

  // Priority 3: Parse explicit follow-up phrase from advice_and_followup text (NEVER from meds!)
  const parsed = parseFollowUpFromText(rx.advice_and_followup);
  if (parsed.explicitDate) {
    const explicit = parseLocalDate(parsed.explicitDate);
    if (explicit) {
      const shifted = shiftOffSunday(explicit, skipSundays);
      return {
        interval_days: null,
        interval_label: null,
        follow_up_date: formatLocalIsoDate(shifted.date),
        notes: fallbackNotes,
        source: 'extracted',
        sunday_adjusted: shifted.adjusted,
      };
    }
  }
  if (parsed.intervalDays && parsed.intervalDays >= 1) {
    const target = addDaysLocal(baseDate, parsed.intervalDays);
    const shifted = shiftOffSunday(target, skipSundays);
    return {
      interval_days: parsed.intervalDays,
      interval_label: parsed.intervalLabel,
      follow_up_date: formatLocalIsoDate(shifted.date),
      notes: fallbackNotes,
      source: 'extracted',
      sunday_adjusted: shifted.adjusted,
    };
  }

  return {
    ...emptyFollowUp(),
    notes: fallbackNotes,
  };
}

export function formatFollowUpPreview(
  dateStr: string,
  todayStr: string
): { formatted: string; relative: string; isSunday: boolean } {
  const target = parseLocalDate(dateStr);
  const today = parseLocalDate(todayStr);
  if (!target) {
    return { formatted: dateStr, relative: '', isSunday: false };
  }

  const formatted = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(target);

  let relative = '';
  if (today) {
    const targetMid = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
    const todayMid = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const diffDays = Math.round((targetMid - todayMid) / 86_400_000);
    if (diffDays === 0) {
      relative = 'Today';
    } else if (diffDays === 1) {
      relative = 'Tomorrow';
    } else if (diffDays > 1) {
      relative = `in ${diffDays} days`;
    } else if (diffDays === -1) {
      relative = 'Yesterday';
    } else {
      relative = `${Math.abs(diffDays)} days ago`;
    }
  }

  return {
    formatted,
    relative,
    isSunday: target.getDay() === 0,
  };
}
