import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import {
  ArrowLeft,
  ArrowUp,
  Calendar,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FilePlus2,
  Loader2,
  Pencil,
  Phone,
  Pill,
  RefreshCw,
  Search,
  Stethoscope,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import { ApiError, deletePrescription, getPatientVisits, listPatients } from '../api/client';
import { formatFollowUpPreview } from '../utils/followUp';
import type {
  ConfidenceLevel,
  PatientHistoryGroup,
  PatientVisitsResponse,
  PrescriptionRecord,
} from '../types/prescription';

type SortMode = 'recent' | 'alpha';

interface PastRecordsViewProps {
  refreshKey: number;
  initialSelectedKey?: string | null;
  todayStr?: string;
  onConsumeInitialSelectedKey?: () => void;
  onCopyToNewRx: (visit: PrescriptionRecord, mode: 'all' | 'meds_and_dx') => void;
  onEditRecord: (visit: PrescriptionRecord) => void;
  onNewVisitFromLatest: (latestVisit: PrescriptionRecord) => void;
  onNewBlankForPatient: (phone: string | null, patientName: string, ageSex: string | null) => void;
  onRecordsChanged: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

const CONFIDENCE_STYLES: Record<ConfidenceLevel, string> = {
  high: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300',
  medium:
    'border-border-sage bg-canvas-bg text-eucalyptus dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage',
  low: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-200',
};

const DUAL_PANE_QUERY = '(min-width: 680px)';

function vibrateLight(): void {
  try {
    navigator.vibrate?.(10);
  } catch {
    // Ignore unsupported vibration API.
  }
}

function scrollWindowInstant(top: number): void {
  try {
    window.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
  } catch {
    window.scrollTo(0, top);
  }
}

export default function PastRecordsView({
  refreshKey,
  initialSelectedKey,
  todayStr = '',
  onConsumeInitialSelectedKey,
  onCopyToNewRx,
  onEditRecord,
  onNewVisitFromLatest,
  onNewBlankForPatient,
  onRecordsChanged,
  onNotify,
}: PastRecordsViewProps) {
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('recent');

  const [patients, setPatients] = useState<PatientHistoryGroup[]>([]);
  const [isLoadingPatients, setIsLoadingPatients] = useState(false);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [mobileShowingDetail, setMobileShowingDetail] = useState(false);
  const [isDualPane, setIsDualPane] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia(DUAL_PANE_QUERY).matches : false
  );

  const [patientDetail, setPatientDetail] = useState<PatientVisitsResponse | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);

  const [expandedVisits, setExpandedVisits] = useState<Record<number, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [showScrollTop, setShowScrollTop] = useState(false);

  // Mobile swipe-right-to-go-back state (scroll-safe)
  const [swipeX, setSwipeX] = useState(0);
  const swipeRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    active: boolean;
    horizontal: boolean;
  } | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const detailScrollRef = useRef<HTMLElement | null>(null);
  const listScrollTopRef = useRef<number>(0);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  // Track Galaxy Z Fold fold/unfold transitions smoothly without resetting state
  useEffect(() => {
    const mq = window.matchMedia(DUAL_PANE_QUERY);
    const update = (matches: boolean) => {
      setIsDualPane(matches);
      if (matches) {
        setSwipeX(0);
      }
    };
    update(mq.matches);
    const handler = (event: MediaQueryListEvent) => update(event.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // Show floating Scroll to Top pill after scrolling > 400px
  useEffect(() => {
    const onWindowScroll = () => {
      if (!isDualPane) {
        setShowScrollTop(window.scrollY > 400);
      }
    };
    window.addEventListener('scroll', onWindowScroll, { passive: true });
    return () => window.removeEventListener('scroll', onWindowScroll);
  }, [isDualPane]);

  const handleDetailPaneScroll = () => {
    if (isDualPane && detailScrollRef.current) {
      setShowScrollTop(detailScrollRef.current.scrollTop > 400);
    }
  };

  const handleScrollToTop = () => {
    if (isDualPane && detailScrollRef.current) {
      detailScrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const fetchPatients = useCallback(
    async (query: string) => {
      const seq = listSeqRef.current + 1;
      listSeqRef.current = seq;
      setIsLoadingPatients(true);
      try {
        const data = await listPatients(query);
        if (listSeqRef.current !== seq) {
          return;
        }
        setPatients(data);
        setSelectedKey((prev) => {
          if (prev && data.some((p) => p.patient_key === prev)) {
            return prev;
          }
          return data.length > 0 ? data[0].patient_key : null;
        });
      } catch (err) {
        if (listSeqRef.current !== seq) {
          return;
        }
        const msg = err instanceof ApiError ? err.message : 'Unable to load patient history.';
        onNotify('error', msg);
      } finally {
        if (listSeqRef.current === seq) {
          setIsLoadingPatients(false);
        }
      }
    },
    [onNotify]
  );

  useEffect(() => {
    void fetchPatients(debouncedQuery);
  }, [debouncedQuery, refreshKey, fetchPatients]);

  const fetchPatientDetail = useCallback(
    async (patientKey: string) => {
      const seq = detailSeqRef.current + 1;
      detailSeqRef.current = seq;
      setIsLoadingDetail(true);
      setConfirmDeleteId(null);
      try {
        const detail = await getPatientVisits(patientKey);
        if (detailSeqRef.current !== seq) {
          return;
        }
        setPatientDetail(detail);
        const initialExpanded: Record<number, boolean> = {};
        detail.visits.forEach((v, idx) => {
          initialExpanded[v.id] = detail.visits.length <= 3 || idx === 0;
        });
        setExpandedVisits(initialExpanded);
      } catch (err) {
        if (detailSeqRef.current !== seq) {
          return;
        }
        if (err instanceof ApiError && err.status === 404) {
          setPatientDetail(null);
          return;
        }
        const msg = err instanceof ApiError ? err.message : 'Unable to load patient visits.';
        onNotify('error', msg);
      } finally {
        if (detailSeqRef.current === seq) {
          setIsLoadingDetail(false);
        }
      }
    },
    [onNotify]
  );

  useEffect(() => {
    if (!selectedKey) {
      setPatientDetail(null);
      return;
    }
    void fetchPatientDetail(selectedKey);
  }, [selectedKey, refreshKey, fetchPatientDetail]);

  useEffect(() => {
    if (initialSelectedKey) {
      setSelectedKey(initialSelectedKey);
      setMobileShowingDetail(true);
      scrollWindowInstant(0);
      onConsumeInitialSelectedKey?.();
    }
  }, [initialSelectedKey, onConsumeInitialSelectedKey]);

  const sortedPatients = useMemo(() => {
    const copy = [...patients];
    if (sortMode === 'alpha') {
      copy.sort((a, b) => a.patient_name.localeCompare(b.patient_name));
    } else {
      copy.sort((a, b) => b.latest_updated_at.localeCompare(a.latest_updated_at));
    }
    return copy;
  }, [patients, sortMode]);

  const handleSelectPatient = (patientKey: string) => {
    if (!isDualPane) {
      listScrollTopRef.current = window.scrollY;
    }
    setSelectedKey(patientKey);
    setMobileShowingDetail(true);
    setConfirmDeleteId(null);
    setSwipeX(0);
    setShowScrollTop(false);
    if (!isDualPane) {
      scrollWindowInstant(0);
    } else if (detailScrollRef.current) {
      detailScrollRef.current.scrollTop = 0;
    }
  };

  const handleMobileBack = () => {
    setMobileShowingDetail(false);
    setSwipeX(0);
    setShowScrollTop(false);
    const restoreY = listScrollTopRef.current;
    window.requestAnimationFrame(() => {
      scrollWindowInstant(restoreY);
    });
  };

  const handleRefreshAll = () => {
    vibrateLight();
    void fetchPatients(debouncedQuery);
    if (selectedKey) {
      void fetchPatientDetail(selectedKey);
    }
  };

  const blurSearchInput = () => {
    if (document.activeElement === searchInputRef.current) {
      searchInputRef.current?.blur();
    }
  };

  const handleDeleteVisit = async (visitId: number) => {
    setDeletingId(visitId);
    try {
      await deletePrescription(visitId);
      setConfirmDeleteId(null);
      onNotify('success', `Deleted prescription record #${visitId}.`);
      onRecordsChanged();

      const remaining = patientDetail?.visits.filter((v) => v.id !== visitId) ?? [];
      if (remaining.length === 0) {
        setMobileShowingDetail(false);
        setPatientDetail(null);
        setSelectedKey(null);
      } else if (selectedKey) {
        void fetchPatientDetail(selectedKey);
      }
      void fetchPatients(debouncedQuery);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to delete prescription.';
      onNotify('error', msg);
    } finally {
      setDeletingId(null);
    }
  };

  const toggleVisitExpanded = (visitId: number) => {
    setExpandedVisits((prev) => ({ ...prev, [visitId]: !prev[visitId] }));
  };

  // Scroll-safe swipe-right-to-go-back gesture handlers for mobile detail view
  const handleDetailTouchStart = (event: ReactTouchEvent<HTMLElement>) => {
    if (!mobileShowingDetail || isDualPane) {
      return;
    }
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    swipeRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      startTime: Date.now(),
      active: true,
      horizontal: false,
    };
  };

  const handleDetailTouchMove = (event: ReactTouchEvent<HTMLElement>) => {
    const state = swipeRef.current;
    if (!state || !state.active || isDualPane) {
      return;
    }
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    const dx = touch.clientX - state.startX;
    const dy = touch.clientY - state.startY;

    if (!state.horizontal) {
      // Let native vertical scrolling win immediately whenever Y dominates
      if (Math.abs(dy) > 10) {
        state.active = false;
        setSwipeX(0);
        return;
      }
      const isEdgeSwipe = state.startX <= 56 && dx > 12 && Math.abs(dx) > Math.abs(dy) * 1.4;
      const isClearHorizontal =
        dx > 18 && Math.abs(dx) > Math.abs(dy) * 1.8;
      if (isEdgeSwipe || isClearHorizontal) {
        state.horizontal = true;
      } else {
        return;
      }
    }

    if (state.horizontal && dx > 0) {
      setSwipeX(Math.min(120, dx));
    }
  };

  const handleDetailTouchEnd = () => {
    const state = swipeRef.current;
    swipeRef.current = null;
    if (!state || !state.horizontal) {
      setSwipeX(0);
      return;
    }
    const elapsed = Math.max(1, Date.now() - state.startTime);
    const velocity = swipeX / elapsed;
    if (swipeX > 75 || (swipeX > 36 && velocity > 0.35)) {
      vibrateLight();
      handleMobileBack();
      return;
    }
    setSwipeX(0);
  };

  return (
    <div
      data-fold-split="true"
      className="mx-auto w-full max-w-7xl min-[680px]:grid min-[680px]:grid-cols-12 min-[680px]:items-start min-[680px]:gap-4 lg:gap-6"
    >
      {/* LEFT PANE: Patient Directory */}
      <section
        data-fold-pane="left"
        className={`${
          mobileShowingDetail ? 'hidden min-[680px]:block' : 'block'
        } min-w-0 min-[680px]:col-span-5 lg:col-span-4`}
      >
        <div className="min-[680px]:flex min-[680px]:h-[calc(100dvh-6.5rem)] min-[680px]:flex-col min-[680px]:overflow-hidden min-[680px]:rounded-2xl min-[680px]:border min-[680px]:border-border-sage min-[680px]:bg-crisp-white min-[680px]:shadow-sm dark:min-[680px]:border-eucalyptus dark:min-[680px]:bg-dark-pine">
          {/* Native Sticky Search Header (Mobile) / Top Pane Header (Dual Pane) */}
          <div className="sticky top-0 z-20 -mx-3 space-y-2 border-b border-border-sage/70 bg-canvas-bg/95 px-3 py-2.5 backdrop-blur-md min-[680px]:static min-[680px]:mx-0 min-[680px]:shrink-0 min-[680px]:border-border-sage min-[680px]:bg-crisp-white min-[680px]:p-3 min-[680px]:backdrop-blur-none dark:border-eucalyptus/70 dark:bg-forest-ink/95 dark:min-[680px]:border-eucalyptus dark:min-[680px]:bg-dark-pine">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-soft-sage" />
              <input
                ref={searchInputRef}
                type="search"
                inputMode="search"
                enterKeyHint="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    blurSearchInput();
                  }
                }}
                placeholder="Search phone (default), name, or med..."
                aria-label="Search patient records"
                className="min-h-[44px] w-full rounded-xl border border-soft-sage/60 bg-crisp-white py-2.5 pl-9 pr-11 text-base text-forest-ink placeholder:text-soft-sage focus:border-eucalyptus focus:outline-none focus:ring-2 focus:ring-eucalyptus min-[680px]:bg-canvas-bg sm:text-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:placeholder:text-eucalyptus dark:min-[680px]:bg-deep-evergreen"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput('');
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                  className="absolute right-1 top-1/2 inline-flex min-h-[40px] min-w-[40px] -translate-y-1/2 items-center justify-center rounded-full text-soft-sage hover:bg-mint-mist hover:text-eucalyptus dark:hover:bg-eucalyptus dark:hover:text-mint-mist"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-eucalyptus dark:text-soft-sage">
                {sortedPatients.length}{' '}
                {sortedPatients.length === 1 ? 'patient' : 'patients'}
              </span>

              <div className="flex items-center gap-1.5">
                <div className="inline-flex rounded-lg border border-border-sage bg-crisp-white p-0.5 min-[680px]:bg-canvas-bg dark:border-eucalyptus dark:bg-deep-evergreen dark:min-[680px]:bg-deep-evergreen">
                  <button
                    type="button"
                    onClick={() => setSortMode('recent')}
                    className={`min-h-[36px] rounded-md px-3 py-1 font-semibold transition min-[680px]:min-h-[28px] min-[680px]:px-2.5 ${
                      sortMode === 'recent'
                        ? 'bg-dark-pine text-mint-mist shadow-xs min-[680px]:bg-crisp-white min-[680px]:text-forest-ink dark:bg-canvas-bg dark:text-forest-ink dark:min-[680px]:bg-eucalyptus dark:min-[680px]:text-mint-mist'
                        : 'text-eucalyptus hover:text-forest-ink dark:text-soft-sage dark:hover:text-mint-mist'
                    }`}
                  >
                    Recent
                  </button>
                  <button
                    type="button"
                    onClick={() => setSortMode('alpha')}
                    className={`min-h-[36px] rounded-md px-3 py-1 font-semibold transition min-[680px]:min-h-[28px] min-[680px]:px-2.5 ${
                      sortMode === 'alpha'
                        ? 'bg-dark-pine text-mint-mist shadow-xs min-[680px]:bg-crisp-white min-[680px]:text-forest-ink dark:bg-canvas-bg dark:text-forest-ink dark:min-[680px]:bg-eucalyptus dark:min-[680px]:text-mint-mist'
                        : 'text-eucalyptus hover:text-forest-ink dark:text-soft-sage dark:hover:text-mint-mist'
                    }`}
                  >
                    A–Z
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleRefreshAll}
                  disabled={isLoadingPatients}
                  aria-label="Refresh patient list"
                  title="Refresh"
                  className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg border border-border-sage bg-crisp-white text-eucalyptus hover:bg-canvas-bg disabled:opacity-50 min-[680px]:min-h-[30px] min-[680px]:min-w-[30px] dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage dark:hover:bg-deep-evergreen"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoadingPatients ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>
          </div>

          {/* Patient List — natural viewport scroll on mobile, independent pane scroll on >= 680px */}
          <div
            onTouchStart={blurSearchInput}
            className="space-y-2.5 pb-[calc(5.5rem+env(safe-area-inset-bottom))] pt-2.5 min-[680px]:flex-1 min-[680px]:space-y-0 min-[680px]:divide-y min-[680px]:divide-border-sage min-[680px]:overflow-y-auto min-[680px]:overscroll-contain min-[680px]:pb-0 min-[680px]:pt-0 dark:min-[680px]:divide-eucalyptus"
          >
            {isLoadingPatients ? (
              <div className="flex items-center justify-center gap-2 rounded-2xl border border-border-sage bg-crisp-white py-14 text-sm text-eucalyptus min-[680px]:rounded-none min-[680px]:border-0 dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Loading patients...</span>
              </div>
            ) : sortedPatients.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-soft-sage/60 bg-crisp-white px-4 py-12 text-center min-[680px]:rounded-none min-[680px]:border-0 dark:border-eucalyptus dark:bg-deep-evergreen">
                <UserRound className="mx-auto mb-2 h-8 w-8 text-soft-sage dark:text-eucalyptus" />
                <p className="text-sm font-medium text-eucalyptus dark:text-soft-sage">
                  {debouncedQuery ? 'No matching patients found.' : 'No saved prescriptions yet.'}
                </p>
                <p className="mt-1 text-xs text-soft-sage dark:text-eucalyptus">
                  {debouncedQuery
                    ? 'Try a different phone number, name, diagnosis, or medicine.'
                    : 'Scan and save a prescription in the Editor to build patient history.'}
                </p>
              </div>
            ) : (
              sortedPatients.map((grp) => {
                const isSelected = selectedKey === grp.patient_key;
                const extraMeds = Math.max(0, grp.medications_preview.length - 3);
                return (
                  <button
                    key={grp.patient_key}
                    type="button"
                    onClick={() => handleSelectPatient(grp.patient_key)}
                    className={`flex min-h-[72px] w-full touch-manipulation items-center gap-2.5 rounded-2xl border p-3.5 text-left shadow-xs transition-transform active:scale-[0.99] min-[680px]:rounded-none min-[680px]:border-0 min-[680px]:border-l-4 min-[680px]:px-4 min-[680px]:py-3 min-[680px]:shadow-none ${
                      isSelected
                        ? 'border-soft-sage bg-mint-mist/80 min-[680px]:border-l-eucalyptus min-[680px]:bg-mint-mist/70 dark:border-eucalyptus dark:bg-deep-evergreen/70'
                        : 'border-border-sage bg-crisp-white hover:bg-canvas-bg min-[680px]:border-l-transparent dark:border-eucalyptus dark:bg-deep-evergreen dark:hover:bg-deep-evergreen/60'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {grp.phone ? (
                          <span className="inline-flex items-center gap-1 text-sm font-bold tabular-nums text-forest-ink dark:text-mint-mist">
                            <Phone className="h-3.5 w-3.5 shrink-0 text-[#1e823b] dark:text-emerald-400" />
                            {grp.phone}
                          </span>
                        ) : (
                          <span className="rounded bg-canvas-bg px-1.5 py-0.5 text-[10px] font-semibold text-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                            No Phone
                          </span>
                        )}
                        <span className="ml-auto shrink-0 rounded-full bg-mint-mist px-2 py-0.5 text-[10px] font-bold text-eucalyptus dark:bg-dark-pine dark:text-mint-mist">
                          {grp.visit_count} {grp.visit_count === 1 ? 'visit' : 'visits'}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-eucalyptus dark:text-mint-mist">
                          {grp.patient_name}
                        </span>
                        {grp.age_sex && (
                          <span className="rounded bg-canvas-bg px-1.5 py-0.5 text-[10px] font-semibold text-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                            {grp.age_sex}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 text-xs text-eucalyptus dark:text-soft-sage">
                        <span className="truncate">
                          {grp.latest_diagnosis || 'No diagnosis recorded'}
                        </span>
                        <span className="shrink-0 text-[11px] tabular-nums text-soft-sage dark:text-eucalyptus">
                          {grp.last_visit_date || '—'}
                        </span>
                      </div>

                      {grp.medications_preview.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {grp.medications_preview.slice(0, 3).map((med) => (
                            <span
                              key={med}
                              className="inline-flex max-w-[140px] truncate rounded-md border border-border-sage bg-canvas-bg px-1.5 py-0.5 text-[10px] font-medium text-eucalyptus dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage"
                            >
                              {med}
                            </span>
                          ))}
                          {extraMeds > 0 && (
                            <span className="rounded-md bg-canvas-bg px-1.5 py-0.5 text-[10px] font-semibold text-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                              +{extraMeds}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <ChevronRight className="h-4 w-4 shrink-0 text-soft-sage min-[680px]:hidden dark:text-eucalyptus" />
                  </button>
                );
              })
            )}
          </div>
        </div>
      </section>

      {/* RIGHT PANE: Patient Record Detail & Visit Timeline */}
      <section
        ref={detailScrollRef}
        data-fold-pane="right"
        data-mobile-detail-open={mobileShowingDetail && !isDualPane ? 'true' : undefined}
        onScroll={handleDetailPaneScroll}
        onTouchStart={handleDetailTouchStart}
        onTouchMove={handleDetailTouchMove}
        onTouchEnd={handleDetailTouchEnd}
        onTouchCancel={handleDetailTouchEnd}
        style={
          !isDualPane && swipeX > 0
            ? { transform: `translateX(${swipeX}px)`, transition: 'none' }
            : !isDualPane
            ? { transform: 'translateX(0px)', transition: 'transform 180ms ease-out' }
            : undefined
        }
        className={`${
          mobileShowingDetail ? 'block' : 'hidden min-[680px]:block'
        } min-w-0 touch-pan-y pb-[calc(6.5rem+env(safe-area-inset-bottom))] min-[680px]:col-span-7 min-[680px]:h-[calc(100dvh-6.5rem)] min-[680px]:overflow-y-auto min-[680px]:overscroll-contain min-[680px]:pb-4 min-[680px]:pr-1 lg:col-span-8`}
      >
        {/* Mobile Sticky Native-Style Back Header */}
        <div className="sticky top-0 z-20 -mx-3 mb-3 flex items-center justify-between gap-2 border-b border-border-sage bg-crisp-white/95 px-3 py-2.5 backdrop-blur-md min-[680px]:hidden dark:border-eucalyptus dark:bg-deep-evergreen/95">
          <button
            type="button"
            onClick={handleMobileBack}
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1 rounded-xl border border-border-sage bg-canvas-bg px-3 text-sm font-semibold text-forest-ink active:bg-mint-mist dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:active:bg-eucalyptus"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back</span>
          </button>

          <div className="min-w-0 flex-1 text-center">
            <h2 className="truncate text-sm font-bold text-forest-ink dark:text-mint-mist">
              {patientDetail?.phone || patientDetail?.patient_name || 'Patient Records'}
            </h2>
            {patientDetail && (
              <p className="truncate text-[11px] text-eucalyptus dark:text-soft-sage">
                {[
                  patientDetail.phone ? patientDetail.patient_name : null,
                  patientDetail.age_sex,
                  `${patientDetail.visit_count} ${
                    patientDetail.visit_count === 1 ? 'visit' : 'visits'
                  }`,
                ]
                  .filter(Boolean)
                  .join(' • ')}
              </p>
            )}
          </div>

          {patientDetail ? (
            <button
              type="button"
              onClick={() => {
                if (patientDetail.visits.length > 0) {
                  onNewVisitFromLatest(patientDetail.visits[0]);
                } else {
                  onNewBlankForPatient(
                    patientDetail.phone ?? null,
                    patientDetail.patient_key === '__unnamed__' ? '' : patientDetail.patient_name,
                    patientDetail.age_sex
                  );
                }
              }}
              className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-xl bg-dark-pine px-3 text-xs font-bold text-mint-mist active:opacity-80"
            >
              <FilePlus2 className="h-3.5 w-3.5" />
              <span>+ New Visit</span>
            </button>
          ) : (
            <span className="w-[44px] shrink-0" aria-hidden="true" />
          )}
        </div>

        {isLoadingDetail ? (
          <div className="flex items-center justify-center gap-2 rounded-2xl border border-border-sage bg-crisp-white py-16 text-sm text-eucalyptus shadow-sm dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
            <Loader2 className="h-5 w-5 animate-spin" />
            <span>Loading visit history...</span>
          </div>
        ) : !patientDetail ? (
          <div className="rounded-2xl border border-dashed border-soft-sage/60 bg-crisp-white px-6 py-16 text-center shadow-sm dark:border-eucalyptus dark:bg-deep-evergreen">
            <Stethoscope className="mx-auto mb-2.5 h-9 w-9 text-soft-sage dark:text-eucalyptus" />
            <h3 className="text-sm font-bold text-eucalyptus dark:text-mint-mist">
              Select a patient
            </h3>
            <p className="mt-1 text-xs text-eucalyptus dark:text-soft-sage">
              Choose a patient from the directory to review every saved prescription and copy meds
              to a new visit.
            </p>
          </div>
        ) : (
          <div className="space-y-3 min-[680px]:space-y-4">
            {/* Dual-Pane Sticky Patient Header Card */}
            <div className="hidden flex-wrap items-center justify-between gap-3 rounded-2xl border border-border-sage bg-crisp-white p-4 shadow-sm min-[680px]:sticky min-[680px]:top-0 min-[680px]:z-10 min-[680px]:flex dark:border-eucalyptus dark:bg-deep-evergreen/95 dark:backdrop-blur-md">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  {patientDetail.phone ? (
                    <span className="inline-flex items-center gap-1.5 text-base font-bold tabular-nums text-forest-ink dark:text-mint-mist">
                      <Phone className="h-4 w-4 text-[#1e823b] dark:text-emerald-400" />
                      {patientDetail.phone}
                    </span>
                  ) : (
                    <span className="rounded bg-canvas-bg px-2 py-0.5 text-xs font-semibold text-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                      No Phone
                    </span>
                  )}
                  <h2 className="truncate text-sm font-semibold text-eucalyptus dark:text-mint-mist">
                    {patientDetail.patient_name}
                  </h2>
                  {patientDetail.age_sex && (
                    <span className="rounded-md bg-canvas-bg px-2 py-0.5 text-xs font-semibold text-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                      {patientDetail.age_sex}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-eucalyptus dark:text-soft-sage">
                  {patientDetail.visit_count}{' '}
                  {patientDetail.visit_count === 1 ? 'saved visit' : 'saved visits'} • newest
                  first
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    if (patientDetail.visits.length > 0) {
                      onNewVisitFromLatest(patientDetail.visits[0]);
                    } else {
                      onNewBlankForPatient(
                        patientDetail.phone ?? null,
                        patientDetail.patient_key === '__unnamed__' ? '' : patientDetail.patient_name,
                        patientDetail.age_sex
                      );
                    }
                  }}
                  title="Copy most recent visit (including diagnosis & Rx) into a new visit dated today"
                  className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl bg-dark-pine px-3.5 py-2 text-xs font-bold text-mint-mist transition hover:bg-deep-evergreen"
                >
                  <FilePlus2 className="h-4 w-4" />
                  <span>+ New Visit</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    onNewBlankForPatient(
                      patientDetail.phone ?? null,
                      patientDetail.patient_key === '__unnamed__' ? '' : patientDetail.patient_name,
                      patientDetail.age_sex
                    )
                  }
                  className="inline-flex min-h-[40px] shrink-0 items-center rounded-xl border border-soft-sage/60 bg-crisp-white px-3 py-2 text-xs font-semibold text-eucalyptus transition hover:bg-canvas-bg dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                >
                  Blank
                </button>
              </div>
            </div>

            {/* Chronological Visit Timeline */}
            <div className="space-y-3">
              {patientDetail.visits.map((visit) => {
                const isExpanded = Boolean(expandedVisits[visit.id]);
                const visitDate =
                  visit.patient.date || (visit.updated_at ? visit.updated_at.slice(0, 10) : '—');
                const doctorLabel = [visit.doctor_info.doctor_name, visit.doctor_info.clinic_name]
                  .filter(Boolean)
                  .join(' • ');
                const isConfirmingDelete = confirmDeleteId === visit.id;

                return (
                  <article
                    key={visit.id}
                    className="overflow-hidden rounded-2xl border border-border-sage bg-crisp-white shadow-sm dark:border-eucalyptus dark:bg-deep-evergreen"
                  >
                    <button
                      type="button"
                      onClick={() => toggleVisitExpanded(visit.id)}
                      className="flex min-h-[56px] w-full items-center justify-between gap-3 border-b border-border-sage bg-canvas-bg/80 px-4 py-3 text-left transition hover:bg-canvas-bg/80 dark:border-eucalyptus dark:bg-deep-evergreen/60 dark:hover:bg-deep-evergreen"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="inline-flex items-center gap-1 text-sm font-bold tabular-nums text-forest-ink dark:text-mint-mist">
                            <Calendar className="h-3.5 w-3.5 text-eucalyptus dark:text-soft-sage" />
                            {visitDate}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${CONFIDENCE_STYLES[visit.overall_confidence]}`}
                          >
                            {visit.overall_confidence}
                          </span>
                          <span className="text-[11px] text-soft-sage dark:text-eucalyptus">
                            #{visit.id}
                          </span>
                          {visit.follow_up?.follow_up_date && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-soft-sage/40 bg-mint-mist px-2 py-0.5 text-[10px] font-bold text-eucalyptus dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist">
                              Follow-Up:{' '}
                              {formatFollowUpPreview(visit.follow_up.follow_up_date, todayStr).formatted}
                            </span>
                          )}
                        </div>
                        {doctorLabel && (
                          <p className="mt-0.5 truncate text-xs text-eucalyptus dark:text-soft-sage">
                            {doctorLabel}
                          </p>
                        )}
                        {!isExpanded && visit.clinical.diagnosis && (
                          <p className="mt-0.5 truncate text-xs font-medium text-eucalyptus dark:text-soft-sage">
                            Dx: {visit.clinical.diagnosis} • {visit.medications.length}{' '}
                            {visit.medications.length === 1 ? 'med' : 'meds'}
                          </p>
                        )}
                      </div>

                      {isExpanded ? (
                        <ChevronUp className="h-4 w-4 shrink-0 text-eucalyptus dark:text-soft-sage" />
                      ) : (
                        <ChevronDown className="h-4 w-4 shrink-0 text-eucalyptus dark:text-soft-sage" />
                      )}
                    </button>

                    {isExpanded && (
                      <div className="space-y-4 p-3.5 sm:p-4">
                        {(visit.clinical.vitals_and_complaints.trim() ||
                          visit.clinical.diagnosis.trim()) && (
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            {visit.clinical.vitals_and_complaints.trim() && (
                              <div className="rounded-xl bg-canvas-bg p-3 dark:bg-deep-evergreen/70">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                                  Vitals &amp; Complaints
                                </div>
                                <p className="mt-1 whitespace-pre-wrap text-sm text-forest-ink dark:text-mint-mist">
                                  {visit.clinical.vitals_and_complaints}
                                </p>
                              </div>
                            )}
                            {visit.clinical.diagnosis.trim() && (
                              <div className="rounded-xl bg-mint-mist/60 p-3 dark:bg-deep-evergreen/70">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-eucalyptus dark:text-mint-mist">
                                  Diagnosis
                                </div>
                                <p className="mt-1 whitespace-pre-wrap text-sm font-semibold text-forest-ink dark:text-mint-mist">
                                  {visit.clinical.diagnosis}
                                </p>
                              </div>
                            )}
                          </div>
                        )}

                        <div>
                          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                            <Pill className="h-3.5 w-3.5 text-[#1e823b] dark:text-emerald-400" />
                            <span>Medications ({visit.medications.length})</span>
                          </div>
                          {visit.medications.length === 0 ? (
                            <p className="text-xs text-eucalyptus dark:text-soft-sage">
                              No medications recorded.
                            </p>
                          ) : (
                            <div className="overflow-x-auto rounded-xl border border-border-sage dark:border-eucalyptus">
                              <table className="w-full min-w-[420px] border-collapse text-left text-xs">
                                <thead>
                                  <tr className="border-b border-border-sage bg-canvas-bg text-[10px] font-bold uppercase tracking-wider text-eucalyptus dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage">
                                    <th className="px-3 py-2">Medicine</th>
                                    <th className="px-3 py-2">Dose / Freq</th>
                                    <th className="px-3 py-2">Timing</th>
                                    <th className="px-3 py-2">Duration</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-border-sage dark:divide-eucalyptus">
                                  {visit.medications.map((med, idx) => {
                                    const title = [med.form, med.name, med.strength]
                                      .filter((part) => Boolean(part && part.trim()))
                                      .join(' ');
                                    const doseFreq = [med.dosage_pattern, med.frequency]
                                      .filter((part) => Boolean(part && part.trim()))
                                      .join(' • ');
                                    return (
                                      <tr key={idx} className="align-top">
                                        <td className="px-3 py-2">
                                          <div className="font-semibold text-forest-ink dark:text-mint-mist">
                                            {title || med.name}
                                          </div>
                                          {med.generic_composition && (
                                            <div className="text-[11px] text-eucalyptus dark:text-soft-sage">
                                              {med.generic_composition}
                                            </div>
                                          )}
                                          {med.instructions && (
                                            <div className="mt-0.5 text-[11px] italic text-eucalyptus dark:text-soft-sage">
                                              {med.instructions}
                                            </div>
                                          )}
                                        </td>
                                        <td className="px-3 py-2 text-forest-ink dark:text-mint-mist">
                                          {doseFreq || '—'}
                                        </td>
                                        <td className="px-3 py-2 text-eucalyptus dark:text-soft-sage">
                                          {med.timing || '—'}
                                        </td>
                                        <td className="px-3 py-2 text-eucalyptus dark:text-soft-sage">
                                          {med.duration || '—'}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>

                        {visit.investigations_ordered.length > 0 && (
                          <div>
                            <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                              Investigations Ordered
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {visit.investigations_ordered.map((inv, idx) => (
                                <span
                                  key={`${inv}-${idx}`}
                                  className="rounded-full border border-border-sage bg-canvas-bg px-2.5 py-0.5 text-xs font-medium text-forest-ink dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist"
                                >
                                  {inv}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {visit.advice_and_followup.trim() && (
                          <div className="rounded-xl border border-border-sage bg-canvas-bg/60 p-3 dark:border-eucalyptus dark:bg-deep-evergreen/50">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-eucalyptus dark:text-soft-sage">
                              Advice &amp; Follow-Up
                            </div>
                            <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-forest-ink dark:text-mint-mist">
                              {visit.advice_and_followup}
                            </p>
                          </div>
                        )}

                        {/* Uncramped Visit Action Buttons */}
                        <div className="space-y-2 border-t border-border-sage pt-3 min-[680px]:flex min-[680px]:flex-wrap min-[680px]:items-center min-[680px]:gap-2 min-[680px]:space-y-0 dark:border-eucalyptus">
                          <div className="grid grid-cols-1 gap-2 min-[390px]:grid-cols-2 min-[680px]:contents">
                            <button
                              type="button"
                              onClick={() => onCopyToNewRx(visit, 'all')}
                              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-dark-pine px-3.5 py-2 text-xs font-bold text-mint-mist transition hover:bg-deep-evergreen"
                            >
                              <Copy className="h-3.5 w-3.5 shrink-0" />
                              <span>Copy All to New Rx</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => onCopyToNewRx(visit, 'meds_and_dx')}
                              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-soft-sage bg-mint-mist px-3.5 py-2 text-xs font-bold text-forest-ink transition hover:bg-mint-mist dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-dark-pine"
                            >
                              <Pill className="h-3.5 w-3.5 shrink-0" />
                              <span>Copy Meds &amp; Dx</span>
                            </button>
                          </div>

                          <div className="flex items-center gap-2 min-[680px]:contents">
                            <button
                              type="button"
                              onClick={() => onEditRecord(visit)}
                              className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-soft-sage/60 bg-crisp-white px-3 py-2 text-xs font-semibold text-eucalyptus transition hover:bg-canvas-bg min-[680px]:flex-none dark:border-eucalyptus dark:bg-deep-evergreen dark:text-mint-mist dark:hover:bg-eucalyptus"
                            >
                              <Pencil className="h-3.5 w-3.5 shrink-0" />
                              <span>Edit / Print</span>
                            </button>

                            {isConfirmingDelete ? (
                              <div className="flex shrink-0 items-center gap-1.5 min-[680px]:ml-auto">
                                <button
                                  type="button"
                                  disabled={deletingId === visit.id}
                                  onClick={() => void handleDeleteVisit(visit.id)}
                                  className="inline-flex min-h-[44px] items-center gap-1 rounded-xl bg-red-600 px-3 py-2 text-xs font-bold text-mint-mist hover:bg-red-700 disabled:opacity-60"
                                >
                                  {deletingId === visit.id && (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  )}
                                  Confirm Delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="inline-flex min-h-[44px] items-center rounded-xl border border-soft-sage/60 bg-crisp-white px-3 py-2 text-xs font-semibold text-eucalyptus hover:bg-canvas-bg dark:border-eucalyptus dark:bg-deep-evergreen dark:text-soft-sage dark:hover:bg-eucalyptus"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(visit.id)}
                                aria-label={`Delete visit ${visit.id}`}
                                className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1 rounded-xl border border-border-sage bg-crisp-white px-3.5 py-2 text-xs font-semibold text-red-600 transition hover:border-red-300 hover:bg-red-50 min-[680px]:ml-auto dark:border-eucalyptus dark:bg-deep-evergreen dark:text-red-400 dark:hover:border-red-800 dark:hover:bg-red-950/40"
                              >
                                <Trash2 className="h-3.5 w-3.5 shrink-0" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Floating Scroll-to-Top Pill Button */}
      {showScrollTop && (mobileShowingDetail || isDualPane) && (
        <button
          type="button"
          onClick={handleScrollToTop}
          aria-label="Scroll to top"
          className="fixed bottom-20 right-4 z-30 inline-flex min-h-[42px] items-center gap-1.5 rounded-full border border-soft-sage/60 bg-crisp-white/95 px-3.5 py-2 text-xs font-bold text-forest-ink shadow-lg backdrop-blur-md transition hover:bg-canvas-bg min-[680px]:bottom-6 dark:border-eucalyptus dark:bg-deep-evergreen/95 dark:text-mint-mist"
        >
          <ArrowUp className="h-3.5 w-3.5" />
          <span>Top</span>
        </button>
      )}
    </div>
  );
}
