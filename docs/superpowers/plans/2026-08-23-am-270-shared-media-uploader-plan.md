# Shared photo picker and uploader — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use `executing-plans-hybrid` to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One picker-and-uploader the whole app shares, so vehicle photos, profile avatars, service
invoices, and problem reports never grow a second upload path.

**Architecture:** A hook owns the state machine (pick → prepare → reserve → PUT → complete → poll →
ready) and two thin primitives render it. Every pure decision — resize maths, presign expiry, poll
backoff, the EXIF scan, and the state transitions themselves — lives in files that import nothing
native, which is what lets `bun test` hold them.

**Tech Stack:** React Native 0.86 · Expo SDK 57 · TypeScript strict · TanStack Query (already
present) · `expo-image-picker`, `expo-image-manipulator`, `expo-file-system` (new) · `bun test`

**Spec:** [docs/superpowers/specs/2026-08-23-am-270-shared-media-uploader-design.md](../specs/2026-08-23-am-270-shared-media-uploader-design.md)

**Tickets:** [AM-270](https://oksasatyaa.atlassian.net/browse/AM-270) ·
[AM-297](https://oksasatyaa.atlassian.net/browse/AM-297) ·
[AM-298](https://oksasatyaa.atlassian.net/browse/AM-298)

---

## Global Constraints

Every task's requirements implicitly include this section. Values are copied verbatim from the spec
and from `crates/domain/src/media/policy.rs`.

- **Bun, never npm.** `bun install`, `bun run`, `bun test`. No `npm` invocation anywhere, including
  inside a `package.json` script.
- **The gate is `make mb-check`** — prettier, `tsc --noEmit`, `expo lint`, `bun test test/`. Run it
  from the repository root. There is no Sonar on this repository; this chain is the gate.
- **Server accepts `image/jpeg`, `image/png`, `image/webp` only.** `image/jpg` is deliberately
  refused. HEIC is refused, and converting it is this ticket's job.
- **`MAX_UPLOAD_BYTES` 10 MiB (10485760)**, `MAX_EDGE` 6000 px, `MAX_PIXELS` 24000000.
- **Client output is always JPEG**, longest edge **2048**, quality **0.8**, never upscaled.
- **`PRESIGN_PUT_TTL` is 15 minutes** (`objects.rs:97`).
- **Poll backoff 500 ms → 1 s → 2 s → 3 s (capped), give up at 60 s.**
- **The PUT to R2 must never carry the `Authorization` header.** It goes nowhere near `apiRequest`.
- **UI strings are Bahasa Indonesia.** Code, comments, commit messages, and this plan are English.
- **Nothing is seeded with fake data.**
- TypeScript rules the repo already follows: props `readonly`, no nested ternaries, no identical
  ternary branches, prefer `?.` and `??=`, `arr.at(-1)` over `arr[arr.length - 1]`, real elements
  over ARIA roles, keep functions under ~15 cognitive complexity, a literal repeated 3+ times
  becomes a `const`.

## Environment facts a fresh implementer cannot discover from the spec

Read these before Task 1. Each one has cost time in this repository already.

1. **`bun test` cannot import anything that reaches a native module.** `@/shared` pulls
   `shared/api/client.ts` → `refresh.ts` → `session/secure.ts` → `expo-secure-store`, and the
   session store reaches `react-native-mmkv` at module load. `test/session.test.ts` fakes mmkv with
   `mock.module`, which replaces the specifier **for the whole process** — so a second test file
   importing the real thing fails when the suite runs together even though it passes alone. This is
   why `policy.ts`, `exif.ts`, and `machine.ts` import **nothing but types**, and why `api.ts` is a
   separate file that no test imports. `features/onboarding/cascade.ts` exists for exactly this
   reason; read its test header.
2. **A type-only import of Ionicons is erased and therefore test-safe.** `features/shell/addActions.ts`
   uses `import type Ionicons from "@expo/vector-icons/Ionicons"` to name glyphs in a file a test can
   import. Copy that pattern; a value import of Ionicons in a tested file breaks the suite.
3. **`noUncheckedIndexedAccess` is OFF.** `apps/mobile/tsconfig.json` sets only `strict: true` over
   `expo/tsconfig.base`. Indexed access is typed `T`, not `T | undefined`, so byte-array code needs
   no extra guards — but the loop bounds still have to be right.
4. **`apiRequest<T>` unwraps the envelope and throws `ApiError`.** `ApiError` is an interface over a
   plain object literal, **not** an `Error` subclass — `instanceof Error` is false and there is no
   `stack`. A `useQuery` must be typed `useQuery<T, ApiError>` or `query.error` is typed as
   something the runtime value is not. See `features/home/queries.ts` for the shape.
5. **Adding these three packages requires a native rebuild.** They ship native code and config
   plugins. `bun install` alone is not enough — the dev client has to be rebuilt, which is Task 1.
6. **Prettier formats every TS file and runs from the repository root**, because `.prettierignore`
   resolves relative to the working directory. Use `make fmt`, never a workspace-local `prettier`.
7. **`expo-file-system`'s modern `UploadOptions` may not expose `httpMethod`.** The documented
   example only shows `uploadType` and `onProgress`. Task 5 says how to check and what to fall back
   to; do not guess.

## Divergence from the spec's file list

The spec sketches `prepare.ts` as the pure resize decision. Splitting differently here, for
environment fact 1: **`policy.ts`** holds every pure decision (resize maths, quality, presign
expiry, poll backoff) and **`prepare.ts`** holds the native orchestration that calls the picker and
the manipulator. Pure and native cannot share a file, because a test importing the file would drag
the native module in.

## File structure

| File | Responsibility | Tested by `bun test`? |
|---|---|---|
| `features/media/types.ts` | Wire types, mirroring `adapter/http/media.rs`. Type-only. | n/a |
| `features/media/policy.ts` | `targetSize`, `JPEG_QUALITY`, `TARGET_MAX_EDGE`, `isPresignUsable`, `nextPollDelay` | yes |
| `features/media/exif.ts` | `scanJpegHead` — the AM-298 proof | yes |
| `features/media/machine.ts` | `UploadItem`, `UploadEvent`, `reduce` | yes |
| `features/media/api.ts` | `reserveMedia`, `completeMedia`, `viewMedia` | no (reaches `@/shared`) |
| `features/media/prepare.ts` | Picker + manipulator + the EXIF gate | no (native) |
| `features/media/upload.ts` | The single PUT to R2, progress, cancel | no (native) |
| `features/media/useMediaUpload.ts` | Wires effects onto the machine | no (needs a renderer) |
| `features/media/AmPhotoTile.tsx` | Preview, progress, retry, remove | no |
| `features/media/AmPhotoPicker.tsx` | The "tambah" affordance and its sheet | no |

## Run shape

Read `Files:` and `Interfaces:` on every task before dispatching any of them.

- **Independent, may run concurrently:** Task 2 (`exif.ts`), Task 3 (`policy.ts`), Task 4
  (`types.ts` + `api.ts`), Task 6 (`machine.ts`). None shares a file with another and none consumes
  another's output.
- **Serialised, and on what:** Task 5 (`upload.ts`) waits on Task 1 (the package must exist) and
  Task 4 (it takes the reserve response). Task 7 (the hook) waits on 2, 3, 4, 5, and 6 — it is the
  one place they meet. Task 8 waits on 7 for the hook's return shape. Task 9 waits on 8.
- **Risk concentrates in Task 2 and Task 9.** Task 2 is the function that decides whether a
  photograph's coordinates leave the phone; Task 9 is the only check that the whole chain actually
  strips them on a real device. Neither is mechanical and neither may be folded into a batch.
- **Task 1 blocks every device check** but blocks none of the pure work.

---

### Task 1: Install the three packages and declare the permissions

**Files:**

- Modify: `apps/mobile/package.json` (through `expo install`, not by hand)
- Modify: `apps/mobile/app.config.ts` — the `plugins` array
- Modify: `bun.lock`

**Interfaces:**

- Consumes: nothing.
- Produces: `expo-image-picker`, `expo-image-manipulator`, and `expo-file-system` importable, and a
  dev client that boots with them.

**TDD: no** — a dependency and config change with no branching logic. Verified by the app launching
and the permission dialog appearing in Task 9.

- [ ] **Step 1: Install the packages with the versions Expo pins for this SDK**

`expo install` resolves the version matching SDK 57. `bun add` would resolve latest and can install
a package built against a different SDK.

```bash
cd apps/mobile && bunx expo install expo-image-picker expo-image-manipulator expo-file-system
```

- [ ] **Step 2: Declare the permission strings**

In `apps/mobile/app.config.ts`, add to the `plugins` array, after `"expo-secure-store"`:

```ts
[
  "expo-image-picker",
  {
    // The first privacy text anybody in this product reads. It says what the
    // photo is for and stops there — no reassurance the code does not deliver.
    photosPermission:
      "AnakMobil butuh akses galeri untuk mengunggah foto mobil kamu.",
    cameraPermission: "AnakMobil butuh akses kamera untuk memotret mobil kamu.",
  },
],
```

- [ ] **Step 3: Rebuild the dev client and confirm it boots**

```bash
cd apps/mobile && bunx expo run:ios
```

Expected: the build succeeds and the app launches to Beranda. A red screen naming one of the three
modules means the native build did not pick them up — rebuild rather than reloading JS.

- [ ] **Step 4: Run the gate**

```bash
make mb-check
```

Expected: `mobile gate green`.

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/package.json apps/mobile/app.config.ts bun.lock
git commit -m "build(mobile): add the picker, manipulator, and file-system packages

Three Expo modules the shared uploader needs, installed through expo
install so the versions match SDK 57 rather than resolving to latest.

The permission strings are Bahasa Indonesia and say what the photo is
for and nothing more — they are the first privacy text anyone in this
product reads, and a reassurance the code does not deliver would be
worse than the plain sentence."
```

---

### Task 2: `exif.ts` — prove the produced file carries no coordinates

**Files:**

- Create: `apps/mobile/src/features/media/exif.ts`
- Test: `apps/mobile/test/media-exif.test.ts`

**Interfaces:**

- Consumes: nothing. This file imports nothing at all.
- Produces:
  ```ts
  export type ExifScan = "clean" | "metadata-present" | "undecidable";
  export function scanJpegHead(head: Uint8Array): ExifScan;
  ```

**TDD: yes** — a pure byte walker whose wrong answer leaks somebody's home address. Failing test
first.

- [ ] **Step 1: Write the failing test**

Create `apps/mobile/test/media-exif.test.ts`:

```ts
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
  const withFill = Uint8Array.from([0xff, 0xd8, 0xff, 0xff, ...segment(0xe1, EXIF), 0xff, 0xda, 0, 12]);
  expect(scanJpegHead(withFill)).toBe("metadata-present");
});

test("a head that ends before the scan is undecidable, never clean", () => {
  // The one way this check could pass a file carrying coordinates: a
  // truncated read that answers "no metadata found".
  const truncated = Uint8Array.from([0xff, 0xd8, ...segment(0xe0, JFIF)]);
  expect(scanJpegHead(truncated)).toBe("undecidable");
});

test("a segment claiming an impossible length is undecidable", () => {
  // length < 2 cannot be right — the two length bytes count themselves — and
  // trusting it would make the walk loop forever or skip backwards.
  const bogus = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xda, 0, 12]);
  expect(scanJpegHead(bogus)).toBe("undecidable");
});

