import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { RotateCcw, RotateCw, ScanLine, ZoomIn, ZoomOut } from 'lucide-react';

interface ScanViewerProps {
  file: File;
  isScanning?: boolean;
  onRescanRotated?: (degrees: number) => void;
}

const MIN_ZOOM = 1.0;
const MAX_ZOOM = 4.0;
const ZOOM_STEP = 0.25;
const DOUBLE_TAP_ZOOM = 2.25;
const DOUBLE_TAP_MS = 280;

interface Point {
  x: number;
  y: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export default function ScanViewer({
  file,
  isScanning = false,
  onRescanRotated,
}: ScanViewerProps) {
  const [objectUrl, setObjectUrl] = useState<string>('');
  const [zoom, setZoom] = useState<number>(1);
  const [rotation, setRotation] = useState<number>(0);
  const [offset, setOffset] = useState<Point>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef<Map<number, Point>>(new Map());
  const pinchStartRef = useRef<{ dist: number; zoom: number } | null>(null);
  const dragStartRef = useRef<{ point: Point; offset: Point } | null>(null);
  const lastTapRef = useRef<number>(0);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setZoom(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
    pointersRef.current.clear();
    pinchStartRef.current = null;
    dragStartRef.current = null;

    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const clampOffset = (nextOffset: Point, scale: number): Point => {
    if (scale <= 1) {
      return { x: 0, y: 0 };
    }
    const stage = stageRef.current;
    const width = stage?.clientWidth ?? 320;
    const height = stage?.clientHeight ?? 320;
    const maxX = Math.max(80, ((scale - 1) * width) / 2);
    const maxY = Math.max(80, ((scale - 1) * height) / 2);
    return {
      x: clamp(nextOffset.x, -maxX, maxX),
      y: clamp(nextOffset.y, -maxY, maxY),
    };
  };

  const applyZoom = (nextZoom: number) => {
    const clampedZoom = clamp(Number(nextZoom.toFixed(2)), MIN_ZOOM, MAX_ZOOM);
    setZoom(clampedZoom);
    setOffset((prev) => clampOffset(prev, clampedZoom));
  };

  const handleZoomOut = () => applyZoom(zoom - ZOOM_STEP);
  const handleZoomIn = () => applyZoom(zoom + ZOOM_STEP);

  const handleRotate = () => {
    setRotation((prev) => (prev + 90) % 360);
  };

  const handleReset = () => {
    setZoom(1);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const point: Point = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, point);

    if (pointersRef.current.size === 2) {
      const [p1, p2] = Array.from(pointersRef.current.values());
      pinchStartRef.current = { dist: Math.max(10, distance(p1, p2)), zoom };
      dragStartRef.current = null;
      setIsDragging(false);
      return;
    }

    if (pointersRef.current.size === 1) {
      const now = Date.now();
      if (now - lastTapRef.current < DOUBLE_TAP_MS) {
        lastTapRef.current = 0;
        if (zoom > 1.1) {
          setZoom(1);
          setOffset({ x: 0, y: 0 });
        } else {
          setZoom(DOUBLE_TAP_ZOOM);
          setOffset({ x: 0, y: 0 });
        }
        dragStartRef.current = null;
        return;
      }
      lastTapRef.current = now;

      if (zoom > 1) {
        dragStartRef.current = { point, offset };
        setIsDragging(true);
      }
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) {
      return;
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const [p1, p2] = Array.from(pointersRef.current.values());
      const ratio = distance(p1, p2) / pinchStartRef.current.dist;
      const nextZoom = clamp(pinchStartRef.current.zoom * ratio, MIN_ZOOM, MAX_ZOOM);
      setZoom(nextZoom);
      setOffset((prev) => clampOffset(prev, nextZoom));
      return;
    }

    if (pointersRef.current.size === 1 && dragStartRef.current && zoom > 1) {
      const dx = event.clientX - dragStartRef.current.point.x;
      const dy = event.clientY - dragStartRef.current.point.y;
      setOffset(
        clampOffset(
          {
            x: dragStartRef.current.offset.x + dx,
            y: dragStartRef.current.offset.y + dy,
          },
          zoom
        )
      );
    }
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }
    if (pointersRef.current.size === 0) {
      dragStartRef.current = null;
      setIsDragging(false);
    }
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-800/70">
        <span
          className="truncate text-xs font-semibold text-slate-700 dark:text-slate-200"
          title={file.name}
        >
          Original Scan
        </span>

        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={handleZoomOut}
            disabled={zoom <= MIN_ZOOM}
            title="Zoom Out"
            aria-label="Zoom Out"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 sm:min-h-[30px] sm:min-w-[30px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <ZoomOut className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </button>

          <span className="min-w-[3.25rem] text-center text-xs font-semibold tabular-nums text-slate-700 dark:text-slate-200">
            {Math.round(zoom * 100)}%
          </span>

          <button
            type="button"
            onClick={handleZoomIn}
            disabled={zoom >= MAX_ZOOM}
            title="Zoom In"
            aria-label="Zoom In"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 sm:min-h-[30px] sm:min-w-[30px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <ZoomIn className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleRotate}
            title="Rotate 90 deg"
            aria-label="Rotate 90 deg"
            className="ml-1 inline-flex min-h-[44px] items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 sm:min-h-[30px] sm:px-2 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RotateCw className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
            <span>90°</span>
          </button>

          <button
            type="button"
            onClick={handleReset}
            title="Reset zoom and rotation"
            aria-label="Reset"
            className="inline-flex min-h-[44px] items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 sm:min-h-[30px] sm:px-2 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RotateCcw className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
            <span>Reset</span>
          </button>

          {rotation % 360 !== 0 && onRescanRotated && (
            <button
              type="button"
              disabled={isScanning}
              onClick={() => onRescanRotated(rotation)}
              className="ml-1 inline-flex min-h-[44px] items-center gap-1 rounded-md bg-[#1e823b] px-2.5 py-1 text-xs font-bold text-white hover:bg-[#17692f] disabled:opacity-60 sm:min-h-[30px]"
            >
              <ScanLine className="h-3.5 w-3.5" />
              <span>Re-scan Rotated</span>
            </button>
          )}
        </div>
      </div>

      <div
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        className="relative flex max-h-[75vh] min-h-[260px] touch-none select-none items-center justify-center overflow-hidden bg-slate-200/70 p-4 dark:bg-slate-950/70"
      >
        {objectUrl && (
          <img
            src={objectUrl}
            alt="Uploaded prescription scan"
            draggable={false}
            className={`max-h-[68vh] max-w-full origin-center rounded-md shadow ${
              isDragging ? '' : 'transition-transform duration-150 ease-out'
            }`}
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${zoom}) rotate(${rotation}deg)`,
            }}
          />
        )}
      </div>

      <p className="border-t border-slate-200 bg-slate-50 px-3 py-1.5 text-center text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-400">
        Pinch, double-tap, or drag to inspect handwriting
      </p>
    </div>
  );
}
