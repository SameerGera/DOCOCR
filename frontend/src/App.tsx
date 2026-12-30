import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
} from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileText,
  History,
  Info,
  Printer,
  RotateCcw,
  Save,
  ScanLine,
  Users,
  X,
} from 'lucide-react';
import {
  ApiError,
  extractPrescription,
  getApiKeySettings,
  listPatients,
  saveApiKey,
  savePrescription,
  testApiKey,
  updatePrescription,
} from './api/client';
import ApiKeyBar, { OPENROUTER_DEFAULT_BASE_URL } from './components/ApiKeyBar';
import MedicationList from './components/MedicationList';
import PastRecordsView from './components/PastRecordsView';
import PrintView from './components/PrintView';
import ScanViewer from './components/ScanViewer';
import { compressPrescriptionImage } from './utils/imageCompress';
import {
  createEmptyPrescription,
  type MaskedProviderSetting,
  type PrescriptionExtractionResponse,
  type PrescriptionRecord,
  type ProviderType,
} from './types/prescription';

type ToastKind = 'success' | 'error' | 'info';
type AppTab = 'editor' | 'records';

interface ToastState {
  id: number;
  kind: ToastKind;
  message: string;
}

function getLocalTodayIso(): string {
  const now = new Date();
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatApiErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.status) {
      case 0:
        return err.message || 'Network error: unable to reach the server.';
      case 400:
        return err.message || 'No API key saved for the selected provider.';
      case 401:
        return err.message || 'Invalid or unauthorized API key.';
      case 413:
        return err.message || 'Image is too large (maximum 15 MB).';
      case 422:
        return err.message || 'Could not read image or parse structured prescription output.';
      case 429:
        return err.message || 'Provider rate limit or quota exceeded. Please try again later.';
      case 503:
        return err.message || 'Model is temporarily overloaded (503). Retry in a few seconds or switch model.';
      case 504:
        return err.message || 'LLM provider timed out (504). Switch to Fast mode or try a faster Flash model.';
      default:
        return err.message;
    }
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'An unexpected error occurred.';
}

