import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FormEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { AnimatePresence, MotionConfig, motion } from 'framer-motion';
import {
  AlertCircle,
  AlertTriangle,
  BookMarked,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileText,
  History,
  Info,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Phone,
  Printer,
  RotateCcw,
  Save,
  ScanLine,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Undo2,
  Users,
  X,
} from 'lucide-react';
import {
  ApiError,
  changePassword,
  extractPrescription,
  getCurrentUser,
  getHealthStatus,
  getPrintSettings,
  getSyncedTime,
  learnOcrCorrections,
  listPatients,
  logoutAccount,
  lookupPatientByPhone,
  savePrescription,
  savePrintSettings,
  setOnAuthRequired,
  updatePrescription,
} from './api/client';
import AuthScreen from './components/AuthScreen';
import CorrectionsModal from './components/CorrectionsModal';
import FollowUpDateBar from './components/FollowUpDateBar';
import MedicationList from './components/MedicationList';
import PastRecordsView from './components/PastRecordsView';
import PrintSettingsModal, { getPaperDimensionsMm } from './components/PrintSettingsModal';
import LetterheadPreview from './components/LetterheadPreview';
import PrintView from './components/PrintView';
import ScanViewer from './components/ScanViewer';
import SukhSaansMark from './components/SukhSaansMark';
import { useTheme } from './hooks/useTheme';
import {
  addDaysLocal,
  calculateFollowUpFromExisting,
  emptyFollowUp,
  formatLocalIsoDate,
  getSyncedTodayStr,
  parseFollowUpFromText,
  parseLocalDate,
  shiftOffSunday,
} from './utils/followUp';
import { compressPrescriptionImage, rotateImageFile } from './utils/imageCompress';
import {
  BUNDLED_TEMPLATE_URL,
  TEMPLATE_NONE_SENTINEL,
  deleteLetterheadTemplate,
  loadLetterheadTemplate,
  resolveActiveTemplateUrl,
  saveLetterheadTemplate,
} from './utils/templateStorage';
import {
  DEFAULT_PRINT_SETTINGS,
  createEmptyPrescription,
  type AppliedAutoFix,
  type FollowUpInfo,
  type HealthStatus,
  type OcrCorrectionInput,
  type PatientVisitsResponse,
  type PrescriptionExtractionResponse,
  type PrescriptionRecord,
  type PrintSettings,
  type UserPublic,
} from './types/prescription';

type ToastKind = 'success' | 'error' | 'info';
type AppTab = 'editor' | 'records';

interface ToastState {
  id: number;
  kind: ToastKind;
  message: string;
  onRetry?: () => void;
}

interface OcrBaseline {
  diagnosis: string;
  investigations: string[];
  medicationNames: string[];
  autoFixes: AppliedAutoFix[];
}

const SKIP_SUNDAYS_STORAGE_KEY = 'dococr_skip_sundays';