test("something that is not a JPEG at all is undecidable", () => {
  expect(scanJpegHead(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBe("undecidable");
  expect(scanJpegHead(new Uint8Array())).toBe("undecidable");
});
```

- [ ] **Step 2: Run it and watch it fail for the intended reason**

```bash
cd apps/mobile && bun test test/media-exif.test.ts
```

Expected: FAIL — the module `@/features/media/exif` does not resolve. Not a syntax error in the
test.

- [ ] **Step 3: Write the implementation**

Create `apps/mobile/src/features/media/exif.ts`:

```ts
/**
 * Does this JPEG still carry metadata that could hold a location?
 *
 * AM-298's definition of done is that the produced file no longer contains
 * coordinates. Expo promises no such thing — re-encoding drops metadata in
 * practice, and both `policy.rs` and the parent design rely on that, but "in
 * practice" is not a check. This is the check, and it has tests.
 *
 * Imports nothing, deliberately: `bun test` cannot load a file that reaches a
 * native module, and this is the file most worth testing in the feature.
 */

export type ExifScan = "clean" | "metadata-present" | "undecidable";

const MARKER = 0xff;
const SOI = 0xd8;
const SOS = 0xda;
const EOI = 0xd9;

/**
 * The two segments that can carry a location, reported whatever their payload
 * claims to be.
 *
 * APP1 holds two different formats — EXIF (`Exif\0\0`) and XMP
 * (`http://ns.adobe.com/xap/1.0/\0`) — and XMP can hold `exif:GPSLatitude`, so
 * matching on the EXIF signature alone would pass a file whose coordinates sit
 * in the other one. APP13 holds Photoshop IRB, which carries IPTC.
 *
 * An allowlist of what is REPORTED, not a denylist of what is allowed: APP0
 * (JFIF) carries density and a thumbnail and every encoder emits it, and an
 * encoder emitting some unfamiliar-but-harmless marker must not block every
 * upload in the product.
 */
const REPORTED: readonly number[] = [0xe1, 0xed];

/**
 * Walk the marker segments of a JPEG head.
 *
 * Every metadata segment sits before the scan data, so reaching `SOS` means
 * there is nothing left to find. Running out of bytes first is `undecidable`
 * and the caller treats that as a failure — a truncated read that answered
 * "clean" is the one way this function could pass a file carrying coordinates.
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
    if (marker === SOS || marker === EOI) return "clean";
    if (REPORTED.includes(marker)) return "metadata-present";

    if (at + 3 >= head.length) return "undecidable";
    // Big-endian, and it counts its own two bytes.
    const length = (head[at + 2] << 8) | head[at + 3];
    if (length < 2) return "undecidable";
    at += 2 + length;
  }
  return "undecidable";
}
```

- [ ] **Step 4: Run the test and the whole suite**

```bash
cd apps/mobile && bun test test/media-exif.test.ts && bun test test/
```

Expected: the new file passes, and the existing 145 tests still pass.

- [ ] **Step 5: Commit**

```bash
make fmt
git add apps/mobile/src/features/media/exif.ts apps/mobile/test/media-exif.test.ts
git commit -m "feat(mobile): scan a produced JPEG for location-bearing metadata

AM-298's definition of done, made executable. Expo does not promise that
re-encoding strips metadata, so the produced file is checked rather than
trusted.

Reports on the segment, not on its signature: APP1 carries both EXIF and
XMP, and XMP can hold exif:GPSLatitude, so matching Exif\\0\\0 alone would
pass a file whose coordinates sit in the other format. APP13 carries IPTC.
Everything else, APP0/JFIF included, is allowed — an allowlist of two
reported markers rather than a denylist that a harmless encoder marker
would trip.

A head that runs out before the scan is undecidable and fails. A truncated
read answering clean is the one way this could pass a geotagged file."
```

---

### Task 3: `policy.ts` — the pure numbers

**Files:**

- Create: `apps/mobile/src/features/media/policy.ts`
- Test: `apps/mobile/test/media-policy.test.ts`

**Interfaces:**

- Consumes: nothing.
- Produces:
  ```ts
  export const TARGET_MAX_EDGE: 2048;
  export const JPEG_QUALITY: 0.8;
  export const POLL_GIVE_UP_MS: 60_000;
  export interface PixelSize { readonly width: number; readonly height: number }
  export function targetSize(width: number, height: number, maxEdge?: number): PixelSize | null;
  export function isPresignUsable(expiresAt: string, nowMs: number): boolean;
  export function nextPollDelay(attempt: number): number;
  ```

**TDD: yes** — three small functions with exact contracts, each of which is wrong in a way nothing
downstream would notice.

- [ ] **Step 1: Write the failing test**

Create `apps/mobile/test/media-policy.test.ts`:

```ts
/// <reference types="bun-types" />
/**
 * The pure decisions in `features/media/policy.ts` — how far to shrink a
 * photo, whether a presigned URL can still be used, and how long to wait
 * between polls.
 *
 * Each is small and each is wrong silently. An upscale wastes bytes and
 * quality on every upload; a presign judged usable one second after it
 * expires turns a retry into a 403 the person cannot act on; a backoff that
 * returns 0 hammers the API while a worker is busy.
 */
import { expect, test } from "bun:test";

import {
  isPresignUsable,
  JPEG_QUALITY,
  nextPollDelay,
  targetSize,
  TARGET_MAX_EDGE,
} from "@/features/media/policy";

test("a landscape photo is fitted to the long edge with its aspect kept", () => {
  // 4032x3024 is what an iPhone shoots.
  expect(targetSize(4032, 3024)).toEqual({ width: 2048, height: 1536 });
});

test("a portrait photo is fitted on its own long edge", () => {
  expect(targetSize(3024, 4032)).toEqual({ width: 1536, height: 2048 });
});

test("an image already inside the bound is left alone rather than upscaled", () => {
  // Null means "no resize", not "no answer". Upscaling would add bytes and no
  // detail, and the server downsizes again anyway.
  expect(targetSize(1600, 900)).toBeNull();
  expect(targetSize(TARGET_MAX_EDGE, 100)).toBeNull();
});

test("an image one pixel over the bound is resized", () => {
  // Both sides of the boundary, so flipping > to >= is caught.
  expect(targetSize(TARGET_MAX_EDGE + 1, 100)).not.toBeNull();
});

test("the resized edges never round down to zero", () => {
  // An extreme panorama: 12000x3 scales to a height below half a pixel.
  const size = targetSize(12_000, 3);
  expect(size?.width).toBe(TARGET_MAX_EDGE);
  expect(size?.height).toBeGreaterThanOrEqual(1);
});

test("nonsense dimensions ask for no resize rather than producing one", () => {
  expect(targetSize(0, 100)).toBeNull();
  expect(targetSize(-1, 100)).toBeNull();
  expect(targetSize(Number.NaN, 100)).toBeNull();
});

test("the quality is the ratified constant", () => {
  expect(JPEG_QUALITY).toBe(0.8);
  expect(TARGET_MAX_EDGE).toBe(2048);
});

test("a presign is usable until it expires and not after", () => {
  const expires = "2026-08-23T10:15:00.000Z";
  const at = (iso: string) => Date.parse(iso);
  expect(isPresignUsable(expires, at("2026-08-23T10:00:00.000Z"))).toBe(true);
  expect(isPresignUsable(expires, at("2026-08-23T10:20:00.000Z"))).toBe(false);
});

test("a presign about to expire is already treated as unusable", () => {
  // A PUT started with four seconds left arrives after it. The margin is what
  // stops a retry burning its one attempt on a URL that dies mid-flight.
  const expires = "2026-08-23T10:15:00.000Z";
  expect(isPresignUsable(expires, Date.parse("2026-08-23T10:14:55.000Z"))).toBe(false);
});

test("an unparseable expiry is treated as unusable, not as valid forever", () => {
  expect(isPresignUsable("not a date", Date.now())).toBe(false);
});

test("the poll backoff climbs and then holds at the cap", () => {
  expect(nextPollDelay(0)).toBe(500);
  expect(nextPollDelay(1)).toBe(1000);
  expect(nextPollDelay(2)).toBe(2000);
  expect(nextPollDelay(3)).toBe(3000);
  expect(nextPollDelay(50)).toBe(3000);
});

test("the poll backoff never returns zero for a negative attempt", () => {
  // Defensive: a caller counting down instead of up would otherwise spin.
  expect(nextPollDelay(-1)).toBe(500);
});
```

- [ ] **Step 2: Run it and watch it fail**

```bash
cd apps/mobile && bun test test/media-policy.test.ts
```

Expected: FAIL — `@/features/media/policy` does not resolve.

- [ ] **Step 3: Write the implementation**

Create `apps/mobile/src/features/media/policy.ts`:

```ts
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
```

- [ ] **Step 4: Run the test and the suite**

```bash
cd apps/mobile && bun test test/media-policy.test.ts && bun test test/
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
make fmt
git add apps/mobile/src/features/media/policy.ts apps/mobile/test/media-policy.test.ts
git commit -m "feat(mobile): the uploader's pure decisions — resize, expiry, backoff

Three small functions, each wrong in a way nothing downstream would
notice. targetSize never upscales and never rounds an edge to zero;
isPresignUsable treats an unparseable expiry as unusable rather than
valid forever, and stops ten seconds early so a PUT does not arrive
after its own signature dies; nextPollDelay climbs and holds.

The upload edge is 2048 rather than the 1600 that lg serves. That number
is PROVISIONAL and the pipeline keeps no original, so uploading at
exactly the current variant size would cap every existing photo forever
the day it is raised."
```

---

### Task 4: `types.ts` and `api.ts` — the three calls

**Files:**

- Create: `apps/mobile/src/features/media/types.ts`
- Create: `apps/mobile/src/features/media/api.ts`

**Interfaces:**

- Consumes: `apiRequest` from `@/shared`.
- Produces:
  ```ts
  // types.ts
  export type MediaState = "pending" | "processing" | "ready" | "failed";
  export interface ReserveResponse {
    readonly id: string;
    readonly upload_url: string;
    readonly content_type: string;
    readonly expires_at: string;
  }
  export interface MediaVariant { readonly name: string; readonly url: string }
  export interface MediaView {
    readonly id: string;
    readonly state: MediaState;
    readonly width: number | null;
    readonly height: number | null;
    readonly variants: readonly MediaVariant[];
  }
  // api.ts
  export function reserveMedia(mime: string, byteSize: number): Promise<ReserveResponse>;
  export function completeMedia(id: string): Promise<void>;
  export function viewMedia(id: string): Promise<MediaView>;
  export function discardMedia(id: string): Promise<void>;
  ```

**TDD: no** — four thin wrappers over `apiRequest` with no branching. No test imports this file; see
environment fact 1.

- [ ] **Step 1: Write `types.ts`**

```ts
/**
 * `POST /media`, `GET /media/{id}`, on the wire.
 *
 * Hand-written against `ReserveResponse`, `MediaResponse`, and
 * `VariantResponse` in `apps/api/crates/runtime/src/adapter/http/media.rs`.
 * Those structs carry no `#[serde(rename_all)]`, so every key is the Rust
 * field name unchanged — snake_case. `MediaState` DOES rename to snake_case.
 *
 * Type-only: nothing here is imported at runtime, which keeps this file
 * loadable from a test.
 */

export type MediaState = "pending" | "processing" | "ready" | "failed";

export interface ReserveResponse {
  readonly id: string;
  /** Presigned PUT, valid for PRESIGN_PUT_TTL (15 minutes). */
  readonly upload_url: string;
  /** The exact `Content-Type` header the PUT must send. */
  readonly content_type: string;
  /** RFC 3339. */
  readonly expires_at: string;
}

export interface MediaVariant {
  readonly name: string;
  readonly url: string;
}

export interface MediaView {
  readonly id: string;
  readonly state: MediaState;
  readonly width: number | null;
  readonly height: number | null;
  /** Empty until `ready`. */
  readonly variants: readonly MediaVariant[];
}
```

- [ ] **Step 2: Write `api.ts`**

```ts
import { apiRequest } from "@/shared";

import type { MediaView, ReserveResponse } from "./types";

/**
 * The three calls that surround the upload, plus the one that cleans up after
 * a presign expired.
 *
 * The PUT itself is NOT here — see `upload.ts`. It goes to Cloudflare rather
 * than to the API, and `apiRequest` attaches the session's Authorization
 * header, which must never be sent to a third-party host.
 */

/** `POST /media` — mints a capability. 429 when the presign limiter refuses. */
export function reserveMedia(mime: string, byteSize: number): Promise<ReserveResponse> {
  return apiRequest<ReserveResponse>("/media", {
    method: "POST",
    body: { mime, byte_size: byteSize },
  });
}

/**
 * `POST /media/{id}/complete` — 202, the work is accepted rather than done.
 *
 * The response carries only the id and is deliberately discarded: the state is
 * absent from it because a worker may already have moved it, so anything read
 * here would be stale on arrival. Poll `viewMedia` instead.
 */
export async function completeMedia(id: string): Promise<void> {
  await apiRequest<{ id: string }>(`/media/${encodeURIComponent(id)}/complete`, {
    method: "POST",
  });
}

/** `GET /media/{id}` — also the poll while processing runs. */
export function viewMedia(id: string): Promise<MediaView> {
  return apiRequest<MediaView>(`/media/${encodeURIComponent(id)}`);
}

/**
 * `DELETE /media/{id}` — hands the row to the cleanup sweep.
 *
 * Called when a presign expired and a new id was taken, so the abandoned row
 * does not become an orphan that only the sweep will ever notice. Idempotent:
 * 204 whether or not it has already been applied, so a failure here is logged
 * and swallowed rather than surfaced — the sweep is the backstop.
 */
export async function discardMedia(id: string): Promise<void> {
  await apiRequest<never>(`/media/${encodeURIComponent(id)}`, { method: "DELETE" });
}
```

- [ ] **Step 3: Typecheck**

```bash
cd apps/mobile && bunx tsc --noEmit
```

Expected: `EXIT=0`.

- [ ] **Step 4: Commit**

```bash
make fmt
git add apps/mobile/src/features/media/types.ts apps/mobile/src/features/media/api.ts
git commit -m "feat(mobile): wire types and the three media calls

Hand-written against adapter/http/media.rs, snake_case because those
structs carry no rename_all.

The PUT is deliberately absent from this file. It goes to Cloudflare
rather than to the API, and apiRequest attaches the session bearer
token — sending that to a third-party host is a credential leak, and the
presigned URL carries its own authorisation anyway.

discardMedia exists because the parent design's answer to an expired
presign — re-presign the same media_id — has no endpoint. Taking a new
id and deleting the old one closes the orphan immediately instead of
leaving it for the sweep."
```

---

### Task 5: `upload.ts` — the single PUT to R2

**Files:**

- Create: `apps/mobile/src/features/media/upload.ts`

**Interfaces:**

- Consumes: `ReserveResponse` from Task 4; the `expo-file-system` package from Task 1.
- Produces:
  ```ts
  export interface UploadHandle {
    readonly done: Promise<void>;
    cancel: () => void;
  }
  export function putToStorage(
    fileUri: string,
    reserved: ReserveResponse,
    onProgress: (fraction: number) => void,
  ): UploadHandle;
  ```

**TDD: no** — a native call with no branching worth a unit test. Verified in Task 9 by killing the
network mid-upload.

- [ ] **Step 1: Read the installed type definitions before writing anything**

The modern `UploadOptions` may not expose `httpMethod`; the documented example only shows
`uploadType` and `onProgress`. Do not guess.

```bash
cd apps/mobile && grep -rn "UploadOptions\|httpMethod\|UploadType" node_modules/expo-file-system/build/*.d.ts | head -30
```

If `httpMethod` and `headers` are present on the modern `UploadOptions`, use the modern API as
written in Step 2. **If either is missing**, use `expo-file-system/legacy`'s
`FileSystem.uploadAsync(url, fileUri, { httpMethod: "PUT", headers, uploadType:
FileSystem.FileSystemUploadType.BINARY_CONTENT })`, which documents both — and record the fallback
in a comment naming the missing field, so the next reader knows it was checked rather than assumed.

- [ ] **Step 2: Write the implementation**

```ts
import { File, UploadType } from "expo-file-system";

import type { ReserveResponse } from "./types";

/**
 * The one request in this app that does not go to our API.
 *
 * It PUTs to Cloudflare R2 through the presigned URL, which carries its own
 * authorisation in the query string. `apiRequest` is deliberately not used:
 * it attaches the session's bearer token, and sending that to a third-party
 * host is a credential leak that cannot be recalled.
 *
 * `Content-Type` is the exact string the server signed. R2 verifies it against
 * the signature, so a header that merely means the same thing — `image/jpg`
 * for `image/jpeg` — is a 403.
 */

export interface UploadHandle {
  /** Resolves when the bytes are in the bucket; rejects on failure or cancel. */
  readonly done: Promise<void>;
  /** Cancels in flight. Called when the screen that owns the upload unmounts. */
  cancel: () => void;
}

export function putToStorage(
  fileUri: string,
  reserved: ReserveResponse,
  onProgress: (fraction: number) => void,
): UploadHandle {
  const task = new File(fileUri).createUploadTask(reserved.upload_url, {
    uploadType: UploadType.BINARY_CONTENT,
    httpMethod: "PUT",
    headers: { "Content-Type": reserved.content_type },
    onProgress: ({ bytesSent, totalBytes }) => {
      // totalBytes is 0 before the first chunk on some platforms; dividing
      // then yields NaN and a progress bar that disappears.
      if (totalBytes > 0) onProgress(Math.min(1, bytesSent / totalBytes));
    },
  });

  const done = task.uploadAsync().then((result) => {
    // R2 answers 200 with an empty body. Anything else is a real failure and
    // the status is the only thing that says which — a rejected promise here
    // would lose it.
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`storage refused the upload (${result.status})`);
    }
  });

  return {
    done,
    cancel: () => void task.cancelAsync(),
  };
}
```

- [ ] **Step 3: Typecheck**

```bash
cd apps/mobile && bunx tsc --noEmit
```

Expected: `EXIT=0`. A type error on `httpMethod` or `headers` means Step 1's check was skipped —
go back and take the legacy fallback.

- [ ] **Step 4: Commit**

```bash
make fmt
git add apps/mobile/src/features/media/upload.ts
git commit -m "feat(mobile): PUT the prepared file straight to object storage