export default function App() {
  // Top-level navigation tab
  const [activeTab, setActiveTab] = useState<AppTab>('editor');
  const [patientCount, setPatientCount] = useState<number>(0);
  const [recordsRefreshKey, setRecordsRefreshKey] = useState<number>(0);

  // Provider & encrypted key vault metadata (keys are never stored in browser storage)
  const [provider, setProvider] = useState<ProviderType>('gemini');
  const [modelName, setModelName] = useState<string>('');
  const [baseUrl, setBaseUrl] = useState<string>(OPENROUTER_DEFAULT_BASE_URL);
  const [savedProviders, setSavedProviders] = useState<MaskedProviderSetting[]>([]);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [isTestingKey, setIsTestingKey] = useState(false);

  // Scan state
  const [scanFile, setScanFile] = useState<File | null>(null);
  const [thumbnailUrl, setThumbnailUrl] = useState<string>('');
  const [useRearCamera, setUseRearCamera] = useState(true);
  const [readMode, setReadMode] = useState<'fast' | 'deep'>('fast');
  const [lastScanTiming, setLastScanTiming] = useState<{
    totalMs: number;
    readMode: 'fast' | 'deep';
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanStage, setScanStage] = useState<1 | 2>(1);
  const [mobileViewerOpen, setMobileViewerOpen] = useState(false);

  // Prescription form state
  const [prescription, setPrescription] = useState<PrescriptionExtractionResponse>(() =>
    createEmptyPrescription()
  );
  const [activeRecordId, setActiveRecordId] = useState<number | null>(null);
  const [copiedFromBanner, setCopiedFromBanner] = useState<string | null>(null);
  const [isSavingRecord, setIsSavingRecord] = useState(false);

  // Investigations chip input
  const [investigationInput, setInvestigationInput] = useState('');

  // Raw OCR collapsible
  const [showRawOcr, setShowRawOcr] = useState(false);

  // Toast notifications
  const [toast, setToast] = useState<ToastState | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const adviceTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);

  const showToast = useCallback((kind: ToastKind, message: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ id: Date.now(), kind, message });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 5500);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  // Cleanup toast timer on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const refreshPatientCount = useCallback(async () => {
    try {
      const groups = await listPatients();
      setPatientCount(groups.length);
    } catch {
      // Non-blocking badge refresh
    }
  }, []);

  // Load saved masked API key metadata + patient count on mount
  useEffect(() => {
    let active = true;
    const loadSettings = async () => {
      try {
        const data = await getApiKeySettings();
        if (!active) {
          return;
        }
        setSavedProviders(data.providers);
        const chosenProvider = data.active_provider;
        if (chosenProvider) {
          setProvider(chosenProvider);
          const match = data.providers.find((entry) => entry.provider === chosenProvider);
          if (match) {
            setModelName(match.model_name);
            if (chosenProvider === 'openrouter') {
              setBaseUrl(match.base_url || OPENROUTER_DEFAULT_BASE_URL);
            }
          } else {
            setModelName('');
          }
        }
      } catch (err) {
        if (active) {
          showToast('error', formatApiErrorMessage(err));
        }
      } finally {
        if (active) {
          setSettingsLoaded(true);
        }
      }
    };
    void loadSettings();
    void refreshPatientCount();
    return () => {
      active = false;
    };
  }, [showToast, refreshPatientCount]);

  // Thumbnail object URL lifecycle (for progress banner)
  useEffect(() => {
    if (!scanFile) {
      setThumbnailUrl('');
      return;
    }
    const url = URL.createObjectURL(scanFile);
    setThumbnailUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [scanFile]);

  // Auto-resize Advice & Follow-Up textarea
  useEffect(() => {
    const el = adviceTextareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, 84)}px`;
  }, [prescription.advice_and_followup, activeTab]);

  const savedSettingForProvider = savedProviders.find((entry) => entry.provider === provider);

  const handleProviderChange = (nextProvider: ProviderType) => {
    setProvider(nextProvider);
    const match = savedProviders.find((entry) => entry.provider === nextProvider);
    setModelName(match?.model_name || '');
    if (nextProvider === 'openrouter') {
      setBaseUrl(match?.base_url || OPENROUTER_DEFAULT_BASE_URL);
    }
  };

  const handleSavedSettingUpdate = useCallback((updated: MaskedProviderSetting) => {
    setSavedProviders((prev) => {
      const filtered = prev.filter((item) => item.provider !== updated.provider);
      const normalizedPrev = updated.is_active
        ? filtered.map((item) => ({ ...item, is_active: false }))
        : filtered;
      return [...normalizedPrev, updated];
    });
  }, []);

  const handleSaveKey = async (apiKey: string): Promise<MaskedProviderSetting | null> => {
    setIsSavingKey(true);
    try {
      const saved = await saveApiKey({
        provider,
        api_key: apiKey,
        model_name: modelName.trim() || undefined,
        base_url:
          provider === 'openrouter' ? baseUrl.trim() || OPENROUTER_DEFAULT_BASE_URL : undefined,
        set_active: true,
      });
      handleSavedSettingUpdate(saved);
      setModelName(saved.model_name);
      if (saved.provider === 'openrouter') {
        setBaseUrl(saved.base_url || OPENROUTER_DEFAULT_BASE_URL);
      }
      showToast(
        'success',
        `Saved API key for ${saved.provider} (${saved.masked_key}) using ${saved.model_name}.`
      );
      return saved;
    } catch (err) {
      showToast('error', formatApiErrorMessage(err));
      return null;
    } finally {
      setIsSavingKey(false);
    }
  };

  const handleTestKey = async (apiKey?: string) => {
    setIsTestingKey(true);
    try {
      const result = await testApiKey({
        provider,
        api_key: apiKey,
        model_name: modelName.trim() || undefined,
        base_url:
          provider === 'openrouter' ? baseUrl.trim() || OPENROUTER_DEFAULT_BASE_URL : undefined,
      });
      if (result.ok) {
        showToast('success', `${result.message} (${result.model_name}).`);
      } else {
        showToast('error', result.message || 'API key verification failed.');
      }
    } catch (err) {
      showToast('error', formatApiErrorMessage(err));
    } finally {
      setIsTestingKey(false);
    }
  };

  const runExtraction = useCallback(
    async (file: File) => {
      if (
        !file.type.startsWith('image/') &&
        !/\.(heic|heif|png|jpe?g|webp|bmp|tiff?)$/i.test(file.name)
      ) {
        showToast('error', 'Please select a valid prescription image file.');
        return;
      }

      setActiveTab('editor');
      setScanFile(file);
      setIsScanning(true);
      setScanStage(1);
      setActiveRecordId(null);
      setCopiedFromBanner(null);
      setLastScanTiming(null);

      const startedAt = performance.now();
      try {
        const compressedFile = await compressPrescriptionImage(file, readMode);
        setScanStage(2);
        const { data: extracted, meta } = await extractPrescription(compressedFile, {
          provider,
          model_name: modelName.trim() || undefined,
          base_url:
            provider === 'openrouter' ? baseUrl.trim() || OPENROUTER_DEFAULT_BASE_URL : undefined,
          read_mode: readMode,
        });
        const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
        setLastScanTiming({
          totalMs,
          readMode: meta.readMode ?? readMode,
        });
        setPrescription(extracted);
        const flaggedCount = extracted.medications.filter(
          (med) => med.needs_review || med.confidence === 'low'
        ).length;
        if (flaggedCount > 0 || extracted.overall_confidence === 'low') {
          showToast(
            'info',
            `Prescription scanned. Please review ${flaggedCount || 'flagged'} item${flaggedCount === 1 ? '' : 's'} against the original scan.`
          );
        } else {
          showToast('success', 'Prescription extracted successfully.');
        }
      } catch (err) {
        showToast('error', formatApiErrorMessage(err));
      } finally {
        setIsScanning(false);
      }
    },
    [provider, modelName, baseUrl, readMode, showToast]
  );

  // Global Ctrl+V / Cmd+V clipboard image paste listener
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) {
        return;
      }
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          const pastedFile = item.getAsFile();
          if (pastedFile) {
            event.preventDefault();
            void runExtraction(pastedFile);
            return;
          }
        }
      }
    };

    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('paste', onPaste);
    };
  }, [runExtraction]);

  const handleCardPaste = (event: ReactClipboardEvent<HTMLDivElement>) => {
    void event;
  };

  const handleDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    if (event.dataTransfer.types.includes('Files')) {
      setIsDragging(true);
    }
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);

    const droppedFile = event.dataTransfer.files?.[0];
    if (droppedFile) {
      void runExtraction(droppedFile);
    }
  };

  const handleFileChange = (files: FileList | null) => {
    const picked = files?.[0];
    if (picked) {
      void runExtraction(picked);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleAddInvestigation = () => {
    const trimmed = investigationInput.trim();
    if (!trimmed) {
      return;
    }
    setPrescription((prev) => ({
      ...prev,
      investigations_ordered: [...prev.investigations_ordered, trimmed],
    }));
    setInvestigationInput('');
  };

  const handleRemoveInvestigation = (index: number) => {
    setPrescription((prev) => ({
      ...prev,
      investigations_ordered: prev.investigations_ordered.filter((_, idx) => idx !== index),
    }));
  };

  const bumpRecords = useCallback(() => {
    setRecordsRefreshKey((prev) => prev + 1);
    void refreshPatientCount();
  }, [refreshPatientCount]);

  const handleSaveRecord = async () => {
    setIsSavingRecord(true);
    try {
      if (activeRecordId !== null) {
        const updated = await updatePrescription(activeRecordId, prescription);
        setPrescription(updated);
        showToast('success', `Updated prescription record #${updated.id}.`);
      } else {
        const created = await savePrescription(prescription);
        setActiveRecordId(created.id);
        setPrescription(created);
        setCopiedFromBanner(null);
        showToast('success', `Saved prescription record #${created.id}.`);
      }
      bumpRecords();
    } catch (err) {
      showToast('error', formatApiErrorMessage(err));
    } finally {
      setIsSavingRecord(false);
    }
  };

  const handleCopyToNewRx = useCallback(
    (visit: PrescriptionRecord, mode: 'all' | 'meds_and_dx') => {
      const today = getLocalTodayIso();
      const copiedMeds = visit.medications.map((med) => ({
        ...med,
        needs_review: false,
        uncertainty_note: null,
      }));
      const sourcePatient = visit.patient.name?.trim() || 'Unnamed Patient';
      const sourceDate =
        visit.patient.date?.trim() || (visit.updated_at ? visit.updated_at.slice(0, 10) : 'past visit');

      setPrescription({
        raw_transcription: '',
        overall_confidence: 'high',
        doctor_info:
          mode === 'all'
            ? { ...visit.doctor_info }
            : { doctor_name: null, clinic_name: null, registration_no: null },
        patient: {
          name: visit.patient.name,
          age_sex: visit.patient.age_sex,
          date: today,
        },
        clinical: {
          vitals_and_complaints: mode === 'all' ? visit.clinical.vitals_and_complaints : '',
          diagnosis: visit.clinical.diagnosis,
        },
        medications: copiedMeds,
        investigations_ordered: mode === 'all' ? [...visit.investigations_ordered] : [],
        advice_and_followup: mode === 'all' ? visit.advice_and_followup : '',
        unclear_or_missed_notes: [],
      });

      setActiveRecordId(null);
      setScanFile(null);
      setMobileViewerOpen(false);
      setShowRawOcr(false);
      setCopiedFromBanner(
        `Copied from ${sourcePatient}'s visit on ${sourceDate} — editing as a NEW prescription (won't overwrite original)`
      );
      setActiveTab('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast(
        'success',
        mode === 'all'
          ? 'Copied full prescription into a new draft.'
          : 'Copied medications & diagnosis into a new draft.'
      );
    },
    [showToast]
  );

  const handleEditHistoricalRecord = useCallback(
    (visit: PrescriptionRecord) => {
      setPrescription({
        raw_transcription: visit.raw_transcription,
        overall_confidence: visit.overall_confidence,
        doctor_info: { ...visit.doctor_info },
        patient: { ...visit.patient },
        clinical: { ...visit.clinical },
        medications: visit.medications.map((med) => ({ ...med })),
        investigations_ordered: [...visit.investigations_ordered],
        advice_and_followup: visit.advice_and_followup,
        unclear_or_missed_notes: [...visit.unclear_or_missed_notes],
      });
      setActiveRecordId(visit.id);
      setScanFile(null);
      setCopiedFromBanner(null);
      setMobileViewerOpen(false);
      setActiveTab('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast('info', `Loaded prescription record #${visit.id} for editing.`);
    },
    [showToast]
  );

  const handleNewBlankForPatient = useCallback(
    (patientName: string, ageSex: string | null) => {
      const blank = createEmptyPrescription();
      blank.patient = {
        name: patientName.trim() || null,
        age_sex: ageSex,
        date: getLocalTodayIso(),
      };
      setPrescription(blank);
      setActiveRecordId(null);
      setScanFile(null);
      setCopiedFromBanner(null);
      setInvestigationInput('');
      setShowRawOcr(false);
      setMobileViewerOpen(false);
      setActiveTab('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast('info', 'Started a new blank prescription.');
    },
    [showToast]
  );

  const handleClearForm = () => {
    setPrescription(createEmptyPrescription());
    setActiveRecordId(null);
    setScanFile(null);
    setCopiedFromBanner(null);
    setLastScanTiming(null);
    setInvestigationInput('');
    setShowRawOcr(false);
    setMobileViewerOpen(false);
    showToast('info', 'Form cleared.');
  };

  const flaggedMedCount = prescription.medications.filter(
    (med) => med.needs_review || med.confidence === 'low'
  ).length;
  const showReviewBanner = prescription.overall_confidence === 'low' || flaggedMedCount > 0;
  const hasRawOcr =
    Boolean(prescription.raw_transcription.trim()) ||
    prescription.unclear_or_missed_notes.length > 0;

  return (
    <>
      <div className="min-h-screen bg-slate-100 px-3 pb-24 pt-4 text-slate-900 lg:pb-6 print:hidden">
        {/* Desktop Top App Bar & Segmented Switcher */}
        <header className="mx-auto mb-4 hidden max-w-6xl items-center justify-between lg:flex">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#1e823b] text-white shadow-xs">
              <ScanLine className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-sm font-bold leading-tight text-slate-900">
                Prescription Scanner &amp; Digitizer
              </h1>
              <p className="text-[11px] text-slate-500">
                Handwritten Rx OCR • Patient History • Clean Print
              </p>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Workspace View"
            className="inline-flex rounded-xl border border-slate-200 bg-white p-1 shadow-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'editor'}
              onClick={() => setActiveTab('editor')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-bold transition ${
                activeTab === 'editor'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <ScanLine className="h-3.5 w-3.5" />
              <span>New / Editor</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'records'}
              onClick={() => {
                setActiveTab('records');
                bumpRecords();
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-bold transition ${
                activeTab === 'records'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              <span>Past Records</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                  activeTab === 'records'
                    ? 'bg-white/20 text-white'
                    : 'bg-slate-100 text-slate-700'
                }`}
              >
                {patientCount}
              </span>
            </button>
          </div>
        </header>

        {/* Toast Notification (above mobile bottom tab bar) */}
        {toast && (
          <div className="fixed bottom-20 right-4 z-50 max-w-sm lg:bottom-4 lg:right-4">
            <div
              role="status"
              aria-live="polite"
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg ${
                toast.kind === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : toast.kind === 'error'
                  ? 'border-red-200 bg-red-50 text-red-900'
                  : 'border-amber-200 bg-amber-50 text-amber-900'
              }`}
            >
              {toast.kind === 'success' ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              ) : toast.kind === 'error' ? (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
              ) : (
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              )}
              <span className="min-w-0 flex-1 break-words text-xs font-medium leading-relaxed">
                {toast.message}
              </span>
              <button
                type="button"
                onClick={dismissToast}
                aria-label="Dismiss notification"
                className="shrink-0 rounded p-0.5 opacity-60 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* VIEW 1: EDITOR */}
        {activeTab === 'editor' ? (
          <div
            className={
              scanFile
                ? 'mx-auto max-w-6xl items-start lg:grid lg:grid-cols-12 lg:gap-6'
                : 'mx-auto max-w-xl'
            }
          >
            {/* Desktop Sticky Scan Viewer (Left Column) */}
            {scanFile && (
              <div className="hidden lg:sticky lg:top-4 lg:col-span-5 lg:block">
                <ScanViewer file={scanFile} />
              </div>
            )}

            {/* Main Prescription Card */}
            <main
              onPaste={handleCardPaste}
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`space-y-5 rounded-2xl border bg-white p-5 shadow-sm transition ${
                isDragging
                  ? 'border-dashed border-blue-500 ring-4 ring-blue-100'
                  : 'border-slate-200'
              } ${scanFile ? 'lg:col-span-7' : ''}`}
            >
              {/* Copied-to-New-Rx Safety Banner */}
              {copiedFromBanner && (
                <div
                  role="status"
                  className="flex items-start justify-between gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-900"
                >
                  <div className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    <span>{copiedFromBanner}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setCopiedFromBanner(null)}
                    aria-label="Dismiss banner"
                    className="shrink-0 rounded p-0.5 text-emerald-700 hover:bg-emerald-100"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {/* Section 1 — API Configuration Bar */}
              <ApiKeyBar
                provider={provider}
                modelName={modelName}
                baseUrl={baseUrl}
                savedSetting={savedSettingForProvider}
                settingsLoaded={settingsLoaded}
                isSaving={isSavingKey}
                isTesting={isTestingKey}
                onProviderChange={handleProviderChange}
                onModelNameChange={setModelName}
                onBaseUrlChange={setBaseUrl}
                onSaveKey={handleSaveKey}
                onTestKey={handleTestKey}
                onSavedSettingUpdate={handleSavedSettingUpdate}
                onNotifyError={(msg) => showToast('error', msg)}
              />

              {/* Section 2 — Primary Action Row */}
              <section className="space-y-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,.heic,.heif"
                  capture={useRearCamera ? 'environment' : undefined}
                  onChange={(e) => handleFileChange(e.target.files)}
                  className="hidden"
                />

                <div className="flex gap-3">
                  <button
                    type="button"
                    disabled={isScanning}
                    onClick={() => fileInputRef.current?.click()}
                    className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-[#1e823b] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#17692f] disabled:cursor-not-allowed disabled:opacity-70"
                  >
                    <Camera className="h-4 w-4" />
                    <span>{isScanning ? 'SCANNING...' : 'SCAN PRESCRIPTION'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="flex items-center justify-center gap-2 rounded-lg bg-[#0d6efd] px-5 py-3 text-sm font-bold text-white transition hover:bg-[#0b5ed7]"
                  >
                    <Printer className="h-4 w-4" />
                    <span>Print</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-2 select-none">
                      <input
                        type="checkbox"
                        checked={useRearCamera}
                        onChange={(e) => setUseRearCamera(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-[#1e823b] focus:ring-[#1e823b]"
                      />
                      <span>Use Rear Camera</span>
                    </label>

                    <div
                      role="group"
                      aria-label="Scan Read Mode"
                      className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-[11px]"
                    >
                      <button
                        type="button"
                        onClick={() => setReadMode('fast')}
                        className={`rounded-md px-2.5 py-0.5 font-semibold transition ${
                          readMode === 'fast'
                            ? 'bg-white text-[#1e823b] shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        Fast
                      </button>
                      <button
                        type="button"
                        onClick={() => setReadMode('deep')}
                        className={`rounded-md px-2.5 py-0.5 font-semibold transition ${
                          readMode === 'deep'
                            ? 'bg-white text-[#0d6efd] shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        Deep Read
                      </button>
                    </div>
                  </div>

                  {lastScanTiming ? (
                    <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                      Scanned in {(lastScanTiming.totalMs / 1000).toFixed(1)}s ·{' '}
                      {lastScanTiming.readMode === 'deep' ? 'Deep' : 'Fast'}
                    </span>
                  ) : (
                    <span className="text-[11px] text-slate-400">
                      Drag &amp; drop an image or press Ctrl+V / Cmd+V to paste
                    </span>
                  )}
                </div>
              </section>

              {/* Section 3 — Scan Progress, Mobile Scan Viewer & Review Banner */}
              {(isScanning || scanFile || showReviewBanner) && (
                <section className="space-y-3">
                  {isScanning && (
                    <div className="flex items-center gap-3 rounded-xl border border-blue-200 bg-blue-50/70 p-3">
                      {thumbnailUrl && (
                        <img
                          src={thumbnailUrl}
                          alt="Prescription preview"
                          className="h-14 w-14 shrink-0 rounded-lg border border-blue-200 object-cover"
                        />
                      )}
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="text-xs font-semibold text-blue-900">
                          {scanStage === 1
                            ? 'Optimizing prescription image...'
                            : 'Deciphering doctor handwriting...'}
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-blue-100">
                          <div
                            className={`h-full rounded-full bg-[#0d6efd] transition-all duration-700 ${
                              scanStage === 1 ? 'w-2/5 animate-pulse' : 'w-4/5 animate-pulse'
                            }`}
                          />
                        </div>
                        <div className="flex items-center gap-3 text-[10px] font-medium text-blue-700">
                          <span className={scanStage >= 1 ? 'font-bold text-blue-900' : ''}>
                            1. Optimize
                          </span>
                          <span
                            className={scanStage >= 2 ? 'font-bold text-blue-900' : 'opacity-60'}
                          >
                            2. Extract Rx
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {scanFile && (
                    <div className="lg:hidden">
                      <button
                        type="button"
                        onClick={() => setMobileViewerOpen((prev) => !prev)}
                        className="flex w-full items-center justify-between rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        <span>Inspect Original Scan (Zoom / Rotate)</span>
                        {mobileViewerOpen ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </button>
                      {mobileViewerOpen && (
                        <div className="mt-2">
                          <ScanViewer file={scanFile} />
                        </div>
                      )}
                    </div>
                  )}

                  {showReviewBanner && (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                      <div>
                        <span className="font-bold">Verification Required: </span>
                        {flaggedMedCount > 0 ? (
                          <span>
                            {flaggedMedCount} {flaggedMedCount === 1 ? 'item is' : 'items are'}{' '}
                            flagged as hard to read and need verification against the original scan.
                          </span>
                        ) : (
                          <span>
                            Overall scan confidence is low. Please verify every field against the
                            original scan.
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* Compact Clinical Safety Note */}
              <p className="text-[11px] leading-snug text-slate-500">
                Clinical safety reminder: always verify drug names, strengths, and dosages against
                the original prescription before dispensing.
              </p>

              {/* Section 4 — Patient & Clinical Form Grid */}
              <section className="space-y-3">
                <div className="grid grid-cols-12 gap-3">
                  <div className="col-span-6">
                    <label
                      htmlFor="patient-name"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600"
                    >
                      Patient Name
                    </label>
                    <input
                      id="patient-name"
                      type="text"
                      value={prescription.patient.name ?? ''}
                      onChange={(e) =>
                        setPrescription((prev) => ({
                          ...prev,
                          patient: { ...prev.patient, name: e.target.value || null },
                        }))
                      }
                      placeholder="Full Name"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>

                  <div className="col-span-3">
                    <label
                      htmlFor="patient-age-sex"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600"
                    >
                      Age / Sex
                    </label>
                    <input
                      id="patient-age-sex"
                      type="text"
                      value={prescription.patient.age_sex ?? ''}
                      onChange={(e) =>
                        setPrescription((prev) => ({
                          ...prev,
                          patient: { ...prev.patient, age_sex: e.target.value || null },
                        }))
                      }
                      placeholder="e.g. 34/M"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>

                  <div className="col-span-3">
                    <label
                      htmlFor="patient-date"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600"
                    >
                      Date
                    </label>
                    <input
                      id="patient-date"
                      type="text"
                      value={prescription.patient.date ?? ''}
                      onChange={(e) =>
                        setPrescription((prev) => ({
                          ...prev,
                          patient: { ...prev.patient, date: e.target.value || null },
                        }))
                      }
                      placeholder="YYYY-MM-DD"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="vitals-complaints"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600"
                    >
                      Vitals / Complaints
                    </label>
                    <input
                      id="vitals-complaints"
                      type="text"
                      value={prescription.clinical.vitals_and_complaints}
                      onChange={(e) =>
                        setPrescription((prev) => ({
                          ...prev,
                          clinical: { ...prev.clinical, vitals_and_complaints: e.target.value },
                        }))
                      }
                      placeholder="BP, Temp, Chief Complaints"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="diagnosis"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600"
                    >
                      Diagnosis
                    </label>
                    <input
                      id="diagnosis"
                      type="text"
                      value={prescription.clinical.diagnosis}
                      onChange={(e) =>
                        setPrescription((prev) => ({
                          ...prev,
                          clinical: { ...prev.clinical, diagnosis: e.target.value },
                        }))
                      }
                      placeholder="Clinical Diagnosis"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>
              </section>

              {/* Section 5 — Rx — Medications (Editable) */}
              <MedicationList
                medications={prescription.medications}
                onChange={(medications) => setPrescription((prev) => ({ ...prev, medications }))}
              />

              {/* Section 6 — Investigations Ordered */}
              <section className="space-y-2">
                <label
                  htmlFor="investigation-input"
                  className="block text-[11px] font-bold uppercase tracking-wider text-slate-600"
                >
                  Investigations Ordered
                </label>

                {prescription.investigations_ordered.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {prescription.investigations_ordered.map((inv, index) => (
                      <span
                        key={`${inv}-${index}`}
                        className="inline-flex items-center gap-1 rounded-full border border-slate-300 bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-800"
                      >
                        <span>{inv}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveInvestigation(index)}
                          aria-label={`Remove ${inv}`}
                          className="rounded-full p-0.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex gap-2">
                  <input
                    id="investigation-input"
                    type="text"
                    value={investigationInput}
                    onChange={(e) => setInvestigationInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddInvestigation();
                      }
                    }}
                    placeholder="Add test (e.g. HbA1c, Lipid profile)"
                    className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <button
                    type="button"
                    onClick={handleAddInvestigation}
                    className="shrink-0 rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Add
                  </button>
                </div>
              </section>

              {/* Section 7 — Advice & Follow-Up */}
              <section className="space-y-2">
                <h2 className="border-b border-slate-200 pb-2 text-sm font-bold text-slate-900">
                  Advice &amp; Follow-Up
                </h2>
                <textarea
                  ref={adviceTextareaRef}
                  rows={3}
                  value={prescription.advice_and_followup}
                  onChange={(e) =>
                    setPrescription((prev) => ({
                      ...prev,
                      advice_and_followup: e.target.value,
                    }))
                  }
                  placeholder={'Diabetic diet\nRBS monitoring at home'}
                  className="w-full resize-none overflow-hidden rounded-lg border border-slate-300 px-3 py-2 text-sm leading-relaxed focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </section>

              {/* Section 8 — Bottom Utility Row */}
              <section className="space-y-3 border-t border-slate-200 pt-4">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isSavingRecord}
                    onClick={() => void handleSaveRecord()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-slate-900 disabled:opacity-60"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>
                      {isSavingRecord
                        ? 'Saving...'
                        : activeRecordId !== null
                        ? `Save Record (#${activeRecordId})`
                        : 'Save Record'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('records');
                      bumpRecords();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <History className="h-3.5 w-3.5" />
                    <span>History</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowRawOcr((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <FileText className="h-3.5 w-3.5" />
                    <span>Raw OCR Text</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleClearForm}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-600 hover:border-red-300 hover:bg-red-50 hover:text-red-700 sm:ml-auto"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>Clear Form</span>
                  </button>
                </div>

                {showRawOcr && (
                  <div className="space-y-2 rounded-xl border border-slate-300 bg-slate-50 p-3 font-mono text-xs text-slate-800">
                    {hasRawOcr ? (
                      <>
                        {prescription.raw_transcription && (
                          <div>
                            <div className="mb-1 font-sans text-[10px] font-bold uppercase tracking-wider text-slate-500">
                              Raw Transcription
                            </div>
                            <pre className="whitespace-pre-wrap break-words leading-relaxed">
                              {prescription.raw_transcription}
                            </pre>
                          </div>
                        )}
                        {prescription.unclear_or_missed_notes.length > 0 && (
                          <div className="border-t border-slate-200 pt-2">
                            <div className="mb-1 font-sans text-[10px] font-bold uppercase tracking-wider text-amber-700">
                              Unclear or Missed Notes
                            </div>
                            <ul className="list-disc space-y-0.5 pl-4 text-amber-900">
                              {prescription.unclear_or_missed_notes.map((note, idx) => (
                                <li key={idx}>{note}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </>
                    ) : (
                      <span className="font-sans text-slate-500">
                        No raw OCR text available yet.
                      </span>
                    )}
                  </div>
                )}
              </section>
            </main>
          </div>
        ) : (
          /* VIEW 2: PAST RECORDS WORKSPACE (Mobile Drill-Down + PC Master-Detail) */
          <PastRecordsView
            refreshKey={recordsRefreshKey}
            onCopyToNewRx={handleCopyToNewRx}
            onEditRecord={handleEditHistoricalRecord}
            onNewBlankForPatient={handleNewBlankForPatient}
            onRecordsChanged={bumpRecords}
            onNotify={showToast}
          />
        )}
      </div>

      {/* Mobile-Native Fixed Bottom Tab Bar (no transform/filter on ancestors) */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200 bg-white/95 pb-[max(8px,env(safe-area-inset-bottom))] shadow-lg lg:hidden print:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-2 px-2 pt-1">
          <button
            type="button"
            aria-current={activeTab === 'editor' ? 'page' : undefined}
            onClick={() => setActiveTab('editor')}
            className={`flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-bold transition ${
              activeTab === 'editor'
                ? 'text-[#1e823b]'
                : 'text-slate-500 active:bg-slate-100'
            }`}
          >
            <ScanLine className="h-5 w-5" />
            <span>Scan / Rx</span>
          </button>

          <button
            type="button"
            aria-current={activeTab === 'records' ? 'page' : undefined}
            onClick={() => {
              setActiveTab('records');
              bumpRecords();
            }}
            className={`flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-bold transition ${
              activeTab === 'records'
                ? 'text-[#0d6efd]'
                : 'text-slate-500 active:bg-slate-100'
            }`}
          >
            <span className="relative inline-flex">
              <Users className="h-5 w-5" />
              {patientCount > 0 && (
                <span className="absolute -right-3 -top-1.5 min-w-[16px] rounded-full bg-[#0d6efd] px-1 text-center text-[9px] font-bold leading-4 text-white">
                  {patientCount}
                </span>
              )}
            </span>
            <span>Records</span>
          </button>
        </div>
      </nav>

      {/* Dedicated Print-Only Clinical Sheet */}
      <div className="hidden print:block">
        <PrintView prescription={prescription} />
      </div>
    </>
  );
}
