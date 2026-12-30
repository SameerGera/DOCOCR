"""RGB-preserving prescription image preprocessing for Vision LLMs.

Intentionally avoids grayscale conversion and binarization so blue/black pen ink
stays visually distinct from colored clinic letterheads, stamps, and watermarks.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from io import BytesIO
from typing import Final

from PIL import Image, ImageEnhance, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener

register_heif_opener()

MAX_IMAGE_EDGE: Final[int] = 2048
JPEG_QUALITY: Final[int] = 90
AUTOCONTRAST_CUTOFF: Final[float] = 0.5
CONTRAST_FACTOR: Final[float] = 1.12
SHARPNESS_FACTOR: Final[float] = 1.2

ALLOWED_FORMATS: Final[frozenset[str]] = frozenset(
    {"JPEG", "JPG", "PNG", "WEBP", "TIFF", "BMP", "HEIF", "HEIC", "MPO"}
)


class ImageProcessingError(ValueError):
    """Raised when an uploaded prescription file cannot be processed as a valid image."""


@dataclass(frozen=True, slots=True)
class PreprocessedImage:
    """Processed RGB JPEG payload ready for Vision LLM base64 transmission."""

    data: bytes
    base64_data: str
    mime_type: str
    original_format: str
    original_width: int
    original_height: int
    processed_width: int
    processed_height: int
    processed_bytes: int


def _to_rgb_preserving_color(image: Image.Image) -> Image.Image:
    """Convert any supported image mode to RGB without discarding ink color."""
    if image.mode == "RGB":
        return image.copy()

    if image.mode in ("RGBA", "LA", "PA"):
        rgba = image.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.getchannel("A"))
        return background

    if image.mode == "P" and "transparency" in image.info:
        rgba = image.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.getchannel("A"))
        return background

    return image.convert("RGB")


def _resize_if_needed(image: Image.Image, max_edge: int) -> Image.Image:
    """Downscale oversized images with Lanczos resampling while keeping aspect ratio."""
    width, height = image.size
    longest = max(width, height)
    if longest <= max_edge:
        return image
    scale = max_edge / float(longest)
    new_size = (max(1, round(width * scale)), max(1, round(height * scale)))
    return image.resize(new_size, Image.Resampling.LANCZOS)


def preprocess_prescription_image(
    raw_bytes: bytes,
    *,
    max_upload_bytes: int,
    max_edge: int = MAX_IMAGE_EDGE,
) -> PreprocessedImage:
    """Validate, EXIF-orient, enhance in RGB, and JPEG-encode a prescription scan."""
    if not raw_bytes:
        raise ImageProcessingError("Uploaded file is empty.")
    if len(raw_bytes) > max_upload_bytes:
        limit_mb = max_upload_bytes / (1024 * 1024)
        raise ImageProcessingError(
            f"Uploaded image exceeds the maximum allowed size of {limit_mb:.1f} MB."
        )

    try:
        with Image.open(BytesIO(raw_bytes)) as opened:
            original_format = (opened.format or "UNKNOWN").upper()
            if original_format not in ALLOWED_FORMATS:
                raise ImageProcessingError(
                    f"Unsupported image format '{original_format}'. "
                    "Please upload a JPEG, PNG, WebP, HEIC, BMP, or TIFF image."
                )

            opened.load()
            oriented = ImageOps.exif_transpose(opened)
            original_width, original_height = oriented.size
            rgb = _to_rgb_preserving_color(oriented)
    except ImageProcessingError:
        raise
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as exc:
        raise ImageProcessingError(
            "The uploaded file is corrupted or not a valid image."
        ) from exc

    resized = _resize_if_needed(rgb, max_edge=max_edge)

    # Preserve color hue/tone so blue/black handwriting separates from colored templates.
    enhanced = ImageOps.autocontrast(
        resized,
        cutoff=AUTOCONTRAST_CUTOFF,
        preserve_tone=True,
    )
    enhanced = ImageEnhance.Contrast(enhanced).enhance(CONTRAST_FACTOR)
    enhanced = ImageEnhance.Sharpness(enhanced).enhance(SHARPNESS_FACTOR)

    buffer = BytesIO()
    # subsampling=0 (4:4:4 chroma) keeps thin blue/red handwritten strokes crisp.
    enhanced.save(
        buffer,
        format="JPEG",
        quality=JPEG_QUALITY,
        optimize=True,
        subsampling=0,
    )
    processed_bytes = buffer.getvalue()
    processed_width, processed_height = enhanced.size

    return PreprocessedImage(
        data=processed_bytes,
        base64_data=base64.b64encode(processed_bytes).decode("ascii"),
        mime_type="image/jpeg",
        original_format=original_format,
        original_width=original_width,
        original_height=original_height,
        processed_width=processed_width,
        processed_height=processed_height,
        processed_bytes=len(processed_bytes),
    )
