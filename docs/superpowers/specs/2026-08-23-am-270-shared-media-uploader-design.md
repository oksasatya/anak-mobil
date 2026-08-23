# Shared photo picker and uploader (the mobile half) — design

**Tickets:** [AM-270](https://oksasatyaa.atlassian.net/browse/AM-270) (pipeline media untuk seluruh
aplikasi) · [AM-297](https://oksasatyaa.atlassian.net/browse/AM-297) (komponen pemilih dan
pengunggah foto bersama) · [AM-298](https://oksasatyaa.atlassian.net/browse/AM-298) (kompresi
gambar dan pembuangan data lokasi)

**Parent design:** [2026-08-22-media-pipeline-design.md](2026-08-22-media-pipeline-design.md) — the
server half. This document is §13 of that design, expanded. Where the two disagree, the
"Corrections to the parent design" section below says so explicitly and wins.

**Date:** 2026-08-23
**Status:** design approved in chat, spec awaiting owner review

---

## Why this work, and why now

The Beranda redesign shipped with a hero card whose photo well is always a placeholder, because
`VehicleResponse` carries no media field and the app has no way to upload one. The ticket that
fixes that is [AM-119](https://oksasatyaa.atlassian.net/browse/AM-119) (Kelola foto kendaraan), and
its first subtask [AM-139](https://oksasatyaa.atlassian.net/browse/AM-139) says in its own words:

> Jangan membuat jalur unggah sendiri di epic ini.

So AM-119 cannot start. The shared uploader has to exist first, and that is AM-270.

The server half is done. [AM-359](https://oksasatyaa.atlassian.net/browse/AM-359) is merged
(PR #33, commit `06940cb`) and sits at `In Review`: presigned PUT to Cloudflare R2, `complete` with magic-byte
sniffing, a worker that re-encodes to lossy WebP variants, a cleanup sweep, and soft delete. Every
piece the client needs is on the wire.

Five features wait on this one component — vehicle photos (AM-139), cover photo (AM-140), profile
avatar (AM-289), service invoices (AM-180), and problem reports (AM-172). That is what makes it
cross-cutting rather than a helper inside one screen.

---

## What is already decided and is not reopened here

Committed in the parent design and in shipped code. This document fills in what is undecided.

- **The three-call contract.** `POST /media` mints a capability, the client PUTs the bytes straight
  to R2, `POST /media/{id}/complete` says it is done. The API process never holds the file.
- **What the server accepts.** `image/jpeg`, `image/png`, `image/webp` — and `image/jpg` is
  deliberately refused. `MAX_UPLOAD_BYTES` 10 MiB, `MAX_EDGE` 6000 px, `MAX_PIXELS` 24 000 000. All
  three numbers are marked `PROVISIONAL` in `crates/domain/src/media/policy.rs`; this design does
  not ratify them.
- **HEIC is rejected on purpose.** `policy.rs` says so and names this ticket as the reason: *"AM-270
  re-encodes to JPEG before uploading, so a HEIC arriving here means that step did not happen."*
  An iPhone shoots HEIC by default, so the client conversion is not optional.
- **The bucket is public**, by the owner's decision of 2026-08-22, with the EXIF argument put to
  them at the time and the exposure traced as narrow.
- **Served variants are `lg` 1600 / `md` 800 / `thumb` 320**, lossy WebP q80.
- **Location data is removed by the worker's re-encode.** The client's own re-encode is defence in
  depth and never the guarantee — the server does not trust the client for a privacy property.

---

## Corrections to the parent design

Two things in §13 of the parent design do not survive contact with the shipped backend. Recorded
here rather than edited into that file, so the reasoning that produced the original answer stays
legible.

### 1. Re-presigning the same `media_id` is not possible

§13 says:

> once it has expired, the client asks for a fresh presign **for the same `media_id`** rather than
> calling `POST /media` again. Calling `POST /media` again is the obvious implementation and it is
> wrong: it creates a second row, and the first becomes an orphan that only the cleanup job will
> ever notice.

**There is no endpoint that does this.** The shipped routes are `POST /media`, `GET /media/{id}`,
`POST /media/{id}/complete`, and `DELETE /media/{id}` — nothing re-presigns. The paragraph
specifies a client behaviour the server cannot serve.

The concern behind it is real and worth keeping: an abandoned row is an orphan. The resolution here
honours that intent with the endpoints that exist.

- `PRESIGN_PUT_TTL` is **15 minutes** (`objects.rs:97`), and a presigned PUT is reusable until it
  expires. A retry inside that window re-PUTs to the same URL and touches nothing else. This is the
  overwhelmingly common case: uploads are screen-scoped (see below), so a session that survives
  fifteen minutes of retrying is already unusual.
- Past expiry, the client calls `POST /media` for a new id **and then `DELETE /media/{old_id}`**.
  `DELETE` is idempotent and returns 204 whether or not it has already been applied, and it hands
  the row to the cleanup sweep rather than calling Cloudflare. So the orphan the parent design
  warned about is closed by the client that created it, immediately, instead of waiting on a sweep.

Adding a re-presign endpoint remains the cleaner answer and is a reasonable follow-up; it is backend
work and out of scope for AM-297/AM-298.

### 2. The client strip is required by AM-298 regardless of who guarantees it

The parent design is right that the worker's re-encode is the guarantee. That does not make the
client strip optional: AM-298's definition of done is *"berkas hasil tidak lagi memuat koordinat"*,
and its other half is *"ukuran unggahan turun jauh"* — a resize the client has to do anyway. Both
halves land in the same `prepare` step.

What this design adds is that the strip is **checked rather than assumed**, for the reason in §3
below — and, per the correction in §3, **performed by the client itself** rather than assumed of the
encoder, because the device check found the encoder does not fully do it.

---

## Design

### 1. Where it lives

A new feature module, peer to `features/garage` and `features/home`:

```
apps/mobile/src/features/media/
  types.ts             wire types, mirroring adapter/http/media.rs      type-only
  policy.ts            PURE: resize, quality, presign expiry, backoff   [tested]
  exif.ts              PURE: scanJpegHead(head)                         [tested]
  machine.ts           PURE: UploadItem, UploadEvent, reduce            [tested]
  api.ts               reserve / complete / view / discard
  prepare.ts           picker + manipulator + the EXIF gate             native
  upload.ts            the single PUT to R2 — progress, cancel          native
  useMediaUpload.ts    wires effects onto the machine
  AmPhotoTile.tsx      preview, progress, retry, remove
  AmPhotoPicker.tsx    the "tambah" affordance → sheet Kamera / Galeri
  AmPhotoErrors.tsx    why the failed photos failed, listed under the grid
```

**A third primitive, added during execution, and the reason is worth keeping.** The tile
originally carried the failure reason inside its 96 pt square. It did not fit: *"Foto ini masih
membawa data lokasi. Coba foto lain."* truncated to *"…Coba foto"*, and one step up in the system
text size clipped the retry control away entirely — a dead end nobody could read or act on, which
`docs/design.md` §61 forbids by name. Deleting the reason fixed the clipping and **lost the
information**: a person not using a screen reader saw an alert icon, a button, and no explanation,
on precisely the failures where the explanation is the action and pressing retry fails identically.

So the reason moved rather than went away (owner's decision, 2026-08-23). Below the grid it has the
full screen width, wraps instead of truncating, and grows with the system text size because nothing
clips it. It is **hidden from the screen reader**, because each tile's own label already reads
"Foto 2, <reason>" — this list closes the gap for people who can see the screen, the tile closes it
for people who cannot, and neither is a fallback for the other.

**Pure and native never share a file, and that is a hard constraint rather than tidiness.** `bun
test` cannot load a module that reaches a native one — `@/shared` alone pulls `expo-secure-store`
and `react-native-mmkv` through `client.ts`, and `test/session.test.ts` fakes mmkv with
`mock.module`, which replaces the specifier for the whole process. So every rule worth asserting is
pushed down into `policy.ts`, `exif.ts`, and `machine.ts`, which import nothing but types, and the
hook above them is left holding only wiring. `features/onboarding/cascade.ts` exists for the same
reason; its test header records what happened when a first version ignored this.

Splitting the transitions into `machine.ts` as a pure reducer is what makes AM-297's *"coba lagi
tanpa memilih ulang"* testable at all: a retry that resumed from the wrong step, or reset the item
and quietly made the person pick the photo again, would pass every visual check.

**A hook plus small primitives, not one monolithic component.** AM-297's definition of done is that
five features *"memakai komponen yang sama dan berperilaku identik"* — identical *behaviour*, which
lives in the state machine, not identical pixels. A profile avatar is one circular tile and a
vehicle gallery is a grid; a single component serving both grows layout-forking props until it is
two components sharing a file. The hook keeps the one thing that must not diverge in one place and
lets each screen lay itself out.

### 2. The state machine

One item, one lifecycle:

```
idle → preparing → reserving → uploading(progress) → completing → processing → ready
                                      ↓ at any step
                                 failed(reason, retryable)
```

`retry()` resumes **from the step that failed**, never from re-picking. The prepared local file URI
and the `media_id` are held together on the item, which is exactly what makes AM-297's *"coba lagi
tanpa memilih ulang"* true rather than aspirational.

The state is a **list from the first commit**, even where a feature allows only one photo — a single
upload is a list of length one. AM-139 needs multiple with per-photo progress and per-photo retry,
and per-photo anything is a list either way. `max` is a number, not a rewrite.

### 3. Prepare, and the check that makes AM-298 provable

**Always re-encode to JPEG, with no branch.** HEIC must be converted or the server refuses it; PNG
and WebP go through the same path so there is exactly one output format and one code path to
maintain. The cost, accepted knowingly: transparency is lost. No consumer needs alpha — a car photo,
a receipt, and an avatar are all opaque, and the avatar's circle is drawn by the UI rather than by
the image.

**Resize the longest edge to 2048, not 1600.** `lg` is 1600 today, but that number is marked
`PROVISIONAL`; uploading at exactly the current variant size means that if `lg` is ever raised,
every photo already uploaded is permanently capped and there is no original to regenerate from —
the parent design's anti-goal "no `orig` object retained" makes that irreversible. 2048 buys one
step of headroom at roughly 1.6× the bytes. Never upscale a smaller image.

**Quality 0.8.** A 12 MP phone photo lands around 400–700 KB, far inside the 10 MiB limit.

**Then strip what the re-encode leaves behind, and verify the result carries no EXIF.** Expo's
documentation does not promise that `expo-image-manipulator` strips metadata — checked against the
SDK docs on 2026-08-23; the only `exif` option in the API surface is `ImagePicker`'s, which controls
whether metadata is returned to JavaScript, not what is written to the file. Re-encoding drops EXIF
*mostly* in practice, and the parent design and `policy.rs` both rely on that, but "in practice" is
not what AM-298's definition of done asks for — and the device check that closed this ticket proved
"mostly" is the operative word.

**Correction (2026-08-23, from the device check, finding 52): re-encoding does not drop everything.**
A real geotagged 4032×3024 JPEG through the real picker was refused forever — the manipulator's own
output still carried a small EXIF block (tags 296/34665/274/282/283: resolution unit, Exif offset,
**orientation**, X/Y resolution) and an empty Photoshop IRB, even though GPS itself was gone
(confirmed via Pillow: `GPS IFD: (none)`). `scanJpegHead` was never wrong to report it — an allowlist
that reports on the segment, not the payload, is what §3 already specified, and it did its job. What
was missing was anything that *removed* what the scan found, so a photo from this encoder could never
pass. The measured `Orientation` value was `1`, meaning the manipulator bakes rotation into the
pixels, so dropping the EXIF block loses no rotation.

The fix is not to loosen the scanner — parsing into `APP1` for a GPS IFD goes back to trusting
whatever the library happens to write, and GPS is not the only container that can carry a location.
Instead, `apps/mobile/src/features/media/strip.ts` walks the same marker chain as `scanJpegHead` and
removes exactly the segments the scan reports (`APP1`, `APP11`, `APP13`), copying everything else —
including the scan data past `SOS` — through untouched. `prepareForUpload` now runs this after
`saveAsync` and before the scan: read the produced file's bytes, strip, write the result back to the
same file, then scan. The invariant "no metadata segments" becomes true by construction instead of
assumed of the encoder, and the scan verifies the client's own work rather than a promise the encoder
never made.

So after manipulation and the strip, read the head of the produced file and assert there is no
`APP1`/`Exif` segment. If one is present the item fails with a clear reason and nothing is uploaded.

Concretely, because this function carries the acceptance criterion and a vague description of it is
how it ends up checking the wrong bytes: walk the JPEG marker segments from `SOI` (`FFD8`), each
carrying its own two-byte big-endian length, and stop at `SOS` (`FFDA`) — every metadata segment
lives before the scan data, so there is nothing to find past it.

**Report on the segment, not on its signature.** `APP1` (`FFE1`) and `APP13` (`FFED`) are the
containers that can carry coordinates, and the first of them carries two different formats: EXIF
(payload begins `Exif\0\0`) and XMP (`http://ns.adobe.com/xap/1.0/\0`). **XMP can hold
`exif:GPSLatitude`**, so a check that matched only the `Exif\0\0` signature would pass a file whose
coordinates sit in the other one — the exact failure this function exists to prevent. Any `APP1` or
`APP13` present at all is reported, whatever its payload says it is.

`APP0`/JFIF is allowed: it carries density and a thumbnail, never a location, and a JPEG encoder
emits it routinely. Everything else — `APP14`/Adobe colour transform included — is allowed for the
same reason, and the rule is deliberately an allowlist of two *reported* markers rather than a
denylist of everything else, so a re-encoder that emits an unfamiliar-but-harmless marker does not
block every upload in the product.

Reading the first 64 KB is enough to reach `SOS` on any realistic file. A head that ends mid-walk is
reported as **undecidable** and treated as a failure, never as "no EXIF found" — a truncated read
that answers "clean" is the one way this check could pass a file carrying coordinates.

The invariant is deliberately **"no EXIF at all"** rather than "no GPS IFD". It is far simpler to
implement and to test, it cannot be fooled by a coordinate hiding in a maker-note, and absence of
EXIF implies absence of GPS. Because everything is re-encoded to JPEG, one format's container is the
only one that needs reading.

`hasExifSegment` is pure and unit-tested against fixture byte sequences. That is what turns "we
believe the library strips it" into "we check, and the check has a test".

### 4. Data flow

1. `POST /media { mime: "image/jpeg", byte_size }` → `{ id, upload_url, content_type, expires_at }`
2. `PUT` the file to `upload_url` with exactly the `content_type` the server returned.
3. `POST /media/{id}/complete` → 202. The body carries only the id; the state is deliberately absent
   because it is stale on arrival.
4. Poll `GET /media/{id}` until `ready` or `failed`. Backoff 500 ms → 1 s → 2 s, capped at 3 s,
   giving up after 60 s with a `timeout` failure that is retryable **by polling again, not by
   re-uploading** — the bytes are already there.

**The PUT does not go through `apiRequest`.** Two reasons, and the second is the one that matters:
R2 is a different host, and `apiRequest` attaches the session's `Authorization` header. Sending a
bearer token to a third-party host is a credential leak, and the presigned URL already carries its
own authorisation. `upload.ts` is the only place in the app that makes a request outside the API.

Progress and cancellation come from `expo-file-system`'s upload task (`onProgress`, `cancelAsync`).
React Native's `fetch` has no upload progress at all, so this is a capability requirement, not a
preference.

### 5. Errors

Every message is Bahasa Indonesia and says what the person can do next, composed through the
existing `features/shell/errorCopy.ts`.

| Failure | Retryable | Resumes at |
|---|---|---|
| 429 from `POST /media` (presign limiter, fails closed) | yes | reserving |
| `media_quota` — the account is full | no | — asks them to delete photos |
| 422 unsupported type or too large | no | — see below |
| Network failure during PUT | yes | uploading |
| Presign expired mid-retry | yes | reserving, plus `DELETE` of the old id |
| Worker reports `failed` | yes | from the beginning, new id |
| Poll timed out after 60 s | yes | polling only |

A 422 should be unreachable: `prepare` guarantees a JPEG inside every limit before `POST /media` is
called. If one arrives it is a bug in `prepare`, and the message says so plainly rather than blaming
the person's file.

### 6. Permissions

`expo-image-picker` needs `NSPhotoLibraryUsageDescription` and `NSCameraUsageDescription` on iOS and
the matching Android permissions, declared through the config plugin in `app.config.ts`.

These strings are Bahasa Indonesia and they are the first privacy text anyone in this product ever
reads. They say what the photo is for and stop there — no reassurance the code does not deliver.

---

## Tidak boleh ada — anti-goals

Absent by decision, not by oversight. A later reader can tell the difference.

- **No background or persistent upload queue.** Uploads live with the screen that started them and
  are cancelled on unmount. A queue means persistence, resumption after an app restart, and a
  surface that reports uploads happening elsewhere — real work, and no ticket asks for it. When one
  does, the state machine here is what it wraps.
- **No in-app camera UI.** `expo-camera` is not installed. `expo-image-picker` opens the system
  camera, which is what AM-297 asks for and one fewer native dependency to keep current.
- **No video and no audio.** AM-190 wants engine-sound recording; the server accepts images only.
- **No re-presign endpoint.** Named as the cleaner fix in "Corrections" above; it is backend work.
- **No `vehicle_photos` join table and no attachment of any kind.** This ticket produces a `ready`
  media id. Attaching it to a car is AM-139.
- **No image cropping or editing.** Not asked for. A cropper is its own ticket.
- **No client-side thumbnail cache beyond what `expo-image` already does.**
- **Nothing seeded with fake data**, here as everywhere.

---

## Verification

`make mb-check` is the gate: prettier, `tsc --noEmit`, `expo lint`, and `bun test test/`.

**TDD yes** for `exif.ts` and `prepare.ts`. Both are pure, both have exact contracts, and both are
where a silently wrong answer is expensive — one leaks coordinates, the other ships a file the
server will refuse. Failing test first.

**TDD no** for the hook and the components. `bun test` cannot render React Native, and the parts
worth checking there are behavioural. They are verified by running the app.

**The device check is the acceptance criterion for AM-298 and cannot be skipped.** Take a photo with
location services on — a real geotagged file, not a fixture — put it through the picker, and confirm
the produced file has no EXIF before it is uploaded. A green unit suite says the checker works; only
this says the pipeline does.

Also verified on device, because none of it is reachable from `bun test`: picking from gallery and
from camera, progress moving during a real upload, killing the network mid-PUT and retrying without
re-picking, and an upload surviving to `ready` with variant URLs that actually load.

---

## What the owner still owes

- **Ratification of the three provisional limits** in `policy.rs` — 10 MiB, 6000 px, 24 MP. This
  design reads them; it does not confirm them.
- **A decision on the re-presign endpoint.** The client workaround above is sound, but a server that
  can re-presign an existing `media_id` is the design the parent document actually wanted.
- **The Indonesian permission strings.** Drafts will be proposed with the implementation; the words
  a user reads before granting camera access are the owner's call.
