/**
 * Strip the metadata segments a JPEG re-encode can still carry.
 *
 * The device check for AM-270 measured what `expo-image-manipulator`'s own
 * output actually contains: GPS is gone, but a small EXIF block (orientation,
 * resolution) and an empty Photoshop IRB survive — and `scanJpegHead`
 * (`exif.ts`) correctly refused every photo the encoder produced, forever.
 * `Orientation` measured `1` on that output, meaning the manipulator bakes
 * rotation into the pixels — so dropping the EXIF block loses no rotation.
 * That first measurement was on a landscape photo whose own orientation was
 * never recorded, so it proved nothing about the case that matters — and
 * Task 9's review said so. The case was then run properly, because getting it
 * wrong rotates EVERY uploaded photo 90 degrees with nothing downstream to
 * notice: the scan would say clean, the server would re-encode, and the
 * variant would be sideways.
 *
 * A fixture stored 1600x1200 LANDSCAPE carrying `Orientation 6` — so a
 * correct viewer shows it as 1200x1600 portrait — went through the real
 * picker. What the server stored: **1200x1600, portrait**. The served variant
 * is 600x800, and the orange band that sat on the stored bitmap's LEFT edge
 * reads back as its TOP strip. The manipulator decodes with orientation
 * applied and bakes the rotation into the pixels, so the segment this drops
 * carries nothing that is not already in the image. Proven, not assumed.
 *
 * Android was never the risk: `Bitmap.compress(JPEG)` writes no APP1 at all.
 *
 * Loosening the scanner to look inside a segment for a location would mean
 * trusting whatever the library happens to write next, and GPS is not the
 * only container that can hold one. Instead this makes "no metadata
 * segments" literally true by removing them ourselves.
 *
 * # What the scan afterwards does and does not prove
 *
 * `scanJpegHead` reports the same three markers this removes, walking the
 * chain with the same arithmetic — so once a strip reaches `SOS`, the scan
 * **cannot** answer anything but `"clean"`. Read as "the output was verified
 * free of location data", that is circular, and an earlier version of this
 * comment said exactly that.
 *
 * What it actually proves is narrower and still worth having: that the strip
 * COMPLETED. Every refusal path below returns the input untouched, and the
 * scan then catches those bytes and refuses the upload. That is the failure
 * mode worth guarding, because it is the silent one.
 *
 * The absence of a location rests on two things instead, and they should be
 * stated rather than implied: location data lives in `APP1`/`APP11`/`APP13`,
 * and our own encoder emits nothing else. A GPS string in a `COM`, `APP2`,
 * `APP3`, or `APP6` segment — or in a trailer after `EOI`, which neither walk
 * reaches — would pass both. `media-strip.test.ts` pins that boundary with a
 * `COM` case so widening the list is a decision, not an accident.
 *
 * Imports nothing, same discipline as `exif.ts`: `bun test` cannot load a
 * file that reaches a native module.
 *
 * Big O: one pass over the input, O(n) time and O(n) space (n = byte length)
 * — every byte is classified once while walking the marker chain, and copied
 * at most once into the output. No nested loop and no re-scan, so there is no
 * quadratic path here even at a multi-megabyte photo.
 */

const MARKER = 0xff;
const SOI = 0xd8;
const SOS = 0xda;

/**
 * Segments dropped. Mirrors `exif.ts`'s `REPORTED` list exactly on purpose —
 * strip what the scan would refuse, nothing more, nothing less, so the two
 * files can never quietly drift apart.
 */
const STRIPPED: readonly number[] = [0xe1, 0xeb, 0xed];

/**
 * Walk the marker segments of a JPEG and drop the ones `scanJpegHead` reports.
 *
 * Returns the input UNCHANGED whenever the walk cannot be trusted — not a
 * JPEG, a segment claiming a length past the end of the buffer, or a byte
 * that isn't `0xFF` where a marker is expected. This function must never
 * corrupt an image it does not understand; refusing to touch it is what makes
 * that true. The caller re-runs `scanJpegHead` on the result either way, so
 * an unstripped-but-untouched file still fails closed rather than uploading.
 */
export function stripJpegMetadata(jpeg: Uint8Array): Uint8Array {
  if (jpeg.length < 4 || jpeg[0] !== MARKER || jpeg[1] !== SOI) return jpeg;

  const kept: Uint8Array[] = [jpeg.subarray(0, 2)]; // SOI
  let at = 2;

  while (at + 1 < jpeg.length) {
    if (jpeg[at] !== MARKER) return jpeg; // desynced — don't guess

    const marker = jpeg[at + 1];
    // 0xFF before a marker is legal padding, not a marker itself — copy the
    // single fill byte and stay in sync, exactly like exif.ts's walk.
    if (marker === MARKER) {
      kept.push(jpeg.subarray(at, at + 1));
      at += 1;
      continue;
    }

    if (marker === SOS) {
      // Scan data is not segment-structured — copy the rest verbatim.
      kept.push(jpeg.subarray(at));
      return concat(kept);
    }

    if (at + 3 >= jpeg.length) return jpeg; // header itself doesn't fit
    // Big-endian, and it counts its own two bytes.
    const length = (jpeg[at + 2] << 8) | jpeg[at + 3];
    // Untested as a CONTROL, and deliberately so: a length below 2 is
    // unreachable from any input that gets this far, because the desync
    // check above already rejects the byte patterns that would produce
    // one. It stays as a guard against a future edit reordering those
    // two checks. `media-exif.test.ts` documents the same shape for its
    // twin. Do not "fix" the coverage with a vector that merely reaches
    // the same `return jpeg` by a different route — that proves nothing.
    if (length < 2) return jpeg;

    const end = at + 2 + length;
    if (end > jpeg.length) return jpeg; // claimed length overruns the buffer

    if (!STRIPPED.includes(marker)) kept.push(jpeg.subarray(at, end));
    at = end;
  }

  return jpeg; // ran out of bytes before SOS — undecidable, leave it alone
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
