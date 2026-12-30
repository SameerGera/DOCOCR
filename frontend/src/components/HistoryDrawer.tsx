import { Loader2, Trash2, X } from 'lucide-react';
import type { ConfidenceLevel, PrescriptionSummary } from '../types/prescription';

interface HistoryDrawerProps {
  open: boolean;
  items: PrescriptionSummary[];
  activeRecordId: number | null;
  isLoading: boolean;
  deletingId: number | null;
  onClose: () => void;
  onSelect: (id: number) => void;
  onDelete: (id: number) => void;
}

const CONFIDENCE_STYLES: Record<ConfidenceLevel, string> = {
  high: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  medium: 'bg-slate-100 text-slate-700 border-slate-200',
  low: 'bg-amber-50 text-amber-800 border-amber-200',
};

export default function HistoryDrawer({
  open,
  items,
  activeRecordId,
  isLoading,
  deletingId,
  onClose,
  onSelect,
  onDelete,
}: HistoryDrawerProps) {
  if (!open) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-slate-900/40 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Saved Prescription History"
        className="relative z-10 flex h-full w-full max-w-md flex-col bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 className="text-base font-bold text-slate-900">Saved Prescriptions</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close history"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {isLoading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading history...</span>
            </div>
          ) : items.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-10 text-center text-sm text-slate-500">
              No saved prescriptions yet.
            </p>
          ) : (
            <ul className="space-y-2.5">
              {items.map((item) => {
                const isActive = activeRecordId === item.id;
                return (
                  <li
                    key={item.id}
                    className={`group rounded-xl border transition ${
                      isActive
                        ? 'border-blue-400 bg-blue-50/40'
                        : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-start gap-2 p-3">
                      <button
                        type="button"
                        onClick={() => onSelect(item.id)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-semibold text-slate-900">
                            {item.patient_name || 'Unnamed Patient'}
                          </span>
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${CONFIDENCE_STYLES[item.overall_confidence]}`}
                          >
                            {item.overall_confidence}
                          </span>
                        </div>

                        {item.diagnosis && (
                          <p className="mt-0.5 truncate text-xs text-slate-600">
                            {item.diagnosis}
                          </p>
                        )}

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
                          <span>{item.visit_date || 'No date'}</span>
                          <span>
                            {item.medication_count}{' '}
                            {item.medication_count === 1 ? 'medicine' : 'medicines'}
                          </span>
                          <span>#{item.id}</span>
                        </div>
                      </button>

                      <button
                        type="button"
                        disabled={deletingId === item.id}
                        onClick={() => onDelete(item.id)}
                        aria-label={`Delete prescription ${item.id}`}
                        title="Delete record"
                        className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
                      >
                        {deletingId === item.id ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Trash2 className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}
