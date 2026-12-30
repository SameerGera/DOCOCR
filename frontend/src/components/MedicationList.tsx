import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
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
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-zinc-200 pb-2 dark:border-zinc-800">
        <h2 className="min-w-0 truncate text-xs font-semibold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
          Rx — Medications
        </h2>
        <span className="shrink-0 whitespace-nowrap text-[11px] font-medium tabular-nums text-zinc-400 dark:text-zinc-500">
          {medications.length} {medications.length === 1 ? 'item' : 'items'}
        </span>
      </div>

      {medications.length === 0 ? (
        <p className="rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-3 py-5 text-center text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/40 dark:text-zinc-500">
          No medications listed yet. Scan a prescription or click &ldquo;Add Medicine&rdquo;.
        </p>
      ) : (
        <div className="space-y-2.5">
          <AnimatePresence initial={false}>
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
              <motion.div
                key={index}
                initial={{ opacity: 0, y: 10, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.14 } }}
                transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                className={`min-w-0 rounded-xl border p-3 transition-colors ${
                  flagged
                    ? 'border-amber-200 border-l-2 border-l-amber-500 bg-amber-50/60 dark:border-amber-500/25 dark:border-l-amber-500 dark:bg-amber-500/[0.06]'
                    : 'border-zinc-200 bg-zinc-50/50 dark:border-zinc-800/80 dark:bg-zinc-900/40'
                }`}
              >
                {/* Row A: Form + Strength + Delete on narrow screens, single row >= 460px */}
                <div className="grid grid-cols-12 gap-2">
                  <select
                    aria-label={`Medication ${index + 1} form`}
                    value={med.form ?? ''}
                    onChange={(e) => updateMedication(index, { form: e.target.value || null })}
                    className="order-1 col-span-5 min-h-[42px] rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-base text-zinc-900 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500/30 min-[460px]:col-span-2 sm:min-h-[36px] sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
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
                    className="order-4 col-span-12 min-h-[42px] rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-base font-medium text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500/30 min-[460px]:order-2 min-[460px]:col-span-6 sm:min-h-[36px] sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                  />

                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} strength`}
                    value={med.strength ?? ''}
                    onChange={(e) => updateMedication(index, { strength: e.target.value || null })}
                    placeholder="500mg"
                    className="order-2 col-span-5 min-h-[42px] rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500/30 min-[460px]:order-3 min-[460px]:col-span-3 sm:min-h-[36px] sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                  />

                  <button
                    type="button"
                    onClick={() => removeMedication(index)}
                    aria-label={`Remove medication ${index + 1}`}
                    title="Remove medication"
                    className="order-3 col-span-2 inline-flex min-h-[42px] items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-400 transition hover:border-red-300 hover:bg-red-50 hover:text-red-600 min-[460px]:order-4 min-[460px]:col-span-1 sm:min-h-[36px] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-500 dark:hover:border-red-500/40 dark:hover:bg-red-500/10 dark:hover:text-red-400"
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
                    className="min-h-[42px] rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-base text-zinc-800 placeholder:text-zinc-400 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:min-h-[34px] sm:text-xs dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:placeholder:text-zinc-500"
                  />
                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} frequency`}
                    value={med.frequency ?? ''}
                    onChange={(e) => updateMedication(index, { frequency: e.target.value || null })}
                    placeholder="Twice daily (BD)"
                    className="min-h-[42px] rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-base text-zinc-800 placeholder:text-zinc-400 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:min-h-[34px] sm:text-xs dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:placeholder:text-zinc-500"
                  />
                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} timing`}
                    value={med.timing ?? ''}
                    onChange={(e) => updateMedication(index, { timing: e.target.value || null })}
                    placeholder="After food"
                    className="min-h-[42px] rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-base text-zinc-800 placeholder:text-zinc-400 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:min-h-[34px] sm:text-xs dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:placeholder:text-zinc-500"
                  />
                  <input
                    type="text"
                    aria-label={`Medication ${index + 1} duration`}
                    value={med.duration ?? ''}
                    onChange={(e) => updateMedication(index, { duration: e.target.value || null })}
                    placeholder="5 days"
                    className="min-h-[42px] rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-base text-zinc-800 placeholder:text-zinc-400 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:min-h-[34px] sm:text-xs dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:placeholder:text-zinc-500"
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
                      className="min-h-[40px] rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-base text-zinc-700 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:min-h-[32px] sm:text-xs dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-300 dark:placeholder:text-zinc-500"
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
                      className="min-h-[40px] rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-base text-zinc-700 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:min-h-[32px] sm:text-xs dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-300 dark:placeholder:text-zinc-500"
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleNotes(index)}
                    className="mt-2 min-h-[28px] text-[11px] font-medium text-zinc-500 hover:text-zinc-800 dark:text-zinc-500 dark:hover:text-zinc-300"
                  >
                    + Generic / Notes
                  </button>
                )}

                {/* Hybrid OCR Auto-Fix Pill + 1-Click Undo */}
                {autoFix && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-teal-200 bg-teal-50/70 px-2.5 py-1.5 text-xs text-teal-900 dark:border-teal-500/25 dark:bg-teal-500/10 dark:text-teal-200">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400" />
                      <span className="truncate">
                        Auto-fixed from &ldquo;{autoFix.original_text}&rdquo;
                        {autoFix.match_kind === 'fuzzy' ? ' (fuzzy)' : ''}
                      </span>
                    </span>
                    {onUndoAutoFix && (
                      <button
                        type="button"
                        onClick={() => onUndoAutoFix(index, autoFix.original_text)}
                        className="inline-flex min-h-[28px] shrink-0 items-center gap-1 rounded-md border border-teal-300 bg-white px-2.5 py-0.5 text-[11px] font-medium text-teal-800 hover:bg-teal-50 dark:border-teal-500/30 dark:bg-zinc-900 dark:text-teal-300 dark:hover:bg-teal-500/10"
                      >
                        <Undo2 className="h-3 w-3" />
                        Undo
                      </button>
                    )}
                  </div>
                )}

                {/* Clinical Review Warning & Mark Verified */}
                {flagged && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-100/60 px-2.5 py-1.5 dark:border-amber-500/25 dark:bg-amber-500/10">
                    <div className="flex min-w-0 items-start gap-1.5 text-xs text-amber-900 dark:text-amber-200">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span className="break-words">
                        {med.uncertainty_note || 'Low confidence — please verify against original scan.'}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => markVerified(index)}
                      className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-md border border-teal-300 bg-white px-2.5 py-1 text-xs font-medium text-teal-700 transition hover:bg-teal-50 sm:min-h-[28px] dark:border-teal-500/30 dark:bg-zinc-900 dark:text-teal-300 dark:hover:bg-teal-500/10"
                    >
                      <Check className="h-3.5 w-3.5" />
                      Mark Verified
                    </button>
                  </div>
                )}
              </motion.div>
            );
          })}
          </AnimatePresence>
        </div>
      )}

      <motion.button
        type="button"
        whileTap={{ scale: 0.97 }}
        onClick={addMedication}
        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 transition hover:bg-zinc-50 dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
      >
        <Plus className="h-3.5 w-3.5" />
        Add Medicine
      </motion.button>
    </section>
  );
}