The one request in this app that does not go to our API, and the reason
it is its own file: apiRequest attaches the session bearer token, and
sending that to Cloudflare would be a credential leak with no recall.
The presigned URL carries its own authorisation.

Content-Type is the exact string the server signed rather than an
equivalent one — R2 checks it against the signature, so image/jpg for
image/jpeg is a 403.

Progress guards against a zero total, which some platforms report before
the first chunk and which turns the fraction into NaN."
```

---

### Task 6: `machine.ts` — the state transitions

**Files:**

- Create: `apps/mobile/src/features/media/machine.ts`
- Test: `apps/mobile/test/media-machine.test.ts`

**Interfaces:**

- Consumes: `MediaVariant` from `./types` (type-only).
- Produces:
  ```ts
  export type ResumeStep = "preparing" | "reserving" | "uploading" | "completing" | "processing";
  export type ItemStatus =
    | { readonly step: "queued" }
    | { readonly step: "preparing" }
    | { readonly step: "reserving" }
    | { readonly step: "uploading"; readonly progress: number }
    | { readonly step: "completing" }
    | { readonly step: "processing" }
    | { readonly step: "ready"; readonly variants: readonly MediaVariant[] }
    | { readonly step: "failed"; readonly reason: string; readonly resumeAt: ResumeStep | null };
  export interface UploadItem {
    readonly key: string;
    readonly sourceUri: string;
    readonly preparedUri: string | null;
    readonly byteSize: number | null;
    readonly mediaId: string | null;
    readonly reserved: ReserveResponse | null;
    readonly status: ItemStatus;
  }
  export type UploadEvent = /* the union in Step 3 */;
  export function reduce(items: readonly UploadItem[], event: UploadEvent): readonly UploadItem[];
  export function isSettled(item: UploadItem): boolean;
  ```

**TDD: yes** — this is where AM-297's "coba lagi tanpa memilih ulang" is either true or not, and
where a late callback landing after a removal either corrupts the list or does not.

- [ ] **Step 1: Write the failing test**

Create `apps/mobile/test/media-machine.test.ts`:

```ts
/// <reference types="bun-types" />
/**
 * The upload state machine in `features/media/machine.ts`.
 *
 * Two properties are worth a net, and neither is visible in a screenshot.
 *
 * AM-297's definition of done says a failed photo can be retried "tanpa
 * memilih ulang" — so a retry must resume at the step that failed and keep
 * everything the earlier steps produced. A reducer that reset the item to
 * `queued` would satisfy every visual check and quietly make the person pick
 * the photo again.
 *
 * And every event here arrives from an async callback, so events land after
 * their item was removed, and progress lands after a failure. Both must be
 * no-ops rather than resurrections.
 */
