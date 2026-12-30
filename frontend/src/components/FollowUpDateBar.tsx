import { AlertTriangle, Calendar, Clock, X } from 'lucide-react';
import type { FollowUpInfo } from '../types/prescription';
import { emptyFollowUp, formatFollowUpPreview, parseLocalDate } from '../utils/followUp';

interface FollowUpDateBarProps {
  followUp: FollowUpInfo | undefined;
  todayStr: string;
  timeSource: 'google' | 'system';
  skipSundays: boolean;
  onSkipSundaysChange: (next: boolean) => void;
  onChange: (next: FollowUpInfo) => void;
}

export default function FollowUpDateBar({
  followUp,
  todayStr,
  timeSource,
  skipSundays,
  onSkipSundaysChange,
  onChange,
}: FollowUpDateBarProps) {
  const current = followUp ?? emptyFollowUp();
  const hasDate = Boolean(current.follow_up_date);
  const preview = current.follow_up_date
    ? formatFollowUpPreview(current.follow_up_date, todayStr)
    : null;

  const handleManualDateChange = (rawDate: string) => {
    const cleaned = rawDate.trim();
    if (!cleaned) {
      onChange(emptyFollowUp());
      return;
    }
    const parsed = parseLocalDate(cleaned);
    onChange({
      ...current,
      interval_days: null,
      interval_label: null,
      follow_up_date: cleaned,
      source: 'manual',
      sunday_adjusted: Boolean(parsed && parsed.getDay() === 0 && false),
    });
  };

  return (
    <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-800/40">
      {/* Calculated Date Preview Card */}
      {hasDate && preview && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50/90 px-3 py-2 dark:border-blue-800 dark:bg-blue-950/50">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Calendar className="h-4 w-4 shrink-0 text-[#0d6efd] dark:text-blue-400" />
            <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
              {preview.formatted}
            </span>
            {preview.relative && (
              <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-bold text-blue-700 shadow-2xs dark:bg-slate-900 dark:text-blue-300">
                {preview.relative}
              </span>
            )}
            {current.sunday_adjusted && (
              <span className="rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                Adjusted Sun → Mon
              </span>
            )}
            {current.interval_label && (
              <span className="text-[11px] font-medium text-blue-900/80 dark:text-blue-200/80">
                ({current.interval_label})
              </span>
            )}
          </div>

          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-500 dark:text-slate-400">
            <Clock className="h-3 w-3" />
            {timeSource === 'google' ? 'Google synced' : 'System clock'}
          </span>
        </div>
      )}

      {/* Gentle Sunday Warning if manually picked while Skip Sundays is ON */}
      {hasDate && preview?.isSunday && skipSundays && current.source === 'manual' && (
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>Selected date falls on a Sunday (clinic may be closed).</span>
        </div>
      )}

      {/* Compact Manual Picker + Skip Sundays Toggle */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[155px] flex-1 items-center gap-2">
          <label
            htmlFor="follow-up-date-input"
            className="shrink-0 text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
          >
            Follow-Up Date
          </label>
          <input
            id="follow-up-date-input"
            type="date"
            value={current.follow_up_date ?? ''}
            onChange={(e) => handleManualDateChange(e.target.value)}
            className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
        </div>

        <label className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center gap-1.5 select-none rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-700 sm:min-h-[34px] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
          <input
            type="checkbox"
            checked={skipSundays}
            onChange={(e) => onSkipSundaysChange(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 text-[#0d6efd] focus:ring-[#0d6efd]"
          />
          <span>Skip Sundays</span>
        </label>

        {hasDate && (
          <button
            type="button"
            onClick={() => onChange(emptyFollowUp())}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-600 hover:border-red-300 hover:bg-red-50 hover:text-red-700 sm:min-h-[34px] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
          >
            <X className="h-3.5 w-3.5" />
            <span>Clear</span>
          </button>
        )}
      </div>

      {!hasDate && (
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          Type e.g. <span className="font-mono">&ldquo;F/U after 7 days&rdquo;</span> above to
          auto-calculate from {timeSource === 'google' ? 'Google-synced' : 'today\u2019s'} date, or
          pick manually.
        </p>
      )}
    </div>
  );
}
