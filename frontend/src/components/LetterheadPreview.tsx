import { useEffect, useRef, useState } from 'react';
import type { PrescriptionExtractionResponse, PrintSettings } from '../types/prescription';
import PrintView from './PrintView';
import { getPaperDimensionsMm } from './PrintSettingsModal';

interface LetterheadPreviewProps {
  prescription: PrescriptionExtractionResponse;
  printSettings: PrintSettings;
  letterheadDataUrl: string | null;
  todayStr: string;
}

const PX_PER_MM = 96 / 25.4;

export default function LetterheadPreview({
  prescription,
  printSettings,
  letterheadDataUrl,
  todayStr,
}: LetterheadPreviewProps) {
  const dims = getPaperDimensionsMm(printSettings);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0.52);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) {
      return;
    }
    const updateScale = () => {
      const available = Math.max(160, frame.clientWidth);
      const sheetPx = dims.w * PX_PER_MM;
      setScale(available / sheetPx);
    };
    updateScale();
    const observer = new ResizeObserver(updateScale);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [dims.w]);

  const previewSettings: PrintSettings = {
    ...printSettings,
    include_template_bg: Boolean(letterheadDataUrl),
    hide_digital_header: letterheadDataUrl ? true : printSettings.hide_digital_header,
  };

  const sheetWidthPx = dims.w * PX_PER_MM;
  const sheetHeightPx = dims.h * PX_PER_MM;

  return (
    <div className="flex flex-col items-center gap-3 bg-preview-mat p-5 dark:bg-forest-ink/80">
      <div
        ref={frameRef}
        className="relative w-full max-w-[440px] overflow-hidden rounded-sm border border-border-sage bg-crisp-white shadow-[0_14px_34px_-10px_rgba(5,31,32,0.18)]"
        style={{ aspectRatio: `${dims.w} / ${dims.h}` }}
      >
        <div
          className="absolute left-0 top-0 origin-top-left bg-crisp-white"
          style={{
            width: `${sheetWidthPx}px`,
            height: `${sheetHeightPx}px`,
            transform: `scale(${scale})`,
          }}
        >
          {letterheadDataUrl ? (
            <PrintView
              prescription={prescription}
              printSettings={previewSettings}
              letterheadDataUrl={letterheadDataUrl}
              todayStr={todayStr}
            />
          ) : (
            <div
              className="box-border bg-crisp-white text-forest-ink"
              style={{
                width: `${dims.w}mm`,
                height: `${dims.h}mm`,
                paddingTop: `${printSettings.margin_top_mm}mm`,
                paddingRight: `${printSettings.margin_right_mm}mm`,
                paddingBottom: `${printSettings.margin_bottom_mm}mm`,
                paddingLeft: `${printSettings.margin_left_mm}mm`,
              }}
            >
              <PrintView
                prescription={prescription}
                printSettings={previewSettings}
                letterheadDataUrl={null}
                todayStr={todayStr}
              />
            </div>
          )}
        </div>
      </div>

      <div className="flex w-full max-w-[440px] items-center justify-between rounded-lg border border-border-sage bg-crisp-white px-3 py-1.5 dark:border-eucalyptus dark:bg-dark-pine">
        <span className="font-mono text-[11px] font-medium text-forest-ink dark:text-mint-mist">
          Preset: Lung Care Clinic Pad ({printSettings.paper_size}) · Margins: T:
          {printSettings.margin_top_mm} L:{printSettings.margin_left_mm} R:
          {printSettings.margin_right_mm} B:{printSettings.margin_bottom_mm} mm
        </span>
      </div>
    </div>
  );
}
