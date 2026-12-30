"""RGB-preserving prescription image preprocessor for Vision LLMs."""

from __future__ import annotations

import base64
from io import BytesIO
from typing import Optional

from PIL import Image, ImageFilter, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener

register_heif_opener()

MAX_FILE_BYTES = 15 * 1024 * 1024
FAST_PASSTHROUGH_BYTES = 450_000
MAX_IMAGE_EDGE = 1280
ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP", "HEIF", "HEIC"}
_EXIF_ORIENTATION_TAG = 274


class ImageValidationError(Exception):
    """Raised when an uploaded image fails validation or decoding."""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def preprocess_image(
    raw_bytes: bytes,
    content_type: Optional[str] = None,
    max_dimension: int = MAX_IMAGE_EDGE,
    read_mode: str = "fast",
) -> tuple[bytes, str, str]:
    """Validate, EXIF-orient, resize, enhance in RGB, and JPEG-encode an image."""
    _ = content_type
    if not raw_bytes:
        raise ImageValidationError(422, "Uploaded file is empty")
    if len(raw_bytes) > MAX_FILE_BYTES:
        raise ImageValidationError(413, "Image exceeds 15 MB limit")

    try:
        img = Image.open(BytesIO(raw_bytes))
        img_format = (img.format or "").upper()
        if img_format not in ALLOWED_FORMATS:
            raise ImageValidationError(
                422,
                f"Unsupported image format '{img_format or 'unknown'}'. Allowed: JPEG, PNG, WEBP, HEIF, HEIC.",
            )

        # Fast-path: skip redundant PIL re-encode for already-compact, correctly oriented RGB JPEGs.
        if (
            read_mode == "fast"
            and img_format == "JPEG"
            and img.mode == "RGB"
            and len(raw_bytes) <= FAST_PASSTHROUGH_BYTES
            and max(img.size) <= max_dimension
        ):
            orientation = img.getexif().get(_EXIF_ORIENTATION_TAG)
            if orientation in (None, 1):
                img.load()
                b64_str = base64.b64encode(raw_bytes).decode("ascii")
                return raw_bytes, "image/jpeg", b64_str

        img.load()
    except ImageValidationError:
        raise
    except (UnidentifiedImageError, OSError) as exc:
        raise ImageValidationError(422, "Unsupported or corrupted image file") from exc

    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.getchannel("A"))
        img = background
    elif img.mode != "RGB":
        img = img.convert("RGB")

    if max(img.size) > max_dimension:
        img.thumbnail((max_dimension, max_dimension), Image.Resampling.LANCZOS)

    img = ImageOps.autocontrast(img, cutoff=1)
    img = img.filter(ImageFilter.UnsharpMask(radius=1.2, percent=110, threshold=3))

    buf = BytesIO()
    img.save(buf, format="JPEG", quality=84, optimize=True)
    out_bytes = buf.getvalue()
    b64_str = base64.b64encode(out_bytes).decode("ascii")
    return out_bytes, "image/jpeg", b64_str