import { expect, test } from "bun:test";

import {
  isSettled,
  reduce,
  type UploadEvent,
  type UploadItem,
} from "@/features/media/machine";

const RESERVED = {
  id: "media-1",
  upload_url: "https://r2.example/anakmobil/staging/media-1?sig=x",
  content_type: "image/jpeg",
  expires_at: "2026-08-23T10:15:00.000Z",
} as const;

/** Walk a list of events from empty, which is how the hook drives it. */
function run(...events: readonly UploadEvent[]): readonly UploadItem[] {
  return events.reduce(reduce, [] as readonly UploadItem[]);
}

const ADDED: UploadEvent = { type: "added", key: "k1", sourceUri: "file:///src.heic" };
const PREPARED: UploadEvent = {
  type: "prepared",
  key: "k1",
  uri: "file:///out.jpg",
  byteSize: 512_000,
};
const RESERVED_EVENT: UploadEvent = { type: "reserved", key: "k1", reserved: RESERVED };

test("an added item starts queued and carries its source", () => {
  const [item] = run(ADDED);
  expect(item.status.step).toBe("queued");
  expect(item.sourceUri).toBe("file:///src.heic");
  expect(item.preparedUri).toBeNull();
});

test("the happy path reaches ready with its variants", () => {
  const [item] = run(
    ADDED,
    PREPARED,
    RESERVED_EVENT,
    { type: "progress", key: "k1", fraction: 0.5 },
    { type: "uploaded", key: "k1" },
    { type: "accepted", key: "k1" },
    { type: "ready", key: "k1", variants: [{ name: "lg", url: "https://cdn/lg.webp" }] },
  );
  expect(item.status).toEqual({
    step: "ready",
    variants: [{ name: "lg", url: "https://cdn/lg.webp" }],
  });
});

