import { useEffect, useRef, useState } from 'react';
import {
  FileText,
  ImagePlus,
  Loader2,
  Printer,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import {
  DEFAULT_PRINT_SETTINGS,
  type CompactPadLayoutType,
  type PaperSizeType,
  type PrescriptionExtractionResponse,
  type PrintSettings,
} from '../types/prescription';
import { formatFollowUpPreview } from '../utils/followUp';
import { compressPrescriptionImage } from '../utils/imageCompress';

interface PrintSettingsModalProps {
  open: boolean;
  settings: PrintSettings;
  letterheadDataUrl: string | null;
  bundledTemplateAvailable: boolean;
  usingBundledTemplate: boolean;
  prescription: PrescriptionExtractionResponse;
  todayStr: string;
  isSaving: boolean;
  onClose: () => void;
  onSave: (next: PrintSettings) => Promise<boolean>;
  onSaveAndPrint: (next: PrintSettings) => Promise<void>;
  onPrintTestBox: (next: PrintSettings) => Promise<void>;
  onUploadLetterhead: (dataUrl: string) => Promise<void>;
  onUseBuiltInTemplate: () => Promise<void>;
  onRemoveLetterhead: () => Promise<void>;
  onNotifyError: (message: string) => void;
}

const PAPER_DIMS_MM: Record<Exclude<PaperSizeType, 'Custom'>, { w: number; h: number }> = {
  A4: { w: 210, h: 297 },
  A5: { w: 148, h: 210 },
  Letter: { w: 215.9, h: 279.4 },
};

const PRESETS: { id: string; label: string; patch: Partial<PrintSettings> }[] = [
  {
    id: 'lung-care',
    label: 'Lung Care Clinic Pad (A4)',
    patch: { ...DEFAULT_PRINT_SETTINGS },
  },
  {
    id: 'standard-a4',
    label: 'Standard A4 (Blank Paper)',
    patch: {
      paper_size: 'A4',
      custom_width_mm: 210,
      custom_height_mm: 297,
      margin_top_mm: 14,
      margin_right_mm: 14,
      margin_bottom_mm: 14,
      margin_left_mm: 14,
      font_scale: 1.0,
      hide_digital_header: false,
      include_template_bg: false,
      compact_pad_layout: 'wide',
    },
  },
  {
    id: 'top-only',
    label: 'Top-Only Letterhead',
    patch: {
      paper_size: 'A4',
      custom_width_mm: 210,
      custom_height_mm: 297,
      margin_top_mm: 55,
      margin_right_mm: 15,
      margin_bottom_mm: 25,
      margin_left_mm: 15,
      font_scale: 0.98,
      hide_digital_header: true,
      include_template_bg: false,
      compact_pad_layout: 'auto',
    },
  },
  {
    id: 'a5-pad',
    label: 'A5 Pad',
    patch: {
      paper_size: 'A5',
      custom_width_mm: 148,
      custom_height_mm: 210,
      margin_top_mm: 12,
      margin_right_mm: 12,
      margin_bottom_mm: 12,
      margin_left_mm: 12,
      font_scale: 0.9,
      hide_digital_header: false,
      include_template_bg: false,
      compact_pad_layout: 'auto',
    },
  },
  {
    id: 'compact-a4',
    label: 'Compact A4',
    patch: {
      paper_size: 'A4',
      custom_width_mm: 210,
      custom_height_mm: 297,
      margin_top_mm: 8,
      margin_right_mm: 10,
      margin_bottom_mm: 8,
      margin_left_mm: 10,
      font_scale: 0.95,
      hide_digital_header: false,
      include_template_bg: false,
      compact_pad_layout: 'wide',
    },
  },
];

const MM_PER_IN = 25.4;

export function getPaperDimensionsMm(settings: PrintSettings): { w: number; h: number } {
  if (settings.paper_size !== 'Custom') {
    return PAPER_DIMS_MM[settings.paper_size];
  }
  return {
    w: settings.custom_width_mm || 210,
    h: settings.custom_height_mm || 297,
  };
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image data URL'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.readAsDataURL(file);
  });
}

