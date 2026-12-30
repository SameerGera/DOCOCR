import type { PrescriptionExtractionResponse } from '../types/prescription';

interface PrintViewProps {
  prescription: PrescriptionExtractionResponse;
}

export default function PrintView({ prescription }: PrintViewProps) {
  const { doctor_info, patient, clinical, medications, investigations_ordered, advice_and_followup } =
    prescription;

  const hasDoctorInfo = Boolean(
    (doctor_info.doctor_name && doctor_info.doctor_name.trim()) ||
      (doctor_info.clinic_name && doctor_info.clinic_name.trim()) ||
      (doctor_info.registration_no && doctor_info.registration_no.trim())
  );

  const hasVitals = Boolean(clinical.vitals_and_complaints.trim());
  const hasDiagnosis = Boolean(clinical.diagnosis.trim());
  const hasAdvice = Boolean(advice_and_followup.trim());

  return (
    <article className="bg-white text-black print:bg-white print:text-black">
      {/* Optional Doctor / Clinic Header */}
      {hasDoctorInfo && (
        <header className="mb-5 border-b-2 border-slate-800 pb-3">
          {doctor_info.clinic_name && (
            <h1 className="text-xl font-bold tracking-tight text-slate-900">
              {doctor_info.clinic_name}
            </h1>
          )}
          <div className="mt-1 flex flex-wrap items-baseline justify-between gap-2 text-sm text-slate-700">
            {doctor_info.doctor_name && (
              <span className="font-semibold text-slate-900">{doctor_info.doctor_name}</span>
            )}
            {doctor_info.registration_no && (
              <span className="text-xs text-slate-600">Reg. No: {doctor_info.registration_no}</span>
            )}
          </div>
        </header>
      )}

      {/* Patient Header Bar */}
      <section className="mb-5 grid grid-cols-12 gap-4 rounded border border-slate-300 bg-slate-50 px-4 py-3 text-sm">
        <div className="col-span-6">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Patient Name
          </div>
          <div className="mt-0.5 font-semibold text-slate-900">{patient.name || '—'}</div>
          {patient.phone && patient.phone.trim() && (
            <div className="mt-0.5 text-xs text-slate-700">Phone: {patient.phone.trim()}</div>
          )}
        </div>
        <div className="col-span-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Age / Sex
          </div>
          <div className="mt-0.5 font-semibold text-slate-900">{patient.age_sex || '—'}</div>
        </div>
        <div className="col-span-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Date</div>
          <div className="mt-0.5 font-semibold text-slate-900">{patient.date || '—'}</div>
        </div>
      </section>

      {/* Vitals / Complaints & Diagnosis */}
      {(hasVitals || hasDiagnosis) && (
        <section className="mb-5 grid grid-cols-2 gap-4 text-sm">
          {hasVitals && (
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Vitals / Complaints
              </div>
              <p className="mt-1 whitespace-pre-wrap text-slate-800">
                {clinical.vitals_and_complaints}
              </p>
            </div>
          )}
          {hasDiagnosis && (
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Diagnosis
              </div>
              <p className="mt-1 whitespace-pre-wrap font-medium text-slate-900">
                {clinical.diagnosis}
              </p>
            </div>
          )}
        </section>
      )}

      {/* Rx Table */}
      <section className="mb-6">
        <h2 className="mb-2 border-b border-slate-400 pb-1 text-base font-bold text-slate-900">
          Rx
        </h2>
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-slate-400 text-[11px] font-bold uppercase tracking-wider text-slate-600">
              <th className="py-2 pr-2">#</th>
              <th className="py-2 pr-3">Medicine &amp; Strength</th>
              <th className="py-2 pr-3">Dosage / Frequency</th>
              <th className="py-2 pr-3">Timing</th>
              <th className="py-2 pr-3">Duration</th>
              <th className="py-2">Notes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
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
                <tr key={index} className="align-top">
                  <td className="py-2.5 pr-2 font-medium text-slate-700">{index + 1}</td>
                  <td className="py-2.5 pr-3 font-semibold text-slate-900">
                    {titleParts.join(' ') || '—'}
                  </td>
                  <td className="py-2.5 pr-3 text-slate-800">{doseParts.join(' • ') || '—'}</td>
                  <td className="py-2.5 pr-3 text-slate-800">{med.timing || '—'}</td>
                  <td className="py-2.5 pr-3 text-slate-800">{med.duration || '—'}</td>
                  <td className="py-2.5 text-xs text-slate-700">{noteParts.join(' | ') || '—'}</td>
                </tr>
              );
            })}
            {medications.length === 0 && (
              <tr>
                <td colSpan={6} className="py-4 text-center text-xs text-slate-500">
                  No medications recorded.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>

      {/* Investigations Ordered */}
      {investigations_ordered.length > 0 && (
        <section className="mb-5">
          <h3 className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-600">
            Investigations Ordered
          </h3>
          <p className="text-sm text-slate-900">{investigations_ordered.join(', ')}</p>
        </section>
      )}

      {/* Advice & Follow-Up */}
      {hasAdvice && (
        <section className="border-t border-slate-300 pt-3">
          <h3 className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-600">
            Advice &amp; Follow-Up
          </h3>
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-900">
            {advice_and_followup}
          </p>
        </section>
      )}
    </article>
  );
}
