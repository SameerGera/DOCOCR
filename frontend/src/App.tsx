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
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Phone,
  Printer,
  RotateCcw,
  Save,
  ScanLine,
  Sun,
  User,
  Users,
  X,
} from 'lucide-react';
import {
  ApiError,
  changePassword,
  extractPrescription,
  getApiKeySettings,
  getCurrentUser,
  getHealthStatus,
  listPatients,
  logoutAccount,
  lookupPatientByPhone,
  saveApiKey,
  savePrescription,
  setOnAuthRequired,
  testApiKey,
  updatePrescription,
} from './api/client';
import ApiKeyBar, { OPENROUTER_DEFAULT_BASE_URL } from './components/ApiKeyBar';
import AuthScreen from './components/AuthScreen';
import MedicationList from './components/MedicationList';
import PastRecordsView from './components/PastRecordsView';
import PrintView from './components/PrintView';
import ScanViewer from './components/ScanViewer';
import { useTheme } from './hooks/useTheme';
import { compressPrescriptionImage } from './utils/imageCompress';
import {
  createEmptyPrescription,
  type MaskedProviderSetting,
  type PatientVisitsResponse,
  type PrescriptionExtractionResponse,
  type PrescriptionRecord,
  type ProviderType,
  type SaveApiKeyResponse,
  type UserPublic,
} from './types/prescription';

type ToastKind = 'success' | 'error' | 'info';
type AppTab = 'editor' | 'records';

interface ToastState {
  id: number;
  kind: ToastKind;
  message: string;
}