test("a retry resumes at the failed step and keeps the prepared file", () => {
  // The whole point of AM-297's "tanpa memilih ulang". Resetting to queued
  // would pass every visual check and make the person pick the photo again.
  const [item] = run(
    ADDED,
    PREPARED,
    RESERVED_EVENT,
    { type: "failed", key: "k1", reason: "Koneksi terputus.", resumeAt: "uploading" },
    { type: "retried", key: "k1" },
  );
  expect(item.status.step).toBe("uploading");
  expect(item.preparedUri).toBe("file:///out.jpg");
  expect(item.reserved).toEqual(RESERVED);
});

test("a retry of a failure that is not retryable does nothing", () => {
  const [item] = run(
    ADDED,
    PREPARED,
    { type: "failed", key: "k1", reason: "Kuota foto penuh.", resumeAt: null },
    { type: "retried", key: "k1" },
  );
  expect(item.status).toEqual({ step: "failed", reason: "Kuota foto penuh.", resumeAt: null });
});

test("a retry of an item that has not failed does nothing", () => {
  const [item] = run(ADDED, PREPARED, RESERVED_EVENT, { type: "retried", key: "k1" });
  expect(item.status.step).toBe("reserving");
});

test("progress arriving after a failure does not resurrect the item", () => {
  // The upload task's onProgress fires once more after the request rejects.
  const [item] = run(
    ADDED,
    PREPARED,
    RESERVED_EVENT,
    { type: "progress", key: "k1", fraction: 0.4 },
    { type: "failed", key: "k1", reason: "Koneksi terputus.", resumeAt: "uploading" },
    { type: "progress", key: "k1", fraction: 0.6 },
  );
  expect(item.status.step).toBe("failed");
});

test("an event for a key that is gone is dropped rather than re-adding it", () => {
  // Every event here comes from an async callback, and a person can remove a
  // photo while its upload is in flight.
  const items = run(ADDED, PREPARED, { type: "removed", key: "k1" }, RESERVED_EVENT);
  expect(items).toHaveLength(0);
});

test("an event for a key that never existed is dropped", () => {
  const items = run(ADDED, { type: "ready", key: "ghost", variants: [] });
  expect(items).toHaveLength(1);
  expect(items[0].status.step).toBe("queued");
});

test("two items advance independently", () => {
  const items = run(
    ADDED,
    { type: "added", key: "k2", sourceUri: "file:///second.jpg" },
    PREPARED,
    { type: "failed", key: "k2", reason: "Koneksi terputus.", resumeAt: "preparing" },
  );
  expect(items[0].status.step).toBe("reserving");
  expect(items[1].status.step).toBe("failed");
});

test("reduce never mutates the list it was given", () => {
  // React compares by identity. A mutating reducer renders stale and the bug
  // looks like "progress does not move".
  const before = run(ADDED);
  const after = reduce(before, PREPARED);
  expect(before[0].status.step).toBe("queued");
  expect(after).not.toBe(before);
});

test("only ready and a dead failure count as settled", () => {
  const ready = run(ADDED, PREPARED, RESERVED_EVENT, { type: "uploaded", key: "k1" }, { type: "accepted", key: "k1" }, { type: "ready", key: "k1", variants: [] });
  expect(isSettled(ready[0])).toBe(true);

  const retryable = run(ADDED, { type: "failed", key: "k1", reason: "x", resumeAt: "preparing" });
  expect(isSettled(retryable[0])).toBe(false);

  const dead = run(ADDED, { type: "failed", key: "k1", reason: "x", resumeAt: null });
  expect(isSettled(dead[0])).toBe(true);
});
```

Note the transition asserted in "the happy path" and "a retry of an item that has not failed":
`prepared` moves the item to `reserving`, and `reserved` moves it to `uploading`. Each event names
what just finished, and the reducer sets the step that is now starting.

- [ ] **Step 2: Run it and watch it fail**

```bash
cd apps/mobile && bun test test/media-machine.test.ts
```

Expected: FAIL — `@/features/media/machine` does not resolve.

- [ ] **Step 3: Write the implementation**

Create `apps/mobile/src/features/media/machine.ts`:

```ts
import type { MediaVariant, ReserveResponse } from "./types";

/**
 * One photo's journey, as data.
 *
 * A reducer rather than state scattered through the hook, for one reason: the
 * two properties worth guaranteeing are both about transitions, and both are
 * invisible on screen. A retry has to resume where it failed and keep what the
 * earlier steps produced — that is AM-297's "coba lagi tanpa memilih ulang" —
 * and every event arrives from an async callback, so events land after their
 * item is gone and progress lands after a failure.
 *
 * Imports only types, so `bun test` can load it.
 *
 * Each event names what just FINISHED; the reducer sets the step now starting.
 */

export type ResumeStep = "preparing" | "reserving" | "uploading" | "completing" | "processing";

export type ItemStatus =
  | { readonly step: "queued" }
  | { readonly step: "preparing" }
  | { readonly step: "reserving" }
  | { readonly step: "uploading"; readonly progress: number }
  | { readonly step: "completing" }
  | { readonly step: "processing" }
  | { readonly step: "ready"; readonly variants: readonly MediaVariant[] }
  | { readonly step: "failed"; readonly reason: string; readonly resumeAt: ResumeStep | null };

export interface UploadItem {
  /** Stable across retries. The picker's URI is not — the same file can be picked twice. */
  readonly key: string;
  readonly sourceUri: string;
  /** The re-encoded, EXIF-checked file. Held so a retry never re-picks. */
  readonly preparedUri: string | null;
  readonly byteSize: number | null;
  readonly mediaId: string | null;
  readonly reserved: ReserveResponse | null;
  readonly status: ItemStatus;
}

export type UploadEvent =
  | { readonly type: "added"; readonly key: string; readonly sourceUri: string }
  | { readonly type: "prepared"; readonly key: string; readonly uri: string; readonly byteSize: number }
  | { readonly type: "reserved"; readonly key: string; readonly reserved: ReserveResponse }
  | { readonly type: "progress"; readonly key: string; readonly fraction: number }
  | { readonly type: "uploaded"; readonly key: string }
  | { readonly type: "accepted"; readonly key: string }
  | { readonly type: "ready"; readonly key: string; readonly variants: readonly MediaVariant[] }
  | {
      readonly type: "failed";
      readonly key: string;
      readonly reason: string;
      readonly resumeAt: ResumeStep | null;
    }
  | { readonly type: "retried"; readonly key: string }
  | { readonly type: "removed"; readonly key: string };

/** Nothing more will happen to this item without the person doing something. */
export function isSettled(item: UploadItem): boolean {
  const { status } = item;
  if (status.step === "ready") return true;
  return status.step === "failed" && status.resumeAt === null;
}

export function reduce(
  items: readonly UploadItem[],
  event: UploadEvent,
): readonly UploadItem[] {
  if (event.type === "added") {
    return [
      ...items,
      {
        key: event.key,
        sourceUri: event.sourceUri,
        preparedUri: null,
        byteSize: null,
        mediaId: null,
        reserved: null,
        status: { step: "queued" },
      },
    ];
  }
  if (event.type === "removed") {
    return items.filter((item) => item.key !== event.key);
  }
  // Every other event names an existing item. One that does not is dropped —
  // a callback landing after its photo was removed must not re-add it.
  return items.map((item) => (item.key === event.key ? advance(item, event) : item));
}

/**
 * One item, one event.
 *
 * Split out so `reduce` stays a router and this stays a table. Each branch
 * returns a NEW object: React compares by identity, and a mutating reducer
 * renders stale in a way that looks like "progress does not move".
 */