function readInitialSkipSundays(): boolean {
  try {
    const raw = localStorage.getItem(SKIP_SUNDAYS_STORAGE_KEY);
    if (raw === 'false') {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

function vibrateLight(): void {
  try {
    navigator.vibrate?.(10);
  } catch {
    // Ignore unsupported vibration API.
  }
}

function buildPdfFilenameTitle(
  prescription: PrescriptionExtractionResponse,
  testBox: boolean,
  fallbackDate: string
): string {
  if (testBox) {
    return 'Rx_Calibration_Test';
  }
  const rawName = (prescription.patient.name || prescription.patient.phone || 'Patient').trim();
  const safeSlug = rawName.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Patient';
  const visitDate = (prescription.patient.date || fallbackDate || 'Rx').replace(/[^0-9-]/g, '');
  return `Rx_${safeSlug}_${visitDate}`;
}

function formatApiErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.status) {
      case 0:
        return err.message || 'Network error: unable to reach the server.';
      case 400:
        return err.message || 'The scan request could not be processed.';
      case 401:
        return err.message || 'Please sign in to continue.';
      case 413:
        return err.message || 'Image is too large (maximum 15 MB).';
      case 422:
        return err.message || 'Could not read image or parse structured prescription output.';
      case 429:
        return err.message || 'Provider rate limit or quota exceeded. Please try again later.';
      case 503:
        return (
          err.message ||
          'Provider is temporarily overloaded (503). Tap Retry in a few seconds.'
        );
      case 504:
        return err.message || 'LLM provider timed out (504). Tap Retry in a moment.';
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
  const { preference: themePref, cycleTheme } = useTheme();

  // Authenticated account session state
  const [currentUser, setCurrentUser] = useState<UserPublic | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [registrationCodeRequired, setRegistrationCodeRequired] = useState(false);
  const [healthStatus, setHealthStatus] = useState<HealthStatus | null>(null);

  // Change-password modal state
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [currentPasswordInput, setCurrentPasswordInput] = useState('');
  const [newPasswordInput, setNewPasswordInput] = useState('');
  const [confirmNewPasswordInput, setConfirmNewPasswordInput] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  // Top-level navigation tab & menus
  const [activeTab, setActiveTab] = useState<AppTab>('editor');
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const [patientCount, setPatientCount] = useState<number>(0);
  const [recordsRefreshKey, setRecordsRefreshKey] = useState<number>(0);
  const [recordsInitialKey, setRecordsInitialKey] = useState<string | null>(null);
  const [phoneMatch, setPhoneMatch] = useState<PatientVisitsResponse | null>(null);

  // Scan state
  const [scanFile, setScanFile] = useState<File | null>(null);
  const [previewMode, setPreviewMode] = useState<'scanned' | 'letterhead'>('scanned');
  const [thumbnailUrl, setThumbnailUrl] = useState<string>('');
  const [useRearCamera, setUseRearCamera] = useState(true);
  const [lastScanTiming, setLastScanTiming] = useState<{
    totalMs: number;
    trace?: string;
    requestId?: string;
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

  // Google-synced time & Sunday-skip preference
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0);
  const [timeSource, setTimeSource] = useState<'google' | 'system'>('system');
  const [skipSundays, setSkipSundays] = useState<boolean>(readInitialSkipSundays);

  // Hybrid OCR Spelling Memory baseline + modal
  const [ocrBaseline, setOcrBaseline] = useState<OcrBaseline | null>(null);
  const [correctionsModalOpen, setCorrectionsModalOpen] = useState(false);

  // Custom Print / PDF Margin settings + IndexedDB letterhead template (with built-in fallback)
  const [printSettings, setPrintSettings] = useState<PrintSettings>(DEFAULT_PRINT_SETTINGS);
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [isSavingPrint, setIsSavingPrint] = useState(false);
  const [storedTemplateValue, setStoredTemplateValue] = useState<string | null>(null);
  const [bundledTemplateAvailable, setBundledTemplateAvailable] = useState(false);
  const [testBoxMode, setTestBoxMode] = useState(false);

  const letterheadDataUrl = resolveActiveTemplateUrl(
    storedTemplateValue,
    bundledTemplateAvailable
  );
  const usingBundledTemplate = Boolean(
    bundledTemplateAvailable && storedTemplateValue === null
  );

  const syncedTodayStr = getSyncedTodayStr(clockOffsetMs);

  // Investigations chip input
  const [investigationInput, setInvestigationInput] = useState('');

  // Raw OCR collapsible
  const [showRawOcr, setShowRawOcr] = useState(false);

  // Toast notifications (Framer Motion drag-to-dismiss)
  const [toast, setToast] = useState<ToastState | null>(null);

  // Horizontal swipe gesture between Editor <-> Records (scroll/pinch safe)
  const tabSwipeRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    blocked: boolean;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const vitalsTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const adviceTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);
  const isScanningRef = useRef(false);

  const showToast = useCallback((kind: ToastKind, message: string, onRetry?: () => void) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ id: Date.now(), kind, message, onRetry });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, onRetry ? 12000 : 5500);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const clearSessionState = useCallback(() => {
    setCurrentUser(null);
    setActiveTab('editor');
    setAccountMenuOpen(false);
    setPatientCount(0);
    setRecordsInitialKey(null);
    setPhoneMatch(null);
    setScanFile(null);
    setThumbnailUrl('');
    setLastScanTiming(null);
    setIsScanning(false);
    isScanningRef.current = false;
    setMobileViewerOpen(false);
    setPrescription(createEmptyPrescription());
    setActiveRecordId(null);
    setCopiedFromBanner(null);
    setOcrBaseline(null);
    setCorrectionsModalOpen(false);
    setPrintSettings(DEFAULT_PRINT_SETTINGS);
    setPrintModalOpen(false);
    setStoredTemplateValue(null);
    setTestBoxMode(false);
    setInvestigationInput('');
    setShowRawOcr(false);
    setPasswordModalOpen(false);
    setCurrentPasswordInput('');
    setNewPasswordInput('');
    setConfirmNewPasswordInput('');
    setPasswordError(null);
  }, []);

  // Register global AUTH_REQUIRED callback (triggered only on 401 with code === AUTH_REQUIRED)
  useEffect(() => {
    setOnAuthRequired(() => {
      clearSessionState();
      showToast('info', 'Please sign in to continue.');
    });
    return () => setOnAuthRequired(null);
  }, [clearSessionState, showToast]);

  const refreshPatientCount = useCallback(async () => {
    try {
      const groups = await listPatients();
      setPatientCount(groups.length);
    } catch {
      // Non-blocking badge refresh
    }
  }, []);

  const loadInitialSettings = useCallback(async () => {
    try {
      const savedPrint = await getPrintSettings().catch(() => DEFAULT_PRINT_SETTINGS);
      setPrintSettings(savedPrint);
      void refreshPatientCount();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED') {
        clearSessionState();
        return;
      }
      showToast('error', formatApiErrorMessage(err));
    }
  }, [showToast, refreshPatientCount, clearSessionState]);

  // Sync current time with Google HTTP Date header once on mount (fallback: local clock)
  useEffect(() => {
    let active = true;
    const syncClock = async () => {
      try {
        const res = await getSyncedTime();
        if (!active) {
          return;
        }
        if (res.source === 'google' && Number.isFinite(res.unix_ms)) {
          setClockOffsetMs(res.unix_ms - Date.now());
          setTimeSource('google');
        } else {
          setClockOffsetMs(0);
          setTimeSource('system');
        }
      } catch {
        if (active) {
          setClockOffsetMs(0);
          setTimeSource('system');
        }
      }
    };
    void syncClock();
    return () => {
      active = false;
    };
  }, []);

  // Probe whether built-in clinic pad template asset exists in frontend/public/
  useEffect(() => {
    let active = true;
    const probe = new Image();
    probe.onload = () => {
      if (active) {
        setBundledTemplateAvailable(true);
      }
    };
    probe.onerror = () => {
      if (active) {
        setBundledTemplateAvailable(false);
      }
    };
    probe.src = BUNDLED_TEMPLATE_URL;
    return () => {
      active = false;
    };
  }, []);

  // Load local letterhead template (or explicit "none" sentinel) from IndexedDB per user
  useEffect(() => {
    if (!currentUser) {
      setStoredTemplateValue(null);
      return;
    }
    let active = true;
    void loadLetterheadTemplate(currentUser.id).then((val) => {
      if (active) {
        setStoredTemplateValue(val);
      }
    });
    return () => {
      active = false;
    };
  }, [currentUser]);

  // Persist Skip Sundays toggle locally
  const handleSkipSundaysChange = useCallback((next: boolean) => {
    setSkipSundays(next);
    try {
      localStorage.setItem(SKIP_SUNDAYS_STORAGE_KEY, next ? 'true' : 'false');
    } catch {
      // Ignore storage access errors.
    }
    setPrescription((prev) => {
      const fu = prev.follow_up;
      if (!fu || (!fu.follow_up_date && !fu.interval_days)) {
        return prev;
      }
      if (fu.source === 'manual') {
        return prev;
      }
      return {
        ...prev,
        follow_up: calculateFollowUpFromExisting(prev, prev.patient.date, next),
      };
    });
  }, []);

  // Inject dynamic @page CSS matching user's print margins & paper size
  useEffect(() => {
    const styleId = 'dococr-print-page-style';
    let styleEl = document.getElementById(styleId) as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      document.head.appendChild(styleEl);
    }
    const dims = getPaperDimensionsMm(printSettings);
    const fullBleedBg = Boolean(
      !testBoxMode && printSettings.include_template_bg && letterheadDataUrl
    );
    const marginCss = fullBleedBg
      ? '0'
      : `${printSettings.margin_top_mm}mm ${printSettings.margin_right_mm}mm ${printSettings.margin_bottom_mm}mm ${printSettings.margin_left_mm}mm`;
    styleEl.textContent = `@page { size: ${dims.w}mm ${dims.h}mm; margin: ${marginCss}; }`;
  }, [printSettings, letterheadDataUrl, testBoxMode]);

  const triggerCleanPrint = useCallback(
    (isTestBox: boolean) => {
      setTestBoxMode(isTestBox);
      const originalTitle = document.title;
      document.title = buildPdfFilenameTitle(prescription, isTestBox, syncedTodayStr);
      let restored = false;
      const restore = () => {
        if (restored) {
          return;
        }
        restored = true;
        document.title = originalTitle;
        setTestBoxMode(false);
        window.removeEventListener('afterprint', restore);
      };
      window.addEventListener('afterprint', restore);
      window.setTimeout(() => {
        window.print();
        window.setTimeout(restore, 2000);
      }, 60);
    },
    [prescription, syncedTodayStr]
  );

  const handleSavePrintSettings = async (next: PrintSettings): Promise<boolean> => {
    setIsSavingPrint(true);
    try {
      const saved = await savePrintSettings(next);
      setPrintSettings(saved);
      vibrateLight();
      showToast('success', 'Print margins & pad settings saved.');
      return true;
    } catch (err) {
      showToast('error', formatApiErrorMessage(err));
      return false;
    } finally {
      setIsSavingPrint(false);
    }
  };

  const handleSaveAndPrint = async (next: PrintSettings) => {
    const ok = await handleSavePrintSettings(next);
    if (ok) {
      setPrintModalOpen(false);
      triggerCleanPrint(false);
    }
  };

  const handlePrintTestBox = async (next: PrintSettings) => {
    setPrintSettings(next);
    triggerCleanPrint(true);
  };

  const handleUploadLetterhead = async (dataUrl: string) => {
    setStoredTemplateValue(dataUrl);
    if (currentUser) {
      await saveLetterheadTemplate(currentUser.id, dataUrl);
    }
    showToast('success', 'Letterhead guide saved locally for alignment.');
  };

  const handleUseBuiltInTemplate = async () => {
    setStoredTemplateValue(null);
    if (currentUser) {
      await deleteLetterheadTemplate(currentUser.id);
    }
    showToast('info', 'Switched to built-in clinic pad template.');
  };

  const handleRemoveLetterhead = async () => {
    setStoredTemplateValue(TEMPLATE_NONE_SENTINEL);
    if (currentUser) {
      await saveLetterheadTemplate(currentUser.id, TEMPLATE_NONE_SENTINEL);
    }
    setPrintSettings((prev) => ({ ...prev, include_template_bg: false }));
    showToast('info', 'Letterhead guide removed.');
  };

  const runBootCheck = useCallback(async () => {
    setAuthChecking(true);
    setBootError(null);
    try {
      let health: HealthStatus | null = null;
      try {
        health = await getHealthStatus();
        setHealthStatus(health);
        setRegistrationCodeRequired(
          health.registration_code_required === undefined
            ? true
            : Boolean(health.registration_code_required)
        );
      } catch {
        setHealthStatus(null);
      }

      const healthReady = Boolean(health && (health.ready ?? health.status === 'ok'));
      if (health && !healthReady) {
        return;
      }

      const user = await getCurrentUser();
      if (user) {
        setCurrentUser(user);
        await loadInitialSettings();
      }
    } catch (err) {
      setBootError(formatApiErrorMessage(err));
    } finally {
      setAuthChecking(false);
    }
  }, [loadInitialSettings]);

  // Check health metadata + existing session cookie on mount
  useEffect(() => {
    void runBootCheck();
  }, [runBootCheck]);

  const handleAuthenticated = useCallback(
    (user: UserPublic) => {
      setCurrentUser(user);
      setActiveTab('editor');
      setRecordsRefreshKey((prev) => prev + 1);
      vibrateLight();
      void loadInitialSettings();
      showToast('success', `Signed in as ${user.display_name || user.username}.`);
    },
    [loadInitialSettings, showToast]
  );

  const handleLogout = async () => {
    try {
      await logoutAccount();
    } catch {
      // Wipe local state even if server request fails.
    }
    clearSessionState();
    showToast('info', 'Signed out.');
  };

  const handleChangePasswordSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPasswordError(null);
    if (!currentPasswordInput) {
      setPasswordError('Enter your current password.');
      return;
    }
    if (newPasswordInput.length < 8) {
      setPasswordError('New password must be at least 8 characters.');
      return;
    }
    if (newPasswordInput !== confirmNewPasswordInput) {
      setPasswordError('New passwords do not match.');
      return;
    }
    setIsChangingPassword(true);
    try {
      const updated = await changePassword({
        current_password: currentPasswordInput,
        new_password: newPasswordInput,
      });
      setCurrentUser(updated);
      setPasswordModalOpen(false);
      setCurrentPasswordInput('');
      setNewPasswordInput('');
      setConfirmNewPasswordInput('');
      vibrateLight();
      showToast('success', 'Password updated. Other sessions have been signed out.');
    } catch (err) {
      setPasswordError(formatApiErrorMessage(err));
    } finally {
      setIsChangingPassword(false);
    }
  };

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

  // Auto-resize Vitals / Complaints textarea
  useEffect(() => {
    const el = vitalsTextareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, 62)}px`;
  }, [prescription.clinical.vitals_and_complaints, activeTab]);

  // Auto-resize Advice & Follow-Up textarea
  useEffect(() => {
    const el = adviceTextareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, 84)}px`;
  }, [prescription.advice_and_followup, activeTab]);

  // Debounced instant phone-number lookup while typing in Editor
  useEffect(() => {
    if (!currentUser || activeTab !== 'editor' || isScanning) {
      return;
    }
    const rawPhone = prescription.patient.phone ?? '';
    const digits = rawPhone.replace(/\D+/g, '');
    if (digits.length < 10) {
      setPhoneMatch(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const found = await lookupPatientByPhone(rawPhone);
          if (!cancelled) {
            setPhoneMatch(found);
          }
        } catch {
          if (!cancelled) {
            setPhoneMatch(null);
          }
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [prescription.patient.phone, currentUser, activeTab, isScanning]);

  // Close account menu on outside click & close modals on Escape
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (
        accountMenuOpen &&
        accountMenuRef.current &&
        !accountMenuRef.current.contains(event.target as Node)
      ) {
        setAccountMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAccountMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [accountMenuOpen]);

  const runExtraction = useCallback(
    async (file: File) => {
      if (isScanningRef.current) {
        return;
      }
      if (
        !file.type.startsWith('image/') &&
        !/\.(heic|heif|png|jpe?g|webp|bmp|tiff?)$/i.test(file.name)
      ) {
        showToast('error', 'Please select a valid prescription image file.');
        return;
      }

      isScanningRef.current = true;
      setActiveTab('editor');
      setScanFile(file);
      setIsScanning(true);
      setScanStage(1);
      setActiveRecordId(null);
      setCopiedFromBanner(null);
      setLastScanTiming(null);

      const startedAt = performance.now();
      try {
        const compressedFile = await compressPrescriptionImage(file, 'deep');
        setScanStage(2);
        const { data: extracted, meta } = await extractPrescription(compressedFile, {
          read_mode: 'deep',
        });
        const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
        setLastScanTiming({
          totalMs,
          trace: meta.trace,
          requestId: meta.requestId,
        });

        const baseDateForFu =
          extracted.patient.date && parseLocalDate(extracted.patient.date)
            ? extracted.patient.date
            : syncedTodayStr;
        const computedFollowUp = calculateFollowUpFromExisting(
          extracted,
          baseDateForFu,
          skipSundays
        );
        const nextRx: PrescriptionExtractionResponse = {
          ...extracted,
          follow_up: computedFollowUp,
          applied_auto_fixes: extracted.applied_auto_fixes ?? [],
        };
        setPrescription(nextRx);
        setOcrBaseline({
          diagnosis: nextRx.clinical.diagnosis,
          investigations: [...nextRx.investigations_ordered],
          medicationNames: nextRx.medications.map((m) => m.name),
          autoFixes: [...(nextRx.applied_auto_fixes ?? [])],
        });
        vibrateLight();
        const flaggedCount = nextRx.medications.filter(
          (med) => med.needs_review || med.confidence === 'low'
        ).length;
        const autoFixCount = (nextRx.applied_auto_fixes ?? []).length;
        const autoFixNote =
          autoFixCount > 0
            ? ` · Auto-fixed ${autoFixCount} spelling${autoFixCount === 1 ? '' : 's'}`
            : '';
        if (flaggedCount > 0 || nextRx.overall_confidence === 'low') {
          showToast(
            'info',
            `Prescription scanned. Please review ${flaggedCount || 'flagged'} item${flaggedCount === 1 ? '' : 's'} against the original scan${autoFixNote}.`
          );
        } else {
          showToast('success', `Prescription extracted successfully${autoFixNote}.`);
        }
      } catch (err) {
        const scanUnavailable = err instanceof ApiError && err.status === 503;
        const retryable = err instanceof ApiError && (err.status === 503 || err.status === 504);
        showToast(
          'error',
          scanUnavailable ? 'Scanning service temporarily unavailable' : formatApiErrorMessage(err),
          retryable
            ? () => {
                dismissToast();
                void runExtraction(file);
              }
            : undefined
        );
      } finally {
        isScanningRef.current = false;
        setIsScanning(false);
      }
    },
    [showToast, dismissToast, syncedTodayStr, skipSundays]
  );

  const handleRescanRotated = useCallback(
    async (degrees: number) => {
      if (!scanFile || isScanningRef.current) {
        return;
      }
      try {
        const rotated = await rotateImageFile(scanFile, degrees);
        await runExtraction(rotated);
      } catch (err) {
        showToast(
          'error',
          err instanceof Error ? err.message : 'Unable to rotate image for re-scan.'
        );
      }
    },
    [scanFile, runExtraction, showToast]
  );

  // Global Ctrl+V / Cmd+V clipboard image paste listener
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (!currentUser || passwordModalOpen || isScanningRef.current) {
        return;
      }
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
  }, [runExtraction, currentUser, passwordModalOpen]);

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

  const handleUndoMedAutoFix = (medIndex: number, originalText: string) => {
    setPrescription((prev) => ({
      ...prev,
      medications: prev.medications.map((m, idx) =>
        idx === medIndex ? { ...m, name: originalText } : m
      ),
      applied_auto_fixes: (prev.applied_auto_fixes ?? []).filter(
        (f) => !(f.field_type === 'medication' && f.target_index === medIndex)
      ),
    }));
    // Update baseline so undoing an auto-fix does not re-learn the wrong spelling
    setOcrBaseline((prev) =>
      prev
        ? {
            ...prev,
            medicationNames: prev.medicationNames.map((n, idx) =>
              idx === medIndex ? originalText : n
            ),
            autoFixes: prev.autoFixes.filter(
              (f) => !(f.field_type === 'medication' && f.target_index === medIndex)
            ),
          }
        : null
    );
  };

  const handleUndoDiagnosisAutoFix = (originalText: string) => {
    setPrescription((prev) => ({
      ...prev,
      clinical: { ...prev.clinical, diagnosis: originalText },
      applied_auto_fixes: (prev.applied_auto_fixes ?? []).filter(
        (f) => f.field_type !== 'diagnosis'
      ),
    }));
    setOcrBaseline((prev) =>
      prev
        ? {
            ...prev,
            diagnosis: originalText,
            autoFixes: prev.autoFixes.filter((f) => f.field_type !== 'diagnosis'),
          }
        : null
    );
  };

  const handleUndoInvestigationAutoFix = (invIndex: number, originalText: string) => {
    setPrescription((prev) => ({
      ...prev,
      investigations_ordered: prev.investigations_ordered.map((inv, idx) =>
        idx === invIndex ? originalText : inv
      ),
      applied_auto_fixes: (prev.applied_auto_fixes ?? []).filter(
        (f) => !(f.field_type === 'investigation' && f.target_index === invIndex)
      ),
    }));
    setOcrBaseline((prev) =>
      prev
        ? {
            ...prev,
            investigations: prev.investigations.map((inv, idx) =>
              idx === invIndex ? originalText : inv
            ),
            autoFixes: prev.autoFixes.filter(
              (f) => !(f.field_type === 'investigation' && f.target_index === invIndex)
            ),
          }
        : null
    );
  };

  const handleAdviceChange = (nextAdvice: string) => {
    setPrescription((prev) => {
      const currentFu = prev.follow_up ?? emptyFollowUp();
      // Preserve manually picked dates untouched
      if (currentFu.source === 'manual') {
        return { ...prev, advice_and_followup: nextAdvice };
      }
      const parsed = parseFollowUpFromText(nextAdvice);
      const baseDate = parseLocalDate(prev.patient.date) ?? parseLocalDate(syncedTodayStr) ?? new Date();
      let nextFu: FollowUpInfo = { ...currentFu };

      if (parsed.explicitDate) {
        const exp = parseLocalDate(parsed.explicitDate);
        if (exp) {
          const shifted = shiftOffSunday(exp, skipSundays);
          nextFu = {
            ...currentFu,
            interval_days: null,
            interval_label: null,
            follow_up_date: formatLocalIsoDate(shifted.date),
            source: 'extracted',
            sunday_adjusted: shifted.adjusted,
          };
        }
      } else if (parsed.intervalDays && parsed.intervalDays >= 1) {
        const target = addDaysLocal(baseDate, parsed.intervalDays);
        const shifted = shiftOffSunday(target, skipSundays);
        nextFu = {
          ...currentFu,
          interval_days: parsed.intervalDays,
          interval_label: parsed.intervalLabel,
          follow_up_date: formatLocalIsoDate(shifted.date),
          source: 'extracted',
          sunday_adjusted: shifted.adjusted,
        };
      } else if (currentFu.source === 'extracted') {
        // User deleted the explicit follow-up phrase from the textarea
        nextFu = emptyFollowUp();
      }
      return {
        ...prev,
        advice_and_followup: nextAdvice,
        follow_up: nextFu,
      };
    });
  };

  const handlePatientDateChange = (rawDate: string) => {
    const cleaned = rawDate || null;
    setPrescription((prev) => {
      const fu = prev.follow_up ?? emptyFollowUp();
      if (fu.source === 'extracted' && fu.interval_days && fu.interval_days >= 1) {
        const base = parseLocalDate(cleaned) ?? parseLocalDate(syncedTodayStr) ?? new Date();
        const shifted = shiftOffSunday(addDaysLocal(base, fu.interval_days), skipSundays);
        return {
          ...prev,
          patient: { ...prev.patient, date: cleaned },
          follow_up: {
            ...fu,
            follow_up_date: formatLocalIsoDate(shifted.date),
            sunday_adjusted: shifted.adjusted,
          },
        };
      }
      return {
        ...prev,
        patient: { ...prev.patient, date: cleaned },
      };
    });
  };

  const handleSaveRecord = async () => {
    setIsSavingRecord(true);
    const hasPhone = Boolean((prescription.patient.phone ?? '').replace(/\D+/g, '').length >= 7);

    // Strip ephemeral applied_auto_fixes before persisting
    const cleanPayload: PrescriptionExtractionResponse = {
      ...prescription,
      applied_auto_fixes: [],
    };

    try {
      let learnedNote = '';
      if (ocrBaseline) {
        const diffs: OcrCorrectionInput[] = [];
        // Diff medications
        ocrBaseline.medicationNames.forEach((origName, idx) => {
          const currentName = (prescription.medications[idx]?.name ?? '').trim();
          const wasAutoFixed = ocrBaseline.autoFixes.some(
            (f) => f.field_type === 'medication' && f.target_index === idx
          );
          if (
            !wasAutoFixed &&
            origName.trim().length >= 2 &&
            currentName.length >= 2 &&
            origName.trim().toUpperCase() !== '[ILLEGIBLE]' &&
            origName.trim().toLowerCase() !== currentName.toLowerCase()
          ) {
            diffs.push({
              field_type: 'medication',
              wrong_text: origName.trim(),
              corrected_text: currentName,
            });
          }
        });
        // Diff diagnosis
        const origDx = ocrBaseline.diagnosis.trim();
        const currDx = prescription.clinical.diagnosis.trim();
        const dxAutoFixed = ocrBaseline.autoFixes.some((f) => f.field_type === 'diagnosis');
        if (
          !dxAutoFixed &&
          origDx.length >= 2 &&
          currDx.length >= 2 &&
          origDx.toUpperCase() !== '[ILLEGIBLE]' &&
          origDx.toLowerCase() !== currDx.toLowerCase()
        ) {
          diffs.push({
            field_type: 'diagnosis',
            wrong_text: origDx,
            corrected_text: currDx,
          });
        }
        // Diff investigations
        ocrBaseline.investigations.forEach((origInv, idx) => {
          const currInv = (prescription.investigations_ordered[idx] ?? '').trim();
          const invAutoFixed = ocrBaseline.autoFixes.some(
            (f) => f.field_type === 'investigation' && f.target_index === idx
          );
          if (
            !invAutoFixed &&
            origInv.trim().length >= 2 &&
            currInv.length >= 2 &&
            origInv.trim().toLowerCase() !== currInv.toLowerCase()
          ) {
            diffs.push({
              field_type: 'investigation',
              wrong_text: origInv.trim(),
              corrected_text: currInv,
            });
          }
        });

        if (diffs.length > 0) {
          try {
            const learned = await learnOcrCorrections({ corrections: diffs });
            if (learned.learned_count > 0) {
              learnedNote = ` · Learned ${learned.learned_count} spelling ${
                learned.learned_count === 1 ? 'fix' : 'fixes'
              }`;
            }
          } catch {
            // Non-blocking learning call
          }
        }
      }

      if (activeRecordId !== null) {
        const updated = await updatePrescription(activeRecordId, cleanPayload);
        setPrescription({ ...updated, applied_auto_fixes: [] });
        setOcrBaseline(null);
        showToast(
          hasPhone ? 'success' : 'info',
          hasPhone
            ? `Updated prescription record #${updated.id}${learnedNote}.`
            : `Updated #${updated.id} without phone number${learnedNote}.`
        );
      } else {
        const created = await savePrescription(cleanPayload);
        setActiveRecordId(created.id);
        setPrescription({ ...created, applied_auto_fixes: [] });
        setOcrBaseline(null);
        setCopiedFromBanner(null);
        showToast(
          hasPhone ? 'success' : 'info',
          hasPhone
            ? `Saved prescription record #${created.id}${learnedNote}.`
            : `Saved without phone number — add a phone number for easier lookup${learnedNote}.`
        );
      }
      vibrateLight();
      bumpRecords();
    } catch (err) {
      showToast('error', formatApiErrorMessage(err));
    } finally {
      setIsSavingRecord(false);
    }
  };

  const handleNewVisitFromLatest = useCallback(
    (latestVisit: PrescriptionRecord) => {
      const today = syncedTodayStr;
      const sourceLabel =
        latestVisit.patient.name?.trim() ||
        latestVisit.patient.phone?.trim() ||
        'Unnamed Patient';
      const sourceDate =
        latestVisit.patient.date?.trim() ||
        (latestVisit.updated_at ? latestVisit.updated_at.slice(0, 10) : 'last visit');

      // Recalculate follow-up from today ONLY if previous visit had an explicit interval (NO guessing)
      let nextFollowUp = emptyFollowUp();
      const prevInterval = latestVisit.follow_up?.interval_days;
      if (prevInterval && prevInterval >= 1 && prevInterval <= 365) {
        const base = parseLocalDate(today) ?? new Date();
        const shifted = shiftOffSunday(addDaysLocal(base, prevInterval), skipSundays);
        nextFollowUp = {
          interval_days: prevInterval,
          interval_label: latestVisit.follow_up?.interval_label ?? `After ${prevInterval} days`,
          follow_up_date: formatLocalIsoDate(shifted.date),
          notes: latestVisit.follow_up?.notes ?? null,
          source: 'extracted',
          sunday_adjusted: shifted.adjusted,
        };
      } else {
        const parsed = parseFollowUpFromText(latestVisit.advice_and_followup);
        if (parsed.intervalDays && parsed.intervalDays >= 1) {
          const base = parseLocalDate(today) ?? new Date();
          const shifted = shiftOffSunday(addDaysLocal(base, parsed.intervalDays), skipSundays);
          nextFollowUp = {
            interval_days: parsed.intervalDays,
            interval_label: parsed.intervalLabel,
            follow_up_date: formatLocalIsoDate(shifted.date),
            notes: latestVisit.follow_up?.notes ?? null,
            source: 'extracted',
            sunday_adjusted: shifted.adjusted,
          };
        }
      }

      setPrescription({
        raw_transcription: '',
        overall_confidence: 'high',
        doctor_info: { ...latestVisit.doctor_info },
        patient: {
          phone: latestVisit.patient.phone ?? null,
          name: latestVisit.patient.name,
          age_sex: latestVisit.patient.age_sex,
          date: today,
        },
        clinical: {
          vitals_and_complaints: latestVisit.clinical.vitals_and_complaints,
          diagnosis: latestVisit.clinical.diagnosis,
        },
        medications: latestVisit.medications.map((med) => ({
          ...med,
          needs_review: false,
          uncertainty_note: null,
        })),
        investigations_ordered: [...latestVisit.investigations_ordered],
        advice_and_followup: latestVisit.advice_and_followup,
        follow_up: nextFollowUp,
        unclear_or_missed_notes: [],
        applied_auto_fixes: [],
      });
      setActiveRecordId(null);
      setOcrBaseline(null);
      setScanFile(null);
      setMobileViewerOpen(false);
      setShowRawOcr(false);
      setLastScanTiming(null);
      setCopiedFromBanner(
        `New Visit for ${sourceLabel} — copied from last visit (${sourceDate}) including diagnosis & Rx. Saving creates a new visit.`
      );
      setActiveTab('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      vibrateLight();
      showToast('success', 'Started new visit copied from most recent prescription.');
    },
    [syncedTodayStr, skipSundays, showToast]
  );

  const handleCopyToNewRx = useCallback(
    (visit: PrescriptionRecord, mode: 'all' | 'meds_and_dx') => {
      const today = syncedTodayStr;
      const copiedMeds = visit.medications.map((med) => ({
        ...med,
        needs_review: false,
        uncertainty_note: null,
      }));
      const sourcePatient = visit.patient.name?.trim() || 'Unnamed Patient';
      const sourceDate =
        visit.patient.date?.trim() ||
        (visit.updated_at ? visit.updated_at.slice(0, 10) : 'past visit');

      setPrescription({
        raw_transcription: '',
        overall_confidence: 'high',
        doctor_info:
          mode === 'all'
            ? { ...visit.doctor_info }
            : { doctor_name: null, clinic_name: null, registration_no: null },
        patient: {
          phone: visit.patient.phone ?? null,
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
        follow_up: emptyFollowUp(),
        unclear_or_missed_notes: [],
        applied_auto_fixes: [],
      });

      setActiveRecordId(null);
      setOcrBaseline(null);
      setScanFile(null);
      setMobileViewerOpen(false);
      setShowRawOcr(false);
      setLastScanTiming(null);
      setCopiedFromBanner(
        `Copied from ${sourcePatient}'s visit on ${sourceDate} — editing as a NEW prescription (won't overwrite original)`
      );
      setActiveTab('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      vibrateLight();
      showToast(
        'success',
        mode === 'all'
          ? 'Copied full prescription into a new draft.'
          : 'Copied medications & diagnosis into a new draft.'
      );
    },
    [showToast, syncedTodayStr]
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
        follow_up: visit.follow_up ? { ...visit.follow_up } : emptyFollowUp(),
        unclear_or_missed_notes: [...visit.unclear_or_missed_notes],
        applied_auto_fixes: [],
      });
      setActiveRecordId(visit.id);
      setOcrBaseline(null);
      setScanFile(null);
      setCopiedFromBanner(null);
      setLastScanTiming(null);
      setMobileViewerOpen(false);
      setActiveTab('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast('info', `Loaded prescription record #${visit.id} for editing.`);
    },
    [showToast]
  );

  const handleNewBlankForPatient = useCallback(
    (phone: string | null, patientName: string, ageSex: string | null) => {
      const blank = createEmptyPrescription();
      blank.patient = {
        phone: phone?.trim() || null,
        name: patientName.trim() || null,
        age_sex: ageSex,
        date: syncedTodayStr,
      };
      setPrescription(blank);
      setActiveRecordId(null);
      setOcrBaseline(null);
      setScanFile(null);
      setCopiedFromBanner(null);
      setLastScanTiming(null);
      setInvestigationInput('');
      setShowRawOcr(false);
      setMobileViewerOpen(false);
      setActiveTab('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast('info', 'Started a new blank prescription.');
    },
    [showToast, syncedTodayStr]
  );

  const handleClearForm = () => {
    setPrescription(createEmptyPrescription());
    setActiveRecordId(null);
    setOcrBaseline(null);
    setScanFile(null);
    setCopiedFromBanner(null);
    setLastScanTiming(null);
    setPhoneMatch(null);
    setInvestigationInput('');
    setShowRawOcr(false);
    setMobileViewerOpen(false);
    showToast('info', 'Form cleared.');
  };

  const handleWorkspaceTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) {
      tabSwipeRef.current = null;
      return;
    }
    const target = event.target as HTMLElement | null;
    // Never hijack touches inside inputs, textareas, selects, ScanViewer zoom stage, or horizontal scroll tables
    const blocked = Boolean(
      target?.closest(
        'input, textarea, select, [data-swipe-ignore="true"], .overflow-x-auto, [role="dialog"]'
      )
    );
    tabSwipeRef.current = {
      startX: event.touches[0].clientX,
      startY: event.touches[0].clientY,
      startTime: Date.now(),
      blocked,
    };
  };

  const handleWorkspaceTouchEnd = (event: ReactTouchEvent<HTMLDivElement>) => {
    const start = tabSwipeRef.current;
    tabSwipeRef.current = null;
    if (!start || start.blocked || event.changedTouches.length === 0) {
      return;
    }
    const dx = event.changedTouches[0].clientX - start.startX;
    const dy = event.changedTouches[0].clientY - start.startY;
    const dt = Math.max(1, Date.now() - start.startTime);
    const isStrongHorizontal = Math.abs(dx) > 85 && Math.abs(dx) > Math.abs(dy) * 1.8 && dt < 650;
    if (!isStrongHorizontal) {
      return;
    }
    // Swipe left on Editor -> go to Records; swipe right on Records -> back to Editor (only if mobile detail isn't open)
    if (activeTab === 'editor' && dx < 0) {
      vibrateLight();
      setActiveTab('records');
      bumpRecords();
    } else if (activeTab === 'records' && dx > 0) {
      const mobileDetailOpen = Boolean(document.querySelector('[data-mobile-detail-open="true"]'));
      if (!mobileDetailOpen) {
        vibrateLight();
        setActiveTab('editor');
      }
    }
  };

  const ThemeIcon = themePref === 'dark' ? Moon : themePref === 'light' ? Sun : Monitor;
  const themeLabel =
    themePref === 'dark' ? 'Dark' : themePref === 'light' ? 'Light' : 'System';

  const flaggedMedCount = prescription.medications.filter(
    (med) => med.needs_review || med.confidence === 'low'
  ).length;
  const showReviewBanner = prescription.overall_confidence === 'low' || flaggedMedCount > 0;
  const hasRawOcr =
    Boolean(prescription.raw_transcription.trim()) ||
    prescription.unclear_or_missed_notes.length > 0;

  if (authChecking) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-canvas-bg text-eucalyptus dark:bg-forest-ink dark:text-soft-sage">
        <div className="flex h-10 w-10 animate-pulse items-center justify-center rounded-xl bg-dark-pine text-mint-mist shadow-sm">
          <SukhSaansMark size={20} />
        </div>
        <p className="text-xs font-medium">Checking session...</p>
      </div>
    );
  }

  if (healthStatus && !(healthStatus.ready ?? healthStatus.status === 'ok')) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-canvas-bg px-4 py-8 text-forest-ink dark:bg-forest-ink dark:text-mint-mist">
        <div className="w-full max-w-md space-y-4 rounded-xl border border-red-200 bg-crisp-white p-6 shadow-lg dark:border-red-500/30 dark:bg-dark-pine">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-600 text-white">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold text-forest-ink dark:text-mint-mist">
                Deployment Blocked — Missing Required Server Setup
              </h1>
              <p className="mt-0.5 text-xs text-eucalyptus dark:text-soft-sage">
                Production refuses to fall back to temporary storage so patient records &amp; accounts are never lost.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg border border-border-sage bg-canvas-bg px-2.5 py-2 dark:border-eucalyptus dark:bg-deep-evergreen">
              <div className="text-[10px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                Environment
              </div>
              <div className="font-semibold capitalize text-forest-ink dark:text-mint-mist">
                {healthStatus.environment ?? 'production'}
              </div>
            </div>
            <div className="rounded-lg border border-border-sage bg-canvas-bg px-2.5 py-2 dark:border-eucalyptus dark:bg-deep-evergreen">
              <div className="text-[10px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                Database Mode
              </div>
              <div
                className={`font-semibold capitalize ${
                  healthStatus.db_mode === 'unconfigured' || !healthStatus.db_mode
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-eucalyptus dark:text-soft-sage'
                }`}
              >
                {healthStatus.db_mode ?? 'unavailable'}
              </div>
            </div>
            <div className="rounded-lg border border-border-sage bg-canvas-bg px-2.5 py-2 dark:border-eucalyptus dark:bg-deep-evergreen">
              <div className="text-[10px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                DB Ready
              </div>
              <div
                className={`font-semibold ${
                  healthStatus.db_ready
                    ? 'text-eucalyptus dark:text-soft-sage'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {healthStatus.db_ready ? 'Connected' : 'Disconnected'}
              </div>
            </div>
            <div className="rounded-lg border border-border-sage bg-canvas-bg px-2.5 py-2 dark:border-eucalyptus dark:bg-deep-evergreen">
              <div className="text-[10px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                Encryption Key
              </div>
              <div
                className={`font-semibold capitalize ${
                  healthStatus.fernet_source === 'missing' || !healthStatus.fernet_source
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-eucalyptus dark:text-soft-sage'
                }`}
              >
                {healthStatus.fernet_source ?? 'unavailable'}
              </div>
            </div>
          </div>

          {(healthStatus.missing_requirements?.length ?? 0) > 0 && (
            <div className="space-y-1.5 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-900 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-200">
              <div className="font-semibold">Missing Requirements:</div>
              <ul className="list-disc space-y-1 pl-4 font-mono text-[11px]">
                {(healthStatus.missing_requirements ?? []).map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {healthStatus.db_error && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-200">
              <span className="font-semibold">Database Error: </span>
              <span className="font-mono text-[11px]">{healthStatus.db_error}</span>
            </div>
          )}

          <p className="text-xs leading-relaxed text-eucalyptus dark:text-soft-sage">
            Add these in <span className="font-medium text-forest-ink dark:text-mint-mist">Vercel → Project Settings → Environment Variables (Production)</span>, then <span className="font-medium text-forest-ink dark:text-mint-mist">Redeploy</span>.
          </p>

          <button
            type="button"
            onClick={() => void runBootCheck()}
            className="inline-flex min-h-[42px] w-full items-center justify-center rounded-lg bg-dark-pine px-4 text-sm font-medium text-mint-mist transition hover:bg-eucalyptus"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (bootError && !currentUser) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-canvas-bg px-4 text-center text-forest-ink dark:bg-forest-ink dark:text-mint-mist">
        <div className="w-full max-w-sm space-y-3 rounded-xl border border-border-sage bg-crisp-white p-6 shadow-xs dark:border-eucalyptus/80 dark:bg-dark-pine">
          <AlertCircle className="mx-auto h-8 w-8 text-amber-500" />
          <h1 className="text-base font-semibold">Connection issue</h1>
          <p className="text-xs leading-relaxed text-eucalyptus dark:text-soft-sage">
            {bootError}
          </p>
          <button
            type="button"
            onClick={() => void runBootCheck()}
            className="inline-flex min-h-[42px] w-full items-center justify-center rounded-lg bg-dark-pine px-4 text-sm font-medium text-mint-mist transition hover:bg-eucalyptus"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <AuthScreen
        registrationCodeRequired={registrationCodeRequired}
        themePref={themePref}
        onCycleTheme={cycleTheme}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  const accountLabel = currentUser.display_name?.trim() || `@${currentUser.username}`;
  const accountInitials = (() => {
    const source = (currentUser.display_name || currentUser.username || '').trim();
    const parts = source.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
    }
    return source.slice(0, 2).toUpperCase() || 'SS';
  })();
  const accountShortName = accountLabel.replace(/^@/, '').split(/\s+/)[0] || accountLabel;
  return (
    <MotionConfig reducedMotion="user">
      <div
        onTouchStart={handleWorkspaceTouchStart}
        onTouchEnd={handleWorkspaceTouchEnd}
        className="min-h-dvh w-full max-w-full overflow-x-clip bg-canvas-bg pb-[calc(6.5rem+env(safe-area-inset-bottom))] text-forest-ink min-[680px]:pb-8 dark:bg-forest-ink dark:text-mint-mist print:hidden"
      >
        <header className="sticky top-0 z-30 w-full border-b border-border-sage bg-crisp-white/85 backdrop-blur-md transition-colors duration-200 dark:border-eucalyptus dark:bg-dark-pine/85">
          <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-3 px-4 min-[680px]:gap-4 min-[680px]:px-5">
            <div className="flex shrink-0 items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-dark-pine text-mint-mist dark:bg-mint-mist dark:text-forest-ink">
                <SukhSaansMark size={20} />
              </div>
              <span className="font-serif text-[22px] leading-none tracking-tight text-forest-ink min-[680px]:text-[26px] dark:text-mint-mist">
                SukhSaans
              </span>
            </div>

            <nav
              aria-label="Workspace views"
              className="hidden items-center gap-1 rounded-full border border-border-sage bg-canvas-bg p-1 min-[680px]:flex dark:border-eucalyptus dark:bg-forest-ink"
            >
              <button
                type="button"
                aria-current={activeTab === 'editor' ? 'page' : undefined}
                onClick={() => setActiveTab('editor')}
                className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-semibold transition-colors duration-150 lg:px-4 ${
                  activeTab === 'editor'
                    ? 'bg-dark-pine text-mint-mist dark:bg-mint-mist dark:text-forest-ink'
                    : 'text-eucalyptus hover:bg-mint-mist/50 hover:text-forest-ink dark:text-soft-sage dark:hover:bg-deep-evergreen dark:hover:text-mint-mist'
                }`}
              >
                <FileText className="h-4 w-4" />
                <span>Editor</span>
              </button>
              <button
                type="button"
                aria-current={activeTab === 'records' ? 'page' : undefined}
                onClick={() => {
                  setActiveTab('records');
                  bumpRecords();
                }}
                className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-semibold transition-colors duration-150 lg:px-4 ${
                  activeTab === 'records'
                    ? 'bg-dark-pine text-mint-mist dark:bg-mint-mist dark:text-forest-ink'
                    : 'text-eucalyptus hover:bg-mint-mist/50 hover:text-forest-ink dark:text-soft-sage dark:hover:bg-deep-evergreen dark:hover:text-mint-mist'
                }`}
              >
                <Users className="h-4 w-4" />
                <span>Records</span>
              </button>
              <button
                type="button"
                onClick={() => setCorrectionsModalOpen(true)}
                className="inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-semibold text-eucalyptus transition-colors duration-150 hover:bg-mint-mist/50 hover:text-forest-ink lg:px-4 dark:text-soft-sage dark:hover:bg-deep-evergreen dark:hover:text-mint-mist"
              >
                <BookMarked className="h-4 w-4" />
                <span>Memory</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('editor');
                  setPreviewMode('scanned');
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-semibold text-eucalyptus transition-colors duration-150 hover:bg-mint-mist/50 hover:text-forest-ink lg:px-4 dark:text-soft-sage dark:hover:bg-deep-evergreen dark:hover:text-mint-mist"
              >
                <ScanLine className="h-4 w-4" />
                <span className="hidden lg:inline">Add Prescription</span>
                <span className="lg:hidden">Add Rx</span>
              </button>
            </nav>

            <div className="flex shrink-0 items-center gap-2.5">
              <button
                type="button"
                onClick={cycleTheme}
                aria-label={`Theme: ${themeLabel}. Click to switch.`}
                title={`Theme: ${themeLabel}`}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-border-sage bg-crisp-white text-eucalyptus transition-colors duration-150 hover:text-forest-ink dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
              >
                <ThemeIcon className="h-[18px] w-[18px]" />
              </button>

              <div ref={accountMenuRef} className="relative">
                <button
                  type="button"
                  aria-expanded={accountMenuOpen}
                  aria-haspopup="menu"
                  aria-label={`Account menu (${accountLabel})`}
                  onClick={() => setAccountMenuOpen((prev) => !prev)}
                  className="inline-flex items-center gap-2 rounded-full border border-border-sage bg-crisp-white py-1.5 pl-2.5 pr-3 text-[13px] font-semibold text-forest-ink transition-colors duration-150 hover:bg-mint-mist/40 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                >
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-mint-mist text-[12px] font-bold text-dark-pine dark:bg-dark-pine dark:text-mint-mist">
                    {accountInitials}
                  </span>
                  <span className="hidden sm:inline">{accountShortName} ▾</span>
                </button>

                <AnimatePresence>
                  {accountMenuOpen && (
                    <motion.div
                      role="menu"
                      initial={{ opacity: 0, scale: 0.96, y: -4 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.96, y: -4 }}
                      transition={{ duration: 0.14, ease: 'easeOut' }}
                      className="absolute right-0 z-40 mt-2 w-60 rounded-2xl border border-border-sage bg-crisp-white py-1.5 shadow-[0_14px_32px_-8px_rgba(5,31,32,0.16)] dark:border-eucalyptus dark:bg-dark-pine dark:shadow-[0_16px_36px_-8px_rgba(0,0,0,0.45)]"
                    >
                      <div className="border-b border-border-sage px-3.5 py-2 dark:border-eucalyptus">
                        <p className="text-[13px] font-semibold text-forest-ink dark:text-mint-mist">
                          {accountLabel}
                        </p>
                        <p className="text-[11px] text-eucalyptus dark:text-soft-sage">
                          @{currentUser.username}
                        </p>
                      </div>
                      <div className="flex flex-col gap-0.5 p-1.5">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setAccountMenuOpen(false);
                            setPasswordError(null);
                            setPasswordModalOpen(true);
                          }}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium text-forest-ink transition-colors duration-150 hover:bg-mint-mist/50 dark:text-mint-mist dark:hover:bg-deep-evergreen"
                        >
                          <KeyRound className="h-[17px] w-[17px] text-eucalyptus dark:text-soft-sage" />
                          <span>Change Password</span>
                        </button>
                      </div>
                      <div className="border-t border-border-sage p-1.5 dark:border-eucalyptus">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setAccountMenuOpen(false);
                            void handleLogout();
                          }}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium text-forest-ink transition-colors duration-150 hover:bg-mint-mist/50 dark:text-mint-mist dark:hover:bg-deep-evergreen"
                        >
                          <LogOut className="h-[17px] w-[17px] text-eucalyptus dark:text-soft-sage" />
                          <span>Log Out</span>
                        </button>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>
          </div>
        </header>

        {/* Framer Motion Drag-to-Dismiss Toast Notification */}
        <AnimatePresence>
          {toast && (
            <motion.div
              key={toast.id}
              initial={{ opacity: 0, y: 18, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, x: 90, transition: { duration: 0.16 } }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
              drag="x"
              dragConstraints={{ left: 0, right: 0 }}
              dragElastic={{ left: 0.05, right: 0.85 }}
              onDragEnd={(_event, info) => {
                if (info.offset.x > 65 || info.velocity.x > 350) {
                  dismissToast();
                }
              }}
              className="fixed bottom-20 right-4 z-50 max-w-[calc(100vw-2rem)] cursor-grab active:cursor-grabbing min-[680px]:bottom-4 min-[680px]:right-4 min-[680px]:max-w-sm"
            >
              <div
                role="status"
                aria-live="polite"
                className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg ${
                  toast.kind === 'success'
                    ? 'border-soft-sage/40 bg-crisp-white text-forest-ink dark:border-eucalyptus dark:bg-dark-pine dark:text-mint-mist'
                    : toast.kind === 'error'
                    ? 'border-red-200 bg-crisp-white text-forest-ink dark:border-red-500/30 dark:bg-dark-pine dark:text-mint-mist'
                    : 'border-amber-200 bg-crisp-white text-forest-ink dark:border-amber-500/30 dark:bg-dark-pine dark:text-mint-mist'
                }`}
              >
                {toast.kind === 'success' ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-eucalyptus dark:text-soft-sage" />
                ) : toast.kind === 'error' ? (
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                ) : (
                  <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                )}
                <div className="min-w-0 flex-1 space-y-2">
                  <span className="block break-words text-xs font-medium leading-relaxed">
                    {toast.message}
                  </span>
                  {toast.onRetry && (
                    <button
                      type="button"
                      onClick={toast.onRetry}
                      className="inline-flex min-h-[30px] items-center gap-1.5 rounded-lg bg-dark-pine px-3 py-1 text-xs font-medium text-mint-mist transition hover:bg-eucalyptus"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Retry</span>
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={dismissToast}
                  aria-label="Dismiss notification"
                  className="inline-flex min-h-[26px] min-w-[26px] shrink-0 items-center justify-center rounded p-0.5 text-soft-sage hover:text-eucalyptus dark:hover:text-mint-mist"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Animated Workspace View Switcher (Editor <-> Records) */}
        <AnimatePresence mode="wait" initial={false}>
        {activeTab === 'editor' ? (
          <motion.div
            key="view-editor"
            initial={{ opacity: 0, x: -16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -16 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            data-fold-split="true"
            className="mx-auto w-full max-w-[1440px] items-start px-4 py-5 min-[680px]:grid min-[680px]:grid-cols-12 min-[680px]:gap-4 min-[680px]:px-5 lg:gap-6"
          >
            <div
              data-fold-pane="left"
              data-swipe-ignore="true"
              className="mb-4 min-w-0 min-[680px]:sticky min-[680px]:top-20 min-[680px]:col-span-5 min-[680px]:mb-0"
            >
              <section
                className={`overflow-hidden rounded-2xl border bg-crisp-white shadow-sm dark:bg-dark-pine ${
                  isDragging
                    ? 'border-dashed border-eucalyptus ring-2 ring-eucalyptus/20'
                    : 'border-border-sage dark:border-eucalyptus'
                }`}
                onPaste={handleCardPaste}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-sage px-4 py-3 dark:border-eucalyptus">
                  <div
                    role="tablist"
                    aria-label="Verification canvas mode"
                    className="inline-flex items-center gap-1 rounded-xl border border-border-sage bg-canvas-bg p-1 dark:border-eucalyptus dark:bg-forest-ink"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={previewMode === 'scanned'}
                      onClick={() => setPreviewMode('scanned')}
                      className={`rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-colors duration-150 ${
                        previewMode === 'scanned'
                          ? 'bg-dark-pine text-mint-mist shadow-sm dark:bg-mint-mist dark:text-forest-ink'
                          : 'text-eucalyptus hover:text-forest-ink dark:text-soft-sage dark:hover:text-mint-mist'
                      }`}
                    >
                      Scanned Rx
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={previewMode === 'letterhead'}
                      onClick={() => setPreviewMode('letterhead')}
                      className={`rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-colors duration-150 ${
                        previewMode === 'letterhead'
                          ? 'bg-dark-pine text-mint-mist shadow-sm dark:bg-mint-mist dark:text-forest-ink'
                          : 'text-eucalyptus hover:text-forest-ink dark:text-soft-sage dark:hover:text-mint-mist'
                      }`}
                    >
                      Letterhead Preview (A4)
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPrintModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border-sage bg-crisp-white px-3 py-1.5 text-[12px] font-semibold text-eucalyptus transition-colors duration-150 hover:text-forest-ink dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                  >
                    <SlidersHorizontal className="h-[15px] w-[15px]" />
                    <span>Calibrate Margins</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-sage bg-canvas-bg/70 px-4 py-3 dark:border-eucalyptus dark:bg-deep-evergreen/60">
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      disabled={isScanning}
                      onClick={() => {
                        if (!isScanningRef.current) {
                          fileInputRef.current?.click();
                        }
                      }}
                      className="inline-flex items-center gap-2 rounded-xl bg-dark-pine px-4 py-2 text-[13px] font-semibold text-mint-mist shadow-sm transition-colors duration-150 hover:bg-deep-evergreen disabled:cursor-not-allowed disabled:opacity-70 dark:bg-mint-mist dark:text-forest-ink dark:hover:bg-soft-sage"
                    >
                      <Camera className="h-[17px] w-[17px]" />
                      <span>{isScanning ? 'Scanning...' : 'Scan Prescription'}</span>
                    </button>
                    <label className="inline-flex cursor-pointer select-none items-center gap-2 text-[12px] font-medium text-forest-ink dark:text-mint-mist">
                      <input
                        type="checkbox"
                        checked={useRearCamera}
                        onChange={(e) => setUseRearCamera(e.target.checked)}
                        className="h-4 w-4 rounded border-soft-sage accent-dark-pine focus:ring-eucalyptus dark:border-eucalyptus dark:bg-forest-ink"
                      />
                      <span>Use Rear Camera</span>
                    </label>
                  </div>
                  <span className="text-[12px] font-medium text-eucalyptus/80 dark:text-soft-sage">
                    Drop image or Ctrl+V to paste
                  </span>
                </div>

                {previewMode === 'letterhead' ? (
                  <LetterheadPreview
                    prescription={prescription}
                    printSettings={printSettings}
                    letterheadDataUrl={letterheadDataUrl}
                    todayStr={syncedTodayStr}
                  />
                ) : scanFile ? (
                  <div className="bg-preview-mat p-4 dark:bg-forest-ink/80">
                    <ScanViewer
                      file={scanFile}
                      isScanning={isScanning}
                      onRescanRotated={(deg) => void handleRescanRotated(deg)}
                    />
                  </div>
                ) : (
                  <div className="flex min-h-[320px] flex-col items-center justify-center gap-3 bg-preview-mat p-8 text-center dark:bg-forest-ink/80">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-border-sage bg-crisp-white text-eucalyptus dark:border-eucalyptus dark:bg-dark-pine dark:text-mint-mist">
                      <ScanLine className="h-6 w-6" />
                    </div>
                    <p className="font-serif text-[22px] text-forest-ink dark:text-mint-mist">
                      No prescription image loaded
                    </p>
                    <p className="max-w-xs text-[13px] text-eucalyptus dark:text-soft-sage">
                      Click Scan Prescription above, drop a handwritten Rx photo here, or press Ctrl+V to paste.
                    </p>
                  </div>
                )}
              </section>
            </div>

            {/* Main Prescription Card */}
            <main
              data-fold-pane="right"
              onPaste={handleCardPaste}
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`min-w-0 space-y-4 min-[680px]:col-span-7 ${
                isDragging ? 'rounded-2xl ring-2 ring-eucalyptus/20' : ''
              }`}
            >
              {/* Copied-to-New-Rx Safety Banner */}
              <AnimatePresence initial={false}>
                {copiedFromBanner && (
                  <motion.div
                    initial={{ opacity: 0, height: 0, y: -4 }}
                    animate={{ opacity: 1, height: 'auto', y: 0 }}
                    exit={{ opacity: 0, height: 0, y: -4 }}
                    transition={{ duration: 0.18 }}
                    role="status"
                    className="flex items-start justify-between gap-2 overflow-hidden rounded-lg border border-soft-sage/40 bg-mint-mist/70 px-3 py-2 text-xs font-medium text-forest-ink dark:border-eucalyptus dark:bg-eucalyptus/10 dark:text-mint-mist"
                  >
                    <div className="flex items-start gap-2">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-eucalyptus dark:text-soft-sage" />
                      <span>{copiedFromBanner}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setCopiedFromBanner(null)}
                      aria-label="Dismiss banner"
                      className="inline-flex min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded p-0.5 text-eucalyptus hover:bg-mint-mist dark:text-mint-mist dark:hover:bg-eucalyptus/20"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Primary Action Row (wraps gracefully inside narrow Z Fold split pane) */}
              <section className="space-y-2.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,.heic,.heif"
                  capture={useRearCamera ? 'environment' : undefined}
                  onChange={(e) => handleFileChange(e.target.files)}
                  className="hidden"
                />

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-eucalyptus dark:text-soft-sage">

                  {lastScanTiming ? (
                    <span
                      title={
                        lastScanTiming.trace
                          ? `${lastScanTiming.trace}${lastScanTiming.requestId ? ` (ref:${lastScanTiming.requestId})` : ''}`
                          : undefined
                      }
                      className="inline-flex items-center rounded-full border border-border-sage bg-canvas-bg px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-eucalyptus dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage"
                    >
                      Scanned in {(lastScanTiming.totalMs / 1000).toFixed(1)}s
                    </span>
                  ) : (
                    <span className="hidden text-[11px] text-soft-sage sm:inline dark:text-eucalyptus">
                      Drop image or press Ctrl+V / Cmd+V to paste
                    </span>
                  )}
                </div>
              </section>

              {/* Scan Progress, Mobile Scan Viewer & Review Banner */}
              {(isScanning || scanFile || showReviewBanner) && (
                <section className="space-y-3">
                  <AnimatePresence initial={false}>
                    {isScanning && (
                      <motion.div
                        initial={{ opacity: 0, height: 0, y: -4 }}
                        animate={{ opacity: 1, height: 'auto', y: 0 }}
                        exit={{ opacity: 0, height: 0, y: -4 }}
                        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                        className="flex items-center gap-3 overflow-hidden rounded-lg border border-soft-sage/40 bg-mint-mist/60 p-3 dark:border-eucalyptus dark:bg-eucalyptus/10"
                      >
                        {thumbnailUrl && (
                          <img
                            src={thumbnailUrl}
                            alt="Prescription preview"
                            className="h-12 w-12 shrink-0 rounded-lg border border-soft-sage/40 object-cover dark:border-eucalyptus"
                          />
                        )}
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="text-xs font-medium text-forest-ink dark:text-mint-mist">
                          {scanStage === 1
                            ? 'Optimizing prescription image...'
                            : 'Reading doctor handwriting...'}
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-mint-mist dark:bg-deep-evergreen">
                          <div
                            className={`h-full rounded-full bg-dark-pine transition-all duration-700 dark:bg-eucalyptus ${
                              scanStage === 1 ? 'w-2/5 animate-pulse' : 'w-4/5 animate-pulse'
                            }`}
                          />
                        </div>
                      </div>
                      </motion.div>
                    )}
                  </AnimatePresence>

                  {scanFile && (
                    <div className="min-[680px]:hidden" data-swipe-ignore="true">
                      <button
                        type="button"
                        onClick={() => setMobileViewerOpen((prev) => !prev)}
                        className="flex min-h-[42px] w-full items-center justify-between rounded-lg border border-border-sage bg-canvas-bg px-3 py-2 text-xs font-medium text-eucalyptus hover:bg-canvas-bg dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage dark:hover:bg-deep-evergreen"
                      >
                        <span>Inspect Original Scan (Zoom / Rotate)</span>
                        {mobileViewerOpen ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </button>
                      <AnimatePresence initial={false}>
                        {mobileViewerOpen && (
                          <motion.div
                            initial={{ opacity: 0, height: 0 }}
                            animate={{ opacity: 1, height: 'auto' }}
                            exit={{ opacity: 0, height: 0 }}
                            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                            className="mt-2 overflow-hidden"
                          >
                            <ScanViewer
                              file={scanFile}
                              isScanning={isScanning}
                              onRescanRotated={(deg) => void handleRescanRotated(deg)}
                            />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  )}

                  {showReviewBanner && (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-200"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                      <div>
                        <span className="font-semibold">Verification Required: </span>
                        {flaggedMedCount > 0 ? (
                          <span>
                            {flaggedMedCount === 1
                              ? '1 item is flagged as hard to read and needs verification against the original scan.'
                              : `${flaggedMedCount} items are flagged as hard to read and need verification against the original scan.`}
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
              <p className="text-[11px] leading-snug text-eucalyptus dark:text-eucalyptus">
                Clinical safety reminder: always verify drug names, strengths, and dosages against
                the original prescription before dispensing.
              </p>

              {/* Patient & Clinical Form Grid (Phone Number FIRST) */}
              <section className="flex flex-col gap-4 rounded-2xl border border-border-sage bg-crisp-white p-5 shadow-sm dark:border-eucalyptus dark:bg-dark-pine">
                <h2 className="border-b border-border-sage pb-2.5 font-serif text-[20px] leading-none text-forest-ink dark:border-eucalyptus dark:text-mint-mist">
                  Patient Identity
                </h2>
                <div>
                  <label
                    htmlFor="patient-phone"
                    className="mb-1 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
                  >
                    <Phone className="h-3 w-3 text-eucalyptus dark:text-soft-sage" />
                    <span>Phone Number (Primary ID)</span>
                  </label>
                  <input
                    id="patient-phone"
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    value={prescription.patient.phone ?? ''}
                    onChange={(e) =>
                      setPrescription((prev) => ({
                        ...prev,
                        patient: { ...prev.patient, phone: e.target.value || null },
                      }))
                    }
                    placeholder="e.g. 98765 43210"
                    className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base font-medium tabular-nums text-forest-ink placeholder:font-normal placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:min-h-[38px] sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                  />

                  {phoneMatch && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-soft-sage/40 bg-mint-mist/70 px-3 py-2 text-xs text-forest-ink dark:border-eucalyptus dark:bg-eucalyptus/10 dark:text-mint-mist">
                      <span className="min-w-0 flex-1 font-medium">
                        Existing record:{' '}
                        <span className="font-semibold">{phoneMatch.patient_name}</span>
                        {phoneMatch.age_sex ? ` (${phoneMatch.age_sex})` : ''} ·{' '}
                        {phoneMatch.visit_count}{' '}
                        {phoneMatch.visit_count === 1 ? 'visit' : 'visits'}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {phoneMatch.visits.length > 0 && (
                          <button
                            type="button"
                            onClick={() => handleNewVisitFromLatest(phoneMatch.visits[0])}
                            className="min-h-[34px] rounded-lg bg-dark-pine px-3 py-1 text-[11px] font-medium text-mint-mist hover:bg-eucalyptus sm:min-h-[28px]"
                          >
                            New Visit (Copy Last Rx)
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setPrescription((prev) => ({
                              ...prev,
                              patient: {
                                ...prev.patient,
                                name:
                                  prev.patient.name && prev.patient.name.trim()
                                    ? prev.patient.name
                                    : phoneMatch.patient_name === 'Unnamed Patient'
                                    ? prev.patient.name
                                    : phoneMatch.patient_name,
                                age_sex:
                                  prev.patient.age_sex && prev.patient.age_sex.trim()
                                    ? prev.patient.age_sex
                                    : phoneMatch.age_sex,
                              },
                            }));
                            vibrateLight();
                          }}
                          className="min-h-[34px] rounded-lg border border-border-sage bg-crisp-white px-2.5 py-1 text-[11px] font-medium text-eucalyptus hover:bg-canvas-bg sm:min-h-[28px] dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-deep-evergreen"
                        >
                          Fill Name/Age
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRecordsInitialKey(phoneMatch.patient_key);
                            setActiveTab('records');
                            bumpRecords();
                          }}
                          className="min-h-[34px] rounded-lg border border-border-sage bg-crisp-white px-2.5 py-1 text-[11px] font-medium text-eucalyptus hover:bg-canvas-bg sm:min-h-[28px] dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-deep-evergreen"
                        >
                          Open History
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-12 gap-3">
                  <div
                    className={
                      scanFile
                        ? 'col-span-12 xl:col-span-6'
                        : 'col-span-12 min-[460px]:col-span-6'
                    }
                  >
                    <label
                      htmlFor="patient-name"
                      className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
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
                      className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:min-h-[38px] sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                    />
                  </div>

                  <div
                    className={
                      scanFile
                        ? 'col-span-6 xl:col-span-3'
                        : 'col-span-6 min-[460px]:col-span-3'
                    }
                  >
                    <label
                      htmlFor="patient-age-sex"
                      className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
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
                      className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:min-h-[38px] sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                    />
                  </div>

                  <div
                    className={
                      scanFile
                        ? 'col-span-6 xl:col-span-3'
                        : 'col-span-6 min-[460px]:col-span-3'
                    }
                  >
                    <label
                      htmlFor="patient-date"
                      className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
                    >
                      Date
                    </label>
                    <input
                      id="patient-date"
                      type="text"
                      value={prescription.patient.date ?? ''}
                      onChange={(e) => handlePatientDateChange(e.target.value)}
                      placeholder="YYYY-MM-DD"
                      className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:min-h-[38px] sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                    />
                  </div>
                </div>
              </section>

              <section className="flex flex-col gap-4 rounded-2xl border border-border-sage bg-crisp-white p-5 shadow-sm dark:border-eucalyptus dark:bg-dark-pine">
                <h2 className="border-b border-border-sage pb-2.5 font-serif text-[20px] leading-none text-forest-ink dark:border-eucalyptus dark:text-mint-mist">
                  Clinical Notes
                </h2>
                <div
                  className={
                    scanFile
                      ? 'grid grid-cols-1 gap-3 xl:grid-cols-2'
                      : 'grid grid-cols-1 gap-3 sm:grid-cols-2'
                  }
                >
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label
                        htmlFor="vitals-complaints"
                        className="text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
                      >
                        Vitals / Complaints
                      </label>
                      {prescription.clinical.vitals_and_complaints.trim() && (
                        <button
                          type="button"
                          onClick={() =>
                            setPrescription((prev) => ({
                              ...prev,
                              clinical: { ...prev.clinical, vitals_and_complaints: '' },
                            }))
                          }
                          className="text-[10px] font-medium text-eucalyptus underline hover:text-red-600 dark:text-soft-sage dark:hover:text-red-400"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <textarea
                      ref={vitalsTextareaRef}
                      id="vitals-complaints"
                      rows={2}
                      value={prescription.clinical.vitals_and_complaints}
                      onChange={(e) =>
                        setPrescription((prev) => ({
                          ...prev,
                          clinical: { ...prev.clinical, vitals_and_complaints: e.target.value },
                        }))
                      }
                      placeholder="BP, Temp, Chief Complaints"
                      className="w-full resize-none overflow-hidden rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base leading-snug text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="diagnosis"
                      className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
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
                      className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:min-h-[38px] sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                    />
                    {(() => {
                      const dxFix = (prescription.applied_auto_fixes ?? []).find(
                        (f) => f.field_type === 'diagnosis'
                      );
                      if (!dxFix) return null;
                      return (
                        <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-soft-sage/40 bg-mint-mist/70 px-2.5 py-1 text-[11px] text-forest-ink dark:border-eucalyptus dark:bg-eucalyptus/10 dark:text-mint-mist">
                          <span className="inline-flex min-w-0 items-center gap-1 truncate">
                            <Sparkles className="h-3 w-3 shrink-0 text-eucalyptus dark:text-soft-sage" />
                            Auto-fixed from &ldquo;{dxFix.original_text}&rdquo;
                          </span>
                          <button
                            type="button"
                            onClick={() => handleUndoDiagnosisAutoFix(dxFix.original_text)}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-soft-sage/50 bg-crisp-white px-2 py-0.5 text-[10px] font-medium text-forest-ink dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist"
                          >
                            <Undo2 className="h-3 w-3" />
                            Undo
                          </button>
                        </div>
                      );
                    })()}
                  </div>
                </div>
              </section>

              {/* Section 5 — Rx — Medications (Editable) */}
              <section className="rounded-2xl border border-border-sage bg-crisp-white p-5 shadow-sm dark:border-eucalyptus dark:bg-dark-pine">
                <MedicationList
                  medications={prescription.medications}
                  onChange={(medications) => setPrescription((prev) => ({ ...prev, medications }))}
                  autoFixes={prescription.applied_auto_fixes}
                  onUndoAutoFix={handleUndoMedAutoFix}
                />
              </section>

              {/* Section 6 — Investigations Ordered */}
              <section className="flex flex-col gap-3.5 rounded-2xl border border-border-sage bg-crisp-white p-5 shadow-sm dark:border-eucalyptus dark:bg-dark-pine">
                <h2 className="border-b border-border-sage pb-2.5 font-serif text-[20px] leading-none text-forest-ink dark:border-eucalyptus dark:text-mint-mist">
                  Investigations Ordered
                </h2>

                {prescription.investigations_ordered.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap gap-1.5">
                      {prescription.investigations_ordered.map((inv, index) => {
                        const invFix = (prescription.applied_auto_fixes ?? []).find(
                          (f) => f.field_type === 'investigation' && f.target_index === index
                        );
                        return (
                          <span
                            key={`${inv}-${index}`}
                            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium ${
                              invFix
                                ? 'border-soft-sage/40 bg-mint-mist text-forest-ink dark:border-eucalyptus dark:bg-eucalyptus/10 dark:text-mint-mist'
                                : 'border-border-sage bg-canvas-bg text-forest-ink dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist'
                            }`}
                            title={invFix ? `Auto-fixed from "${invFix.original_text}"` : undefined}
                          >
                            <span>{inv}</span>
                            {invFix && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleUndoInvestigationAutoFix(index, invFix.original_text)
                                }
                                className="rounded bg-crisp-white px-1 text-[10px] font-medium text-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist"
                                title={`Undo auto-fix (restore "${invFix.original_text}")`}
                              >
                                Undo
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRemoveInvestigation(index)}
                              aria-label={`Remove ${inv}`}
                              className="inline-flex min-h-[22px] min-w-[22px] items-center justify-center rounded-full p-0.5 text-eucalyptus hover:bg-mint-mist hover:text-forest-ink dark:text-soft-sage dark:hover:bg-eucalyptus dark:hover:text-mint-mist"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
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
                    className="min-h-[40px] min-w-0 flex-1 rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-1.5 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:min-h-[36px] sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                  />
                  <button
                    type="button"
                    onClick={handleAddInvestigation}
                    className="min-h-[40px] shrink-0 rounded-lg border border-border-sage bg-crisp-white px-4 py-1.5 text-xs font-medium text-eucalyptus hover:bg-canvas-bg sm:min-h-[36px] dark:border-eucalyptus/80 dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                  >
                    Add
                  </button>
                </div>
              </section>

              {/* Section 7 — Advice & Follow-Up */}
              <section className="flex flex-col gap-3.5 rounded-2xl border border-border-sage bg-crisp-white p-5 shadow-sm dark:border-eucalyptus dark:bg-dark-pine">
                <h2 className="border-b border-border-sage pb-2.5 font-serif text-[20px] leading-none text-forest-ink dark:border-eucalyptus dark:text-mint-mist">
                  Advice &amp; Follow-Up
                </h2>
                <textarea
                  ref={adviceTextareaRef}
                  rows={3}
                  value={prescription.advice_and_followup}
                  onChange={(e) => handleAdviceChange(e.target.value)}
                  placeholder={'Diabetic diet\nRBS monitoring at home\nF/U after 7 days'}
                  className="w-full resize-none overflow-hidden rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base leading-relaxed text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:focus:bg-dark-pine"
                />
                <FollowUpDateBar
                  followUp={prescription.follow_up}
                  todayStr={syncedTodayStr}
                  timeSource={timeSource}
                  skipSundays={skipSundays}
                  onSkipSundaysChange={handleSkipSundaysChange}
                  onChange={(nextFollowUp) =>
                    setPrescription((prev) => ({ ...prev, follow_up: nextFollowUp }))
                  }
                />
              </section>

              {/* Section 8 — Bottom Utility Row */}
              <section className="sticky bottom-0 z-20 space-y-3 rounded-2xl border border-border-sage bg-crisp-white/85 px-4 py-3 shadow-sm backdrop-blur-lg dark:border-eucalyptus dark:bg-dark-pine/90">
                <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isSavingRecord}
                    onClick={() => void handleSaveRecord()}
                    className="inline-flex items-center gap-2 rounded-xl bg-dark-pine px-4 py-2.5 text-[13px] font-semibold text-mint-mist shadow-sm transition-colors duration-150 hover:bg-deep-evergreen disabled:opacity-60 dark:bg-mint-mist dark:text-forest-ink dark:hover:bg-soft-sage"
                  >
                    <Save className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">
                      {isSavingRecord
                        ? 'Saving...'
                        : activeRecordId !== null
                        ? `Save (#${activeRecordId})`
                        : 'Save Record'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('records');
                      bumpRecords();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-border-sage bg-crisp-white px-3 py-2.5 text-[12px] font-semibold text-forest-ink transition-colors duration-150 hover:bg-mint-mist/40 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                  >
                    <History className="h-4 w-4 shrink-0 text-eucalyptus dark:text-soft-sage" />
                    <span>History</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => triggerCleanPrint(false)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-border-sage bg-crisp-white px-3 py-2.5 text-[12px] font-semibold text-forest-ink transition-colors duration-150 hover:bg-mint-mist/40 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                  >
                    <Printer className="h-4 w-4 shrink-0 text-eucalyptus dark:text-soft-sage" />
                    <span>Print / PDF</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPrintModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-border-sage bg-crisp-white px-3 py-2.5 text-[12px] font-semibold text-forest-ink transition-colors duration-150 hover:bg-mint-mist/40 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                  >
                    <SlidersHorizontal className="h-4 w-4 shrink-0 text-eucalyptus dark:text-soft-sage" />
                    <span>Margins</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowRawOcr((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-border-sage bg-crisp-white px-3 py-2.5 text-[12px] font-semibold text-forest-ink transition-colors duration-150 hover:bg-mint-mist/40 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                  >
                    <FileText className="h-4 w-4 shrink-0 text-eucalyptus dark:text-soft-sage" />
                    <span>Raw OCR</span>
                  </button>
                </div>

                  <button
                    type="button"
                    onClick={handleClearForm}
                    className="rounded-xl px-3 py-2 text-[12px] font-semibold text-eucalyptus transition-colors duration-150 hover:bg-mint-mist/40 hover:text-forest-ink dark:text-soft-sage dark:hover:bg-deep-evergreen dark:hover:text-mint-mist"
                  >
                    Clear Form
                  </button>
                </div>

                {showRawOcr && (
                  <div className="space-y-2 rounded-lg border border-border-sage bg-canvas-bg p-3 font-mono text-xs text-forest-ink dark:border-eucalyptus dark:bg-deep-evergreen/70 dark:text-soft-sage">
                    {hasRawOcr ? (
                      <>
                        {prescription.raw_transcription && (
                          <div>
                            <div className="mb-1 font-sans text-[10px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                              Raw Transcription
                            </div>
                            <pre className="whitespace-pre-wrap break-words leading-relaxed">
                              {prescription.raw_transcription}
                            </pre>
                          </div>
                        )}
                        {prescription.unclear_or_missed_notes.length > 0 && (
                          <div className="border-t border-border-sage pt-2 dark:border-eucalyptus">
                            <div className="mb-1 font-sans text-[10px] font-medium uppercase tracking-wider text-amber-700 dark:text-amber-400">
                              Unclear or Missed Notes
                            </div>
                            <ul className="list-disc space-y-0.5 pl-4 text-amber-900 dark:text-amber-200">
                              {prescription.unclear_or_missed_notes.map((note, idx) => (
                                <li key={idx}>{note}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </>
                    ) : (
                      <span className="font-sans text-eucalyptus dark:text-soft-sage">
                        No raw OCR text available yet.
                      </span>
                    )}
                  </div>
                )}
              </section>
            </main>
          </motion.div>
        ) : (
          /* VIEW 2: PAST RECORDS WORKSPACE */
          <motion.div
            key="view-records"
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 16 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            className="mx-auto w-full min-w-0 max-w-[1440px] px-4 py-5 min-[680px]:px-5"
          >
            <PastRecordsView
              key={currentUser.id}
              refreshKey={recordsRefreshKey}
              initialSelectedKey={recordsInitialKey}
              todayStr={syncedTodayStr}
              onConsumeInitialSelectedKey={() => setRecordsInitialKey(null)}
              onCopyToNewRx={handleCopyToNewRx}
              onEditRecord={handleEditHistoricalRecord}
              onNewVisitFromLatest={handleNewVisitFromLatest}
              onNewBlankForPatient={handleNewBlankForPatient}
              onRecordsChanged={bumpRecords}
              onNotify={showToast}
            />
          </motion.div>
        )}
        </AnimatePresence>
      </div>

      {/* Change Password Modal */}
      <AnimatePresence>
      {passwordModalOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-forest-ink/70 p-4 backdrop-blur-xs print:hidden"
        >
          <motion.form
            initial={{ opacity: 0, scale: 0.96, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 10 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            onSubmit={(e) => void handleChangePasswordSubmit(e)}
            className="w-full max-w-sm space-y-4 rounded-xl border border-border-sage bg-crisp-white p-5 shadow-2xl dark:border-eucalyptus dark:bg-dark-pine"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-dark-pine text-mint-mist dark:bg-deep-evergreen dark:text-mint-mist">
                  <KeyRound className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-forest-ink dark:text-mint-mist">
                    Change Password
                  </h2>
                  <p className="text-xs text-eucalyptus dark:text-soft-sage">
                    Updating revokes other signed-in sessions.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPasswordModalOpen(false);
                  setPasswordError(null);
                }}
                aria-label="Close modal"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-soft-sage hover:bg-canvas-bg hover:text-eucalyptus dark:hover:bg-deep-evergreen dark:hover:text-mint-mist"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label
                  htmlFor="current-password"
                  className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
                >
                  Current Password
                </label>
                <input
                  id="current-password"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  value={currentPasswordInput}
                  onChange={(e) => {
                    setCurrentPasswordInput(e.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                  placeholder="Enter current password"
                  className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:focus:bg-dark-pine"
                />
              </div>

              <div>
                <label
                  htmlFor="new-password"
                  className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
                >
                  New Password
                </label>
                <input
                  id="new-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPasswordInput}
                  onChange={(e) => {
                    setNewPasswordInput(e.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                  placeholder="Minimum 8 characters"
                  className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:focus:bg-dark-pine"
                />
              </div>

              <div>
                <label
                  htmlFor="confirm-new-password"
                  className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-eucalyptus dark:text-soft-sage"
                >
                  Confirm New Password
                </label>
                <input
                  id="confirm-new-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmNewPasswordInput}
                  onChange={(e) => {
                    setConfirmNewPasswordInput(e.target.value);
                    if (passwordError) setPasswordError(null);
                  }}
                  placeholder="Re-enter new password"
                  className="min-h-[42px] w-full rounded-lg border border-border-sage bg-canvas-bg/70 px-3 py-2 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:bg-crisp-white focus:outline-none focus:ring-1 focus:ring-eucalyptus/30 sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:focus:bg-dark-pine"
                />
              </div>
            </div>

            {passwordError && (
              <p className="text-xs font-medium text-red-600 dark:text-red-400">{passwordError}</p>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setPasswordModalOpen(false);
                  setPasswordError(null);
                }}
                className="flex min-h-[40px] flex-1 items-center justify-center rounded-lg border border-border-sage bg-crisp-white px-4 py-2 text-sm font-medium text-eucalyptus hover:bg-canvas-bg dark:border-eucalyptus/80 dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isChangingPassword}
                className="flex min-h-[40px] flex-1 items-center justify-center rounded-lg bg-dark-pine px-4 py-2 text-sm font-medium text-mint-mist transition hover:bg-eucalyptus disabled:opacity-60"
              >
                {isChangingPassword ? 'Updating...' : 'Update'}
              </button>
            </div>
          </motion.form>
        </motion.div>
      )}
      </AnimatePresence>

      {/* Mobile-Native Fixed Bottom Tab Bar (< 680px only, solid opaque surface) */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-border-sage bg-crisp-white pb-[max(10px,env(safe-area-inset-bottom))] min-[680px]:hidden dark:border-eucalyptus dark:bg-dark-pine print:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-2 px-2 pt-1">
          <button
            type="button"
            aria-current={activeTab === 'editor' ? 'page' : undefined}
            onClick={() => setActiveTab('editor')}
            className={`relative flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium transition ${
              activeTab === 'editor'
                ? 'text-eucalyptus dark:text-soft-sage'
                : 'text-eucalyptus active:bg-canvas-bg dark:text-soft-sage dark:active:bg-deep-evergreen'
            }`}
          >
            {activeTab === 'editor' && (
              <motion.span
                layoutId="mobileNavIndicator"
                transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                className="absolute top-0 h-0.5 w-10 rounded-full bg-dark-pine dark:bg-mint-mist"
              />
            )}
            <ScanLine className="h-5 w-5" />
            <span>Editor</span>
          </button>

          <button
            type="button"
            aria-current={activeTab === 'records' ? 'page' : undefined}
            onClick={() => {
              setActiveTab('records');
              bumpRecords();
            }}
            className={`relative flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium transition ${
              activeTab === 'records'
                ? 'text-eucalyptus dark:text-soft-sage'
                : 'text-eucalyptus active:bg-canvas-bg dark:text-soft-sage dark:active:bg-deep-evergreen'
            }`}
          >
            {activeTab === 'records' && (
              <motion.span
                layoutId="mobileNavIndicator"
                transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                className="absolute top-0 h-0.5 w-10 rounded-full bg-dark-pine dark:bg-mint-mist"
              />
            )}
            <span className="relative inline-flex">
              <Users className="h-5 w-5" />
              {patientCount > 0 && (
                <span className="absolute -right-3 -top-1.5 min-w-[16px] rounded-full bg-dark-pine px-1 text-center text-[9px] font-semibold leading-4 text-mint-mist">
                  {patientCount}
                </span>
              )}
            </span>
            <span>Records</span>
          </button>
        </div>
      </nav>

      {/* OCR Spelling Memory Modal */}
      <CorrectionsModal
        open={correctionsModalOpen}
        onClose={() => setCorrectionsModalOpen(false)}
        onNotify={showToast}
      />

      {/* Print / PDF Margins & Letterhead Calibration Modal */}
      <PrintSettingsModal
        open={printModalOpen}
        settings={printSettings}
        letterheadDataUrl={letterheadDataUrl}
        bundledTemplateAvailable={bundledTemplateAvailable}
        usingBundledTemplate={usingBundledTemplate}
        prescription={prescription}
        todayStr={syncedTodayStr}
        isSaving={isSavingPrint}
        onClose={() => setPrintModalOpen(false)}
        onSave={handleSavePrintSettings}
        onSaveAndPrint={handleSaveAndPrint}
        onPrintTestBox={handlePrintTestBox}
        onUploadLetterhead={handleUploadLetterhead}
        onUseBuiltInTemplate={handleUseBuiltInTemplate}
        onRemoveLetterhead={handleRemoveLetterhead}
        onNotifyError={(msg) => showToast('error', msg)}
      />

      {/* Dedicated Print-Only Clinical Sheet */}
      <div className="hidden bg-crisp-white text-black print:block print:bg-crisp-white print:text-black">
        <PrintView
          prescription={prescription}
          printSettings={printSettings}
          letterheadDataUrl={letterheadDataUrl}
          testBoxMode={testBoxMode}
          todayStr={syncedTodayStr}
        />
      </div>
    </MotionConfig>
  );
}
