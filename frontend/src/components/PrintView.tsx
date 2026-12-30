import { useEffect, useState } from 'react';
import {
  DEFAULT_PRINT_SETTINGS,
  type PrescriptionExtractionResponse,
  type PrintSettings,
} from '../types/prescription';
import { formatFollowUpPreview } from '../utils/followUp';
import { getPaperDimensionsMm } from './PrintSettingsModal';

interface PrintViewProps {
  prescription: PrescriptionExtractionResponse;
  printSettings?: PrintSettings;
  letterheadDataUrl?: string | null;
  testBoxMode?: boolean;
  todayStr?: string;
}

export default function PrintView({
  prescription,
  printSettings = DEFAULT_PRINT_SETTINGS,
  letterheadDataUrl = null,
  testBoxMode = false,
  todayStr = '',
}: PrintViewProps) {
  const {
    doctor_info,
    patient,
    clinical,
    medications,
    investigations_ordered,
    advice_and_followup,
    follow_up,
  } = prescription;

  const dims = getPaperDimensionsMm(printSettings);
  const printableW = dims.w - printSettings.margin_left_mm - printSettings.margin_right_mm;
  const printableH = dims.h - printSettings.margin_top_mm - printSettings.margin_bottom_mm;
  const useCompact =
    printSettings.compact_pad_layout === 'compact' ||
    (printSettings.compact_pad_layout === 'auto' && printableW < 155);

  const [bgImgError, setBgImgError] = useState(false);

  useEffect(() => {
    setBgImgError(false);
  }, [letterheadDataUrl]);

  const hasTemplateBg = Boolean(
    !testBoxMode && printSettings.include_template_bg && letterheadDataUrl && !bgImgError
  );

  const hasDoctorInfo =
    !printSettings.hide_digital_header &&
    Boolean(
      (doctor_info.doctor_name && doctor_info.doctor_name.trim()) ||
        (doctor_info.clinic_name && doctor_info.clinic_name.trim()) ||
        (doctor_info.registration_no && doctor_info.registration_no.trim())
    );

  const hasVitals = Boolean(clinical.vitals_and_complaints.trim());
  const hasDiagnosis = Boolean(clinical.diagnosis.trim());
  const hasAdvice = Boolean(advice_and_followup.trim());
  const hasFollowUp = Boolean(
    (follow_up?.follow_up_date && follow_up.follow_up_date.trim()) ||
      (follow_up?.notes && follow_up.notes.trim())
  );
  const formattedFollowUp = follow_up?.follow_up_date
    ? formatFollowUpPreview(follow_up.follow_up_date, todayStr).formatted
    : null;

  const innerContent = testBoxMode ? (
    <div
      className="relative box-border flex flex-col justify-between border border-dashed border-black bg-transparent p-3 text-black"
      style={{ width: '100%', height: `${Math.max(50, printableH - 1)}mm` }}
    >
      <div className="flex items-start justify-between text-[10px] font-bold">
        <span>↖ Top-Left ({printSettings.margin_top_mm}mm T / {printSettings.margin_left_mm}mm L)</span>
        <span>Top-Right ({printSettings.margin_right_mm}mm R) ↗</span>
      </div>
      <div className="space-y-1 text-center">
        <div className="text-sm font-bold">CALIBRATION TEST BOX</div>
        <div className="text-xs">
          Paper: {printSettings.paper_size} ({dims.w} × {dims.h} mm)
        </div>
        <div className="text-xs">
          Writable Zone: {printableW.toFixed(1)} × {printableH.toFixed(1)} mm (
          {useCompact ? 'Compact 4-col Rx' : 'Wide 6-col Rx'})
        </div>
        <div className="text-[11px] text-slate-700">
          Hold against your physical pad. Adjust ±1mm in Margins until borders stay clear of header, sidebar &amp; footer.
        </div>
      </div>
      <div className="flex items-end justify-between text-[10px] font-bold">
        <span>↙ Bottom-Left</span>
        <span>Bottom-Right ({printSettings.margin_bottom_mm}mm B) ↘</span>
      </div>
    </div>
  ) : (
    <article
      className="bg-transparent text-[#111827]"
      style={{ fontSize: `${printSettings.font_scale * 13}px`, lineHeight: 1.38 }}
    >
      {/* Optional Doctor / Clinic Header */}
      {hasDoctorInfo && (
        <header className="mb-3 border-b-2 border-slate-800 pb-2">
          {doctor_info.clinic_name && (
            <h1 className="text-[1.35em] font-bold tracking-tight text-slate-900">
              {doctor_info.clinic_name}
            </h1>
          )}
          <div className="mt-0.5 flex flex-wrap items-baseline justify-between gap-2 text-[0.95em] text-slate-800">
            {doctor_info.doctor_name && (
              <span className="font-semibold text-slate-900">{doctor_info.doctor_name}</span>
            )}
            {doctor_info.registration_no && (
              <span className="text-[0.82em] text-slate-700">
                Reg. No: {doctor_info.registration_no}
              </span>
            )}
          </div>
        </header>
      )}

      {/* Patient Header Strip */}
      {useCompact ? (
        <section className="mb-3 space-y-1 border-b border-slate-400 pb-2 text-[0.95em]">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <span>
              <span className="font-bold">Patient: </span>
              <span className="font-semibold">{patient.name || '—'}</span>
            </span>
            <span>
              <span className="font-bold">Date: </span>
              <span>{patient.date || '—'}</span>
            </span>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[0.9em]">
            <span>
              <span className="font-bold">Age/Sex: </span>
              <span>{patient.age_sex || '—'}</span>
            </span>
            {patient.phone && patient.phone.trim() && (
              <span>
                <span className="font-bold">Ph: </span>
                <span>{patient.phone.trim()}</span>
              </span>
            )}
          </div>
        </section>
      ) : (
        <section className="mb-4 grid grid-cols-12 gap-4 border border-slate-400 px-3 py-2 text-[0.95em]">
          <div className="col-span-6">
            <div className="text-[0.72em] font-bold uppercase tracking-wider text-slate-600">
              Patient Name
            </div>
            <div className="mt-0.5 font-semibold text-slate-900">{patient.name || '—'}</div>
            {patient.phone && patient.phone.trim() && (
              <div className="mt-0.5 text-[0.82em] text-slate-800">
                Phone: {patient.phone.trim()}
              </div>
            )}
          </div>
          <div className="col-span-3">
            <div className="text-[0.72em] font-bold uppercase tracking-wider text-slate-600">
              Age / Sex
            </div>
            <div className="mt-0.5 font-semibold text-slate-900">{patient.age_sex || '—'}</div>
          </div>
          <div className="col-span-3">
            <div className="text-[0.72em] font-bold uppercase tracking-wider text-slate-600">
              Date
            </div>
            <div className="mt-0.5 font-semibold text-slate-900">{patient.date || '—'}</div>
          </div>
        </section>
      )}

      {/* Vitals / Complaints & Diagnosis */}
      {(hasVitals || hasDiagnosis) && (
        <section className={`mb-3 grid gap-3 text-[0.95em] ${useCompact ? 'grid-cols-1' : 'grid-cols-2'}`}>
          {hasVitals && (
            <div>
              <span className="text-[0.76em] font-bold uppercase tracking-wider text-slate-600">
                Vitals / Complaints:{' '}
              </span>
              <span className="whitespace-pre-wrap text-slate-900">
                {clinical.vitals_and_complaints}
              </span>
            </div>
          )}
          {hasDiagnosis && (
            <div>
              <span className="text-[0.76em] font-bold uppercase tracking-wider text-slate-600">
                Diagnosis:{' '}
              </span>
              <span className="whitespace-pre-wrap font-semibold text-slate-900">
                {clinical.diagnosis}
              </span>
            </div>
          )}
        </section>
      )}

      {/* Rx Table */}
      <section className="mb-4">
        <h2 className="mb-1.5 border-b border-slate-500 pb-0.5 text-[1.15em] font-bold text-slate-900">
          Rx
        </h2>

        {useCompact ? (
          <table className="w-full border-collapse text-left text-[0.92em]">
            <thead>
              <tr className="border-b border-slate-500 text-[0.76em] font-bold uppercase tracking-wider text-slate-700">
                <th className="w-6 py-1.5 pr-1">#</th>
                <th className="py-1.5 pr-2">Medicine &amp; Strength</th>
                <th className="py-1.5 pr-2">Dose &amp; Timing</th>
                <th className="w-16 py-1.5 text-right">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-300">
              {medications.map((med, index) => {
                const titleParts = [med.form, med.name, med.strength]
                  .map((part) => (part ?? '').trim())
                  .filter(Boolean);
                const doseTiming = [med.dosage_pattern, med.frequency, med.timing]
                  .map((part) => (part ?? '').trim())
                  .filter(Boolean);
                return (
                  <tr key={index} className="align-top break-inside-avoid">
                    <td className="py-1.5 pr-1 font-medium text-slate-800">{index + 1}</td>
                    <td className="py-1.5 pr-2">
                      <div className="font-semibold text-slate-900">
                        {titleParts.join(' ') || '—'}
                      </div>
                      {med.generic_composition && med.generic_composition.trim() && (
                        <div className="text-[0.82em] text-slate-700">
                          {med.generic_composition.trim()}
                        </div>
                      )}
                      {med.instructions && med.instructions.trim() && (
                        <div className="text-[0.82em] italic text-slate-700">
                          {med.instructions.trim()}
                        </div>
                      )}
                    </td>
                    <td className="py-1.5 pr-2 text-slate-900">
                      {doseTiming.join(' • ') || '—'}
                    </td>
                    <td className="py-1.5 text-right text-slate-900">{med.duration || '—'}</td>
                  </tr>
                );
              })}
              {medications.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-3 text-center text-[0.85em] text-slate-600">
                    No medications recorded.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        ) : (
          <table className="w-full border-collapse text-left text-[0.95em]">
            <thead>
              <tr className="border-b border-slate-500 text-[0.78em] font-bold uppercase tracking-wider text-slate-700">
                <th className="py-1.5 pr-2">#</th>
                <th className="py-1.5 pr-3">Medicine &amp; Strength</th>
                <th className="py-1.5 pr-3">Dosage / Frequency</th>
                <th className="py-1.5 pr-3">Timing</th>
                <th className="py-1.5 pr-3">Duration</th>
                <th className="py-1.5">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-300">
              {medications.map((med, index) => {
                const titleParts = [med.form, med.name, med.strength]
                  .map((part) => (part ?? '').trim())
                  .filter(Boolean);
                const doseParts = [med.dosage_pattern, med.frequency]
                  .map((part) => (part ?? '').trim())
                  .filter(Boolean);
                const noteParts = [
                  med.generic_composition ? `Generic: ${med.generic_composition.trim()}` : '',
                  med.instructions ? med.instructions.trim() : '',
                ].filter(Boolean);

                return (
                  <tr key={index} className="align-top break-inside-avoid">
                    <td className="py-2 pr-2 font-medium text-slate-800">{index + 1}</td>
                    <td className="py-2 pr-3 font-semibold text-slate-900">
                      {titleParts.join(' ') || '—'}
                    </td>
                    <td className="py-2 pr-3 text-slate-900">{doseParts.join(' • ') || '—'}</td>
                    <td className="py-2 pr-3 text-slate-900">{med.timing || '—'}</td>
                    <td className="py-2 pr-3 text-slate-900">{med.duration || '—'}</td>
                    <td className="py-2 text-[0.82em] text-slate-800">
                      {noteParts.join(' | ') || '—'}
                    </td>
                  </tr>
                );
              })}
              {medications.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-4 text-center text-[0.85em] text-slate-600">
                    No medications recorded.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </section>

      {/* Investigations Ordered */}
      {investigations_ordered.length > 0 && (
        <section className="mb-3">
          <h3 className="mb-0.5 text-[0.76em] font-bold uppercase tracking-wider text-slate-600">
            Investigations Ordered
          </h3>
          <p className="text-[0.95em] text-slate-900">{investigations_ordered.join(', ')}</p>
        </section>
      )}

      {/* Advice & Follow-Up */}
      {hasAdvice && (
        <section className="mb-3 border-t border-slate-400 pt-2">
          <h3 className="mb-0.5 text-[0.76em] font-bold uppercase tracking-wider text-slate-600">
            Advice &amp; Follow-Up
          </h3>
          <p className="whitespace-pre-wrap text-[0.95em] leading-snug text-slate-900">
            {advice_and_followup}
          </p>
        </section>
      )}

      {/* Crisp Next Follow-Up Line (ONLY when set) */}
      {hasFollowUp && (
        <section className="mt-2 border-t border-slate-500 pt-1.5 text-[0.98em]">
          <span className="font-bold text-black">
            Next Follow-Up: {formattedFollowUp || '—'}
          </span>
          {follow_up?.interval_label && (
            <span className="ml-1.5 text-[0.85em] text-slate-800">
              ({follow_up.interval_label})
            </span>
          )}
          {follow_up?.notes && follow_up.notes.trim() && (
            <span className="ml-2 text-[0.85em] text-slate-800">— {follow_up.notes.trim()}</span>
          )}
        </section>
      )}
    </article>
  );

  if (hasTemplateBg && letterheadDataUrl) {
    return (
      <div
        className="relative box-border overflow-hidden bg-white text-[#111827]"
        style={{
          width: `${dims.w}mm`,
          height: `${dims.h}mm`,
          paddingTop: `${printSettings.margin_top_mm}mm`,
          paddingRight: `${printSettings.margin_right_mm}mm`,
          paddingBottom: `${printSettings.margin_bottom_mm}mm`,
          paddingLeft: `${printSettings.margin_left_mm}mm`,
        }}
      >
        <img
          src={letterheadDataUrl}
          alt=""
          onError={() => setBgImgError(true)}
          className="pointer-events-none absolute inset-0 h-full w-full object-fill"
        />
        <div className="relative z-10 bg-transparent">{innerContent}</div>
      </div>
    );
  }

  return <div className="bg-transparent text-[#111827]">{innerContent}</div>;
}
