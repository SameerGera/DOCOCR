import { useEffect, useState } from 'react';
import { RotateCw, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';

interface ScanViewerProps {
  file: File;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3.0;
const ZOOM_STEP = 0.25;

export default function ScanViewer({ file }: ScanViewerProps) {
  const [objectUrl, setObjectUrl] = useState<string>('');
  const [zoom, setZoom] = useState<number>(1);
  const [rotation, setRotation] = useState<number>(0);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setZoom(1);
    setRotation(0);

    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const handleZoomOut = () => {
    setZoom((prev) => Math.max(MIN_ZOOM, Number((prev - ZOOM_STEP).toFixed(2))));
  };

  const handleZoomIn = () => {
    setZoom((prev) => Math.min(MAX_ZOOM, Number((prev + ZOOM_STEP).toFixed(2))));
  };

  const handleRotate = () => {
    setRotation((prev) => (prev + 90) % 360);
  };

  const handleReset = () => {
    setZoom(1);
    setRotation(0);
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2">
        <span className="truncate text-xs font-semibold text-slate-700" title={file.name}>
          Original Scan
        </span>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleZoomOut}
            disabled={zoom <= MIN_ZOOM}
            title="Zoom Out"
            aria-label="Zoom Out"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>

          <span className="min-w-[3.25rem] text-center text-xs font-semibold tabular-nums text-slate-700">
            {Math.round(zoom * 100)}%
          </span>

          <button
            type="button"
            onClick={handleZoomIn}
            disabled={zoom >= MAX_ZOOM}
            title="Zoom In"
            aria-label="Zoom In"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleRotate}
            title="Rotate 90 deg"
            aria-label="Rotate 90 deg"
            className="ml-1 inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            <RotateCw className="h-3.5 w-3.5" />
            <span>90°</span>
          </button>

          <button
            type="button"
            onClick={handleReset}
            title="Reset zoom and rotation"
            aria-label="Reset"
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      <div className="max-h-[75vh] overflow-auto bg-slate-200/70 p-4">
        <div className="flex min-h-[260px] items-center justify-center">
          {objectUrl && (
            <img
              src={objectUrl}
              alt="Uploaded prescription scan"
              className="max-w-full origin-center rounded-md shadow transition-transform duration-150 ease-out"
              style={{
                transform: `scale(${zoom}) rotate(${rotation}deg)`,
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
