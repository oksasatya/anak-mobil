/**
 * The pure decisions the uploader makes: how far to shrink, whether a presign
 * is still good, and how long to wait between polls.
 *
 * Imports nothing, for the same reason `exif.ts` imports nothing — a test
 * cannot load a file that reaches a native module.
 */

/**
 * The longest edge the client uploads.
 *
 * 2048 rather than 1600, which is what `lg` serves today. That number is
 * marked PROVISIONAL in `crates/domain/src/media/policy.rs`, and the pipeline
 * keeps no original — so uploading at exactly the current variant size means
 * that if `lg` is ever raised, every photo already uploaded is capped forever
 * with nothing to regenerate from. One step of headroom costs ~1.6x the bytes.
 */
export const TARGET_MAX_EDGE = 2048;

/** A 12 MP photo at this quality lands around 400-700 KB, far inside 10 MiB. */
export const JPEG_QUALITY = 0.8;

/** How long to keep polling before calling it a timeout. */
export const POLL_GIVE_UP_MS = 60_000;

/**
 * How close to expiry a presigned URL stops being worth starting.
 *
 * A PUT begun with a second left arrives after the signature dies, and the
 * 403 that comes back is indistinguishable from a real refusal.
 */
const PRESIGN_MARGIN_MS = 10_000;

const POLL_DELAYS_MS: readonly number[] = [500, 1000, 2000];
const POLL_CAP_MS = 3000;

export interface PixelSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The size to resize to, or null when the image already fits.
 *
 * Null means "no resize needed", and the caller re-encodes anyway — the
 * re-encode is what strips metadata, so it is never skipped. NEVER upscales:
 * enlarging adds bytes and no detail, and the server fits it back inside 1600
 * on the way to `lg`.
 */
export function targetSize(
  width: number,
  height: number,
  maxEdge: number = TARGET_MAX_EDGE,
): PixelSize | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;

  const longest = Math.max(width, height);
  if (longest <= maxEdge) return null;

  const scale = maxEdge / longest;
  return {
    // `Math.max(1, ...)` because an extreme panorama scales its short edge
    // below half a pixel, and a zero-height resize is not an image.
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Whether a presigned PUT is still worth using.
 *
 * `expiresAt` is RFC 3339, as `ReserveResponse` sends it. An unparseable value
 * is unusable rather than valid — a NaN comparison is false either way, and
 * saying so out loud is what stops the next reader "fixing" it the wrong way.
 */
export function isPresignUsable(expiresAt: string, nowMs: number): boolean {
  const expiry = Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return false;
  return expiry - nowMs > PRESIGN_MARGIN_MS;
}

/** 500ms, 1s, 2s, then 3s forever. */
export function nextPollDelay(attempt: number): number {
  if (attempt < 0) return POLL_DELAYS_MS[0];
  return POLL_DELAYS_MS[attempt] ?? POLL_CAP_MS;
}