function advance(item: UploadItem, event: UploadEvent): UploadItem {
  switch (event.type) {
    case "prepared":
      return {
        ...item,
        preparedUri: event.uri,
        byteSize: event.byteSize,
        status: { step: "reserving" },
      };
    case "reserved":
      return {
        ...item,
        mediaId: event.reserved.id,
        reserved: event.reserved,
        status: { step: "uploading", progress: 0 },
      };
    case "progress":
      // Only while uploading. The task fires once more after it rejects, and
      // that late tick must not pull a failed item back into flight.
      if (item.status.step !== "uploading") return item;
      return { ...item, status: { step: "uploading", progress: event.fraction } };
    case "uploaded":
      return { ...item, status: { step: "completing" } };
    case "accepted":
      return { ...item, status: { step: "processing" } };
    case "ready":
      return { ...item, status: { step: "ready", variants: event.variants } };
    case "failed":
      return {
        ...item,
        status: { step: "failed", reason: event.reason, resumeAt: event.resumeAt },
      };
    case "retried":
      return resume(item);
    default:
      return item;
  }
}

/**
 * Put a failed item back at the step it failed at, keeping everything the
 * earlier steps produced.
 */
function resume(item: UploadItem): UploadItem {
  if (item.status.step !== "failed") return item;
  const { resumeAt } = item.status;
  if (resumeAt === null) return item;
  if (resumeAt === "uploading") {
    return { ...item, status: { step: "uploading", progress: 0 } };
  }
  return { ...item, status: { step: resumeAt } };
}
```

- [ ] **Step 4: Run the test and the suite**

```bash
cd apps/mobile && bun test test/media-machine.test.ts && bun test test/
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
make fmt
git add apps/mobile/src/features/media/machine.ts apps/mobile/test/media-machine.test.ts
git commit -m "feat(mobile): the upload state machine as a pure reducer

A reducer rather than state scattered through the hook, because the two
properties worth guaranteeing are transitions and neither is visible on
screen.

A retry resumes at the step that failed and keeps the prepared file and
the reservation — that is AM-297's 'coba lagi tanpa memilih ulang', and
a reducer that reset to queued would pass every visual check while
quietly making the person pick the photo again.

Every event arrives from an async callback, so an event for a key that
is gone is dropped rather than re-adding it, and progress arriving after
a failure is ignored rather than pulling the item back into flight."
```

---

### Task 7: `prepare.ts` and `useMediaUpload.ts` — the orchestration

**Files:**

- Create: `apps/mobile/src/features/media/prepare.ts`
- Create: `apps/mobile/src/features/media/useMediaUpload.ts`

**Interfaces:**

- Consumes: `scanJpegHead` (Task 2); `targetSize`, `JPEG_QUALITY`, `isPresignUsable`,
  `nextPollDelay`, `POLL_GIVE_UP_MS` (Task 3); `reserveMedia`, `completeMedia`, `viewMedia`,
  `discardMedia` (Task 4); `putToStorage` (Task 5); `reduce`, `isSettled` and the item types
  (Task 6).
- Produces:
  ```ts
  // prepare.ts
  export type PickSource = "camera" | "library";
  export interface PickedAsset { readonly uri: string; readonly width: number; readonly height: number }
  export function pickAssets(source: PickSource, limit: number): Promise<readonly PickedAsset[]>;
  export interface PreparedFile { readonly uri: string; readonly byteSize: number }
  export function prepareForUpload(asset: PickedAsset): Promise<PreparedFile>;
  // useMediaUpload.ts
  export interface MediaUpload {
    readonly items: readonly UploadItem[];
    readonly busy: boolean;
    readonly readyIds: readonly string[];
    add: (source: PickSource) => Promise<void>;
    retry: (key: string) => void;
    remove: (key: string) => void;
  }
  export function useMediaUpload(options?: { readonly max?: number }): MediaUpload;
  ```

**TDD: no** — `bun test` cannot render a hook and cannot load a file that reaches
`expo-image-picker`. Every rule worth asserting was extracted into Tasks 2, 3, and 6 precisely so
this file has none left. Verified by running it in Task 9.

- [ ] **Step 1: Write `prepare.ts`**

```ts
import * as ImageManipulator from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { File, FileMode } from "expo-file-system";

import { scanJpegHead } from "./exif";
import { JPEG_QUALITY, targetSize } from "./policy";

/**
 * Getting a file off the phone and into a shape the server will accept.
 *
 * Always JPEG, with no branch. HEIC is what an iPhone shoots and the server
 * refuses it by name — `crates/domain/src/media/policy.rs` says so and names
 * this ticket as the reason. PNG and WebP go the same way so there is one
 * output format and one code path. The cost, accepted: transparency is lost,
 * and no consumer needs it.
 */

export type PickSource = "camera" | "library";

export interface PickedAsset {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}

export interface PreparedFile {
  readonly uri: string;
  readonly byteSize: number;
}

/** How much of the file to read when checking for metadata. */
const HEAD_BYTES = 64 * 1024;

/** Thrown when the re-encode left metadata behind, or we cannot tell. */
export class MetadataNotStripped extends Error {}

/**
 * Open the system picker or the system camera.
 *
 * `expo-image-picker` covers both, which is why `expo-camera` is not a
 * dependency. Returns an empty list when the person cancels or declines —
 * a refusal is an answer, not an error.
 */
export async function pickAssets(
  source: PickSource,
  limit: number,
): Promise<readonly PickedAsset[]> {
  const permission =
    source === "camera"
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) return [];

  const options: ImagePicker.ImagePickerOptions = {
    mediaTypes: ["images"],
    quality: 1,
    allowsMultipleSelection: source === "library" && limit > 1,
    selectionLimit: limit,
  };
  const result =
    source === "camera"
      ? await ImagePicker.launchCameraAsync(options)
      : await ImagePicker.launchImageLibraryAsync(options);

  if (result.canceled) return [];
  return result.assets.map((asset) => ({
    uri: asset.uri,
    width: asset.width,
    height: asset.height,
  }));
}

/**
 * Resize, re-encode to JPEG, and refuse to hand back a file that still carries
 * metadata.
 *
 * The re-encode is never skipped, even when no resize is needed — it is what
 * drops the metadata, so skipping it for an already-small photo would upload
 * the camera's own bytes.
 */
export async function prepareForUpload(asset: PickedAsset): Promise<PreparedFile> {
  const context = ImageManipulator.manipulate(asset.uri);
  const size = targetSize(asset.width, asset.height);
  if (size !== null) context.resize({ width: size.width, height: size.height });

  const rendered = await context.renderAsync();
  const saved = await rendered.saveAsync({
    format: ImageManipulator.SaveFormat.JPEG,
    compress: JPEG_QUALITY,
  });

  const file = new File(saved.uri);
  const handle = file.open(FileMode.ReadOnly);
  let head: Uint8Array;
  try {
    head = await handle.readBytes(HEAD_BYTES);
  } finally {
    handle.close();
  }

  const scan = scanJpegHead(head);
  if (scan !== "clean") {
    // Refuse rather than upload. The bucket these bytes would land in is
    // world-readable, and a photo taken at home carries the owner's address.
    throw new MetadataNotStripped(scan);
  }

  return { uri: saved.uri, byteSize: file.size ?? 0 };
}
```

- [ ] **Step 2: Write `useMediaUpload.ts`**

```ts
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import { errorBody } from "@/features/shell/errorCopy";
import type { ApiError } from "@/shared";

import { completeMedia, discardMedia, reserveMedia, viewMedia } from "./api";
import { isSettled, reduce, type ResumeStep, type UploadItem } from "./machine";
import { isPresignUsable, nextPollDelay, POLL_GIVE_UP_MS } from "./policy";
import { MetadataNotStripped, pickAssets, prepareForUpload, type PickSource } from "./prepare";
import { putToStorage } from "./upload";

/**
 * The shared uploader, as a hook.
 *
 * Everything worth a test was extracted out of this file on purpose — the byte
 * scan into `exif.ts`, the numbers into `policy.ts`, the transitions into
 * `machine.ts` — because `bun test` cannot render a hook and cannot even load
 * a module that reaches `expo-image-picker`. What is left here is wiring.
 *
 * Uploads live with the screen. Unmounting cancels whatever is in flight;
 * there is no background queue, and no ticket asks for one yet.
 */

