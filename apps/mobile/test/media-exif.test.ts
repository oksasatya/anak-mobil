/// <reference types="bun-types" />
/**
 * The JPEG metadata scan in `features/media/exif.ts`.
 *
 * This is AM-298's definition of done made executable. Expo does not promise
 * that re-encoding drops metadata — the only `exif` option in the API surface
 * controls what ImagePicker hands back to JavaScript, not what is written to
 * the file — so the produced file is checked rather than trusted.
 *
 * The failure this guards is specific: a photo of a car taken in its owner's
 * driveway carries the owner's home coordinates, and the bucket those bytes
 * land in is world-readable.
 */
import { expect, test } from "bun:test";

import { scanJpegHead, type ExifScan } from "@/features/media/exif";

/** SOI, then whatever segments the case needs, then SOS. */
function jpeg(...segments: readonly number[][]): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, ...segments.flat(), 0xff, 0xda, 0x00, 0x0c]);
}

/** A marker segment carrying `payload`, with the two length bytes the format requires. */
function segment(marker: number, payload: readonly number[]): number[] {
  const length = payload.length + 2;
  return [0xff, marker, (length >> 8) & 0xff, length & 0xff, ...payload];
}

const JFIF = [0x4a, 0x46, 0x49, 0x46, 0x00];
const EXIF = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
/** "http://ns.adobe.com/xap/1.0/\0" — XMP's APP1 signature. */
const XMP = [...Buffer.from("http://ns.adobe.com/xap/1.0/\0", "ascii")];

test("a re-encoded JPEG carrying only JFIF is clean", () => {
  expect(scanJpegHead(jpeg(segment(0xe0, JFIF)))).toBe("clean" satisfies ExifScan);
});

test("a bare SOI followed by the scan is clean", () => {
  expect(scanJpegHead(jpeg())).toBe("clean");
});

test("an APP1 carrying EXIF is reported", () => {
  expect(scanJpegHead(jpeg(segment(0xe0, JFIF), segment(0xe1, EXIF)))).toBe("metadata-present");
});

test("an APP1 carrying XMP is reported, though its signature is not Exif", () => {
  // The hole this test exists for. XMP lives in APP1 under a different
  // signature and can hold `exif:GPSLatitude`, so a check matching only
  // `Exif\0\0` would pass a file whose coordinates sit in the other format.
  expect(scanJpegHead(jpeg(segment(0xe1, XMP)))).toBe("metadata-present");
});

test("an APP13 carrying IPTC is reported", () => {
  expect(scanJpegHead(jpeg(segment(0xed, [0x38, 0x42, 0x49, 0x4d])))).toBe("metadata-present");
});

test("an unfamiliar but harmless marker does not block the upload", () => {
  // APP14/Adobe, emitted by some encoders. Reporting it would fail every
  // upload in the product, so the rule is an allowlist of two reported
  // markers rather than a denylist of everything else.
  expect(scanJpegHead(jpeg(segment(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65])))).toBe("clean");
});

test("fill bytes before a marker are skipped, not misread as a marker", () => {
  // 0xFF padding before a marker is legal. Treating it as a marker reads a
  // bogus length and walks into the middle of a segment, where anything can
  // happen — including a confident "clean".
  const withFill = Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xff,
    ...segment(0xe1, EXIF),
    0xff,
    0xda,
    0,
    12,
  ]);
  expect(scanJpegHead(withFill)).toBe("metadata-present");
});

test("a head that ends before the scan is undecidable, never clean", () => {
  // The one way this check could pass a file carrying coordinates: a
  // truncated read that answers "no metadata found".
  const truncated = Uint8Array.from([0xff, 0xd8, ...segment(0xe0, JFIF)]);
  expect(scanJpegHead(truncated)).toBe("undecidable");
});

test("an APP11 carrying a C2PA manifest is reported", () => {
  // JUMBF, the C2PA container. Its `stds.exif` assertions carry GPS, and it is
  // engineered to SURVIVE re-encoding — so it is precisely the "the encoder
  // dropped EXIF but not everything" case this function exists to catch.
  // Added after Task 2's review; the allowlist was APP1 + APP13 only.
  expect(scanJpegHead(jpeg(segment(0xeb, [0x6a, 0x75, 0x6d, 0x62])))).toBe("metadata-present");
});

test("a segment claiming an impossible length is undecidable", () => {
  // A BEHAVIOUR PIN, NOT COVERAGE OF THE GUARD, and saying so is the point.
  //
  // Task 2's review proved `length < 2` is unreachable as a control: the guard
  // fires only when the two length bytes are 0x0000 or 0x0001, and
  // `at += 2 + length` then lands on one of those bytes — never on 0xFF — so
  // the walk answers "undecidable" at the next iteration whether the guard
  // exists or not. Every attempt to build a discriminating vector meets that.
  //
  // The line stays as defence against a future edit to the advance arithmetic,
  // which IS the fragile part — and that edit is already caught, by the APP1
  // test above: mutating `at += 2 + length` to `at += length` lands mid-payload
  // there and turns "metadata-present" into "undecidable".
  //
  // The previous version of this comment claimed the guard stopped an infinite
  // loop or a backwards walk. Both are false: every branch advances `at` by at
  // least one, and `length` is assembled from two unsigned bytes.
  const bogus = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xda, 0, 12]);
  expect(scanJpegHead(bogus)).toBe("undecidable");
});

test("a scan-less JPEG is undecidable rather than clean", () => {
  // `SOI APP0 EOI` — an image with no image in it. An earlier version returned
  // "clean" here via an untested EOI branch, which was a second road to the one
  // answer that lets bytes leave the phone. Removed; this pins its absence.
  const scanless = Uint8Array.from([0xff, 0xd8, ...segment(0xe0, JFIF), 0xff, 0xd9]);
  expect(scanJpegHead(scanless)).toBe("undecidable");
});

test("a file whose second byte is not SOI is undecidable", () => {
  // The SOI half of the magic check was untested — the PNG vector below dies on
  // head[0] alone, so deleting `head[1] !== SOI` passed the whole suite.
  expect(scanJpegHead(Uint8Array.from([0xff, 0x00, 0xff, 0xda, 0x00, 0x0c]))).toBe("undecidable");
});

test("something that is not a JPEG at all is undecidable", () => {
  expect(scanJpegHead(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBe("undecidable");
  expect(scanJpegHead(new Uint8Array())).toBe("undecidable");
});
