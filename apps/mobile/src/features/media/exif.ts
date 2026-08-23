/**
 * Does this JPEG still carry metadata that could hold a location?
 *
 * AM-298's definition of done is that the produced file no longer contains
 * coordinates. Expo promises no such thing — re-encoding drops metadata in
 * practice, and the parent design once relied on "in practice" alone, but
 * that is not a check. AM-270's device check proved the gap: a real
 * geotagged photo through `expo-image-manipulator`'s own re-encode still
 * carried a small EXIF block (orientation, resolution) and an empty
 * Photoshop IRB — GPS was gone, but this scan correctly reported the rest and
 * refused the upload, forever, because nothing removed what it found.
 *
 * `./strip.ts` is that removal now — it makes "no metadata segments" true by
 * construction instead of assumed of the encoder. This file's job did not
 * change: it is still the check, not the fix. What changed is what it checks
 * — `prepare.ts` runs it against `strip.ts`'s own output, so a scan result
 * here verifies OUR work rather than the encoder's unstated promise.
 *
 * Imports nothing, deliberately: `bun test` cannot load a file that reaches a
 * native module, and this is the file most worth testing in the feature.
 */

export type ExifScan = "clean" | "metadata-present" | "undecidable";

const MARKER = 0xff;
const SOI = 0xd8;
const SOS = 0xda;

/**
 * The segments reported, whatever their payload claims to be.
 *
 * `APP1` holds two different formats — EXIF (`Exif\0\0`) and XMP
 * (`http://ns.adobe.com/xap/1.0/\0`) — and XMP can hold `exif:GPSLatitude`, so
 * matching on the EXIF signature alone would pass a file whose coordinates sit
 * in the other one. `APP13` holds Photoshop IRB, which carries IPTC.
 * `APP11` holds JUMBF, the C2PA container, whose `stds.exif` assertions carry
 * GPS — and which is **engineered to survive re-encoding**, making it exactly
 * the "the encoder dropped EXIF but not everything" case this function exists
 * to catch.
 *
 * THIS LIST IS NOT "every marker that can carry a location", and the previous
 * version of this comment claimed it was. Others can: `APP6` carries GoPro
 * GPMF telemetry, `APP2` can carry MPF, `APP3` a Meta/Exif-like block. They are
 * knowingly not reported, because this scan runs on the output of OUR OWN
 * re-encoder rather than on arbitrary input, and that encoder emits `APP0` and
 * nothing exotic. Widening the list costs nothing until it blocks a legitimate
 * upload; revisit it if the encoder ever changes. Found by Task 2's review.
 *
 * An allowlist of what is REPORTED, not a denylist of what is allowed: `APP0`
 * (JFIF) carries density and a thumbnail and every encoder emits it, and an
 * encoder emitting some unfamiliar-but-harmless marker must not block every
 * upload in the product.
 */
const REPORTED: readonly number[] = [0xe1, 0xeb, 0xed];

/**
 * Walk the marker segments of a JPEG head.
 *
 * Every metadata segment sits before the scan data, so reaching `SOS` means
 * there is nothing left to find. Running out of bytes first is `undecidable`
 * and the caller treats that as a failure — a truncated read that answered
 * "clean" is the one way this function could pass a file carrying coordinates.
 *
 * `SOS` is now the ONLY route to `"clean"`. An earlier version also accepted
 * `EOI`, which is reachable only by a JPEG with no scan at all — an image with
 * no image in it. That branch had no test, and it was a second road to the one
 * answer that lets bytes leave the phone; without it such a file is
 * `undecidable`, which is the safer default and one fewer thing to get wrong.
 * Task 2's review found it.
 *
 * The guarantee is about the PRIMARY image's marker chain, not the whole file.
 * A second image concatenated after `EOI` — MPF, or any trailer — is never
 * walked, because the first `SOS` ends the scan. Reading past `SOS` means
 * walking entropy-coded data, which is not worth it: a real multi-picture
 * original carries its EXIF in the primary image too, and that is caught here.
 */
export function scanJpegHead(head: Uint8Array): ExifScan {
  if (head.length < 4 || head[0] !== MARKER || head[1] !== SOI) return "undecidable";

  let at = 2;
  while (at + 1 < head.length) {
    if (head[at] !== MARKER) return "undecidable";

    const marker = head[at + 1];
    // 0xFF before a marker is legal padding, not a marker itself. Reading it
    // as one takes a bogus length and walks into the middle of a segment.
    if (marker === MARKER) {
      at += 1;
      continue;
    }
    if (marker === SOS) return "clean";
    if (REPORTED.includes(marker)) return "metadata-present";

    if (at + 3 >= head.length) return "undecidable";
    // Big-endian, and it counts its own two bytes.
    const length = (head[at + 2] << 8) | head[at + 3];
    if (length < 2) return "undecidable";
    at += 2 + length;
  }
  return "undecidable";
}