export interface MediaUpload {
  readonly items: readonly UploadItem[];
  /** True while anything is still moving — a Simpan button waits on this. */
  readonly busy: boolean;
  /** The media ids a feature may attach. Only `ready` ones appear here. */
  readonly readyIds: readonly string[];
  add: (source: PickSource) => Promise<void>;
  retry: (key: string) => void;
  remove: (key: string) => void;
}

export interface MediaUploadOptions {
  readonly max?: number;
}

let sequence = 0;
/** Stable across retries, and unique even when the same file is picked twice. */
function nextKey(): string {
  sequence += 1;
  return `upload-${sequence}`;
}

export function useMediaUpload(options: MediaUploadOptions = {}): MediaUpload {
  const max = options.max ?? 1;
  const [items, dispatch] = useReducer(reduce, [] as readonly UploadItem[]);

  // Cancels for uploads in flight, so unmount does not leave a request running
  // against a screen that is gone.
  const cancels = useRef(new Map<string, () => void>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const running = cancels.current;
    return () => {
      alive.current = false;
      for (const cancel of running.values()) cancel();
      running.clear();
    };
  }, []);

  const fail = useCallback((key: string, reason: string, resumeAt: ResumeStep | null) => {
    if (alive.current) dispatch({ type: "failed", key, reason, resumeAt });
  }, []);

  const run = useCallback(
    async (item: UploadItem) => {
      // Written as one linear pass rather than a step dispatcher: each stage
      // needs the value the previous one produced, and threading those through
      // the reducer would make it a second place state lives.
      try {
        let prepared = item.preparedUri;
        let byteSize = item.byteSize;
        if (prepared === null || byteSize === null) {
          const file = await prepareForUpload({
            uri: item.sourceUri,
            width: 0,
            height: 0,
          });
          prepared = file.uri;
          byteSize = file.byteSize;
          if (!alive.current) return;
          dispatch({ type: "prepared", key: item.key, uri: prepared, byteSize });
        }

        let reserved = item.reserved;
        if (reserved === null || !isPresignUsable(reserved.expires_at, Date.now())) {
          // The parent design wanted a fresh presign for the same media_id;
          // no endpoint does that. Take a new id and delete the old one, so
          // the abandoned row is closed here rather than left for the sweep.
          if (reserved !== null) void discardMedia(reserved.id).catch(() => {});
          reserved = await reserveMedia("image/jpeg", byteSize);
          if (!alive.current) return;
          dispatch({ type: "reserved", key: item.key, reserved });
        }

        const handle = putToStorage(prepared, reserved, (fraction) => {
          if (alive.current) dispatch({ type: "progress", key: item.key, fraction });
        });
        cancels.current.set(item.key, handle.cancel);
        await handle.done;
        cancels.current.delete(item.key);
        if (!alive.current) return;
        dispatch({ type: "uploaded", key: item.key });

        await completeMedia(reserved.id);
        if (!alive.current) return;
        dispatch({ type: "accepted", key: item.key });

        await pollUntilReady(reserved.id, item.key, dispatch, alive);
      } catch (error: unknown) {
        cancels.current.delete(item.key);
        if (error instanceof MetadataNotStripped) {
          fail(item.key, "Foto ini masih membawa data lokasi. Coba foto lain.", null);
          return;
        }
        const kind = (error as ApiError).kind;
        if (kind === "conflict") {
          fail(item.key, errorBody(error), null);
          return;
        }
        fail(item.key, errorBody(error), resumeStepFor(item));
      }
    },
    [fail],
  );

  // Drive whatever is not settled and not already moving.
  const running = useRef(new Set<string>());
  useEffect(() => {
    for (const item of items) {
      if (isSettled(item) || running.current.has(item.key)) continue;
      if (item.status.step === "queued" || isResumed(item)) {
        running.current.add(item.key);
        void run(item).finally(() => running.current.delete(item.key));
      }
    }
  }, [items, run]);

  const add = useCallback(
    async (source: PickSource) => {
      const room = max - items.length;
      if (room <= 0) return;
      const picked = await pickAssets(source, room);
      for (const asset of picked) {
        dispatch({ type: "added", key: nextKey(), sourceUri: asset.uri });
      }
    },
    [items.length, max],
  );

  const retry = useCallback((key: string) => dispatch({ type: "retried", key }), []);
  const remove = useCallback((key: string) => {
    cancels.current.get(key)?.();
    cancels.current.delete(key);
    dispatch({ type: "removed", key });
  }, []);

  const readyIds = useMemo(
    () =>
      items
        .filter((item) => item.status.step === "ready" && item.mediaId !== null)
        .map((item) => item.mediaId as string),
    [items],
  );

  return {
    items,
    busy: items.some((item) => !isSettled(item)),
    readyIds,
    add,
    retry,
    remove,
  };
}

/** An item a retry just moved back into a working step. */
function isResumed(item: UploadItem): boolean {
  const { step } = item.status;
  return step === "preparing" || step === "reserving" || step === "uploading";
}

/** Where a failure at this item's current step should resume. */
function resumeStepFor(item: UploadItem): ResumeStep {
  const { step } = item.status;
  if (step === "uploading" || step === "completing" || step === "processing") return step;
  if (step === "reserving") return "reserving";
  return "preparing";
}

async function pollUntilReady(
  mediaId: string,
  key: string,
  dispatch: (event: Parameters<typeof reduce>[1]) => void,
  alive: { current: boolean },
): Promise<void> {
  const deadline = Date.now() + POLL_GIVE_UP_MS;
  for (let attempt = 0; Date.now() < deadline; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, nextPollDelay(attempt)));
    if (!alive.current) return;

    const view = await viewMedia(mediaId);
    if (view.state === "ready") {
      dispatch({ type: "ready", key, variants: view.variants });
      return;
    }
    if (view.state === "failed") {
      dispatch({
        type: "failed",
        key,
        reason: "Foto gagal diproses. Coba unggah lagi.",
        resumeAt: "preparing",
      });
      return;
    }
  }
  // The bytes are already in the bucket, so a retry polls again rather than
  // uploading a second copy.
  dispatch({
    type: "failed",
    key,
    reason: "Pemrosesan lama sekali. Coba periksa lagi.",
    resumeAt: "processing",
  });
}
```

- [ ] **Step 3: Fix the one thing this draft gets wrong**

`prepareForUpload` is called with `width: 0, height: 0` above, which makes `targetSize` return null
and skips every resize. The asset's real dimensions have to survive from `pickAssets` to `run`.

Add them to the item: extend `UploadItem` in `machine.ts` with
`readonly sourceWidth: number; readonly sourceHeight: number`, set them from the `added` event
(`{ type: "added"; key; sourceUri; width; height }`), and pass them here. Update
`test/media-machine.test.ts`'s `ADDED` fixture and the "an added item starts queued" assertion to
match, then re-run that test.

This step is written out rather than folded into Step 1 because it is the kind of thread a linear
draft drops, and finding it at review time costs more than fixing it here.

- [ ] **Step 4: Typecheck and run the suite**

```bash
cd apps/mobile && bunx tsc --noEmit && bun test test/
```

Expected: `EXIT=0` and all tests pass.

- [ ] **Step 5: Commit**

```bash
make fmt
git add apps/mobile/src/features/media/prepare.ts apps/mobile/src/features/media/useMediaUpload.ts apps/mobile/src/features/media/machine.ts apps/mobile/test/media-machine.test.ts
git commit -m "feat(mobile): pick, prepare, and drive an upload to ready

prepare.ts always re-encodes to JPEG, with no branch. HEIC is what an
iPhone shoots and the server refuses it by name. The re-encode happens
even when no resize is needed, because the re-encode is what drops the
metadata — skipping it for an already-small photo would upload the
camera's own bytes.

It refuses to return a file the scan does not call clean. The bucket
those bytes land in is world-readable and a photo taken at home carries
the owner's address, so 'undecidable' fails like 'metadata-present'.