export default function PrintSettingsModal({
  open,
  settings,
  letterheadDataUrl,
  bundledTemplateAvailable,
  usingBundledTemplate,
  prescription,
  todayStr,
  isSaving,
  onClose,
  onSave,
  onSaveAndPrint,
  onPrintTestBox,
  onUploadLetterhead,
  onUseBuiltInTemplate,
  onRemoveLetterhead,
  onNotifyError,
}: PrintSettingsModalProps) {
  const [draft, setDraft] = useState<PrintSettings>(settings);
  const [unit, setUnit] = useState<'mm' | 'in'>('mm');
  const [guideOpacity, setGuideOpacity] = useState(45);
  const [isUploading, setIsUploading] = useState(false);
  const [previewImgError, setPreviewImgError] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setDraft(settings);
    }
  }, [open, settings]);

  useEffect(() => {
    setPreviewImgError(false);
  }, [letterheadDataUrl]);

  const showPreviewTemplate = Boolean(letterheadDataUrl && !previewImgError);

  if (!open) {
    return null;
  }

  const dims = getPaperDimensionsMm(draft);
  const printableW = dims.w - draft.margin_left_mm - draft.margin_right_mm;
  const printableH = dims.h - draft.margin_top_mm - draft.margin_bottom_mm;
  const areaInvalid = printableW < 40 || printableH < 50;
  const resolvedCompact =
    draft.compact_pad_layout === 'compact' ||
    (draft.compact_pad_layout === 'auto' && printableW < 155);

  const fmtVal = (mm: number): string =>
    unit === 'in' ? (mm / MM_PER_IN).toFixed(2) : String(Math.round(mm * 10) / 10);

  const setMargin = (
    key: 'margin_top_mm' | 'margin_right_mm' | 'margin_bottom_mm' | 'margin_left_mm',
    rawMm: number
  ) => {
    const clamped = Math.max(0, Math.min(180, Math.round(rawMm * 10) / 10));
    setDraft((prev) => ({ ...prev, [key]: clamped }));
  };

  const handleMarginInput = (
    key: 'margin_top_mm' | 'margin_right_mm' | 'margin_bottom_mm' | 'margin_left_mm',
    raw: string
  ) => {
    const num = Number.parseFloat(raw);
    if (!Number.isFinite(num)) {
      return;
    }
    setMargin(key, unit === 'in' ? num * MM_PER_IN : num);
  };

  const handleTemplateUpload = async (files: FileList | null) => {
    const picked = files?.[0];
    if (!picked) {
      return;
    }
    setIsUploading(true);
    try {
      const compressed = await compressPrescriptionImage(picked, 'deep');
      const dataUrl = await fileToDataUrl(compressed);
      await onUploadLetterhead(dataUrl);
    } catch (err) {
      onNotifyError(
        err instanceof Error ? err.message : 'Unable to process uploaded letterhead image.'
      );
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const followUpPreview = prescription.follow_up?.follow_up_date
    ? formatFollowUpPreview(prescription.follow_up.follow_up_date, todayStr).formatted
    : null;

  const marginControls: {
    key: 'margin_top_mm' | 'margin_left_mm' | 'margin_right_mm' | 'margin_bottom_mm';
    label: string;
    max: number;
  }[] = [
    { key: 'margin_top_mm', label: 'Top Margin', max: 140 },
    { key: 'margin_left_mm', label: 'Left Margin', max: 140 },
    { key: 'margin_right_mm', label: 'Right Margin', max: 140 },
    { key: 'margin_bottom_mm', label: 'Bottom Margin', max: 140 },
  ];

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/70 p-2 backdrop-blur-xs min-[680px]:p-5 print:hidden">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="print-settings-title"
        className="flex max-h-[94dvh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#0d6efd] text-white">
              <FileText className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="print-settings-title"
                className="text-sm font-bold text-slate-900 dark:text-slate-100"
              >
                Print / PDF Margins &amp; Letterhead Calibration
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Calibrated for pre-printed pads (Lung Care Clinic A4 default)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close print settings"
            className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body — Dual Pane on >= 680px (Z Fold unfolded / PC), stacked on mobile */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 min-[680px]:grid min-[680px]:grid-cols-12 min-[680px]:gap-5">
          {/* LEFT: Controls */}
          <div className="space-y-4 min-[680px]:col-span-6">
            {/* Quick Presets */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Quick Presets
              </div>
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setDraft((prev) => ({ ...prev, ...preset.patch }))}
                    className={`min-h-[36px] rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                      preset.id === 'lung-care'
                        ? 'border-blue-300 bg-blue-50 text-blue-800 hover:bg-blue-100 dark:border-blue-700 dark:bg-blue-950/50 dark:text-blue-200'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Paper Size & Units */}
            <div className="grid grid-cols-12 gap-2">
              <div className="col-span-7">
                <label className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Paper Size
                </label>
                <select
                  value={draft.paper_size}
                  onChange={(e) => {
                    const nextSize = e.target.value as PaperSizeType;
                    const patchDims =
                      nextSize !== 'Custom'
                        ? {
                            custom_width_mm: PAPER_DIMS_MM[nextSize].w,
                            custom_height_mm: PAPER_DIMS_MM[nextSize].h,
                          }
                        : {};
                    setDraft((prev) => ({ ...prev, paper_size: nextSize, ...patchDims }));
                  }}
                  className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-2.5 text-base font-medium text-slate-800 sm:min-h-[36px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  <option value="A4">A4 (210 × 297 mm)</option>
                  <option value="A5">A5 (148 × 210 mm)</option>
                  <option value="Letter">Letter (215.9 × 279.4 mm)</option>
                  <option value="Custom">Custom Size</option>
                </select>
              </div>

              <div className="col-span-5">
                <label className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Units
                </label>
                <div className="grid grid-cols-2 rounded-lg border border-slate-300 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800">
                  {(['mm', 'in'] as const).map((u) => (
                    <button
                      key={u}
                      type="button"
                      onClick={() => setUnit(u)}
                      className={`min-h-[38px] rounded-md text-xs font-bold uppercase transition sm:min-h-[30px] ${
                        unit === u
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                          : 'text-slate-500'
                      }`}
                    >
                      {u}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {draft.paper_size === 'Custom' && (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                    Width (mm)
                  </label>
                  <input
                    type="number"
                    min={80}
                    max={500}
                    value={draft.custom_width_mm}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        custom_width_mm: Number(e.target.value) || 210,
                      }))
                    }
                    className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-2.5 text-base sm:min-h-[36px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                    Height (mm)
                  </label>
                  <input
                    type="number"
                    min={100}
                    max={600}
                    value={draft.custom_height_mm}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        custom_height_mm: Number(e.target.value) || 297,
                      }))
                    }
                    className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-2.5 text-base sm:min-h-[36px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>
            )}

            {/* Live Writable Zone Badge */}
            <div
              className={`rounded-lg border px-3 py-2 text-xs font-semibold ${
                areaInvalid
                  ? 'border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
              }`}
            >
              {areaInvalid
                ? `Invalid writable area: ${printableW.toFixed(0)} × ${printableH.toFixed(0)} mm (min 40 × 50 mm)`
                : `Writable zone: ${printableW.toFixed(0)} × ${printableH.toFixed(0)} mm · ${
                    resolvedCompact ? 'Compact 4-col Rx' : 'Wide 6-col Rx'
                  }`}
            </div>

            {/* Margin Sliders & ±1mm Steppers */}
            <div className="space-y-2.5">
              {marginControls.map(({ key, label, max }) => (
                <div key={key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                      {label}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setMargin(key, draft[key] - 1)}
                        aria-label={`Decrease ${label} by 1mm`}
                        className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 sm:min-h-[30px] sm:min-w-[30px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        -1
                      </button>
                      <input
                        type="number"
                        step={unit === 'in' ? '0.05' : '1'}
                        value={fmtVal(draft[key])}
                        onChange={(e) => handleMarginInput(key, e.target.value)}
                        aria-label={`${label} in ${unit}`}
                        className="min-h-[38px] w-16 rounded-lg border border-slate-300 bg-white px-2 text-center text-sm font-semibold tabular-nums text-slate-900 sm:min-h-[30px] sm:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      />
                      <span className="w-5 text-[11px] font-medium text-slate-500">{unit}</span>
                      <button
                        type="button"
                        onClick={() => setMargin(key, draft[key] + 1)}
                        aria-label={`Increase ${label} by 1mm`}
                        className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 sm:min-h-[30px] sm:min-w-[30px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        +1
                      </button>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={max}
                    step={1}
                    value={Math.min(max, draft[key])}
                    onChange={(e) => setMargin(key, Number(e.target.value))}
                    className="h-2 w-full cursor-pointer accent-[#0d6efd]"
                  />
                </div>
              ))}

              {/* Font Scale */}
              <div className="space-y-1 pt-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                    Font Scale
                  </span>
                  <span className="font-bold tabular-nums text-slate-800 dark:text-slate-200">
                    {Math.round(draft.font_scale * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={75}
                  max={130}
                  step={5}
                  value={Math.round(draft.font_scale * 100)}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, font_scale: Number(e.target.value) / 100 }))
                  }
                  className="h-2 w-full cursor-pointer accent-[#0d6efd]"
                />
              </div>

              {/* Rx Table Layout Selector */}
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  Rx Table Layout
                </span>
                <div className="inline-flex rounded-lg border border-slate-300 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800">
                  {(['auto', 'compact', 'wide'] as CompactPadLayoutType[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setDraft((prev) => ({ ...prev, compact_pad_layout: mode }))}
                      className={`min-h-[34px] rounded-md px-2.5 text-[11px] font-bold capitalize transition sm:min-h-[28px] ${
                        draft.compact_pad_layout === mode
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                          : 'text-slate-500'
                      }`}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Letterhead Guide Upload & Switches */}
            <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/40">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={(e) => void handleTemplateUpload(e.target.files)}
                className="hidden"
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isUploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  {isUploading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ImagePlus className="h-3.5 w-3.5" />
                  )}
                  <span>{showPreviewTemplate ? 'Replace Pad Image' : 'Upload Letterhead / Pad Image'}</span>
                </button>
                {bundledTemplateAvailable && !usingBundledTemplate && (
                  <button
                    type="button"
                    onClick={() => void onUseBuiltInTemplate()}
                    className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 text-xs font-semibold text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                  >
                    Use Built-in Template
                  </button>
                )}
                {showPreviewTemplate && (
                  <button
                    type="button"
                    onClick={() => void onRemoveLetterhead()}
                    className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 text-xs font-semibold text-red-600 hover:bg-red-50 dark:border-red-900 dark:bg-slate-900 dark:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Remove
                  </button>
                )}
              </div>

              {showPreviewTemplate && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400">
                    <span className="font-semibold">
                      Guide Opacity (preview only){usingBundledTemplate ? ' · Built-in pad' : ''}
                    </span>
                    <span className="tabular-nums">{guideOpacity}%</span>
                  </div>
                  <input
                    type="range"
                    min={20}
                    max={100}
                    step={5}
                    value={guideOpacity}
                    onChange={(e) => setGuideOpacity(Number(e.target.value))}
                    className="h-2 w-full cursor-pointer accent-slate-600"
                  />
                </div>
              )}

              <label className="flex min-h-[34px] cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={draft.hide_digital_header}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, hide_digital_header: e.target.checked }))
                  }
                  className="h-4 w-4 rounded border-slate-300 text-[#0d6efd]"
                />
                <span>Hide digital Clinic/Doctor header (for pre-printed pads)</span>
              </label>

              <label className="flex min-h-[34px] cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={draft.include_template_bg}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, include_template_bg: e.target.checked }))
                  }
                  className="h-4 w-4 rounded border-slate-300 text-[#0d6efd]"
                />
                <span>Include letterhead image in PDF/Print (OFF for physical pads)</span>
              </label>
            </div>
          </div>

          {/* RIGHT: Live Scaled Paper Preview */}
          <div className="mt-5 flex flex-col items-center gap-2 min-[680px]:col-span-6 min-[680px]:mt-0">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Live Scaled Sheet Preview ({dims.w.toFixed(0)} × {dims.h.toFixed(0)} mm)
            </div>

            <div className="flex w-full items-center justify-center rounded-2xl border border-slate-200 bg-slate-200/70 p-4 dark:border-slate-700 dark:bg-slate-950/60">
              <div
                className="relative w-full max-w-[300px] overflow-hidden rounded border border-slate-400 bg-white text-slate-900 shadow-lg"
                style={{ aspectRatio: `${dims.w} / ${dims.h}` }}
              >
                {/* Uploaded or built-in letterhead guide OR shaded exclusion zones */}
                {showPreviewTemplate && letterheadDataUrl ? (
                  <img
                    src={letterheadDataUrl}
                    alt="Letterhead guide"
                    onError={() => setPreviewImgError(true)}
                    className="pointer-events-none absolute inset-0 h-full w-full object-fill"
                    style={{ opacity: guideOpacity / 100 }}
                  />
                ) : (
                  <>
                    {/* Top Header Exclusion */}
                    <div
                      className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center border-b border-dashed border-sky-400/70 bg-sky-100/70 text-[8px] font-bold uppercase tracking-wider text-sky-800/80"
                      style={{ height: `${(draft.margin_top_mm / dims.h) * 100}%` }}
                    >
                      {draft.margin_top_mm >= 18 ? 'Header' : ''}
                    </div>
                    {/* Left Sidebar Exclusion */}
                    {draft.margin_left_mm >= 40 && (
                      <div
                        className="pointer-events-none absolute inset-y-0 left-0 flex items-center justify-center border-r border-dashed border-sky-400/70 bg-sky-100/60 text-[8px] font-bold uppercase tracking-wider text-sky-800/80"
                        style={{ width: `${(draft.margin_left_mm / dims.w) * 100}%` }}
                      >
                        <span className="-rotate-90 whitespace-nowrap">Doctor Sidebar</span>
                      </div>
                    )}
                    {/* Bottom Footer Exclusion */}
                    <div
                      className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center border-t border-dashed border-sky-400/70 bg-sky-100/70 text-[8px] font-bold uppercase tracking-wider text-sky-800/80"
                      style={{ height: `${(draft.margin_bottom_mm / dims.h) * 100}%` }}
                    >
                      {draft.margin_bottom_mm >= 18 ? 'Footer / Legal' : ''}
                    </div>
                  </>
                )}

                {/* Dashed Blue Printable Safe Area Box */}
                <div
                  className="absolute overflow-hidden border border-dashed border-[#0d6efd] bg-transparent p-1.5"
                  style={{
                    top: `${(draft.margin_top_mm / dims.h) * 100}%`,
                    right: `${(draft.margin_right_mm / dims.w) * 100}%`,
                    bottom: `${(draft.margin_bottom_mm / dims.h) * 100}%`,
                    left: `${(draft.margin_left_mm / dims.w) * 100}%`,
                  }}
                >
                  <div
                    className="space-y-1 text-slate-900"
                    style={{ fontSize: `${Math.max(5.5, 7 * draft.font_scale)}px` }}
                  >
                    {!draft.hide_digital_header && (
                      <div className="border-b border-slate-500 pb-0.5 font-bold">
                        {prescription.doctor_info.clinic_name || 'Clinic Header'}
                      </div>
                    )}
                    <div className="flex justify-between gap-1 border-b border-slate-300 pb-0.5 font-semibold">
                      <span className="truncate">{prescription.patient.name || 'Patient Name'}</span>
                      <span className="shrink-0">{prescription.patient.date || todayStr}</span>
                    </div>
                    {prescription.clinical.diagnosis && (
                      <div className="truncate font-semibold">
                        Dx: {prescription.clinical.diagnosis}
                      </div>
                    )}
                    <div className="font-bold">Rx ({resolvedCompact ? '4-col' : '6-col'})</div>
                    <div className="space-y-0.5 opacity-80">
                      {(prescription.medications.length > 0
                        ? prescription.medications.slice(0, 4)
                        : [{ name: 'Sample Med', strength: '500mg', dosage_pattern: '1-0-1' }]
                      ).map((m, idx) => (
                        <div key={idx} className="flex justify-between gap-1 truncate">
                          <span className="truncate">
                            {idx + 1}. {m.name} {m.strength || ''}
                          </span>
                          <span className="shrink-0">{m.dosage_pattern || ''}</span>
                        </div>
                      ))}
                    </div>
                    {followUpPreview && (
                      <div className="border-t border-slate-300 pt-0.5 font-bold text-[#0d6efd]">
                        Next Follow-Up: {followUpPreview}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <p className="text-center text-[11px] text-slate-500 dark:text-slate-400">
              In the browser print dialog, set <span className="font-semibold">Margins: None</span>{' '}
              and <span className="font-semibold">Scale: 100%</span>.
            </p>
          </div>
        </div>

        {/* Footer Buttons */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50/80 px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={areaInvalid || isSaving}
              onClick={() => void onPrintTestBox(draft)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              <Printer className="h-3.5 w-3.5" />
              <span>Print Test Box</span>
            </button>

            <button
              type="button"
              onClick={() => setDraft({ ...DEFAULT_PRINT_SETTINGS })}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={areaInvalid || isSaving}
              onClick={() => void onSave(draft)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-slate-800 px-4 text-xs font-bold text-white hover:bg-slate-900 disabled:opacity-50 dark:bg-slate-700 dark:hover:bg-slate-600"
            >
              {isSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              <span>Save Settings</span>
            </button>

            <button
              type="button"
              disabled={areaInvalid || isSaving}
              onClick={() => void onSaveAndPrint(draft)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[#0d6efd] px-4 text-xs font-bold text-white hover:bg-[#0b5ed7] disabled:opacity-50"
            >
              <Printer className="h-3.5 w-3.5" />
              <span>Save &amp; Print / PDF</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
