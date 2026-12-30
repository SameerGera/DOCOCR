export type ReadMode = 'fast' | 'deep';

const FALLBACK_MAX_DIMENSION = 1600;
const TARGET_MAX_BYTES = 3.5 * 1024 * 1024;
const HEIC_MAX_BYTES = 4.2 * 1024 * 1024;

function isHeicFile(file: File): boolean {
  const mime = file.type.toLowerCase();
  if (mime === 'image/heic' || mime === 'image/heif') {
    return true;
  }
  return /\.(heic|heif)$/i.test(file.name);
}

function toJpegFileName(originalName: string): string {
  const trimmed = originalName.trim();
  if (!trimmed) {
    return 'prescription.jpg';
  }
  const withoutExt = trimmed.replace(/\.[^.]+$/, '');
  return `${withoutExt || 'prescription'}.jpg`;
}

function computeTargetDimensions(
  width: number,
  height: number,
  maxDimension: number
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxDimension || longest <= 0) {
    return { width, height };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Failed to encode compressed prescription image.'));
          return;
        }
        resolve(blob);
      },
      'image/jpeg',
      quality
    );
  });
}

function drawSourceToCanvas(
  source: CanvasImageSource,
  targetWidth: number,
  targetHeight: number
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize canvas context for image compression.');
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
  return canvas;
}

async function decodeImage(
  file: File
): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fall back to HTMLImageElement decoding below.
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('Could not decode image file in browser.'));
      element.src = objectUrl;
    });

    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export async function compressPrescriptionImage(
  file: File,
  readMode: ReadMode = 'fast'
): Promise<File> {
  if (isHeicFile(file)) {
    if (file.size <= HEIC_MAX_BYTES) {
      return file;
    }
    throw new Error(
      'HEIC photo is over 4.2 MB. Please convert to JPG/PNG or take a screenshot before uploading.'
    );
  }

  const maxDimension = readMode === 'deep' ? 1600 : 1280;
  const initialQuality = readMode === 'deep' ? 0.85 : 0.8;

  const decoded = await decodeImage(file);
  try {
    const initialSize = computeTargetDimensions(decoded.width, decoded.height, maxDimension);
    const canvas = drawSourceToCanvas(decoded.source, initialSize.width, initialSize.height);

    let blob = await canvasToJpegBlob(canvas, initialQuality);
    if (blob.size > TARGET_MAX_BYTES) {
      blob = await canvasToJpegBlob(canvas, 0.72);
    }

    if (blob.size > TARGET_MAX_BYTES) {
      const smallerSize = computeTargetDimensions(
        decoded.width,
        decoded.height,
        Math.min(maxDimension, FALLBACK_MAX_DIMENSION)
      );
      const smallerCanvas = drawSourceToCanvas(
        decoded.source,
        smallerSize.width,
        smallerSize.height
      );
      blob = await canvasToJpegBlob(smallerCanvas, 0.7);
    }

    return new File([blob], toJpegFileName(file.name), {
      type: 'image/jpeg',
      lastModified: file.lastModified,
    });
  } finally {
    decoded.cleanup();
  }
}