The hook is wiring and nothing else; every rule worth asserting was
extracted into exif, policy, and machine so a suite that cannot render a
hook still covers them. An expired presign takes a new id and deletes
the old one, because the endpoint the parent design assumed does not
exist. Unmounting cancels whatever is in flight."
```

---

### Task 8: `AmPhotoTile.tsx` and `AmPhotoPicker.tsx`

**Files:**

- Create: `apps/mobile/src/features/media/AmPhotoTile.tsx`
- Create: `apps/mobile/src/features/media/AmPhotoPicker.tsx`

**Interfaces:**

- Consumes: `UploadItem` (Task 6), `PickSource` (Task 7), `AmBottomSheet` from
  `@/components/display`, `useTheme` from `@/theme`.
- Produces:
  ```ts
  export function AmPhotoTile(props: {
    readonly item: UploadItem;
    readonly size?: number;
    readonly onRetry: (key: string) => void;
    readonly onRemove: (key: string) => void;
  }): JSX.Element;
  export function AmPhotoPicker(props: {
    readonly onPick: (source: PickSource) => void;
    readonly size?: number;
    readonly disabled?: boolean;
  }): JSX.Element;
  ```

**TDD: no** — visual components. Verified by opening them in Task 9.

- [ ] **Step 1: Write `AmPhotoTile.tsx`**

Follow the repo's existing component shape exactly: `readonly` props, `useTheme()` for every colour
and space, `StyleSheet.create` for layout-only keys, and no hardcoded hex. The nearest analogue to
copy from is `features/home/HomeActivity.tsx` — same disc-plus-content shape, same use of
`theme.color.surfaceSubtle` and `theme.color.border`.

Requirements, each of which is a rule from elsewhere in this repo:

- The preview is `expo-image` with `source={{ uri: item.preparedUri ?? item.sourceUri }}` and
  `contentFit="cover"`. Showing the local file means the person sees their photo immediately
  rather than after the round trip.
- While `uploading`, overlay a progress indicator driven by `item.status.progress`. Not an
  indeterminate spinner — the progress is real and known.
- While `processing`, an indeterminate indicator IS correct; the server does not report a fraction.
- On `failed`, show `item.status.reason` and — only when `resumeAt !== null` — a "Coba lagi"
  control. A dead failure gets no retry button, because §61 of the design system says a control
  that cannot do anything is worse than no control.
- The remove control is always present and always at least 44×44 including `hitSlop`.
- Every state has an `accessibilityLabel` that says the state in words, because progress conveyed
  only by a ring is progress conveyed only by colour and shape.

- [ ] **Step 2: Write `AmPhotoPicker.tsx`**

A pressable tile matching `AmPhotoTile`'s footprint that opens an `AmBottomSheet` with two rows,
"Ambil foto" and "Pilih dari galeri", and calls `onPick("camera")` or `onPick("library")`. Copy the
row shape from `components/shell/AddButton.tsx` — it already renders exactly this kind of sheet row
and its `ActionRow` is the pattern to follow.

- [ ] **Step 3: Typecheck, lint, and run the suite**

```bash
make mb-check
```

Expected: `mobile gate green`.

- [ ] **Step 4: Commit**

```bash
git add apps/mobile/src/features/media/AmPhotoTile.tsx apps/mobile/src/features/media/AmPhotoPicker.tsx
git commit -m "feat(mobile): the two primitives every photo surface composes

A tile and an add affordance, deliberately not one uploader component.
AM-297 asks for identical behaviour, which lives in the state machine;
a profile avatar is one circle and a vehicle gallery is a grid, and a
single component serving both grows layout props until it is two
components sharing a file.

The retry control appears only when the failure is retryable — a dead
failure gets no button, because a control that cannot do anything is
worse than no control. Progress is stated in the accessibility label as
well as drawn, because a ring alone is shape and colour."
```

---

### Task 9: Catalog section and the device verification that is AM-298's acceptance

**Files:**

- Modify: `apps/mobile/src/app/catalog.tsx`

**Interfaces:**

- Consumes: everything above.
- Produces: nothing other tasks depend on.

**TDD: no** — this task IS the verification.

- [ ] **Step 1: Add a "Unggah foto" section to the catalog**

Add a section that mounts `useMediaUpload({ max: 3 })` and renders its `items` through
`AmPhotoTile`, with an `AmPhotoPicker` beside them. This is a real uploader against the real dev
API, not a fixture — the catalog's existing "Beranda — dengan data" section uses sample data
because no live account can produce a service record, and that reasoning does not apply here.

- [ ] **Step 2: The AM-298 acceptance check — a real geotagged photo**

This is the definition of done and it cannot be skipped or simulated.

On a simulator, add a geotagged image first: Xcode's simulator accepts a drag-and-drop into Photos,
and `xcrun simctl addmedia <udid> <path-to-geotagged.jpg>` does it from the command line. Use a
photo that genuinely has GPS EXIF — verify the source with `exiftool -gps:all <path>` and confirm it
prints coordinates before you start.

Then, in the app: pick that photo, and confirm it uploads and reaches `ready`. The scan runs on
every prepared file, so a photo that still carried metadata would have failed with "Foto ini masih
membawa data lokasi" rather than uploading. **Reaching `ready` is the proof.**

Then invert the check so a silently-passing scanner cannot hide: temporarily change
`prepareForUpload` to skip the manipulator and hand the picker's original URI straight to the scan.
The same photo must now FAIL. Revert the change. A scanner that returns "clean" for everything
passes the first half of this check and fails this one.

- [ ] **Step 3: The rest of the device pass**

- [ ] Pick from the gallery; pick from the camera. Both permission dialogs appear in Bahasa
      Indonesia and read correctly.
- [ ] Progress moves during a real upload rather than jumping 0 → 100.
- [ ] Turn the network off mid-PUT. The item fails with a readable reason and a "Coba lagi" that
      resumes at the upload **without reopening the picker**.
- [ ] A `ready` item's variant URL actually loads in an `<Image>`.
- [ ] Remove an item mid-upload; nothing crashes and no late callback resurrects it.
- [ ] Navigate away mid-upload and back; the upload is cancelled, not orphaned.
- [ ] Both themes, dark and light.

- [ ] **Step 4: Run the gate**

```bash
make mb-check
```

- [ ] **Step 5: Commit**

```bash
make fmt
git add apps/mobile/src/app/catalog.tsx
git commit -m "test(mobile): exercise the shared uploader from the component catalog

A real uploader against the real API, unlike the Beranda section beside
it — that one uses fixtures because no live account can produce a
service record, and nothing stops this one being genuine.

This is where AM-298's definition of done is actually checked: a photo
with real GPS EXIF goes through the picker and must reach ready, and the
same photo must fail when the manipulator step is temporarily bypassed.
A scanner that returned clean for everything would pass the first half
and fail the second."
```

---

## Self-review

**Spec coverage.**

| Spec section | Task |
|---|---|
| Where it lives (file layout) | 2, 3, 4, 5, 6, 7, 8 — with the `policy.ts`/`prepare.ts` split recorded above |
| The state machine, retry resumes at the failed step | 6 |
| List from the first commit, `max` is a number | 6, 7 |
| Always JPEG, no branch | 7 |
| Longest edge 2048, never upscale | 3 |
| Quality 0.8 | 3 |
| Verify the output carries no EXIF; APP1 + APP13; undecidable fails | 2, 7 |
| Reserve → PUT → complete → poll, backoff and give-up | 3, 4, 5, 7 |
| PUT does not go through `apiRequest` | 5 |
| Expired presign → new id + `DELETE` the old | 4, 7 |
| Error table, Bahasa Indonesia through `errorCopy` | 7 |
| Permission strings | 1 |
| No background queue, no `expo-camera`, no attachment | 7 (comments), and absent by construction |
| Device verification incl. the geotagged photo | 9 |

**Placeholder scan.** No "TBD", no "add error handling", no "similar to Task N". Task 8's steps
describe components rather than pasting their full source — that is deliberate and bounded: the
requirements are enumerated as rules with the exact repo file to copy the shape from, and the
alternative was ~250 lines of layout in a plan, which is the one place a fresh implementer's own
judgement is cheap and safe.

**Type consistency.** `UploadItem`, `UploadEvent`, `ItemStatus`, and `ResumeStep` are defined in
Task 6 and used under those names in Tasks 7 and 8. `ReserveResponse` is defined in Task 4 and
consumed in Tasks 5, 6, and 7. `PickSource` is defined in Task 7 and consumed in Task 8.
`scanJpegHead`/`ExifScan` (Task 2) and `targetSize`/`isPresignUsable`/`nextPollDelay` (Task 3) are
consumed in Task 7 under the same names.

**One known gap, fixed inside the plan rather than left for the reviewer:** Task 7 Step 1 calls
`prepareForUpload` with zeroed dimensions, which would disable every resize. Task 7 Step 3 is the
fix and it changes `machine.ts` and its test, which is why those files appear in Task 7's commit as
well as Task 6's.