function vibrateLight(): void {
  try {
    navigator.vibrate?.(10);
  } catch {
    // Ignore unsupported vibration API.
  }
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
        return (
          err.message ||
          'Model is temporarily overloaded (503). Retry in a few seconds or switch model.'
        );
      case 504:
        return (
          err.message ||
          'LLM provider timed out (504). Switch to Fast mode or try a faster Flash model.'
        );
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
  const [registrationCodeRequired, setRegistrationCodeRequired] = useState(false);

  // Change-password modal state
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [currentPasswordInput, setCurrentPasswordInput] = useState('');
  const [newPasswordInput, setNewPasswordInput] = useState('');
  const [confirmNewPasswordInput, setConfirmNewPasswordInput] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  // Top-level navigation tab
  const [activeTab, setActiveTab] = useState<AppTab>('editor');
  const [patientCount, setPatientCount] = useState<number>(0);
  const [recordsRefreshKey, setRecordsRefreshKey] = useState<number>(0);
  const [recordsInitialKey, setRecordsInitialKey] = useState<string | null>(null);
  const [phoneMatch, setPhoneMatch] = useState<PatientVisitsResponse | null>(null);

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

  // Toast notifications + swipe-to-dismiss
  const [toast, setToast] = useState<ToastState | null>(null);
  const [toastDragX, setToastDragX] = useState(0);
  const toastTouchStartRef = useRef<number | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const adviceTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);
  const isScanningRef = useRef(false);

  const showToast = useCallback((kind: ToastKind, message: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToastDragX(0);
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
    setToastDragX(0);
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
    setPatientCount(0);
    setRecordsInitialKey(null);
    setPhoneMatch(null);
    setProvider('gemini');
    setModelName('');
    setBaseUrl(OPENROUTER_DEFAULT_BASE_URL);
    setSavedProviders([]);
    setSettingsLoaded(false);
    setScanFile(null);
    setThumbnailUrl('');
    setLastScanTiming(null);
    setIsScanning(false);
    isScanningRef.current = false;
    setMobileViewerOpen(false);
    setPrescription(createEmptyPrescription());
    setActiveRecordId(null);
    setCopiedFromBanner(null);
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
      const data = await getApiKeySettings();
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
      } else {
        setModelName('');
      }
      void refreshPatientCount();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code === 'AUTH_REQUIRED') {
        clearSessionState();
        return;
      }
      showToast('error', formatApiErrorMessage(err));
    } finally {
      setSettingsLoaded(true);
    }
  }, [showToast, refreshPatientCount, clearSessionState]);

  // Check health metadata + existing session cookie on mount
  useEffect(() => {
    let active = true;
    const boot = async () => {
      try {
        const health = await getHealthStatus();
        if (!active) {
          return;
        }
        setRegistrationCodeRequired(Boolean(health.registration_code_required));
      } catch {
        // Proceed to check session so offline errors surface clearly.
      }
      try {
        const user = await getCurrentUser();
        if (!active) {
          return;
        }
        if (user) {
          setCurrentUser(user);
          await loadInitialSettings();
        } else {
          setSettingsLoaded(true);
        }
      } catch (err) {
        if (active) {
          setSettingsLoaded(true);
          showToast('error', formatApiErrorMessage(err));
        }
      } finally {
        if (active) {
          setAuthChecking(false);
        }
      }
    };
    void boot();
    return () => {
      active = false;
    };
  }, [loadInitialSettings, showToast]);

  const handleAuthenticated = useCallback(
    (user: UserPublic) => {
      setCurrentUser(user);
      setActiveTab('editor');
      setProvider('gemini');
      setSettingsLoaded(false);
      setSavedProviders([]);
      setModelName('');
      setBaseUrl(OPENROUTER_DEFAULT_BASE_URL);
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

  const handleSavedSettingDelete = useCallback((deletedProvider: ProviderType) => {
    setSavedProviders((prev) => prev.filter((item) => item.provider !== deletedProvider));
  }, []);

  const handleSaveKey = async (apiKey: string): Promise<SaveApiKeyResponse | null> => {
    setIsSavingKey(true);
    try {
      const saved = await saveApiKey({
        provider,
        api_key: apiKey,
        model_name: modelName.trim() || undefined,
        base_url:
          provider === 'openrouter' ? baseUrl.trim() || OPENROUTER_DEFAULT_BASE_URL : undefined,
        set_active: true,
        verify: true,
      });
      handleSavedSettingUpdate(saved);
      setModelName(saved.model_name);
      if (saved.provider === 'openrouter') {
        setBaseUrl(saved.base_url || OPENROUTER_DEFAULT_BASE_URL);
      }
      vibrateLight();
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
        vibrateLight();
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
        vibrateLight();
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
        isScanningRef.current = false;
        setIsScanning(false);
      }
    },
    [provider, modelName, baseUrl, readMode, showToast]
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

  const handleSaveRecord = async () => {
    setIsSavingRecord(true);
    const hasPhone = Boolean((prescription.patient.phone ?? '').replace(/\D+/g, '').length >= 7);
    try {
      if (activeRecordId !== null) {
        const updated = await updatePrescription(activeRecordId, prescription);
        setPrescription(updated);
        showToast(
          hasPhone ? 'success' : 'info',
          hasPhone
            ? `Updated prescription record #${updated.id}.`
            : `Updated #${updated.id} without phone number — add a phone number for easier lookup.`
        );
      } else {
        const created = await savePrescription(prescription);
        setActiveRecordId(created.id);
        setPrescription(created);
        setCopiedFromBanner(null);
        showToast(
          hasPhone ? 'success' : 'info',
          hasPhone
            ? `Saved prescription record #${created.id}.`
            : `Saved without phone number — add a phone number for easier lookup.`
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
        unclear_or_missed_notes: [],
      });

      setActiveRecordId(null);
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
        date: getLocalTodayIso(),
      };
      setPrescription(blank);
      setActiveRecordId(null);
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
    [showToast]
  );

  const handleClearForm = () => {
    setPrescription(createEmptyPrescription());
    setActiveRecordId(null);
    setScanFile(null);
    setCopiedFromBanner(null);
    setLastScanTiming(null);
    setPhoneMatch(null);
    setInvestigationInput('');
    setShowRawOcr(false);
    setMobileViewerOpen(false);
    showToast('info', 'Form cleared.');
  };

  const handleToastTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    toastTouchStartRef.current = event.touches[0]?.clientX ?? null;
  };

  const handleToastTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (toastTouchStartRef.current === null) {
      return;
    }
    const dx = (event.touches[0]?.clientX ?? 0) - toastTouchStartRef.current;
    if (dx > 0) {
      setToastDragX(dx);
    }
  };

  const handleToastTouchEnd = () => {
    toastTouchStartRef.current = null;
    if (toastDragX > 65) {
      dismissToast();
    } else {
      setToastDragX(0);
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
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-slate-100 text-slate-700 dark:bg-slate-950 dark:text-slate-300">
        <div className="flex h-11 w-11 animate-pulse items-center justify-center rounded-2xl bg-[#1e823b] text-white shadow-sm">
          <ScanLine className="h-5 w-5" />
        </div>
        <p className="text-xs font-semibold">Checking session...</p>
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

  return (
    <>
      <div className="min-h-dvh bg-slate-100 px-3 pb-[calc(5.5rem+env(safe-area-inset-bottom))] pt-3 text-slate-900 min-[680px]:pb-6 min-[680px]:pt-4 dark:bg-slate-950 dark:text-slate-100 print:hidden">
        {/* Compact Mobile Top Bar (< 680px: phones & Z Fold cover screen) */}
        <header className="mx-auto mb-3 flex max-w-xl items-center justify-between gap-2 min-[680px]:hidden">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#1e823b] text-white shadow-xs">
              <ScanLine className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-bold leading-tight text-slate-900 dark:text-slate-100">
                Rx Scanner
              </div>
              <div className="truncate text-[10px] font-medium text-slate-500 dark:text-slate-400">
                {accountLabel}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setPasswordError(null);
                setPasswordModalOpen(true);
              }}
              aria-label="Change password"
              title="Change password"
              className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
            >
              <KeyRound className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={cycleTheme}
              aria-label={`Theme: ${themeLabel}. Tap to switch.`}
              title={`Theme: ${themeLabel}`}
              className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
            >
              <ThemeIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              aria-label="Log out"
              title="Log out"
              className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg border border-slate-200 bg-white text-red-600 dark:border-slate-800 dark:bg-slate-900 dark:text-red-400"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Z Fold Unfolded / Tablet / Desktop Top App Bar & Segmented Switcher */}
        <header className="mx-auto mb-4 hidden max-w-6xl items-center justify-between gap-3 min-[680px]:flex">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#1e823b] text-white shadow-xs">
              <ScanLine className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-bold leading-tight text-slate-900 dark:text-slate-100">
                <span className="lg:hidden">Rx Scanner</span>
                <span className="hidden lg:inline">Prescription Scanner &amp; Digitizer</span>
              </h1>
              <p className="hidden text-[11px] text-slate-500 lg:block dark:text-slate-400">
                Handwritten Rx OCR • Patient History • Clean Print
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 lg:gap-2">
            <div
              role="tablist"
              aria-label="Workspace View"
              className="inline-flex rounded-xl border border-slate-200 bg-white p-1 shadow-xs dark:border-slate-800 dark:bg-slate-900"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'editor'}
                onClick={() => setActiveTab('editor')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-bold transition ${
                  activeTab === 'editor'
                    ? 'bg-slate-900 text-white shadow-xs dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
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
                    ? 'bg-slate-900 text-white shadow-xs dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
                }`}
              >
                <Users className="h-3.5 w-3.5" />
                <span>Past Records</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                    activeTab === 'records'
                      ? 'bg-white/20 text-white dark:bg-slate-900/20 dark:text-slate-900'
                      : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  {patientCount}
                </span>
              </button>
            </div>

            <span
              title={`Signed in as @${currentUser.username}`}
              className="inline-flex h-9 max-w-[120px] items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-700 shadow-xs lg:max-w-[160px] lg:px-3 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
            >
              <User className="h-3.5 w-3.5 shrink-0 text-[#1e823b] dark:text-emerald-400" />
              <span className="truncate">{accountLabel}</span>
            </span>

            <button
              type="button"
              onClick={() => {
                setPasswordError(null);
                setPasswordModalOpen(true);
              }}
              aria-label="Change password"
              title="Change password"
              className="inline-flex h-9 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-700 shadow-xs transition hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">Password</span>
            </button>

            <button
              type="button"
              onClick={cycleTheme}
              aria-label={`Theme: ${themeLabel}. Click to switch.`}
              title={`Theme: ${themeLabel}`}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-700 shadow-xs transition hover:bg-slate-50 lg:px-3 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <ThemeIcon className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">{themeLabel}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleLogout()}
              aria-label="Log out"
              title="Log out"
              className="inline-flex h-9 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-semibold text-red-600 shadow-xs transition hover:bg-red-50 lg:px-3 dark:border-slate-800 dark:bg-slate-900 dark:text-red-400 dark:hover:bg-red-950/40"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">Log Out</span>
            </button>
          </div>
        </header>

        {/* Swipe-to-dismiss Toast Notification (above mobile bottom tab bar) */}
        {toast && (
          <div className="fixed bottom-20 right-4 z-50 max-w-[calc(100vw-2rem)] min-[680px]:bottom-4 min-[680px]:right-4 min-[680px]:max-w-sm">
            <div
              role="status"
              aria-live="polite"
              onTouchStart={handleToastTouchStart}
              onTouchMove={handleToastTouchMove}
              onTouchEnd={handleToastTouchEnd}
              onTouchCancel={handleToastTouchEnd}
              style={{
                transform: toastDragX > 0 ? `translateX(${toastDragX}px)` : undefined,
                opacity: toastDragX > 0 ? Math.max(0.25, 1 - toastDragX / 150) : 1,
              }}
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg transition-opacity ${
                toast.kind === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/90 dark:text-emerald-200'
                  : toast.kind === 'error'
                  ? 'border-red-200 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950/90 dark:text-red-200'
                  : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/90 dark:text-amber-200'
              }`}
            >
              {toast.kind === 'success' ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : toast.kind === 'error' ? (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
              ) : (
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              )}
              <span className="min-w-0 flex-1 break-words text-xs font-medium leading-relaxed">
                {toast.message}
              </span>
              <button
                type="button"
                onClick={dismissToast}
                aria-label="Dismiss notification"
                className="inline-flex min-h-[28px] min-w-[28px] shrink-0 items-center justify-center rounded p-0.5 opacity-60 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* VIEW 1: EDITOR */}
        {activeTab === 'editor' ? (
          <div
            data-fold-split={scanFile ? 'true' : undefined}
            className={
              scanFile
                ? 'mx-auto max-w-6xl items-start min-[680px]:grid min-[680px]:grid-cols-12 min-[680px]:gap-6'
                : 'mx-auto max-w-xl'
            }
          >
            {/* Z Fold Unfolded / Desktop Sticky Scan Viewer (Left Column) */}
            {scanFile && (
              <div
                data-fold-pane="left"
                className="hidden min-[680px]:sticky min-[680px]:top-4 min-[680px]:col-span-5 min-[680px]:block"
              >
                <ScanViewer file={scanFile} />
              </div>
            )}

            {/* Main Prescription Card */}
            <main
              data-fold-pane={scanFile ? 'right' : undefined}
              onPaste={handleCardPaste}
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`space-y-5 rounded-2xl border bg-white p-3.5 shadow-sm transition min-[420px]:p-4 sm:p-5 dark:bg-slate-900 ${
                isDragging
                  ? 'border-dashed border-blue-500 ring-4 ring-blue-100 dark:ring-blue-950'
                  : 'border-slate-200 dark:border-slate-800'
              } ${scanFile ? 'min-[680px]:col-span-7' : ''}`}
            >
              {/* Copied-to-New-Rx Safety Banner */}
              {copiedFromBanner && (
                <div
                  role="status"
                  className="flex items-start justify-between gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
                >
                  <div className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{copiedFromBanner}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setCopiedFromBanner(null)}
                    aria-label="Dismiss banner"
                    className="inline-flex min-h-[28px] min-w-[28px] shrink-0 items-center justify-center rounded p-0.5 text-emerald-700 hover:bg-emerald-100 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {/* Section 1 — API Configuration Bar */}
              <ApiKeyBar
                key={currentUser.id}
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
                onSavedSettingDelete={handleSavedSettingDelete}
                onNotifyError={(msg) => showToast('error', msg)}
                onNotifySuccess={(msg) => showToast('success', msg)}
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

                <div className="flex flex-col gap-2 min-[375px]:flex-row min-[375px]:gap-3">
                  <button
                    type="button"
                    disabled={isScanning}
                    onClick={() => {
                      if (!isScanningRef.current) {
                        fileInputRef.current?.click();
                      }
                    }}
                    className="flex min-h-[48px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-[#1e823b] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#17692f] disabled:cursor-not-allowed disabled:opacity-70"
                  >
                    <Camera className="h-4 w-4 shrink-0" />
                    <span>{isScanning ? 'SCANNING...' : 'SCAN PRESCRIPTION'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="flex min-h-[48px] items-center justify-center gap-2 rounded-lg bg-[#0d6efd] px-5 py-3 text-sm font-bold text-white transition hover:bg-[#0b5ed7]"
                  >
                    <Printer className="h-4 w-4 shrink-0" />
                    <span>Print</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 select-none">
                      <input
                        type="checkbox"
                        checked={useRearCamera}
                        onChange={(e) => setUseRearCamera(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-[#1e823b] focus:ring-[#1e823b] dark:border-slate-600 dark:bg-slate-800"
                      />
                      <span>Use Rear Camera</span>
                    </label>

                    <div
                      role="group"
                      aria-label="Scan Read Mode"
                      className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-[11px] dark:border-slate-700 dark:bg-slate-800"
                    >
                      <button
                        type="button"
                        onClick={() => setReadMode('fast')}
                        className={`min-h-[30px] rounded-md px-2.5 py-0.5 font-semibold transition ${
                          readMode === 'fast'
                            ? 'bg-white text-[#1e823b] shadow-xs dark:bg-slate-700 dark:text-emerald-300'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                        }`}
                      >
                        Fast
                      </button>
                      <button
                        type="button"
                        onClick={() => setReadMode('deep')}
                        className={`min-h-[30px] rounded-md px-2.5 py-0.5 font-semibold transition ${
                          readMode === 'deep'
                            ? 'bg-white text-[#0d6efd] shadow-xs dark:bg-slate-700 dark:text-blue-300'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                        }`}
                      >
                        Deep Read
                      </button>
                    </div>
                  </div>

                  {lastScanTiming ? (
                    <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
                      Scanned in {(lastScanTiming.totalMs / 1000).toFixed(1)}s ·{' '}
                      {lastScanTiming.readMode === 'deep' ? 'Deep' : 'Fast'}
                    </span>
                  ) : (
                    <span className="text-[11px] text-slate-400 dark:text-slate-500">
                      Drag &amp; drop an image or press Ctrl+V / Cmd+V to paste
                    </span>
                  )}
                </div>
              </section>

              {/* Section 3 — Scan Progress, Mobile Scan Viewer & Review Banner */}
              {(isScanning || scanFile || showReviewBanner) && (
                <section className="space-y-3">
                  {isScanning && (
                    <div className="flex items-center gap-3 rounded-xl border border-blue-200 bg-blue-50/70 p-3 dark:border-blue-800 dark:bg-blue-950/40">
                      {thumbnailUrl && (
                        <img
                          src={thumbnailUrl}
                          alt="Prescription preview"
                          className="h-14 w-14 shrink-0 rounded-lg border border-blue-200 object-cover dark:border-blue-800"
                        />
                      )}
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="text-xs font-semibold text-blue-900 dark:text-blue-200">
                          {scanStage === 1
                            ? 'Optimizing prescription image...'
                            : 'Deciphering doctor handwriting...'}
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-blue-100 dark:bg-blue-900/60">
                          <div
                            className={`h-full rounded-full bg-[#0d6efd] transition-all duration-700 ${
                              scanStage === 1 ? 'w-2/5 animate-pulse' : 'w-4/5 animate-pulse'
                            }`}
                          />
                        </div>
                        <div className="flex items-center gap-3 text-[10px] font-medium text-blue-700 dark:text-blue-300">
                          <span className={scanStage >= 1 ? 'font-bold text-blue-900 dark:text-blue-100' : ''}>
                            1. Optimize
                          </span>
                          <span
                            className={
                              scanStage >= 2
                                ? 'font-bold text-blue-900 dark:text-blue-100'
                                : 'opacity-60'
                            }
                          >
                            2. Extract Rx
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {scanFile && (
                    <div className="min-[680px]:hidden">
                      <button
                        type="button"
                        onClick={() => setMobileViewerOpen((prev) => !prev)}
                        className="flex min-h-[44px] w-full items-center justify-between rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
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
                      className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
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
              <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                Clinical safety reminder: always verify drug names, strengths, and dosages against
                the original prescription before dispensing.
              </p>

              {/* Section 4 — Patient & Clinical Form Grid (Phone Number FIRST) */}
              <section className="space-y-3">
                <div>
                  <label
                    htmlFor="patient-phone"
                    className="mb-1 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300"
                  >
                    <Phone className="h-3.5 w-3.5 text-[#1e823b] dark:text-emerald-400" />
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
                    placeholder="e.g. 98765 43210 (Primary ID for records & search)"
                    className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base font-medium tabular-nums text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[40px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />

                  {phoneMatch && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-200">
                      <span className="min-w-0 flex-1 font-medium">
                        Existing record:{' '}
                        <span className="font-bold">{phoneMatch.patient_name}</span>
                        {phoneMatch.age_sex ? ` (${phoneMatch.age_sex})` : ''} ·{' '}
                        {phoneMatch.visit_count}{' '}
                        {phoneMatch.visit_count === 1 ? 'visit' : 'visits'}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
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
                          className="min-h-[40px] rounded-lg border border-blue-300 bg-white px-3 py-1.5 text-[11px] font-bold text-blue-800 hover:bg-blue-100 sm:min-h-[32px] dark:border-blue-700 dark:bg-slate-900 dark:text-blue-200 dark:hover:bg-blue-900/50"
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
                          className="min-h-[40px] rounded-lg bg-[#0d6efd] px-3 py-1.5 text-[11px] font-bold text-white hover:bg-[#0b5ed7] sm:min-h-[32px]"
                        >
                          Open History
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-12 gap-3">
                  <div className="col-span-12 min-[460px]:col-span-6">
                    <label
                      htmlFor="patient-name"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[38px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                  </div>

                  <div className="col-span-6 min-[460px]:col-span-3">
                    <label
                      htmlFor="patient-age-sex"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[38px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                  </div>

                  <div className="col-span-6 min-[460px]:col-span-3">
                    <label
                      htmlFor="patient-date"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[38px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="vitals-complaints"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[38px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="diagnosis"
                      className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[38px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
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
                  className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
                >
                  Investigations Ordered
                </label>

                {prescription.investigations_ordered.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {prescription.investigations_ordered.map((inv, index) => (
                      <span
                        key={`${inv}-${index}`}
                        className="inline-flex items-center gap-1 rounded-full border border-slate-300 bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        <span>{inv}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveInvestigation(index)}
                          aria-label={`Remove ${inv}`}
                          className="inline-flex min-h-[24px] min-w-[24px] items-center justify-center rounded-full p-0.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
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
                    className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:min-h-[36px] sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                  <button
                    type="button"
                    onClick={handleAddInvestigation}
                    className="min-h-[44px] shrink-0 rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 sm:min-h-[36px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    Add
                  </button>
                </div>
              </section>

              {/* Section 7 — Advice & Follow-Up */}
              <section className="space-y-2">
                <h2 className="border-b border-slate-200 pb-2 text-sm font-bold text-slate-900 dark:border-slate-800 dark:text-slate-100">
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
                  className="w-full resize-none overflow-hidden rounded-lg border border-slate-300 bg-white px-3 py-2 text-base leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
                />
              </section>

              {/* Section 8 — Bottom Utility Row */}
              <section className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
                <div className="grid grid-cols-2 gap-2 min-[460px]:flex min-[460px]:flex-wrap min-[460px]:items-center">
                  <button
                    type="button"
                    disabled={isSavingRecord}
                    onClick={() => void handleSaveRecord()}
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg bg-slate-800 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-slate-900 disabled:opacity-60 sm:min-h-[36px] dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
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
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 sm:min-h-[36px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <History className="h-3.5 w-3.5 shrink-0" />
                    <span>History</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowRawOcr((prev) => !prev)}
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 sm:min-h-[36px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0" />
                    <span>Raw OCR</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleClearForm}
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-600 hover:border-red-300 hover:bg-red-50 hover:text-red-700 min-[460px]:ml-auto sm:min-h-[36px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-red-800 dark:hover:bg-red-950/40 dark:hover:text-red-400"
                  >
                    <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                    <span>Clear Form</span>
                  </button>
                </div>

                {showRawOcr && (
                  <div className="space-y-2 rounded-xl border border-slate-300 bg-slate-50 p-3 font-mono text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200">
                    {hasRawOcr ? (
                      <>
                        {prescription.raw_transcription && (
                          <div>
                            <div className="mb-1 font-sans text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              Raw Transcription
                            </div>
                            <pre className="whitespace-pre-wrap break-words leading-relaxed">
                              {prescription.raw_transcription}
                            </pre>
                          </div>
                        )}
                        {prescription.unclear_or_missed_notes.length > 0 && (
                          <div className="border-t border-slate-200 pt-2 dark:border-slate-700">
                            <div className="mb-1 font-sans text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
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
                      <span className="font-sans text-slate-500 dark:text-slate-400">
                        No raw OCR text available yet.
                      </span>
                    )}
                  </div>
                )}
              </section>
            </main>
          </div>
        ) : (
          /* VIEW 2: PAST RECORDS WORKSPACE */
          <PastRecordsView
            key={currentUser.id}
            refreshKey={recordsRefreshKey}
            initialSelectedKey={recordsInitialKey}
            onConsumeInitialSelectedKey={() => setRecordsInitialKey(null)}
            onCopyToNewRx={handleCopyToNewRx}
            onEditRecord={handleEditHistoricalRecord}
            onNewBlankForPatient={handleNewBlankForPatient}
            onRecordsChanged={bumpRecords}
            onNotify={showToast}
          />
        )}
      </div>

      {/* Change Password Modal */}
      {passwordModalOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs print:hidden">
          <form
            onSubmit={(e) => void handleChangePasswordSubmit(e)}
            className="w-full max-w-sm space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-900"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">
                  <KeyRound className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    Change Password
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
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
                className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label
                  htmlFor="current-password"
                  className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>

              <div>
                <label
                  htmlFor="new-password"
                  className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>

              <div>
                <label
                  htmlFor="confirm-new-password"
                  className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400"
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
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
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
                className="flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isChangingPassword}
                className="flex min-h-[44px] flex-1 items-center justify-center rounded-xl bg-[#0d6efd] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#0b5ed7] disabled:opacity-60"
              >
                {isChangingPassword ? 'Updating...' : 'Update'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Mobile-Native Fixed Bottom Tab Bar (< 680px only) */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200 bg-white/95 pb-[max(8px,env(safe-area-inset-bottom))] shadow-lg min-[680px]:hidden dark:border-slate-800 dark:bg-slate-900/95 print:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-2 px-2 pt-1">
          <button
            type="button"
            aria-current={activeTab === 'editor' ? 'page' : undefined}
            onClick={() => setActiveTab('editor')}
            className={`flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-bold transition ${
              activeTab === 'editor'
                ? 'text-[#1e823b] dark:text-emerald-400'
                : 'text-slate-500 active:bg-slate-100 dark:text-slate-400 dark:active:bg-slate-800'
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
                ? 'text-[#0d6efd] dark:text-blue-400'
                : 'text-slate-500 active:bg-slate-100 dark:text-slate-400 dark:active:bg-slate-800'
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
      <div className="hidden bg-white text-black print:block print:bg-white print:text-black">
        <PrintView prescription={prescription} />
      </div>
    </>
  );
}
