import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { BookMarked, Loader2, Plus, Search, Trash2, X } from 'lucide-react';
import {
  ApiError,
  clearOcrCorrections,
  deleteOcrCorrection,
  learnOcrCorrections,
  listOcrCorrections,
} from '../api/client';
import type { CorrectionFieldType, OcrCorrectionRecord } from '../types/prescription';

interface CorrectionsModalProps {
  open: boolean;
  onClose: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

const FIELD_LABELS: Record<CorrectionFieldType, string> = {
  medication: 'Medication',
  diagnosis: 'Diagnosis',
  investigation: 'Investigation',
  general: 'General',
};

export default function CorrectionsModal({ open, onClose, onNotify }: CorrectionsModalProps) {
  const [items, setItems] = useState<OcrCorrectionRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [fieldType, setFieldType] = useState<CorrectionFieldType>('medication');
  const [wrongText, setWrongText] = useState('');
  const [correctedText, setCorrectedText] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [isClearingAll, setIsClearingAll] = useState(false);

  const loadCorrections = useCallback(
    async (query: string) => {
      setIsLoading(true);
      try {
        const rows = await listOcrCorrections(query);
        setItems(rows);
      } catch (err) {
        onNotify('error', err instanceof ApiError ? err.message : 'Failed to load memory.');
      } finally {
        setIsLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    if (!open) {
      setConfirmClearAll(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void loadCorrections(search);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [open, search, loadCorrections]);

  if (!open) {
    return null;
  }

  const handleAdd = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const w = wrongText.trim();
    const c = correctedText.trim();
    if (w.length < 2 || c.length < 2) {
      onNotify('error', 'Enter at least 2 characters for both misread and correct spelling.');
      return;
    }
    if (w.toLowerCase() === c.toLowerCase()) {
      onNotify('error', 'Misread and corrected spelling must differ.');
      return;
    }
    setIsAdding(true);
    try {
      const res = await learnOcrCorrections({
        corrections: [{ field_type: fieldType, wrong_text: w, corrected_text: c }],
      });
      if (res.learned_count > 0) {
        setWrongText('');
        setCorrectedText('');
        onNotify('success', `Saved spelling rule: "${w}" → "${c}".`);
        void loadCorrections(search);
      }
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Failed to save spelling rule.');
    } finally {
      setIsAdding(false);
    }
  };

  const handleDelete = async (id: number) => {
    setDeletingId(id);
    try {
      await deleteOcrCorrection(id);
      setItems((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Failed to delete rule.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleClearAll = async () => {
    setIsClearingAll(true);
    try {
      const res = await clearOcrCorrections();
      setItems([]);
      setConfirmClearAll(false);
      onNotify('info', `Cleared ${res.cleared} spelling rule${res.cleared === 1 ? '' : 's'}.`);
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Failed to clear memory.');
    } finally {
      setIsClearingAll(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-forest-ink/70 p-3 backdrop-blur-xs min-[680px]:p-6 print:hidden">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="corrections-modal-title"
        className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border-sage bg-crisp-white shadow-2xl dark:border-eucalyptus dark:bg-deep-evergreen"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-sage px-4 py-3 dark:border-eucalyptus">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-dark-pine text-mint-mist">
              <BookMarked className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="corrections-modal-title"
                className="font-serif text-[22px] leading-none text-forest-ink dark:text-mint-mist"
              >
                OCR Spelling Memory
              </h2>
              <p className="text-[11px] text-eucalyptus dark:text-soft-sage">
                Top 35 rules guide AI reading + auto-fix misreads on save
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close spelling memory"
            className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-eucalyptus hover:bg-canvas-bg dark:text-soft-sage dark:hover:bg-deep-evergreen"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Manual Add Form */}
        <form
          onSubmit={(e) => void handleAdd(e)}
          className="shrink-0 space-y-2 border-b border-border-sage bg-canvas-bg/70 p-4 dark:border-eucalyptus dark:bg-deep-evergreen/40"
        >
          <div className="grid grid-cols-1 gap-2 min-[480px]:grid-cols-12">
            <select
              aria-label="Correction category"
              value={fieldType}
              onChange={(e) => setFieldType(e.target.value as CorrectionFieldType)}
              className="min-h-[44px] rounded-lg border border-soft-sage/60 bg-crisp-white px-2.5 py-1.5 text-base font-medium text-forest-ink focus:border-eucalyptus focus:outline-none focus:ring-2 focus:ring-eucalyptus min-[480px]:col-span-3 sm:min-h-[38px] sm:text-xs dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist"
            >
              <option value="medication">Medication</option>
              <option value="diagnosis">Diagnosis</option>
              <option value="investigation">Investigation</option>
              <option value="general">General</option>
            </select>

            <input
              type="text"
              value={wrongText}
              onChange={(e) => setWrongText(e.target.value)}
              placeholder="Misread (e.g. Pantoid)"
              aria-label="Misread text"
              className="min-h-[44px] rounded-lg border border-soft-sage/60 bg-crisp-white px-3 py-1.5 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:outline-none focus:ring-2 focus:ring-eucalyptus min-[480px]:col-span-4 sm:min-h-[38px] sm:text-xs dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist"
            />

            <input
              type="text"
              value={correctedText}
              onChange={(e) => setCorrectedText(e.target.value)}
              placeholder="Correct (e.g. Pantocid)"
              aria-label="Correct spelling"
              className="min-h-[44px] rounded-lg border border-soft-sage/60 bg-crisp-white px-3 py-1.5 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:outline-none focus:ring-2 focus:ring-eucalyptus min-[480px]:col-span-3 sm:min-h-[38px] sm:text-xs dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist"
            />

            <button
              type="submit"
              disabled={isAdding || wrongText.trim().length < 2 || correctedText.trim().length < 2}
              className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg bg-dark-pine px-3 py-1.5 text-xs font-bold text-mint-mist transition hover:bg-deep-evergreen disabled:opacity-50 min-[480px]:col-span-2 sm:min-h-[38px]"
            >
              {isAdding ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              <span>Add</span>
            </button>
          </div>
        </form>

        {/* Search + Clear All */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-sage px-4 py-2.5 dark:border-eucalyptus">
          <div className="relative min-w-[160px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-soft-sage" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter saved corrections..."
              aria-label="Filter saved corrections"
              className="min-h-[40px] w-full rounded-lg border border-soft-sage/60 bg-canvas-bg py-1.5 pl-8 pr-3 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-2 focus:ring-eucalyptus sm:min-h-[34px] sm:text-xs dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist"
            />
          </div>

          {items.length > 0 && (
            confirmClearAll ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isClearingAll}
                  onClick={() => void handleClearAll()}
                  className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-red-600 px-2.5 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-60"
                >
                  {isClearingAll && <Loader2 className="h-3 w-3 animate-spin" />}
                  Confirm Clear
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(false)}
                  className="min-h-[36px] rounded-lg border border-soft-sage/60 bg-crisp-white px-2.5 text-xs font-semibold text-eucalyptus dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClearAll(true)}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-border-sage bg-crisp-white px-2.5 text-xs font-semibold text-red-600 hover:bg-red-50 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-red-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear All
              </button>
            )
          )}
        </div>

        {/* List */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {isLoading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-eucalyptus">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading memory...
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-soft-sage/60 py-10 text-center text-xs text-eucalyptus dark:border-eucalyptus dark:text-soft-sage">
              No saved spelling corrections yet. Edit a scanned prescription and save to learn automatically.
            </div>
          ) : (
            <div className="divide-y divide-border-sage rounded-xl border border-border-sage dark:divide-eucalyptus dark:border-eucalyptus">
              {items.map((row) => (
                <div
                  key={row.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-canvas-bg px-1.5 py-0.5 text-[10px] font-bold uppercase text-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                        {FIELD_LABELS[row.field_type]}
                      </span>
                      <span className="font-mono text-eucalyptus line-through dark:text-soft-sage">
                        {row.wrong_text}
                      </span>
                      <span className="text-soft-sage">→</span>
                      <span className="font-bold text-forest-ink dark:text-mint-mist">
                        {row.corrected_text}
                      </span>
                      <span className="rounded-full bg-mint-mist px-2 py-0.5 text-[10px] font-bold text-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist">
                        seen {row.times_seen}x
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={deletingId === row.id}
                    onClick={() => void handleDelete(row.id)}
                    aria-label={`Delete rule ${row.wrong_text}`}
                    className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg border border-border-sage bg-crisp-white text-eucalyptus hover:border-red-300 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage dark:hover:border-red-800 dark:hover:bg-red-950/40 dark:hover:text-red-400"
                  >
                    {deletingId === row.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
