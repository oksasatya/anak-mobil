/// <reference types="bun-types" />
/**
 * `stripJpegMetadata` in `features/media/strip.ts`.
 *
 * The device check for AM-270 found that a real geotagged photo through the
 * real picker was refused forever: `expo-image-manipulator`'s own re-encode
 * drops GPS but keeps a small EXIF block (orientation, resolution) and an
 * empty Photoshop IRB, and `scanJpegHead` correctly reports those segments —
 * it was never wrong, the assumption that the library strips its own output
 * was. This module makes "no metadata segments" literally true instead of
 * assumed, then `scanJpegHead` verifies the result rather than the library's
 * promise.
 *
 * Imports nothing, same discipline as `exif.ts`: `bun test` cannot load a
 * file that reaches a native module.
 */
import { expect, test } from "bun:test";

import { scanJpegHead } from "@/features/media/exif";
import { stripJpegMetadata } from "@/features/media/strip";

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
const ADOBE = [0x41, 0x64, 0x6f, 0x62, 0x65];
const IPTC = [0x38, 0x42, 0x49, 0x4d];

test("APP1 and APP13 are dropped, APP0 survives", () => {
  const input = jpeg(segment(0xe0, JFIF), segment(0xe1, EXIF), segment(0xed, IPTC));
  const stripped = stripJpegMetadata(input);

  expect(stripped).toEqual(jpeg(segment(0xe0, JFIF)));
});

test("scan data after SOS survives byte-for-byte, including trailing bytes", () => {
  const scanData = [0x01, 0x02, 0x03, 0xff, 0x00, 0x04]; // 0xFF 0x00 is a stuffed byte inside entropy data
  const input = Uint8Array.from([
    0xff,
    0xd8,
    ...segment(0xe1, EXIF),
    0xff,
    0xda,
    0x00,
    0x0c,
    ...scanData,
  ]);

  const stripped = stripJpegMetadata(input);

  const expected = Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x0c, ...scanData]);
  expect(stripped).toEqual(expected);
});

test("APP0 and APP14 (Adobe) are both kept — not everything gets dropped", () => {
  const input = jpeg(segment(0xe0, JFIF), segment(0xee, ADOBE));
  const stripped = stripJpegMetadata(input);

  expect(stripped).toEqual(input);
});

test("something that is not a JPEG at all comes back identical", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
  expect(stripJpegMetadata(png)).toEqual(png);

  const empty = new Uint8Array();
  expect(stripJpegMetadata(empty)).toEqual(empty);
});

test("a truncated segment comes back identical rather than corrupted", () => {
  // APP1 claims a length that runs past the end of the buffer.
  const truncated = Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0xff, 0x45, 0x78, 0x69, 0x66]);
  expect(stripJpegMetadata(truncated)).toEqual(truncated);
});

test("a desynced walk (marker byte that is not 0xFF) comes back identical", () => {
  const desynced = Uint8Array.from([0xff, 0xd8, 0x00, 0xe1, 0xff, 0xda, 0x00, 0x0c]);
  expect(stripJpegMetadata(desynced)).toEqual(desynced);
});

test("fill bytes (0xFF padding before a marker) are preserved, not eaten", () => {
  const input = Uint8Array.from([
    0xff,
    0xd8,
    0xff, // one fill byte ahead of the EXIF marker (segment() supplies its own 0xff prefix)
    ...segment(0xe1, EXIF),
    0xff,
    0xda,
    0x00,
    0x0c,
  ]);

  const stripped = stripJpegMetadata(input);

  expect(stripped).toEqual(Uint8Array.from([0xff, 0xd8, 0xff, 0xff, 0xda, 0x00, 0x0c]));
});

test("the property this module exists for: strip turns metadata-present into clean", () => {
  const cases = [
    jpeg(segment(0xe0, JFIF), segment(0xe1, EXIF)),
    jpeg(segment(0xe1, EXIF), segment(0xed, IPTC)),
    jpeg(segment(0xeb, [0x6a, 0x75, 0x6d, 0x62])), // APP11 / JUMBF / C2PA
  ];

  for (const input of cases) {
    expect(scanJpegHead(input)).toBe("metadata-present");
    expect(scanJpegHead(stripJpegMetadata(input))).toBe("clean");
  }
});

test("an already-clean JPEG is unaffected by the round trip", () => {
  const input = jpeg(segment(0xe0, JFIF));
  expect(scanJpegHead(input)).toBe("clean");
  expect(stripJpegMetadata(input)).toEqual(input);
});

test("0xFF-but-not-SOI is refused — the ONE vector the magic check alone catches", () => {
  // Every other "not a JPEG" vector in this file dies somewhere other than
  // the magic check: the PNG one desyncs at `jpeg[at] !== MARKER`, the empty
  // one falls out of the `while`. Delete the whole `jpeg[1] !== SOI` guard
  // and they all still pass — which was true of this suite until Task 9's
  // review mutation-checked it by hand, and is the third time this ticket
  // shipped a guard whose test could not fail.
  //
  // This one can only die on that line. It starts `ff 00`, so it is not a
  // JPEG; but every byte after that is a walkable chain (APP1, then SOS), so
  // without the guard the walk starts at offset 2, finds the APP1, and
  // DROPS IT — mangling a file the function promised to return untouched.
  const notJpeg = Uint8Array.from([
    0xff, 0x00, 0xff, 0xe1, 0x00, 0x04, 0x00, 0x00, 0xff, 0xda, 0x00, 0x0c,
  ]);

  expect(stripJpegMetadata(notJpeg)).toEqual(notJpeg);
});

test("a COM segment survives the strip — the allowlist's blind spot, pinned", () => {
  // NOT a bug being enshrined: a deliberate boundary, recorded so that
  // widening it is a decision rather than an accident. The strip removes
  // APP1/APP11/APP13 and the scan reports the same three, so anything else
  // carrying text — a COM comment, APP2, APP6 — passes both untouched and is
  // called "clean". That is safe only because this runs on our own
  // re-encoder's output, and that encoder emits no such segment. If it ever
  // does, this test fails and the allowlist gets looked at. Found by Task 9's
  // review.
  const comment = jpeg(segment(0xfe, [0x68, 0x69])); // COM, "hi"

  expect(stripJpegMetadata(comment)).toEqual(comment);
  expect(scanJpegHead(comment)).toBe("clean");
});
