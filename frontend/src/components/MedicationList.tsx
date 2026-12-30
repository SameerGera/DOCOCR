import { useState } from 'react';
import { AlertTriangle, Check, Plus, Sparkles, Undo2, X } from 'lucide-react';
import {
  createEmptyMedication,
  type AppliedAutoFix,
  type MedicationItem,
} from '../types/prescription';

const FORM_OPTIONS = ['', 'Tab', 'Cap', 'Syp', 'Inj', 'Oint', 'Drops', 'Inhaler', 'Other'];

interface MedicationListProps {
  medications: MedicationItem[];
  onChange: (medications: MedicationItem[]) => void;
  autoFixes?: AppliedAutoFix[];
  onUndoAutoFix?: (medIndex: number, originalText: string) => void;
}

export default function MedicationList({
  medications,
  onChange,
  autoFixes = [],
  onUndoAutoFix,
}: MedicationListProps) {
  const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({});

  const updateMedication = (index: number, patch: Partial<MedicationItem>) => {
    const next = medications.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
    onChange(next);
  };

  const removeMedication = (index: number) => {
    onChange(medications.filter((_, idx) => idx !== index));
    setExpandedRows((prev) => {
      const next: Record<number, boolean> = {};
      Object.entries(prev).forEach(([key, val]) => {
        const numericKey = Number(key);
        if (numericKey < index) {
          next[numericKey] = val;
        } else if (numericKey > index) {
          next[numericKey - 1] = val;
        }
      });
      return next;
    });
  };

  const addMedication = () => {
    onChange([...medications, createEmptyMedication()]);
  };

  const markVerified = (index: number) => {
    updateMedication(index, {
      needs_review: false,
      confidence: 'high',
    });
  };

  const toggleNotes = (index: number) => {
    setExpandedRows((prev) => ({ ...prev, [index]: !prev[index] }));
  };

  return (
    <section className="space-y-3">
      <h2 className="border-b border-slate-200 pb-2 text-sm font-bold text-slate-900 dark:border-slate-800 dark:text-slate-100">
        Rx — Medications (Editable)
      </h2>

      {medications.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-4 text-center text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-800/50 dark:text-slate-400">
          No medications listed yet. Scan a prescription or click &ldquo;+ Add Medicine&rdquo;.
        </p>
      ) : (
        <div className="space-y-2.5">
          {medications.map((med, index) => {
            const flagged = med.confidence === 'low' || med.needs_review;
            const autoFix = autoFixes.find(
              (fix) => fix.field_type === 'medication' && fix.target_index === index
            );
            const hasExtraText = Boolean(
              (med.generic_composition && med.generic_composition.trim()) ||
                (med.instructions && med.instructions.trim())
            );
            const showExtra = hasExtraText || Boolean(expandedRows[index]);

            return (
              <div
                key={index}
                className={`rounded-xl border p-3 transition ${
                  flagged
                    ? 'border-amber-200 border-l-4 border-l-amber-500 bg-amber-50/50 dark:border-amber-700 dark:border-l-amber-500 dark:bg-amber-950/40'
                    : 'border-slate-200 bg-slate-50/40 dark:border-slate-800 dark:bg-slate-800/40'
                }`}
              >
                {/* Row A: Form + Strength + Delete on narrow screens, single row >= 460px */}
                <div className="grid grid-cols-12 gap-2">
                  <select
                    aria-label={`Medication ${index + 1} form`}
                    value={med.form ?? ''}
                    onChange={(e) => updateMedication(index, { form: e.target.value || null })}
                    className="order-1 col-span-5 min-h-[44px] rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-base text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 min-[460px]:col-span-2 sm:min-h-[36px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  >
                    {FORM_OPTIONS.map((opt) => (
                      <option key={opt || 'blank'} value={opt}>
                        {opt || 'Form'}
                      </option>
                    ))}
                  </select>

                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} name`}
                    value={med.name}
                    onChange={(e) => updateMedication(index, { name: e.target.value })}
                    placeholder="Medicine Name"
                    className="order-4 col-span-12 min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base font-medium text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 min-[460px]:order-2 min-[460px]:col-span-6 sm:min-h-[36px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />

                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} strength`}
                    value={med.strength ?? ''}
                    onChange={(e) => updateMedication(index, { strength: e.target.value || null })}
                    placeholder="500mg"
                    className="order-2 col-span-5 min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 min-[460px]:order-3 min-[460px]:col-span-3 sm:min-h-[36px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />

                  <button
                    type="button"
                    onClick={() => removeMedication(index)}
                    aria-label={`Remove medication ${index + 1}`}
                    title="Remove medication"
                    className="order-3 col-span-2 inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:border-red-300 hover:bg-red-50 hover:text-red-600 min-[460px]:order-4 min-[460px]:col-span-1 sm:min-h-[36px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400 dark:hover:border-red-800 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Row B: Dosage Pattern + Frequency + Timing + Duration */}
                <div className="mt-2 grid grid-cols-2 gap-2 min-[460px]:grid-cols-4">
                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} dosage pattern`}
                    value={med.dosage_pattern ?? ''}
                    onChange={(e) =>
                      updateMedication(index, { dosage_pattern: e.target.value || null })
                    }
                    placeholder="1-0-1"
                    className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} frequency`}
                    value={med.frequency ?? ''}
                    onChange={(e) => updateMedication(index, { frequency: e.target.value || null })}
                    placeholder="Twice daily (BD)"
                    className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} timing`}
                    value={med.timing ?? ''}
                    onChange={(e) => updateMedication(index, { timing: e.target.value || null })}
                    placeholder="After food"
                    className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} duration`}
                    value={med.duration ?? ''}
                    onChange={(e) => updateMedication(index, { duration: e.target.value || null })}
                    placeholder="5 days"
                    className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-base text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[34px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                </div>

                {/* Optional Generic & Instructions */}
                {showExtra ? (
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      aria-label={`Medication ${index + 1} generic composition`}
                      value={med.generic_composition ?? ''}
                      onChange={(e) =>
                        updateMedication(index, {
                          generic_composition: e.target.value || null,
                        })
                      }
                      placeholder="Generic composition (optional)"
                      className="min-h-[44px] rounded-lg border border-slate-200 bg-white/80 px-2.5 py-1 text-base text-slate-600 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[32px] sm:text-xs dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300 dark:placeholder:text-slate-500"
                    />
                    <input
                      type="text"
                      aria-label={`Medication ${index + 1} instructions`}
                      value={med.instructions ?? ''}
                      onChange={(e) =>
                        updateMedication(index, {
                          instructions: e.target.value || null,
                        })
                      }
                      placeholder="Special instructions / notes (optional)"
                      className="min-h-[44px] rounded-lg border border-slate-200 bg-white/80 px-2.5 py-1 text-base text-slate-600 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[32px] sm:text-xs dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300 dark:placeholder:text-slate-500"
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleNotes(index)}
                    className="mt-2 min-h-[32px] text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                  >
                    + Generic / Notes
                  </button>
                )}

                {/* Hybrid OCR Auto-Fix Pill + 1-Click Undo */}
                {autoFix && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-200 bg-violet-50/80 px-2.5 py-1.5 text-xs text-violet-900 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-200">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                      <span className="truncate">
                        Auto-fixed from &ldquo;{autoFix.original_text}&rdquo;
                        {autoFix.match_kind === 'fuzzy' ? ' (fuzzy)' : ''}
                      </span>
                    </span>
                    {onUndoAutoFix && (
                      <button
                        type="button"
                        onClick={() => onUndoAutoFix(index, autoFix.original_text)}
                        className="inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-md border border-violet-300 bg-white px-2.5 py-0.5 text-[11px] font-bold text-violet-800 hover:bg-violet-100 dark:border-violet-700 dark:bg-slate-900 dark:text-violet-200"
                      >
                        <Undo2 className="h-3 w-3" />
                        Undo
                      </button>
                    )}
                  </div>
                )}

                {/* Clinical Review Warning & Mark Verified */}
                {flagged && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-100/70 px-2.5 py-1.5 dark:border-amber-700 dark:bg-amber-950/60">
                    <div className="flex min-w-0 items-start gap-1.5 text-xs text-amber-900 dark:text-amber-200">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span className="break-words">
                        {med.uncertainty_note || 'Low confidence — please verify against original scan.'}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => markVerified(index)}
                      className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-md border border-emerald-300 bg-white px-3 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 sm:min-h-[32px] dark:border-emerald-700 dark:bg-slate-900 dark:text-emerald-300 dark:hover:bg-emerald-950/60"
                    >
                      <Check className="h-3.5 w-3.5" />
                      Mark Verified
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <button
        type="button"
        onClick={addMedication}
        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-slate-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-700 dark:bg-slate-700 dark:hover:bg-slate-600"
      >
        <Plus className="h-4 w-4" />
        Add Medicine
      </button>
    </section>
  );
}
