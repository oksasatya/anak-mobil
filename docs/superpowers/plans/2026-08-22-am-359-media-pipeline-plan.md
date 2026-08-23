# AM-359 — Media pipeline and object storage

> **For agentic workers:** REQUIRED SUB-SKILL: use `executing-plans-hybrid` to run this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A photo leaves the phone for object storage without passing through the web
process, is re-encoded in the worker role so the file that is stored carries no location
data, is reprocessed onto the same deterministic keys with no orphans left behind, and
leaves nothing to accumulate when the upload is abandoned.

**Architecture:** Three prefixes with three lifetimes — `staging/{id}` written by a
presigned PUT, `processing/{id}` an immutable snapshot taken under a conditional copy,
and `media/{id}/{variant}.jpg` served through signed GETs. Three calls: `POST /media`
mints a capability, the client PUTs straight to R2, and `POST /media/{id}/complete`
verifies the bytes and — in **one** Postgres transaction — flips the row to `processing`
and inserts the `media.process` job. The worker reads only the snapshot, decodes under
explicit bounds inside `spawn_blocking`, re-encodes (which is what strips EXIF), writes
the variants, records the manifest, and deletes what it read. Nothing that survives
processing is the client's original bytes.

**Tech Stack:** Rust 2024 (rust-version 1.96) · `aws-sdk-s3` 1.143 against Cloudflare R2
in production, used in development and CI too — there is no MinIO · `image` 0.25.10 with
default features off, plus `webp` 0.3.1 for LOSSY encoding ·
sqlx 0.9 with a committed `.sqlx` cache · PostgreSQL 17 · the AM-358 job queue,
unchanged. Two new runtime crates and one new dev-dependency; every one of them is argued
for in Task 3's minimality pass.

**Spec:** [`docs/superpowers/specs/2026-08-22-media-pipeline-design.md`](../specs/2026-08-22-media-pipeline-design.md)
— §1 (object layout), §2 (stripping is re-encoding), §3 (tables), §4 (the handshake), §5
(attach is guarded), §6 (serving), §7 (bounds on decoding), §8 (variant manifest), §9
(cleanup and the state table), §11 (quotas), §12 (local development), and the
`Tidak boleh ada` block. §10 is AM-358's and is already built.

**Closes:** [AM-359](https://oksasatyaa.atlassian.net/browse/AM-359)

**Branch:** `feat/AM-359-media-pipeline` — cut from `dev`, PR into `dev`.

**Out of this plan, deliberately:** AM-270 (the mobile half), AM-119 (`vehicle_photos`
and every other join table), video transcoding, and on-demand CDN image transforms. This
plan ships a media pipeline with **no consumer** — nothing attaches a `media_id` to
anything, because every table that would is another ticket's schema.

---

## Global Constraints

Every task's requirements implicitly include this section.

- **`SQLX_OFFLINE=true` is how this repository builds.** The sqlx macros compile against
  the committed `.sqlx/` directory, not against a live database. **Every task that adds
  or changes a query runs `make be-prepare` and includes `.sqlx/` in its own diff.** CI
  runs `make be-sqlx-check` separately from `make be-check`, and a stale cache fails
  there having passed locally. `be-prepare` builds a throwaway *empty* database on
  purpose: sqlx infers nullability from the query plan, and a seeded database makes it
  decide columns are nullable when they are not.
- **`make be-check` is `be-fmt be-lint be-test be-boundary`.** It does **not** include
  `be-sqlx-check`. Run both. `be-lint` is clippy with `-D warnings`.
- **This repository does not run Sonar. Clippy is the gate.** Any brief that hands an
  implementer a Sonar block is sending them to a tool that is not installed.
- **The integration tests report PASSING when their environment is absent.** cargo
  captures stderr for passing tests, so a suite that returns early reports green having
  executed nothing. That now applies to a third variable: the media suites need
  the `CLOUDFLARE_R2_*` keys as well as `DATABASE_URL` and `REDIS_URL`, and they assert
  loudly rather than returning. Run `make db-up` and `make be-test`, never a bare
  `cargo test`. **A suite finishing in 0.00s executed nothing.**

  **`tests/media_objects.rs` is the exception, and it is `#[ignore]`d.** It reaches the
  real R2 bucket, this repository is public, and its CI carries no R2 credentials — so
  that suite has **no automated gate** and is verified by
  `cargo test --test media_objects -- --ignored` locally. Anyone changing
  `adapter/objects.rs` owes that run; `apps/api/CLAUDE.md` records the obligation. Do not
  close the gap with MinIO (a second definition that drifts) or with a
  skip-if-keys-absent path (green having executed nothing).
- **`crates/domain` imports no framework.** `make be-boundary` proves it by grepping
  `cargo tree -p anakmobil-domain` for `axum|sqlx|reqwest|redis|tracing|tokio`. Task 2
  adds a module to that crate; it may use `time` and `uuid`, which are already there, and
  nothing else. `image` and `aws-sdk-s3` go in `runtime` and must never be added to
  `domain` — they would fail `be-boundary` through their transitive `tokio`.
- **Repositories take `&mut PgConnection`, never a pool.** That is what lets a caller own
  the transaction boundary, and it is load-bearing here: spec §4 requires the media state
  flip and the job insert to be **one** transaction, and `job_repo::enqueue` already has
  the right signature for it.
- **`TIMESTAMPTZ`, never `TIMESTAMP`. UUID v7 primary keys minted by the application.
  `created_at` and `updated_at` on every table, `updated_at` by the `set_updated_at()`
  trigger — never set it in an `UPDATE`. Every foreign key gets an index. Closed sets are
  native enums.**
- **One migration per story, always `-r`.** A migration that has reached `dev` is never
  edited. While this branch is unmerged, unpushed, and nothing else is running against
  your development database, amend in place and `make db-drop`; the moment any of those
  three stops being true, the rule is absolute.
- **Do not commit and do not push.** Work accumulates in the working tree. Commits happen
  once at the end, after the owner reviews. Per-task commits are forbidden here.
- **Product-facing text is Bahasa Indonesia; everything written for developers is
  English** — code, comments, doc comments, this plan. AM-359 **does** have
  product-facing text, unlike AM-358: every 4xx this plan adds renders through
  `ErrorCode`'s Indonesian messages, and any new field-level detail string
  (`ApiError::validation`) is Indonesian. Operator output — the cleanup command — is
  English, like `queue-stats`.
- **Never log a payload, never store one in `last_error`, and never let a credential
  reach it either.** This plan is the first code that can actually violate the second
  half. `JobFailure::message`'s own doc names the mechanism: a `reqwest` error's
  `Display` includes the URL, so a presigned PUT that times out writes its
  `X-Amz-Signature` into a column with no retention policy. **Every `JobFailure` this
  plan constructs is built from what failed, never from `format!("{err}")` on an SDK or
  transport error.** The pattern is `JobFailure::Transient("object storage unreachable
  while reading the snapshot".to_owned())` with the real error going to `tracing` at the
  call site, not into the queue.
- **`Job` derives `Debug` and carries `payload`.** Never log or interpolate a whole
  `Job`. That is AM-358's open finding F9, deferred because nothing logged one — this
  plan writes the first handler that will be tempted. Log `job.id`, `job.kind`,
  `job.attempts` as separate scalar fields.
- **An `effect_key` is `<kind-prefix>:<id>`, derived on the server from an id it already
  trusts, never from a request field.** The unique index is on `effect_key` alone, not on
  `(kind, effect_key)`. `enqueue` returns `Ok(None)` for a live duplicate and logs
  nothing, so a forged key silently suppresses processing. Both keys this plan mints —
  `media.process:{media_id}` and `media.cleanup:all` — are built inside the server from
  values the server owns.

### The staging TTL, the lease, and the decode budget are one chain

Spec §9 records that the R2 lifecycle rule on `anakmobil/staging/` must outlast a worker that is
still legitimately retrying, and `apps/api/CLAUDE.md` records that `LEASE` must outlast
the longest a job can take. Both numbers point at a number this plan chooses, so all
three are written down together here:

```
DECODE_BUDGET (30 s)  <  LEASE (300 s)                                    [AM-358's rule]
LEASE (300 s) + max backoff (~21 min) + DECODE_BUDGET (30 s)  ≈  27 min
27 min  <  PROCESSING_TTL (1 h)  <  PENDING_TTL (24 h)  ≤  staging lifecycle TTL (24 h)
```

Raise `max_attempts` past ~14, or the decode budget past a few minutes, and the left side
starts eating the margin. Nothing enforces this automatically; this block is the
enforcement.

### The numbers, and what each is bound to

| Constant | Value | Why, and what it is bound to |
|---|---|---|
| `MAX_UPLOAD_BYTES` | 10 MiB | Spec §11, **provisional** — the owner may correct it. A modern phone photo re-encoded by `expo-image-manipulator` is 1–3 MB, so this is generous rather than tight. |
| `MEDIA_PER_USER` | 200 | Spec §11, **provisional**. Counts every row the person owns in any state, `pending` included — see Task 5 for why, and for the lockout window that follows from it. |
| `FAILED_RETENTION` | 30 days | Spec §11, **provisional**. How long a terminal `failed` row is kept so somebody can be told why their upload failed. |
| `PENDING_TTL` | 24 h | Spec §9. A row that never reached `complete` is swept after this. Must not exceed the R2 lifecycle rule on `anakmobil/staging/`, or the row outlives its object. |
| `PROCESSING_TTL` | 1 h | **Not in the spec — see "What the spec got wrong" below.** A `processing` row whose job dead-letters after eight transient failures has no other cleanup path. Must exceed lease + maximum backoff + decode budget (~27 min). |
| `PRESIGN_PUT_TTL` | 15 min | Spec §4. |
| ~~`PRESIGN_GET_TTL`~~ | — | **DELETED by the owner's 2026-08-22 reversal.** The bucket is public, so a read is a plain GET against `CLOUDFLARE_R2_URL` and there is no signature to expire. See Task 3, decision 3. |
| `DECODE_BUDGET` | 30 s | Spec §7's wall-clock bound. Must stay under `LEASE`. A 10 MiB JPEG decodes and re-encodes in 1–3 s, so this is a runaway detector, not a working limit. |
| `MAX_EDGE` | 6 000 px | Spec §7's declared width and height. |
| `MAX_PIXELS` | 24 000 000 | Spec §7's total pixel count. 6 000 × 6 000 would pass `MAX_EDGE` and is 36 MP, so the product needs its own bound. |
| `MAX_DECODE_ALLOC` | 256 MiB | `image::Limits::max_alloc`. The decoder refuses **before** allocating, which is what makes a pixel bomb a rejection rather than an OOM. |
| `MAX_VARIANT_BYTES` | 4 MiB | Spec §7's output bound. A variant larger than this means the encoder produced something pathological. |
| Variants | `lg` 1600 · `md` 800 · `thumb` 320 (longest edge), written `.webp` | Aspect ratio preserved; an image smaller than a variant's edge is not upscaled. |
| `WEBP_QUALITY` | 80 | Ordinary photographic quality, **lossy WebP**. Was `JPEG_QUALITY` 82 until the owner required WebP so storage stays small; the measurement is in the constraints section. |
| `PRESIGN_PER_USER` | 60 per 15-min window | Spec §4's "rate-limited per user", reusing `rate_limit::WINDOW`. Well above a person uploading a set of photos; a bound on minting capabilities in a loop. |
| `CLEANUP_BATCH` | 100 rows | Bounds one cleanup job's object deletions at ~500 sequential calls, comfortably inside the lease. Whatever it does not reach, the next run does. |
| Decode concurrency | 1, structurally | Spec §7 asks for a bound. The worker loop runs one job at a time (AM-358, deliberately), so there is exactly one decode in flight and a semaphore would guard nothing. When that loop becomes concurrent, its own `Semaphore` is the place this belongs. |

**No number above is a configuration key.** `Config` gains only what an operator must
actually supply: `CLOUDFLARE_R2_ENDPOINT`, `CLOUDFLARE_R2_BUCKET`, `CLOUDFLARE_R2_URL`,
`CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`. A key nobody sets is a
key that lies about being tunable — which is exactly why there is **no region key**: R2's
region is always the literal `auto`, so it is a `const R2_REGION` in
`platform/config.rs`.

### Rust quality gate — paste verbatim into every task that writes Rust

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

---

## What the spec got wrong, or did not say

Found while reading the code the spec describes. Each is a decision this plan makes and a
thing the owner can reverse cheaply; none of them changes an acceptance criterion.

**1. `image` 0.25 cannot write lossy WebP, so the variants are `.jpg` and not `.webp`.**
Spec §1 and §2 name `media/{media_id}/{variant}.webp` produced by "the `image` crate's
encoder". Verified against `docs.rs/image/0.25.10`: *"Right now only lossless encoding is
supported. If you need lossy encoding, you'll have to use libwebp."* Lossless WebP of a
photograph is routinely **larger than the source JPEG**, which turns a compression
pipeline into an inflation pipeline and pays R2 for the privilege.

Three answers, and the third is chosen: keep `.webp` and ship lossless (wrong); add the
`webp` crate's libwebp bindings (a C toolchain in every build, in CI, and in whatever
container eventually ships this, for roughly 25 % at equal quality); or **encode the
variants as JPEG with `image`'s own `JpegEncoder`, which adds no dependency, is lossy,
and writes no EXIF** — the privacy property in AC4 comes from re-encoding, not from the
container.

The reversal is cheap and this plan is built so it stays cheap: the extension lives in
one `const` next to one encoder function, no client consumes it yet (AM-270 is not
built), and the variant-manifest cleanup in §8 is *exactly* the mechanism that makes a
format change safe — the next reprocess deletes `old − new` and the old `.jpg` files go
with it. If the owner wants lossy WebP, it is a task, not a redesign.

**2. A presigned PUT *can* bind the exact byte count, contrary to §4.** §4 says R2
"supports signing an exact `Content-Type`, which binds the header but not the content,
and it does not support a presigned POST policy with `content-length-range`. So the only
real enforcement is after the fact." The first two clauses are right and the conclusion
is slightly too strong: `aws-sdk-s3`'s own presigning test shows
`put_object().content_length(12345)` producing
`X-Amz-SignedHeaders=content-length;content-type;host`, so a client sending any other
length fails the signature.

Not adopted, deliberately. It binds the client to the byte count it declared *before* it
finished re-encoding, turns an off-by-one into an opaque 403 the client cannot diagnose,
and removes nothing: `complete` still has to `HEAD` the object for the ETag the
conditional copy needs, and once you are reading the size you may as well check it.
Recorded so the next reader knows it was weighed rather than missed.

**3. `build_photos` already exists, and the spec does not mention it.** Migration
`20260816181844_builds.up.sql` created it with `object_key TEXT NOT NULL` and `position`,
and `BuildPhotoResponse` in `adapter/http/builds.rs` already serialises that raw
`object_key` to clients. Its own migration comment says why it has no upload path: *"The
table exists; the upload path does not, and that is deliberate."*

Nothing writes to it, so there is no data to migrate. **This plan does not touch it.**
When the builds photo ticket arrives it needs a `media_id UUID REFERENCES media(id)`
column added by expand-and-contract, and `object_key` retired — and it must not invent a
second scheme, which is why the relationship is written into `apps/api/CLAUDE.md` in
Task 8. The raw `object_key` on the wire also stops being useful the moment the bucket is
private: a key without a signature opens nothing.

**4. §9's state table has no cleanup path for a `processing` row whose job dead-letters.**
The table's row for `processing | partial variants` says "retry overwrites; on dead,
cleanup job" — but a `processing` row has no expiry to sweep on, and nothing sets one
when a job reaches `dead`. Eight transient failures against an unreachable R2 would strand
the row in `processing` permanently: invisible to the sweep, invisible to the client's
poll, and counting against the owner's quota forever.

Closed two ways. The handler marks the media `failed` itself before returning a
`Permanent` failure, which is the fast path and what a client's poll actually sees; and
`processing` rows carry `pending_expires_at = now() + PROCESSING_TTL`, so the sweep is
the backstop for every other way a job can stop. `PROCESSING_TTL` has to exceed lease
plus maximum backoff plus the decode budget, or the sweep deletes the snapshot from under
a worker that is still legitimately retrying — the same relationship §9 already records
for the staging TTL, for the same reason.

**5. `pending_expires_at` means "eligible for the sweep", for three states rather than
one.** §3 names the column `pending_expires_at`. Keeping one column and one partial index
across `pending`, `processing`, and `failed` gives the sweep a single indexed query
instead of an `OR` across two unindexed branches, and a `CHECK` constraint of the same
shape as `jobs_lease_matches_state` keeps it honest:
`(state = 'ready') = (pending_expires_at IS NULL)`.

`sweep_after` would be the better name and the spec's name is kept anyway — a spec-named
column silently renamed during planning is how a design document stops describing the
thing that was built. The column comment carries the meaning.

**6. The presign endpoint cannot be tested end to end without an HTTP client, and this
workspace has none.** Neither `reqwest` nor any other client is a dependency; the server
makes no outbound HTTP calls. A test that verifies AC1 has to actually PUT bytes at the
presigned URL — using the SDK's own `put_object` instead would leave the signed URL
itself unexercised, which is precisely the assertion-that-cannot-fail shape AM-358's
ledger is full of. So `reqwest` joins **`[dev-dependencies]`**, with default features off
because the store is reached over https.

---

## Tidak boleh ada — anti-goals

Absen karena diputuskan, bukan karena kelupaan. Pembaca berikutnya harus bisa membedakan
keduanya.

- **Tidak ada objek `orig` yang disimpan.** Tidak ada arsip byte asli dari klien, jadi
  regenerasi kualitas lebih tinggi di masa depan tidak punya sumber. Itu harga AC4 berlaku
  untuk file yang **disimpan**, bukan hanya yang disajikan — dan harga itu diterima sadar.
- **Tidak ada tabel attachment polimorfik.** Tidak ada `media(owner_type, owner_id)`.
  Tabel semacam itu tidak bisa membawa foreign key sungguhan, jadi kendaraan yang dihapus
  akan meninggalkan fotonya dan skema tidak akan tahu apa-apa.
- **Tidak ada tabel join yang dibangun di sini.** `vehicle_photos` milik AM-119.
  `build_photos` sudah ada dan **tidak disentuh** — lihat temuan 3 di atas.
- **Tidak ada fungsi `attachable()` tanpa pemanggil.** Spec §5 menetapkan aturannya —
  server menolak media yang bukan `ready` atau bukan milik pemanggil — dan aturan itu
  ditulis ke `apps/api/CLAUDE.md`, bukan jadi fungsi yang tidak dipanggil siapa pun dan
  tidak bisa diuji melawan tabel yang belum ada. AM-119 yang membangunnya, bersama tabel
  join-nya.
- **Tidak ada transcoding video dan tidak ada transform gambar on-demand lewat CDN.**
  Eksplisit out-of-scope di AM-359.
- ~~**Tidak ada bucket publik.**~~ **DIBALIK oleh owner, 2026-08-22.** Bucket-nya PUBLIK dan
  presigned GET dihapus. Alasan aslinya — `cost_visibility` per kendaraan, dan "sulit ditebak"
  bukan aturan visibilitas — tetap ditulis di sini supaya pembacanya tahu apa yang ditukar.
  Yang menahan paparan sekarang: kunci objek UUID v7 (74 bit acak, tidak bisa dienumerasi).
  Lihat blok pembalikan di spec dan Task 3 keputusan 3.
- **Tidak ada gateway upload.** Menegakkan batas ukuran *sebelum* byte-nya mendarat butuh
  Worker di depan R2. Ingress R2 gratis dan penggunanya belum ada; pemeriksaan di
  `complete` adalah jawabannya untuk sekarang.
- **Tidak ada dukungan HEIC.** iPhone memotret HEIC secara default dan `image` tidak bisa
  membacanya sama sekali (butuh libheif). AM-270 memakai `expo-image-manipulator` yang
  sudah meng-encode ulang ke JPEG sebelum mengunggah, jadi klien tidak pernah mengirim
  HEIC. Unggahan HEIC ditolak dengan pesan yang jelas, bukan dengan error decoder.
- **Tidak ada `Semaphore` untuk membatasi decode.** Loop worker menjalankan satu job pada
  satu waktu; batas konkurensinya sudah 1 secara struktural. Semaphore di sini menjaga
  sesuatu yang tidak bisa terjadi.
- **Tidak ada avatar upload, tidak ada write outbox lokal (AM-368), tidak ada cron
  terdistribusi.** Pembersihan dijalankan lewat perintah CLI, sejalan dengan
  `queue-stats` dan `grant-admin`: akses shell adalah otoritas yang lebih tinggi daripada
  sesi admin mana pun, dan penjadwalnya milik platform, bukan milik proses ini.
- **Tidak ada observability stack baru.** Yang bisa dibaca operator: `queue-stats` milik
  AM-358 dan baris log worker.
- **Tidak ada data palsu**, di sini seperti di mana pun.

---

## File structure

| File | Responsibility | Task |
|---|---|---|
| `apps/api/crates/runtime/migrations/<ts>_media.up.sql` | the `media` table, the `media_state` enum, two indexes, three constraints | 1 |
| `apps/api/crates/runtime/migrations/<ts>_media.down.sql` | drop both | 1 |
| `apps/api/crates/domain/src/media/mod.rs` | the module doc — what is policy here and what is not | 2 |
| `apps/api/crates/domain/src/media/policy.rs` | `Format`, `Variant`, `accept`, `sniff`, `check_dimensions`, `orphans`, every bound | 2 |
| `apps/api/crates/domain/src/lib.rs` | `pub mod media;` | 2 |
| `apps/api/crates/runtime/src/adapter/objects.rs` | the S3 client and every operation against it, plus the three key functions | 3 |
| `apps/api/crates/runtime/src/adapter/mod.rs` | `pub mod objects;` | 3 |
| `apps/api/crates/runtime/src/platform/config.rs` | the five `CLOUDFLARE_R2_*` keys, their shape checks, `const R2_REGION` | 3 |
| `apps/api/crates/runtime/src/platform/state.rs` | `objects: Objects` | 3 |
| `apps/api/crates/runtime/src/lib.rs` | build `Objects` in both roles; `dispatch`; `media-cleanup` | 3, 8 |
| `apps/api/crates/runtime/Cargo.toml` | `aws-sdk-s3`, `image`, `webp`; `reqwest` (`rustls`) in dev | 3 |
| `.env.example`, `.github/workflows/backend.yml` | the `CLOUDFLARE_R2_*` block; CI placeholders, never secrets. `docker-compose.yml` and `Makefile` are UNCHANGED — MinIO was removed | 3 |
| `apps/api/crates/runtime/src/adapter/postgres/media_repo.rs` | every SQL statement the pipeline runs | 4 |
| `apps/api/crates/runtime/src/adapter/postgres/mod.rs` | `pub mod media_repo;` | 4 |
| `apps/api/crates/runtime/src/usecase/media.rs` | the web-side use cases: presign, view, complete | 5, 6 |
| `apps/api/crates/runtime/src/usecase/media_worker.rs` | the worker-side use cases: process, cleanup | 7, 8 |
| `apps/api/crates/runtime/src/usecase/mod.rs` | two module lines | 5, 7 |
| `apps/api/crates/runtime/src/adapter/http/media.rs` | the three endpoints and their DTOs | 5, 6 |
| `apps/api/crates/runtime/src/adapter/http/mod.rs` | routes | 5 |
| `apps/api/crates/runtime/src/adapter/redis/rate_limit.rs` | `allow_presign` | 5 |
| `apps/api/crates/runtime/tests/media_objects.rs` | the object-storage adapter against real R2, `#[ignore]`d — no automated gate | 3 |
| `apps/api/crates/runtime/tests/media_flow.rs` | the handshake end to end, through the real worker loop | 5, 6, 8 |
| `apps/api/CLAUDE.md` | a "Media and object storage" section | 8 |
| `apps/api/.sqlx/` | regenerated cache | 4, 5, 6, 7, 8 |

---

## Task 1: The `media` table

**Files:**
- Create: `apps/api/crates/runtime/migrations/<timestamp>_media.up.sql`
- Create: `apps/api/crates/runtime/migrations/<timestamp>_media.down.sql`

**Interfaces:**
- Consumes: nothing. The `users` table and the `set_updated_at()` trigger function
  already exist.
- Produces: the `media` table and the `media_state` enum every later task compiles
  against. Column names and types are the contract — Task 4's queries do not compile
  until this is applied to the `be-prepare` database.

**TDD: no** — this is DDL. Verified by applying it, reading the LIVE schema back rather
than the file that produced it, probing each constraint inside a rolled-back transaction,
and reversing it. That is the same verification Task 1 of AM-358 used, and it is what
caught nothing there because nothing was wrong; the probes are still what make that
statement worth anything.

**Big O:** the sweep query is `O(log n + k)` — the partial index is keyed on
`pending_expires_at` over the three non-`ready` states, so its size tracks rows still
owed cleanup rather than total history, exactly as `jobs_claimable_idx` does. The quota
count is `O(k)` in one owner's media, through the foreign-key index. Neither query ever
scans `ready` rows, which is where the volume will be.

**Minimality:** two indexes, not four. The owner index is mandatory (the repository rule
is that every foreign key gets one) and it is also the quota count's index, so it does
two jobs. The sweep index is the second. There is deliberately no index on `state` alone
— it has four values across a table that will be almost entirely `ready`, so it would be
maintained on every write and chosen by nothing.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

*(This task writes no Rust. The block is here because the brief template carries it into
every task; nothing in it will fire.)*

- [ ] **Step 1: Create the migration pair**

```bash
cd apps/api/crates/runtime && sqlx migrate add -r media
```

Always `-r`. It writes two files with a fresh timestamp; use the names it produces.

- [ ] **Step 2: Write the up migration**

`apps/api/crates/runtime/migrations/<timestamp>_media.up.sql`:

```sql
-- Uploaded media, and the state machine that gets a photo from a phone to a served file.
--
-- One row per uploaded file, created BEFORE the bytes exist: `POST /media` inserts this
-- row as `pending` and then mints a presigned PUT, so there is a record of the capability
-- from the moment it is handed out. Without the row first, an abandoned upload leaves an
-- object nothing in the database knows about.
--
-- What is deliberately NOT here: any column naming what this media is attached to. A
-- polymorphic (owner_type, owner_id) pair cannot carry a real foreign key, so a deleted
-- vehicle would leave its photos behind and nothing in the schema would notice. Each
-- consuming feature brings its own join table with its own foreign key -- AM-119's
-- vehicle_photos, and the build_photos table that already exists.

CREATE TYPE media_state AS ENUM ('pending', 'processing', 'ready', 'failed');

CREATE TABLE media (
    id                 UUID        PRIMARY KEY,

    -- ON DELETE CASCADE: a deleted account takes its media rows with it. The objects are
    -- then orphaned in storage with no row to find them by, which is why account deletion
    -- will have to enqueue a cleanup of its own -- recorded here rather than solved here,
    -- because account deletion is not this ticket and a trigger that enqueued jobs from
    -- inside a cascade would be worse than the gap.
    owner_user_id      UUID        NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    state              media_state NOT NULL DEFAULT 'pending',

    -- What the client DECLARED at `POST /media`, overwritten at `complete` with what the
    -- magic bytes actually say. A declared mime binds nothing about the bytes that follow,
    -- so it is a hint for the presigned Content-Type and never a fact until it is sniffed.
    mime               TEXT        NOT NULL,
    -- Same: declared first, replaced at `complete` by what HEAD reports. BIGINT rather
    -- than INTEGER -- not because 10 MiB needs it, but because a size column that cannot
    -- represent a large file is a bug waiting for the limit to be raised.
    byte_size          BIGINT      NOT NULL,

    -- The real dimensions, known only once something has decoded the file. NULL until
    -- `ready`.
    width              INTEGER,
    height             INTEGER,

    -- The variant set actually published, e.g. {lg,md,thumb}. This is what makes
    -- reprocessing idempotent across a CHANGED variant set: overwriting the same keys is
    -- only idempotent while the set is frozen, and after two changes a media prefix is
    -- mostly orphans. The worker deletes `old - new` after a successful reprocess, and
    -- the sweep deletes this set plus the current one without ever LISTing the bucket.
    variants           TEXT[]      NOT NULL DEFAULT '{}',

    -- When this row becomes eligible for the cleanup sweep. It means that for THREE
    -- states, not just `pending`:
    --
    --   pending    now() + 24h   the client got an id and never finished
    --   processing now() + 1h    a backstop: the job dead-lettered, or never ran at all.
    --                            MUST exceed lease (5 min) + max backoff (~21 min) +
    --                            decode budget (30 s), or the sweep deletes the snapshot
    --                            from under a worker that is still legitimately retrying.
    --   failed     now() + 30d   kept long enough to tell somebody why it failed
    --   ready      NULL          the only state with nothing owed
    --
    -- `sweep_after` would be the better name. The spec names this column, and a
    -- spec-named column quietly renamed during planning is how a design document stops
    -- describing what was built.
    pending_expires_at TIMESTAMPTZ,

    -- When processing finished, either way. NULL until terminal.
    processed_at       TIMESTAMPTZ,

    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT media_mime_present CHECK (length(btrim(mime)) > 0),
    CONSTRAINT media_byte_size_sane CHECK (byte_size > 0),
    -- The invariant the sweep index depends on, and the same shape as
    -- jobs_lease_matches_state: an equivalence, not a one-way implication. A `ready` row
    -- carrying a stale expiry would be swept and deleted while it was being served.
    CONSTRAINT media_expiry_matches_state
        CHECK ((state = 'ready') = (pending_expires_at IS NULL))
);

-- The foreign-key index the repository rule requires, and the quota count's index.
-- Postgres indexes primary keys and unique constraints; it never indexes a foreign key,
-- and the missing one turns a user delete into a sequential scan of this table.
CREATE INDEX media_owner_idx ON media (owner_user_id);

-- "What is due for cleanup", indexed.
--
-- PARTIAL on the non-`ready` states, so the sweep's cost tracks rows still owed cleanup
-- rather than every file the platform has ever served. `ready` will be almost every row,
-- and none of them is in this index.
CREATE INDEX media_sweep_idx
    ON media (pending_expires_at)
    WHERE state <> 'ready';

CREATE TRIGGER media_set_updated_at
    BEFORE UPDATE ON media
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE media IS
    'Uploaded media. The client PUTs to anakmobil/staging/{id} through a presigned URL, `complete` snapshots it to anakmobil/processing/{id}, and the worker re-encodes it to anakmobil/media/{id}/{variant}.webp. Re-encoding is what removes location data, so nothing that survives processing is the client''s original bytes. Attachment is per-feature: this table names no owner beyond the account.';

COMMENT ON COLUMN media.variants IS
    'The variant set actually published. After a reprocess the worker deletes old - new; the cleanup sweep deletes this set plus the current one. Overwriting stable keys is idempotent only while the set is frozen, and this column is what covers the rest.';

COMMENT ON COLUMN media.pending_expires_at IS
    'When this row becomes eligible for the cleanup sweep. NULL exactly when state = ready. For `processing` it is a backstop against a job that dead-lettered, and it must exceed lease + maximum backoff + the decode budget.';
```

- [ ] **Step 3: Write the down migration**

`apps/api/crates/runtime/migrations/<timestamp>_media.down.sql`:

```sql
DROP TABLE IF EXISTS media;
DROP TYPE IF EXISTS media_state;
```

Table before type: the column depends on the enum, so the reverse order fails with
`cannot drop type media_state because other objects depend on it`.

- [ ] **Step 4: Apply it**

```bash
make db-up && make be-migrate
```

Expected: the migration runs and the process exits 0.

- [ ] **Step 5: Read the LIVE schema back, not the file you wrote**

```bash
make db-psql
```

then, at the prompt:

```sql
\d media
SELECT enumlabel, enumsortorder FROM pg_enum
  JOIN pg_type t ON t.oid = enumtypid WHERE t.typname = 'media_state'
  ORDER BY enumsortorder;
SELECT indexdef FROM pg_indexes WHERE tablename = 'media' ORDER BY indexname;
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
  WHERE conrelid = 'media'::regclass ORDER BY conname;
```

Expected: four labels in order `pending, processing, ready, failed`;
`media_sweep_idx` printed with its `WHERE (state <> 'ready'::media_state)` predicate
present — a non-partial index here is the highest-risk mistake in this task and it is
invisible in every later test; and `media_expiry_matches_state` printed as an `=`
equivalence, not as an `OR`/implication.

- [ ] **Step 6: Probe the constraints in a rolled-back transaction**

Still in psql. Each of these must be REJECTED, and the rejection named:

```sql
BEGIN;
-- a ready row may not carry an expiry
INSERT INTO media (id, owner_user_id, state, mime, byte_size, pending_expires_at)
SELECT gen_random_uuid(), id, 'ready', 'image/jpeg', 100, now() FROM users LIMIT 1;
ROLLBACK;

BEGIN;
-- a pending row must carry one
INSERT INTO media (id, owner_user_id, state, mime, byte_size)
SELECT gen_random_uuid(), id, 'pending', 'image/jpeg', 100 FROM users LIMIT 1;
ROLLBACK;

BEGIN;
-- zero bytes is not a file
INSERT INTO media (id, owner_user_id, state, mime, byte_size, pending_expires_at)
SELECT gen_random_uuid(), id, 'pending', 'image/jpeg', 0, now() FROM users LIMIT 1;
ROLLBACK;
```

Expected each time: `new row for relation "media" violates check constraint
"media_expiry_matches_state"` (twice) and `"media_byte_size_sane"` (once).

**If there is no row in `users`**, register one through the API first (`make be-web` in
another terminal, then `POST /auth/register`) rather than inserting a user by hand — the
password column has its own shape and a hand-made row is a fixture nobody asked for.

- [ ] **Step 7: Prove the reverse**

```bash
cd apps/api/crates/runtime && sqlx migrate revert && make -C ../../.. db-psql
```

then `\d media` → `Did not find any relation named "media".`
and `\dT media_state` → `List of data types (0 rows)`.

Then re-apply: `make be-migrate`.

- [ ] **Step 8: Gate**

```bash
make be-check
```

Expected: `backend gate green`. No Rust changed, so nothing else can move.

**Acceptance criteria:**
1. `media_sweep_idx` is PARTIAL on `state <> 'ready'` and keyed on `pending_expires_at`,
   verified against `pg_indexes` rather than against the file. Serves AC5 — a sweep whose
   cost grew with every photo ever served would be abandoned the first time it mattered.
2. `media_expiry_matches_state` is the `=` equivalence form, verified against
   `pg_get_constraintdef`. Serves AC5 and AC3: it is what makes the sweep index's
   predicate mean "everything still owed cleanup".
3. `media_owner_idx` exists — the repository's every-foreign-key rule, and the quota count
   in Task 5 reads it.
4. The three constraint probes are each rejected by name.
5. The down migration drops the table before the type and leaves neither behind.
6. No `owner_type`/`owner_id` pair anywhere in the table. Serves the spec's anti-goal.

---

## Task 2: Media policy — pure functions in the domain crate

**Files:**
- Create: `apps/api/crates/domain/src/media/mod.rs`
- Create: `apps/api/crates/domain/src/media/policy.rs`
- Modify: `apps/api/crates/domain/src/lib.rs` — one `pub mod media;` line, alphabetical

**Interfaces:**
- Consumes: nothing. `time` and `uuid` are already in the domain crate's dependency list
  and neither is needed here.
- Produces, and every later task imports these by name:
  ```rust
  anakmobil_domain::media::policy::{Format, Rejection, Variant, accept, check_dimensions, orphans};
  anakmobil_domain::media::policy::{MAX_UPLOAD_BYTES, MAX_EDGE, MAX_PIXELS};

  pub enum Format { Jpeg, Png, Webp }
  impl Format {
      pub const fn mime(self) -> &'static str;
      pub fn from_mime(mime: &str) -> Option<Self>;
      pub fn sniff(head: &[u8]) -> Option<Self>;
  }

  pub enum Rejection { UnsupportedType, Empty, TooLarge, Dimensions }

  pub fn accept(mime: &str, byte_size: i64) -> Result<Format, Rejection>;
  pub fn check_dimensions(width: u32, height: u32) -> Result<(), Rejection>;

  pub enum Variant { Lg, Md, Thumb }
  impl Variant {
      pub const ALL: [Self; 3];
      pub const fn name(self) -> &'static str;
      pub const fn max_edge(self) -> u32;
  }

  pub fn orphans<'a>(published: &'a [String], keeping: &[&str]) -> Vec<&'a str>;
  ```

**TDD: yes** — every function here is data in, decision out, with an exact answer. Three
of them are also the ones that are silently wrong rather than loudly wrong: a `sniff` that
accepts a PDF, a pixel-count check that overflows, and an `orphans` that returns the wrong
side of the difference all produce a working system that leaks. Write the failing test
first and confirm it fails for the intended reason.

**Big O:**
- `Format::from_mime` — `O(m)` in the mime string's length, for the lowercase copy.
- `Format::sniff` — `O(1)`; it compares at most twelve bytes.
- `accept`, `check_dimensions` — `O(1)` time and space.
- `orphans` — `O(p · k)` time in published × kept, `O(p)` space. Both are three today and
  neither can plausibly pass ten; a `HashSet` would make it `O(p + k)` asymptotically and
  slower in fact, because hashing three short strings costs more than fifteen pointer
  comparisons. **Stated rather than assumed** — this is the one place in the task where
  the asymptotically better structure is the wrong one, and a reviewer should see that it
  was a choice.

**Minimality:** no new dependency. `Format` and `Variant` are plain enums rather than
newtypes over strings, so an unhandled variant is a compile error rather than a string
comparison somebody forgot. `Rejection` is four variants and no payload — the caller
already knows what it passed in, so a variant carrying the offending value would be
constructed at every site and read at none. Deliberately absent: a `Format::extension()`
(the served extension follows the *encoder*, which is a runtime concern), any TTL, the
quota number, and any object key — see the module doc for the line between them.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

- [ ] **Step 1: Write the module and the signatures, with every body stubbed**

`apps/api/crates/domain/src/media/mod.rs`:

```rust
//! Uploaded media.
//!
//! Policy lives in [`policy`]: what a person may upload, what the bytes have to actually
//! be, what sizes are served, and which of a previously published set a new one leaves
//! behind.
//!
//! # Where the line is drawn, because it is not obvious
//!
//! Here: what the **product** allows. A mime allowlist, a size limit, dimension bounds,
//! the variant geometry, and the set difference that keeps a reprocess from accumulating
//! orphans. All of it is data in, decision out, with no clock and no I/O.
//!
//! Not here: object keys, prefixes, and file extensions — those are the vocabulary of the
//! store, and they live in `runtime`'s `adapter::objects`. Nor the retention periods, the
//! presign lifetimes, the per-user quota, or the encoder's quality setting: each of those
//! is read by exactly one runtime module and belongs next to it. A constant in this crate
//! that nothing in this crate uses is a constant in the wrong place.

pub mod policy;
```

`apps/api/crates/domain/src/media/policy.rs`, signatures only — every body
`unimplemented!()` for now so the tests compile and fail:

```rust
//! What may be uploaded, what it has to be, and what is served.

/// An image format this platform accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Jpeg,
    Png,
    Webp,
}

/// Why an upload is refused.
///
/// English, like every other domain error here: the Indonesian a person reads is composed
/// at the HTTP boundary, where the language of the request is known. A worker mapping the
/// same rejection to a dead-lettered job wants the English.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Rejection {
    #[error("that file type is not accepted")]
    UnsupportedType,
    #[error("the file is empty")]
    Empty,
    #[error("the file is larger than the limit")]
    TooLarge,
    #[error("the image's dimensions are outside what will be decoded")]
    Dimensions,
}

/// The largest upload accepted, in bytes.
pub const MAX_UPLOAD_BYTES: i64 = 10 * 1024 * 1024;

/// The longest edge that will be decoded.
pub const MAX_EDGE: u32 = 6_000;

/// The most pixels that will be decoded.
///
/// Separate from [`MAX_EDGE`] and not implied by it: 6 000 × 6 000 satisfies the edge
/// bound and is 36 megapixels.
pub const MAX_PIXELS: u64 = 24_000_000;

/// One of the sizes served for every piece of media.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    Lg,
    Md,
    Thumb,
}

impl Format {
    /// The canonical mime type, as it is signed into a presigned PUT.
    #[must_use]
    pub const fn mime(self) -> &'static str {
        unimplemented!()
    }

    /// Read a declared `Content-Type`.
    ///
    /// Case-insensitive, and parameters after `;` are ignored — a client sending
    /// `image/jpeg; charset=binary` means `image/jpeg`, and refusing it would be refusing
    /// a correct header.
    #[must_use]
    pub fn from_mime(mime: &str) -> Option<Self> {
        unimplemented!()
    }

    /// Read the format out of the first bytes of a file.
    ///
    /// This, not the declared mime, is what decides. A declared type binds nothing about
    /// the bytes that follow it.
    #[must_use]
    pub fn sniff(head: &[u8]) -> Option<Self> {
        unimplemented!()
    }
}

impl Variant {
    /// Every variant published, largest first.
    pub const ALL: [Self; 3] = [Self::Lg, Self::Md, Self::Thumb];

    /// The name in the object key and in `media.variants`.
    #[must_use]
    pub const fn name(self) -> &'static str {
        unimplemented!()
    }

    /// The longest edge this variant is fitted inside. Aspect ratio is preserved, and an
    /// image already smaller is never upscaled.
    #[must_use]
    pub const fn max_edge(self) -> u32 {
        unimplemented!()
    }
}

/// Whether a declared upload may proceed, and what it claims to be.
///
/// Called at `POST /media`, before anything is minted. It validates the client's
/// **claims**; the bytes are checked at `complete`, where there are some.
///
/// # Errors
///
/// [`Rejection::Empty`], [`Rejection::TooLarge`], or [`Rejection::UnsupportedType`].
pub fn accept(mime: &str, byte_size: i64) -> Result<Format, Rejection> {
    unimplemented!()
}

/// Whether an image's header dimensions are inside what will be decoded.
///
/// # Errors
///
/// [`Rejection::Dimensions`].
pub fn check_dimensions(width: u32, height: u32) -> Result<(), Rejection> {
    unimplemented!()
}

/// Variant names that were published and are not in the new set.
///
/// This is what makes a reprocess idempotent across a CHANGED variant set. Overwriting
/// stable keys covers the case where the set is frozen; drop `thumb` or add an `xl` and
/// the old keys are simply left behind, and after two such changes a media prefix is
/// mostly orphans.
#[must_use]
pub fn orphans<'a>(published: &'a [String], keeping: &[&str]) -> Vec<&'a str> {
    unimplemented!()
}
```

Add `pub mod media;` to `apps/api/crates/domain/src/lib.rs`, in alphabetical order —
between `pub mod knowledge;` and `pub mod waitlist;`.

- [ ] **Step 2: Write the failing tests**

Append to `policy.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;

    const JPEG_HEAD: [u8; 12] = [0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0];
    const PNG_HEAD: [u8; 12] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    const WEBP_HEAD: [u8; 12] = [
        b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'E', b'B', b'P',
    ];

    #[test]
    fn every_accepted_type_round_trips_through_its_mime() {
        for format in [Format::Jpeg, Format::Png, Format::Webp] {
            assert_eq!(Format::from_mime(format.mime()), Some(format));
        }
    }

    #[test]
    fn a_declared_type_is_read_case_insensitively_and_without_parameters() {
        // A correct header this used to refuse. `Content-Type` is case-insensitive and
        // may carry parameters; a client sending either is not doing anything wrong.
        assert_eq!(Format::from_mime("IMAGE/JPEG"), Some(Format::Jpeg));
        assert_eq!(
            Format::from_mime("image/jpeg; charset=binary"),
            Some(Format::Jpeg)
        );
        assert_eq!(Format::from_mime("  image/png  "), Some(Format::Png));
    }

    #[test]
    fn types_this_platform_does_not_decode_are_refused_by_name() {
        // HEIC is the one that matters: it is what an iPhone shoots by default, and the
        // `image` crate cannot read it at all. AM-270 re-encodes to JPEG before uploading,
        // so a HEIC arriving here means that step did not happen — and a clear refusal is
        // better than a decoder error twenty minutes later in a worker.
        assert_eq!(Format::from_mime("image/heic"), None);
        assert_eq!(Format::from_mime("image/svg+xml"), None);
        assert_eq!(Format::from_mime("application/pdf"), None);
        assert_eq!(Format::from_mime(""), None);
    }

    #[test]
    fn magic_bytes_identify_each_accepted_format() {
        assert_eq!(Format::sniff(&JPEG_HEAD), Some(Format::Jpeg));
        assert_eq!(Format::sniff(&PNG_HEAD), Some(Format::Png));
        assert_eq!(Format::sniff(&WEBP_HEAD), Some(Format::Webp));
    }

    #[test]
    fn magic_bytes_refuse_a_file_wearing_an_image_mime() {
        // The whole reason `sniff` exists. A presigned PUT signs the Content-Type header;
        // it says nothing about the body, so "image/jpeg" on a PDF is one line of client
        // code away.
        assert_eq!(Format::sniff(b"%PDF-1.7\n%..."), None);
        assert_eq!(Format::sniff(b"<svg xmlns=\"http"), None);
        assert_eq!(Format::sniff(b"GIF89a......"), None);
    }

    #[test]
    fn a_riff_container_that_is_not_webp_is_refused() {
        // RIFF is a container, not a format: a .wav starts with the same four bytes. A
        // sniff that stopped at "RIFF" would hand the decoder an audio file.
        let wave = [
            b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'A', b'V', b'E',
        ];
        assert_eq!(Format::sniff(&wave), None);
    }

    #[test]
    fn a_header_too_short_to_decide_is_not_a_guess() {
        assert_eq!(Format::sniff(&[]), None);
        assert_eq!(Format::sniff(&[0xFF, 0xD8]), None);
        // RIFF present, the format tag not yet read.
        assert_eq!(Format::sniff(&WEBP_HEAD[..7]), None);
    }

    #[test]
    fn a_declared_upload_inside_the_limits_is_accepted() {
        assert_eq!(accept("image/jpeg", 1_000), Ok(Format::Jpeg));
        assert_eq!(accept("image/png", MAX_UPLOAD_BYTES), Ok(Format::Png));
    }

    #[test]
    fn an_empty_or_oversized_upload_is_refused_differently() {
        // Two different rejections, because they produce two different messages: one asks
        // somebody to pick a file, the other asks them to pick a smaller one.
        assert_eq!(accept("image/jpeg", 0), Err(Rejection::Empty));
        assert_eq!(accept("image/jpeg", -1), Err(Rejection::Empty));
        assert_eq!(
            accept("image/jpeg", MAX_UPLOAD_BYTES + 1),
            Err(Rejection::TooLarge)
        );
    }

    #[test]
    fn the_type_is_checked_even_when_the_size_is_fine() {
        assert_eq!(accept("image/heic", 1_000), Err(Rejection::UnsupportedType));
    }

    #[test]
    fn ordinary_photo_dimensions_are_accepted() {
        assert_eq!(check_dimensions(4_032, 3_024), Ok(())); // an iPhone photo
        assert_eq!(check_dimensions(1, 1), Ok(()));
    }

    #[test]
    fn an_edge_past_the_bound_is_refused() {
        assert_eq!(check_dimensions(MAX_EDGE, 10), Ok(()));
        assert_eq!(
            check_dimensions(MAX_EDGE + 1, 10),
            Err(Rejection::Dimensions)
        );
        assert_eq!(
            check_dimensions(10, MAX_EDGE + 1),
            Err(Rejection::Dimensions)
        );
    }

    #[test]
    fn a_pixel_count_past_the_bound_is_refused_even_when_both_edges_fit() {
        // 6000 x 5000 = 30 megapixels. Both edges are inside MAX_EDGE, and decoding it
        // allocates 120 MB as RGBA before anything of ours runs. This is the case
        // MAX_EDGE alone does not catch.
        assert_eq!(
            check_dimensions(6_000, 5_000),
            Err(Rejection::Dimensions)
        );
    }

    #[test]
    fn zero_in_either_dimension_is_refused() {
        assert_eq!(check_dimensions(0, 100), Err(Rejection::Dimensions));
        assert_eq!(check_dimensions(100, 0), Err(Rejection::Dimensions));
    }

    #[test]
    fn the_pixel_product_cannot_overflow() {
        // The regression: `width * height` in u32 wraps, and u32::MAX * u32::MAX wraps to
        // 1 -- which passes a pixel-count check written the obvious way. It panics in a
        // debug build and silently accepts in release, which is the worse half.
        assert_eq!(
            check_dimensions(u32::MAX, u32::MAX),
            Err(Rejection::Dimensions)
        );
    }

    #[test]
    fn the_variants_are_distinct_and_ordered_largest_first() {
        let names: Vec<&str> = Variant::ALL.iter().map(|v| v.name()).collect();
        assert_eq!(names, vec!["lg", "md", "thumb"]);
        // Ordered, because the encoder resizes from the decoded image each time and a
        // reader of `ALL` should not have to check.
        for pair in Variant::ALL.windows(2) {
            assert!(
                pair[0].max_edge() > pair[1].max_edge(),
                "{} is not larger than {}",
                pair[0].name(),
                pair[1].name()
            );
        }
    }

    #[test]
    fn orphans_names_only_what_the_new_set_dropped() {
        // AC3. This is the function that keeps a media prefix from filling with files
        // nothing points at.
        let published = vec!["lg".to_owned(), "md".to_owned(), "thumb".to_owned()];
        assert_eq!(orphans(&published, &["lg", "md"]), vec!["thumb"]);
    }

    #[test]
    fn orphans_is_empty_when_the_set_is_unchanged() {
        let published = vec!["lg".to_owned(), "md".to_owned(), "thumb".to_owned()];
        assert!(orphans(&published, &["lg", "md", "thumb"]).is_empty());
    }

    #[test]
    fn orphans_says_nothing_about_a_variant_that_is_new() {
        // The direction matters and reversing it is a plausible mistake: `new - old`
        // would return "xl" and the worker would delete the file it had just written.
        let published = vec!["lg".to_owned()];
        assert!(orphans(&published, &["lg", "xl"]).is_empty());
    }

    #[test]
    fn orphans_handles_a_row_that_was_never_processed() {
        assert!(orphans(&[], &["lg", "md", "thumb"]).is_empty());
    }
}
```

- [ ] **Step 3: Run them and read the failures**

```bash
cd apps/api && SQLX_OFFLINE=true cargo test -p anakmobil-domain media::
```

Expected: every test panics with `not implemented`, at the stub it called. **Confirm the
reason** — a test failing because the module does not compile is not a red test, it is a
typo. If any test passes at this point, say so out loud: a test that passes against
`unimplemented!()` cannot fail, and that is the exact shape AM-358's ledger recorded five
times.

- [ ] **Step 4: Implement**

Replace the stubbed bodies:

```rust
impl Format {
    #[must_use]
    pub const fn mime(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
        }
    }

    #[must_use]
    pub fn from_mime(mime: &str) -> Option<Self> {
        let essence = mime
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match essence.as_str() {
            "image/jpeg" => Some(Self::Jpeg),
            "image/png" => Some(Self::Png),
            "image/webp" => Some(Self::Webp),
            _ => None,
        }
    }

    #[must_use]
    pub fn sniff(head: &[u8]) -> Option<Self> {
        // JPEG: SOI followed by any marker.
        if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
            return Some(Self::Jpeg);
        }
        if head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
            return Some(Self::Png);
        }
        // RIFF is a container -- a .wav opens with the same four bytes -- so the format
        // tag at offset 8 is the half that decides.
        if head.len() >= 12 && head.starts_with(b"RIFF") && &head[8..12] == b"WEBP" {
            return Some(Self::Webp);
        }
        None
    }
}

impl Variant {
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Lg => "lg",
            Self::Md => "md",
            Self::Thumb => "thumb",
        }
    }

    #[must_use]
    pub const fn max_edge(self) -> u32 {
        match self {
            Self::Lg => 1_600,
            Self::Md => 800,
            Self::Thumb => 320,
        }
    }
}

pub fn accept(mime: &str, byte_size: i64) -> Result<Format, Rejection> {
    if byte_size <= 0 {
        return Err(Rejection::Empty);
    }
    if byte_size > MAX_UPLOAD_BYTES {
        return Err(Rejection::TooLarge);
    }
    Format::from_mime(mime).ok_or(Rejection::UnsupportedType)
}

pub fn check_dimensions(width: u32, height: u32) -> Result<(), Rejection> {
    if width == 0 || height == 0 {
        return Err(Rejection::Dimensions);
    }
    if width > MAX_EDGE || height > MAX_EDGE {
        return Err(Rejection::Dimensions);
    }
    // Widened before multiplying, not after. u32 * u32 wraps, and the wrap lands on a
    // small number that passes the comparison.
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(Rejection::Dimensions);
    }
    Ok(())
}

#[must_use]
pub fn orphans<'a>(published: &'a [String], keeping: &[&str]) -> Vec<&'a str> {
    published
        .iter()
        .map(String::as_str)
        .filter(|name| !keeping.contains(name))
        .collect()
}
```

`unwrap_or_default()` on the `split(';').next()`, not `expect` — `split` always yields at
least one item, but a production `expect` is denied by the workspace lints and arguing
with the linter about an infallible case costs more than the default.

- [ ] **Step 5: Run them green**

```bash
cd apps/api && SQLX_OFFLINE=true cargo test -p anakmobil-domain media::
```

Expected: 20 passed, 0 failed.

- [ ] **Step 6: Prove the boundary still holds**

```bash
make be-boundary
```

Expected: `OK: anakmobil-domain has no framework dependency`. This task is the first thing
in months to add a module to that crate, and the whole point of the assertion is that it
runs when somebody does.

- [ ] **Step 7: Full gate**

```bash
make be-check
```

Expected: `backend gate green`. No query changed, so `be-prepare` is not needed here.

**Acceptance criteria:**
1. `Format::sniff` refuses `%PDF`, an SVG, a GIF, and a RIFF/WAVE file, and needs twelve
   bytes before it will call something a WebP. Serves AC4's premise — the worker only
   ever decodes what the bytes say they are, not what the request claimed.
2. `check_dimensions` widens to `u64` before multiplying, and
   `check_dimensions(u32::MAX, u32::MAX)` is refused. Serves AC2: an unbounded decode in
   the worker is what takes the worker role down.
3. `orphans` returns `published − keeping` and never the reverse; the reversal test is
   present and names what reversing it would delete. Serves AC3.
4. Every test was red first, for the intended reason, and any test that passed against a
   stub is reported by name.
5. `make be-boundary` passes — nothing framework-shaped reached the domain crate.
6. No object key, prefix, extension, TTL, or quota number appears in this crate.

---

## Task 3: Configuration, Cloudflare R2, and the object-storage adapter

**Files:**
- Create: `apps/api/crates/runtime/src/adapter/objects.rs`
- Create: `apps/api/crates/runtime/tests/media_objects.rs`
- Modify: `apps/api/crates/runtime/src/adapter/mod.rs` — `pub mod objects;`
- Modify: `apps/api/crates/runtime/src/platform/config.rs` — five `CLOUDFLARE_R2_*` keys,
  their shapes, and `const R2_REGION`
- Modify: `apps/api/crates/runtime/src/platform/state.rs` — `pub objects: Objects,`
- Modify: `apps/api/crates/runtime/src/lib.rs` — build it in `run_web` and `run_worker`
- Modify: `apps/api/crates/runtime/Cargo.toml` — `aws-sdk-s3`, `image`, `webp`, dev `reqwest`
- Modify: `.env.example` — the `CLOUDFLARE_R2_*` block and the warning that goes with it
- Modify: `.github/workflows/backend.yml` — `CLOUDFLARE_R2_*` **placeholders**, not secrets
- Modify: `apps/api/CLAUDE.md` — the "Object storage has no automated gate" section
- Modify: **eleven** integration-test files — one `Config` and one `AppState` field each

**THREE OWNER DECISIONS LANDED WHILE THIS TASK WAS BEING BUILT, and this section has been
rewritten to match what exists rather than what was first planned.** Read them before the
steps below, because several steps are now marked superseded:

1. **MinIO is gone.** No `minio`/`minio-init` service, nothing in `make db-up`, no CI step.
   `docker-compose.yml` and the `Makefile` are byte-identical to `dev`. Development, CI,
   and production all name the same real Cloudflare R2 bucket. Port 59000 is not reserved.
2. **The keys are Cloudflare's own names**, matching the owner's existing `.env`:
   `CLOUDFLARE_R2_ENDPOINT`, `CLOUDFLARE_R2_BUCKET`, `CLOUDFLARE_R2_URL`,
   `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`. There is no region
   key — R2's region is always `auto`, so it is `const R2_REGION`. `CLOUDFLARE_API_TOKEN`
   and `CLOUDFLARE_ACCOUNT_ID` exist in that `.env` and are deliberately **not read**:
   they authenticate Cloudflare's management API, `aws-sdk-s3` needs the access key pair
   alone, and reading a credential nothing uses widens the blast radius for nothing.
3. **The bucket is PUBLIC, so the presigned GET is gone.** `presign_get`,
   `presign_get_at`, and `PRESIGN_GET_TTL` were built and then **deleted** rather than
   left unused — a signature guarding nothing reads as a security control while being
   decoration. `Objects::public_url` is the entire read path. `presign_put` stays: writes
   are still authorised and it is what pins the upload's `Content-Type`.

**Interfaces:**
- Consumes: nothing from Tasks 1 and 2. This task is the infrastructure half and runs
  beside them.
- Produces:
  ```rust
  crate::adapter::objects::{Objects, ObjectError, Head};
  crate::adapter::objects::{VARIANT_EXT, VARIANT_MIME, PRESIGN_PUT_TTL};

  impl Objects {
      pub fn new(config: &Config) -> Self;                 // no I/O, cannot fail
      pub fn staging_key(id: Uuid) -> String;              // "staging/{id}"
      pub fn processing_key(id: Uuid) -> String;           // "processing/{id}"
      pub fn variant_key(id: Uuid, variant: &str) -> String; // "media/{id}/{variant}.webp"

      // The whole read path. Sync, infallible, unsigned -- the bucket is public.
      pub fn public_url(&self, key: &str) -> String;       // "{CLOUDFLARE_R2_URL}/{key}"

      pub async fn presign_put(&self, key: &str, content_type: &str, ttl: Duration)
          -> Result<String, ObjectError>;
      pub async fn head(&self, key: &str) -> Result<Head, ObjectError>;
      pub async fn first_bytes(&self, key: &str, upto: u64) -> Result<Vec<u8>, ObjectError>;
      pub async fn copy_if_match(&self, from: &str, to: &str, etag: &str)
          -> Result<(), ObjectError>;
      pub async fn get(&self, key: &str) -> Result<Vec<u8>, ObjectError>;
      pub async fn put(&self, key: &str, content_type: &str, body: Vec<u8>)
          -> Result<(), ObjectError>;
      pub async fn delete(&self, key: &str) -> Result<(), ObjectError>;
  }

  pub struct Head { pub etag: String, pub byte_size: i64 }

  pub enum ObjectError { NotFound, PreconditionFailed, Unavailable(anyhow::Error), Presign(anyhow::Error) }

  // platform/config.rs
  pub const R2_REGION: &str = "auto";
  ```
  `VARIANT_EXT` is `"webp"` and `VARIANT_MIME` is `"image/webp"`. `Config` also gains
  `r2_endpoint`, `r2_bucket`, `r2_public_url: String` and `r2_access_key_id`,
  `r2_secret_access_key: Secret<String>`.

  **Gone from this list, and deliberately: `presign_get`, `presign_get_at`,
  `PRESIGN_GET_TTL`.** Tasks 5, 6, and 7 must type against `public_url` instead — a
  synchronous `String`, not a `Result` in an `async fn`, so a view handler needs no
  `.await` and no error branch for building a URL.

**TDD: no for the adapter, yes for the configuration.** Every operation here is a
round trip to a real server and there is nothing to assert about it that does not need
one — the tests are written alongside, not before, and they are integration tests against
MinIO. The five config keys and their shape checks are pure and go in `check_shapes`
beside the existing ones, where the test pattern is already established; write those
tests first.

**Big O:** every operation is one network round trip, `O(1)` in the number of calls and
`O(b)` in the bytes moved. `get` and `put` hold the whole object in memory — bounded by
`MAX_UPLOAD_BYTES` (10 MiB) at `complete` and by the same limit in the worker, one at a
time. Streaming would remove the bound and add a decoder that cannot seek; `image`'s
`ImageReader` needs `BufRead + Seek`, so the bytes have to be resident anyway.

**Minimality — every new crate argued:**
- **`aws-sdk-s3` 1.143, `default-features = false`.** Load-bearing: SigV4 presigning is
  the whole ticket, and writing it by hand is a cryptographic exercise nobody should
  repeat. `behavior-version-latest` is added so the client builds without an explicit
  `BehaviorVersion` call at every construction site.
  **CORRECTED during Task 3 — this bullet used to say "default features" and claimed the
  default set was clean. It is not.** `default` is
  `["sigv4a", "http-1x", "rustls", "default-https-client", "rt-tokio"]`, and of the two
  TLS features `default-https-client` is the modern hyper-1.x path while **`rustls` is the
  LEGACY one**: it enables `aws-smithy-runtime/tls-rustls` →
  `aws-smithy-http-client/legacy-rustls-ring` → `hyper-014`, pulling hyper 0.14, h2 0.3,
  rustls 0.21, and rustls-webpki 0.101.7 in *alongside* the modern stack. Measured on this
  branch, that second stack carries **four RUSTSEC advisories** — RUSTSEC-2026-0258
  (h2 0.3.27, unbounded empty DATA frames) and RUSTSEC-2026-0098/0099/0104
  (rustls-webpki 0.101.7) — and `cargo audit` exits 1. No code path here uses it. The
  declaration is therefore
  `features = ["behavior-version-latest", "default-https-client", "http-1x", "rt-tokio"]`,
  which leaves `cargo audit` and `cargo deny check` clean with no functional difference.
  `sigv4a` is dropped too: it signs requests to multi-region access points, which neither
  R2 nor MinIO has.
- **`aws-config` is deliberately NOT added.** It exists to discover credentials from IMDS,
  profiles, and SSO — none of which applies to a fixed endpoint with a static key pair.
  `aws_sdk_s3::Config::builder()` with `Credentials::new(...)` covers this in eight lines
  and removes a whole dependency subtree with a network-probing default behaviour.
- **`webp` 0.3.1 with `features = ["image"]`.** Added after the owner required WebP so
  storage stays small. Load-bearing rather than a convenience: `image`'s own WebP encoder
  is **lossless-only**, and lossless WebP of a photograph is 4–8× LARGER than the JPEG it
  replaced — measured at 1600 px on `packages/assets/img/hero.png`, 1,289,462 B against
  JPEG q82's 158,702 B. Lossy WebP q80 is 52,744 B, i.e. −67%. So the crate is what makes
  the instruction achievable instead of counter-productive. `libwebp-sys` vendors libwebp
  and compiles it with `cc`, so no system package and no `apt-get` step in CI. Licences
  `MIT OR Apache-2.0` and `MIT` — both already on `deny.toml`'s allow list.
- **`image` 0.25.10 with `default-features = false, features = ["jpeg", "png", "webp"]`.**
  Load-bearing: re-encoding IS the EXIF strip (AC4), and the resize is the pipeline. The
  default feature set pulls `avif` → `ravif` → `rav1e`, an AV1 encoder, for formats this
  platform does not accept. Three codecs is the allowlist from Task 2 and nothing more.
  `rayon` is left off: the worker runs one job at a time, so a parallel codec would only
  contend with the tokio blocking pool for the same cores.
- **`reqwest` 0.13 in `[dev-dependencies]`, `default-features = false,
  features = ["rustls"]`.** Only the tests use it — to PUT bytes at a presigned URL and to
  GET one back from the public base. **CORRECTED twice during Task 3.** The original
  bullet said "no TLS feature, because MinIO is reached over plain HTTP; add `rustls-tls`
  only if a test ever points at an https endpoint" — MinIO is gone and R2 is https, so
  every reqwest test failed with `ConnectError("invalid URL, scheme is not http")`. And
  the feature is called **`rustls`**, not `rustls-tls`: reqwest 0.13 renamed it, and the
  0.12 name fails dependency resolution outright. `rustls` rather than `native-tls`
  because sqlx and aws-sdk-s3 already link it, so no second TLS stack enters the tree.
  **The server makes no outbound HTTP calls and this must stay a dev-dependency.**
- No S3 check in `/readyz`. Readiness answers "can this instance serve", and the web role
  serves nine endpoints that never touch object storage. A probe that reported not-ready
  on an R2 blip would rotate out every instance over a dependency two endpoints use.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

- [x] **Steps 1 and 2: SUPERSEDED — there is no MinIO**

Both steps were built and then removed at the owner's instruction (*"ubah deh hapus minio
nya, gabutuh itu"*). `docker-compose.yml` and the `Makefile` end this task
**byte-identical to `dev`** — verified with `git diff HEAD -- docker-compose.yml Makefile`
returning empty. Do not reintroduce a `minio` service, a `minio-init` service, a
`miniodata` volume, or a `docker compose up -d minio` in `db-up`. Port 59000 is reserved
for nothing.

The trade-off the owner took: development and CI now talk to the bucket that holds real
user photos, so there is no S3-compatibility gap to reason about and no second definition
to drift — at the cost that the object suite writes into live storage. That is why
`tests/media_objects.rs` confines itself to a `test/{uuid}/` prefix and deletes what it
wrote even when it panics, and why it is `#[ignore]`d rather than gated.

- [x] **Step 3: The `CLOUDFLARE_R2_*` block in `.env.example`**

Five keys, Cloudflare's own names, matching what is already in the owner's `.env`:

```bash
CLOUDFLARE_R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
CLOUDFLARE_R2_BUCKET=anakmobil-media
CLOUDFLARE_R2_URL=https://<public-base>
CLOUDFLARE_R2_ACCESS_KEY_ID=
CLOUDFLARE_R2_SECRET_ACCESS_KEY=
```

The warning above them is unchanged in substance and still the point: **these are backend
credentials and they are not merely unexposed to a client bundle, they are absent from
one.** Anything prefixed `EXPO_PUBLIC_` is compiled into an APK anybody can unzip, and an
R2 key with write access to every user's photos cannot be recalled once it has shipped in
a store build.

Three neighbouring keys are listed in `.env.example` as deliberately **unread**, so their
absence from the code reads as a decision rather than an oversight:
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (Cloudflare's management API —
`aws-sdk-s3` needs the access key pair alone). `CLOUDFLARE_R2_URL` *is* read, because the
bucket is public and it is the base a client fetches from.

There is **no `CLOUDFLARE_R2_REGION`**. R2's region is always the literal `auto`, so it is
`const R2_REGION` in `platform/config.rs` — this plan's own rule is that a key nobody sets
is a key that lies about being tunable, and one with a single valid value is that key.

- [x] **Step 4: The config tests first, then the keys — done, and this is what shipped**

The four shape tests were written before the implementation and failed for the right
reason (`shapes` took four arguments, not five). They now read:

- `an_r2_endpoint_without_a_scheme_is_rejected`
- `production_requires_https_for_object_storage` — a presigned URL carries its signature
  in the query string; over plain HTTP that signature is readable by anything on the path
  and is a write capability for somebody else's object until it expires
- `production_rejects_object_storage_on_localhost`
- `development_is_happy_with_the_real_bucket` — renamed from
  `development_is_happy_with_a_local_minio`, because there is no local anything

`check_shapes` gained `r2_endpoint: Option<&str>` as its sixth parameter and the block
that checks scheme, then https-in-production, then localhost-in-production. Six parameters
is one under clippy's ceiling and one over the ≤5 this repository aims for; left as
parameters deliberately, because it is called from exactly one place plus the test helper
beside it and a `Shapes` struct would have two construction sites and no third caller.

**Two existing tests broke, and both were real rather than incidental — do not
"fix" them by weakening an assertion:**

- `secret_never_prints_its_value` asserted `!format!("{:?}", base()).contains("anakmobil")`,
  using the database name as a proxy for "a secret leaked". `r2_bucket` legitimately
  carries the platform name and is *supposed* to print — an operator whose photos are
  going to the wrong bucket has no other way to find out. The proxy no longer
  distinguishes a leak from a field doing its job, so each secret in the fixture now
  carries its own marker (`dbpassword`, `redispassword`, `r2keyid`, `r2secretkey`) and the
  test names which one leaked. Strictly stronger than what it replaced.
- `production_rejects_localhost` COUNTS problems (`2 problem(s)`). A development endpoint
  would have contributed two more of its own, so it takes `R2` — an https, non-localhost
  endpoint — and still counts exactly two.

Read the real thing at `apps/api/crates/runtime/src/platform/config.rs`; it is the
authority, and an embedded copy here would only drift from it.

- [x] **Step 5: The crates — three added, and each was argued in the minimality section**

`aws-sdk-s3` 1.143.0 (`default-features = false`), `image` 0.25.10 (three codecs), and
`webp` 0.3.1 (`features = ["image"]`) in `[dependencies]`; `reqwest` 0.13.4
(`features = ["rustls"]`) in `[dev-dependencies]`.

**Measured, not assumed:**

```
cargo deny check   -> advisories ok, bans ok, licenses ok, sources ok   EXIT=0
cargo audit        -> 0 vulnerabilities, 1 allowed warning              EXIT=0
```

Licences were clean on the first attempt and **nothing was added to `deny.toml`**. What
surfaced instead was four RUSTSEC advisories from `aws-sdk-s3`'s default `rustls` feature
— see the corrected minimality bullet — cleared by dropping that one feature. The single
residual is a *warning*: `lru 0.16.4`, RUSTSEC-2026-0253, `unsound`, a potential
use-after-free from missing panic safety in `LruCache::pop()`. It is a direct dependency
of `aws-sdk-s3` with no override available, nothing here calls `LruCache`, and both tools
exit 0. Recorded rather than suppressed.

Absent from `cargo tree -p anakmobil-runtime`, all verified: `ravif`, `rav1e`,
`aws-config`. `reqwest` is absent from the normal tree (`-e normal`), i.e. genuinely
dev-only.

- [x] **Step 6: `adapter/objects.rs` — written; read the file, not a copy of it**

`apps/api/crates/runtime/src/adapter/objects.rs`. Three key functions, eight operations,
one `classify`, and three unit tests on key derivation plus two on `public_url`.

**`classify`'s generic bound: the documented escape hatch was NOT needed, and the fix is
smaller than it.** The bound as first written — `E: ProvideErrorMetadata +
std::error::Error` over one type parameter — does not resolve, exactly as anticipated.
Naming *both* of `SdkError`'s parameters and bounding the whole thing fixes it:

```rust
fn classify<E, R>(err: SdkError<E, R>) -> ObjectError
where
    SdkError<E, R>: ProvideErrorMetadata + std::error::Error + Send + Sync + 'static,
```

That compiles for all seven call sites with no per-operation `match`, and emphatically
without `Box<dyn Error>` — which would erase the very metadata the function reads.

**The wire-code claim was verified against real R2 and the plan was exactly right.** A
failed `x-amz-copy-source-if-match` returns HTTP **412** as
`CopyObjectError::Unhandled(Unhandled { meta: ErrorMetadata { code:
Some("PreconditionFailed"), message: Some("At least one of the pre-conditions you
specified did not hold") } })`. The typed enum genuinely has no `PreconditionFailed`
variant, so `err.code()` is the only reliable discriminator. Also pinned: a missing key is
`NoSuchKey` on `GetObject` and `NotFound` on `HeadObject`.

`pub mod objects;` goes into `adapter/mod.rs` **second**, after `pub mod http;` —
alphabetical order, which an earlier version of this step got backwards.

- [x] **Step 7: `AppState` and both roles — done**

`objects: Objects` on `AppState`; built in `run_web` and bound to `_objects` in
`run_worker` until Task 8's handler uses it (the underscore, not `#[allow(unused)]`, so it
stops being a lie one task later). The boot line gained `r2 = %config.r2_bucket` beside
the database and Redis targets.

- [x] **Step 8: The eleven integration-test files — done**

`admin_flow`, `auth_flow`, `build_flow`, `build_list_flow`, `catalog_flow`, `garage_flow`,
`parts_flow`, `profile_flow`, `role_change_flow`, `service_history_flow`,
`service_summary_flow`. Each gained one `Config::from_env()` guard and one
`objects: … Objects::new(&config)` field. `part_merge_flow`, `job_queue`, and
`session_store` construct no `AppState` and were not touched.

`panic!` rather than `.expect()`, and the asymmetry is real but finer than first written:
it is the enclosing **function**, not the crate, that decides whether `clippy.toml`'s
test exemptions apply. These macros expand inside test functions, so `panic!` is allowed.

These eleven need the `CLOUDFLARE_R2_*` keys **set** and reach the bucket **never** —
`Objects::new` opens no socket. That is what lets CI supply placeholders.

- [x] **Step 9: `tests/media_objects.rs` — 10 tests, all `#[ignore]`d**

The suite is a **guest in a bucket that holds real user photos**, so two rules that were
not in the original plan:

1. Every key lives under `test/{uuid-v7}/`. Nothing writes `staging/…`, `processing/…`, or
   `media/…` — verified: zero uses of `staging_key`, `processing_key`, or `variant_key` in
   the file.
2. What it writes, it deletes, **including when it panics.** The `scoped` helper spawns the
   body with `tokio::spawn`, which turns a panic into a `JoinError` instead of unwinding
   straight out of the test, runs the deletes, then re-raises with `resume_unwind`. It uses
   `assert!` rather than `panic!` for the cancelled case, because `clippy::panic` is denied
   in a plain helper even where `.expect()` is not.

**No `#![expect(clippy::expect_used)]` — the plan specified one and it is WRONG here.**
It fails `be-lint` with `error: this lint expectation is unfulfilled`, which `-D warnings`
promotes to a hard error. `job_queue.rs` and the `*_flow.rs` suites carry it legitimately
because they call `.expect()` in plain helpers, where the lint really fires; every
`.expect()` here is inside a test function, where it is already allowed.

Two tests changed shape with the presigned GET:

- `an_expired_signature_is_refused` → **`an_expired_presigned_put_is_refused`**. It signs
  a PUT with a one-second TTL and sleeps three, using only the public surface. Adding a
  `presign_put_at` purely so a signing window could be faked would be API nobody else
  calls.
- `a_presigned_get_reads_and_an_unsigned_one_does_not` → **`a_public_url_reads_without_a_signature`**,
  which asserts the property the owner actually chose. It is also the test that would
  catch the bucket silently becoming private, at which point every photo in the product
  would 403 and there is no presigned GET left to fall back on.

- [x] **Step 10: Run it against real R2**

```bash
cd apps/api && cargo test --test media_objects -- --ignored
```

Measured: **10 passed, 0 failed, 5.66s.** A `0.00s` here means the macro returned and
nothing executed.

**`reqwest` needed a TLS backend and this is where that surfaced.** With
`default-features = false` and no TLS — correct for a plain-HTTP MinIO — all four
reqwest-using tests failed with `ConnectError("invalid URL, scheme is not http")` against
an https endpoint. The feature is `rustls`, not `rustls-tls`; the 0.12 name fails
resolution outright.

- [x] **Step 11: SUPERSEDED — CI gets PLACEHOLDERS, not credentials, and not MinIO**

This repository is **public** and the owner's decision is that no R2 secret goes into its
CI. So the workflow's `env:` block sets values that cannot possibly connect:

```yaml
      CLOUDFLARE_R2_ENDPOINT: https://object-storage.invalid
      CLOUDFLARE_R2_BUCKET: ci-has-no-bucket
      CLOUDFLARE_R2_URL: https://cdn.invalid
      CLOUDFLARE_R2_ACCESS_KEY_ID: ci-placeholder
      CLOUDFLARE_R2_SECRET_ACCESS_KEY: ci-placeholder
```

They must be **present** even though they are fake: `Config::from_env()` reports every
missing key and then refuses to build, and eleven suites construct a real `AppState`, so
an absent key would redden suites that never touch storage. `Objects::new` opens no
socket, so unusable values are exactly right.

**The cost, named rather than implied: the object-storage adapter has no automated gate.**
`tests/media_objects.rs` is `#[ignore]`d, verified by a local run, and
`apps/api/CLAUDE.md` records that anyone changing `adapter/objects.rs` owes that run. Two
ways this must NOT be closed: adding MinIO back, which reintroduces a second definition
that drifts from what production actually answers; and a skip-if-keys-absent path, which
reports green having executed nothing. The `docker-compose.yml` path filter added for the
MinIO step is reverted with it.

- [x] **Step 12: Full gate**

```bash
make be-check      # be-fmt + be-lint + be-test + be-boundary
```

`make be-prepare` / `make be-sqlx-check` are **not** this task's — no query changed here;
Task 4 owns the cache.

**Acceptance criteria — as built:**
1. `a_presigned_put_uploads_without_the_bytes_passing_through_this_process` passes against
   real R2 using a plain HTTP client. **Serves AC1**, and it is the only test in this plan
   that proves the web process is not in the upload path.
2. `a_conditional_copy_refuses_a_source_that_changed` passes and asserts
   `PreconditionFailed` specifically. Serves AC3: without it, a retry can process
   different bytes under the same final key.
3. `a_public_url_reads_without_a_signature` and `an_expired_presigned_put_is_refused` both
   pass. Replaces the original criterion about signed GETs and the five-minute TTL, which
   the public-bucket decision removed.
4. `Objects::new` performs no I/O and returns no `Result` — proven by CI's placeholder
   credentials, under which the other eleven suites pass.
5. Production configuration refuses a plain-http or localhost `CLOUDFLARE_R2_ENDPOINT`,
   with the four new config tests green.
6. `image` is declared with `default-features = false` and exactly three codecs; `ravif`
   and `rav1e` are absent from `cargo tree -p anakmobil-runtime`.
7. `reqwest` appears only under `[dev-dependencies]` and is absent from `cargo tree -e normal`.
8. `cargo deny check` and `cargo audit` exit 0, and nothing was added to `deny.toml`'s
   allow list.
9. `VARIANT_EXT` is `"webp"`, `VARIANT_MIME` is `"image/webp"`, and `public_url` joins
   with exactly one slash — the last two pinned by unit tests, which are the only part of
   the read path CI can gate.

---

## Task 4: `media_repo` — every statement the pipeline runs

**Files:**
- Create: `apps/api/crates/runtime/src/adapter/postgres/media_repo.rs`
- Create: `apps/api/crates/runtime/tests/media_repo.rs`
- Modify: `apps/api/crates/runtime/src/adapter/postgres/mod.rs` — `pub mod media_repo;`
- Modify: `apps/api/.sqlx/` — regenerated

**Interfaces:**
- Consumes: Task 1's schema. Nothing compiles here until that migration has been applied
  to the `be-prepare` database, which `make be-prepare` does for itself.
- Produces:
  ```rust
  crate::adapter::postgres::media_repo::{self, Media, MediaState, NewMedia, Sweepable};

  pub enum MediaState { Pending, Processing, Ready, Failed }
  pub struct Media {
      pub id: Uuid, pub owner_user_id: Uuid, pub state: MediaState,
      pub mime: String, pub byte_size: i64,
      pub width: Option<i32>, pub height: Option<i32>, pub variants: Vec<String>,
  }
  pub struct NewMedia<'a> { pub owner_user_id: Uuid, pub mime: &'a str, pub byte_size: i64 }
  pub struct Sweepable { pub id: Uuid, pub variants: Vec<String> }

  pub async fn insert_pending(conn, id: Uuid, new: &NewMedia<'_>, ttl: Duration) -> Result<(), sqlx::Error>;
  pub async fn find_owned(conn, owner: Uuid, id: Uuid) -> Result<Option<Media>, sqlx::Error>;
  pub async fn find_unscoped(conn, id: Uuid) -> Result<Option<Media>, sqlx::Error>;
  pub async fn count_owned(conn, owner: Uuid) -> Result<i64, sqlx::Error>;
  pub async fn begin_processing(conn, id, mime: &str, byte_size: i64, ttl: Duration) -> Result<bool, sqlx::Error>;
  pub async fn mark_ready(conn, id, width: i32, height: i32, variants: &[String]) -> Result<bool, sqlx::Error>;
  pub async fn mark_failed(conn, id, retention: Duration) -> Result<bool, sqlx::Error>;
  pub async fn due_for_cleanup(conn, limit: i64) -> Result<Vec<Sweepable>, sqlx::Error>;
  pub async fn forget(conn, ids: &[Uuid]) -> Result<u64, sqlx::Error>;
  ```
  Every one takes `&mut PgConnection` as its first parameter.

**TDD: yes** — the state machine is an input→output contract with exactly four states, and
three of its transitions are guarded by a `WHERE` clause whose omission is invisible
(`begin_processing` on a row that is already `processing` would enqueue a second job;
`mark_failed` on a `ready` row would take a served photo out of circulation). Those
guards are the tests. Write them first; they are integration tests against a real
database because the guard IS the SQL.

**Big O:**
- `count_owned` — `O(log n + k)` in one owner's rows through `media_owner_idx`, and `k` is
  bounded by the quota it enforces. Never `O(n)`.
- `due_for_cleanup` — `O(log n + limit)` through the partial `media_sweep_idx`, whose size
  tracks rows still owed cleanup rather than every photo served.
- `find`, `find_owned`, and the three state flips — `O(log n)` by primary key.
- `forget` — `O(m log n)` for `m` ids, one statement rather than `m`. Nothing here loops
  over a query.

**Minimality:** no trait. `apps/api/CLAUDE.md`'s rule is that a port becomes a trait only
when the adapter will be swapped, when orchestration needs an I/O seam, or when two
implementations exist — none holds, and there is one Postgres. `find` and `find_owned` are
two functions rather than one with an `Option<Uuid>` owner, because the worker legitimately
has no caller to scope by and a nullable-owner parameter is the shape that lets a web
handler forget to pass one.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

- [ ] **Step 1: Write the failing test**

`apps/api/crates/runtime/tests/media_repo.rs`:

```rust
//! The media state machine against a real Postgres.
//!
//! Not "does the insert work". The three guarded transitions: a second `complete` must
//! not restart a job, a late failure must not un-publish a photo, and the sweep must see
//! exactly the rows still owed cleanup and no others.
//!
//! # No fence, unlike `job_queue.rs`
//!
//! Every test owns a user it created and only ever touches media belonging to that user.
//! The sweep test is the one exception and it says so in its own comment.

#![expect(
    clippy::expect_used,
    reason = "test helpers abort rather than propagate"
)]

use anakmobil_runtime::adapter::postgres::media_repo::{self, MediaState, NewMedia};
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

macro_rules! pool {
    () => {{
        let Ok(database_url) = std::env::var("DATABASE_URL") else {
            assert!(
                std::env::var("AM_SKIP_INTEGRATION").is_ok(),
                "DATABASE_URL is unset. Run `make be-test`, which loads .env. To skip \
                 the integration suites deliberately, set AM_SKIP_INTEGRATION=1."
            );
            eprintln!("SKIPPED: AM_SKIP_INTEGRATION is set");
            return;
        };
        let Ok(pool) = anakmobil_runtime::adapter::postgres::connect(&database_url) else {
            panic!("DATABASE_URL is set but unusable.");
        };
        if anakmobil_runtime::adapter::postgres::migrate::run(&pool)
            .await
            .is_err()
        {
            panic!("could not migrate the test database. Is Postgres running? `make db-up`.");
        }
        pool
    }};
}

/// An account, created directly. The same shortcut `role_change_flow.rs` takes: this
/// suite is about media, and going through `POST /auth/register` would drag Redis and an
/// argon2 hash into a test that needs neither.
async fn an_owner(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query!(
        "INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'x')",
        id,
        format!("media-{id}@example.com"),
    )
    .execute(&mut *conn)
    .await
    .expect("creating an owner");
    id
}

/// A `pending` row, one day from expiry.
async fn a_pending_upload(pool: &PgPool, owner: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    let mut conn = pool.acquire().await.expect("a connection");
    media_repo::insert_pending(
        &mut conn,
        id,
        &NewMedia {
            owner_user_id: owner,
            mime: "image/jpeg",
            byte_size: 1_024,
        },
        Duration::from_secs(24 * 60 * 60),
    )
    .await
    .expect("reserving a row");
    id
}

async fn state_of(pool: &PgPool, id: Uuid) -> String {
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query_scalar!(r#"SELECT state::text AS "state!" FROM media WHERE id = $1"#, id)
        .fetch_one(&mut *conn)
        .await
        .expect("reading the state")
}

/// Delete an account and everything that cascades from it.
async fn forget_owner(pool: &PgPool, owner: Uuid) {
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query!("DELETE FROM users WHERE id = $1", owner)
        .execute(&mut *conn)
        .await
        .expect("cleaning up");
}

#[tokio::test]
async fn a_reserved_row_starts_pending_and_counts_against_the_quota() {
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let mut conn = pool.acquire().await.expect("a connection");

    assert_eq!(
        media_repo::count_owned(&mut conn, owner)
            .await
            .expect("counting"),
        0
    );
    drop(conn);

    let id = a_pending_upload(&pool, owner).await;
    assert_eq!(state_of(&pool, id).await, "pending");

    let mut conn = pool.acquire().await.expect("a connection");
    // A `pending` row counts. It is exactly the row an abandoned retry loop produces, and
    // a quota that ignored it would not be a storage bound at all.
    assert_eq!(
        media_repo::count_owned(&mut conn, owner)
            .await
            .expect("counting"),
        1
    );
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn completing_twice_only_starts_processing_once() {
    // The guard that keeps a client's retry from queueing a second job. `enqueue`'s live
    // effect key would refuse the duplicate anyway, but this is the half that does not
    // depend on the queue -- and a `false` here is what tells the handler to answer 202
    // rather than starting again.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;
    let mut conn = pool.acquire().await.expect("a connection");

    assert!(
        media_repo::begin_processing(
            &mut conn,
            id,
            "image/png",
            2_048,
            Duration::from_secs(3_600)
        )
        .await
        .expect("beginning")
    );
    assert_eq!(state_of(&pool, id).await, "processing");

    let mut conn = pool.acquire().await.expect("a connection");
    assert!(
        !media_repo::begin_processing(
            &mut conn,
            id,
            "image/png",
            2_048,
            Duration::from_secs(3_600)
        )
        .await
        .expect("beginning again"),
        "a second complete restarted processing"
    );
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn beginning_processing_replaces_what_the_client_declared() {
    // The declared mime and size are claims. `complete` replaces them with what HEAD and
    // the magic bytes actually said, and every later reader sees the corrected values.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;
    let mut conn = pool.acquire().await.expect("a connection");

    media_repo::begin_processing(&mut conn, id, "image/png", 4_096, Duration::from_secs(3_600))
        .await
        .expect("beginning");

    let media = media_repo::find(&mut conn, id)
        .await
        .expect("finding")
        .expect("the row");
    assert_eq!(media.mime, "image/png");
    assert_eq!(media.byte_size, 4_096);
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_ready_row_records_its_real_size_and_its_published_set() {
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;
    let mut conn = pool.acquire().await.expect("a connection");

    media_repo::begin_processing(&mut conn, id, "image/jpeg", 4_096, Duration::from_secs(3_600))
        .await
        .expect("beginning");
    let published = vec!["lg".to_owned(), "md".to_owned(), "thumb".to_owned()];
    assert!(
        media_repo::mark_ready(&mut conn, id, 1_600, 1_200, &published)
            .await
            .expect("marking ready")
    );

    let media = media_repo::find(&mut conn, id)
        .await
        .expect("finding")
        .expect("the row");
    assert_eq!(media.state, MediaState::Ready);
    assert_eq!(media.width, Some(1_600));
    assert_eq!(media.height, Some(1_200));
    assert_eq!(media.variants, published);
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_ready_row_cannot_be_failed_afterwards() {
    // At-least-once means a duplicate delivery of an already-finished job is ordinary,
    // not exotic. Without the guard, a late failure takes a photo that is being served
    // out of circulation and schedules its files for deletion.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;
    let mut conn = pool.acquire().await.expect("a connection");

    media_repo::begin_processing(&mut conn, id, "image/jpeg", 4_096, Duration::from_secs(3_600))
        .await
        .expect("beginning");
    media_repo::mark_ready(&mut conn, id, 100, 100, &["lg".to_owned()])
        .await
        .expect("marking ready");

    assert!(
        !media_repo::mark_failed(&mut conn, id, Duration::from_secs(60))
            .await
            .expect("failing"),
        "a ready row was moved to failed"
    );
    assert_eq!(state_of(&pool, id).await, "ready");

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_ready_row_is_never_swept_and_an_expired_one_is() {
    // AC5, and the property the partial index depends on. This test reads rows other
    // tests may have created, so it asserts on membership of the returned set rather
    // than on its length.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let mut conn = pool.acquire().await.expect("a connection");

    let expired = a_pending_upload(&pool, owner).await;
    let live = a_pending_upload(&pool, owner).await;
    let published = a_pending_upload(&pool, owner).await;

    // Backdate one past its expiry. Postgres's clock, not the test's.
    sqlx::query!(
        "UPDATE media SET pending_expires_at = now() - interval '1 second' WHERE id = $1",
        expired
    )
    .execute(&mut *conn)
    .await
    .expect("backdating");

    media_repo::begin_processing(
        &mut conn,
        published,
        "image/jpeg",
        4_096,
        Duration::from_secs(3_600),
    )
    .await
    .expect("beginning");
    media_repo::mark_ready(&mut conn, published, 10, 10, &["lg".to_owned()])
        .await
        .expect("marking ready");

    let due: Vec<Uuid> = media_repo::due_for_cleanup(&mut conn, 500)
        .await
        .expect("sweeping")
        .into_iter()
        .map(|row| row.id)
        .collect();

    assert!(due.contains(&expired), "an expired pending row was not swept");
    assert!(!due.contains(&live), "a live pending row was swept early");
    assert!(!due.contains(&published), "a ready row was swept");

    assert_eq!(
        media_repo::forget(&mut conn, &[expired])
            .await
            .expect("forgetting"),
        1
    );
    assert!(media_repo::find(&mut conn, expired)
        .await
        .expect("finding")
        .is_none());
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_failed_row_is_swept_with_an_empty_variant_set() {
    // The reason the sweep cannot trust `variants` alone, and it is easy to get wrong:
    // `variants` is only ever written by `mark_ready`, so a row that failed PART WAY
    // through -- after two of three variants were uploaded -- reaches `failed` with an
    // EMPTY set and two orphaned objects. The sweep therefore deletes the canonical set
    // as well as the recorded one. This test pins the shape that makes that necessary.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;
    let mut conn = pool.acquire().await.expect("a connection");

    media_repo::begin_processing(&mut conn, id, "image/jpeg", 4_096, Duration::from_secs(3_600))
        .await
        .expect("beginning");
    // Retention of zero: due immediately, so the sweep can be observed without waiting.
    assert!(media_repo::mark_failed(&mut conn, id, Duration::from_secs(0))
        .await
        .expect("failing"));

    let swept: Vec<_> = media_repo::due_for_cleanup(&mut conn, 500)
        .await
        .expect("sweeping")
        .into_iter()
        .filter(|row| row.id == id)
        .collect();
    assert_eq!(swept.len(), 1, "a failed row past its retention was not swept");
    assert!(
        swept[0].variants.is_empty(),
        "a failed row carried a variant set, so this test no longer pins what it says it does"
    );

    media_repo::forget(&mut conn, &[id]).await.expect("forgetting");
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn one_persons_media_is_never_another_persons() {
    let pool = pool!();
    let mine = an_owner(&pool).await;
    let theirs = an_owner(&pool).await;
    let id = a_pending_upload(&pool, mine).await;
    let mut conn = pool.acquire().await.expect("a connection");

    assert!(media_repo::find_owned(&mut conn, mine, id)
        .await
        .expect("finding")
        .is_some());
    assert!(
        media_repo::find_owned(&mut conn, theirs, id)
            .await
            .expect("finding")
            .is_none(),
        "one account reached another account's media"
    );
    drop(conn);

    forget_owner(&pool, mine).await;
    forget_owner(&pool, theirs).await;
}

#[tokio::test]
async fn deleting_an_account_takes_its_media_with_it() {
    // ON DELETE CASCADE, asserted rather than trusted. The objects are then orphaned in
    // storage with no row to find them by -- a gap the migration records and account
    // deletion will have to close, and one nobody can close if they do not know it exists.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;

    forget_owner(&pool, owner).await;

    let mut conn = pool.acquire().await.expect("a connection");
    assert!(media_repo::find(&mut conn, id)
        .await
        .expect("finding")
        .is_none());
}
```

**Corrected during Task 4 — a missing double-call test.** The TDD verdict above names three
guarded transitions (`begin_processing`, `mark_ready`, `mark_failed`), and the "guards are
the tests" instruction means each one earns a test that calls it twice and asserts the
second call returns `false`. The suite as drafted only did that for two of the three:
`completing_twice_only_starts_processing_once` pins `begin_processing`'s `WHERE
state = 'pending'`, and `a_ready_row_cannot_be_failed_afterwards` pins `mark_failed`'s
`WHERE state <> 'ready'`. Nothing above double-calls `mark_ready`, so a dropped
`WHERE state = 'processing'` — letting a duplicate `ready` settle overwrite an
already-published row's dimensions and variant set with a second decode's output — would
still show a fully green suite. `marking_ready_twice_only_publishes_once` was added,
between `a_ready_row_records_its_real_size_and_its_published_set` and
`a_ready_row_cannot_be_failed_afterwards` in the actual test file, closing the gap. It
begins, marks ready once (asserts `true`), marks ready again with different dimensions
(asserts `false`), then re-reads the row to confirm the first call's `800×600` and `["lg"]`
survived rather than being overwritten by the second call's `999×999`/`["thumb"]`. The
suite is **10 tests**, not 9.

Run: `make db-up && make be-test` → expected: it does not compile,
`error[E0433]: failed to resolve: could not find 'media_repo' in 'postgres'`. That is the
red.

- [ ] **Step 2: Write the repository**

`apps/api/crates/runtime/src/adapter/postgres/media_repo.rs`:

```rust
//! Uploaded media, and the four states a row moves through.
//!
//! ```text
//! pending ──complete──> processing ──worker──> ready
//!    │                       │
//!    └──────expiry───────────┴──failure──> failed ──retention──> gone
//! ```
//!
//! # Every transition is guarded inside its own statement
//!
//! `begin_processing` matches `state = 'pending'`, `mark_ready` matches
//! `state = 'processing'`, and `mark_failed` matches `state <> 'ready'`. Each returns
//! `true` only when it actually moved a row. A read-then-write would leave a window in
//! which a duplicate `complete` -- or a duplicate job delivery, which at-least-once makes
//! ordinary -- moved the row twice, and this way there is no window.
//!
//! # The clock is Postgres's
//!
//! Every expiry is `now() + ($n::double precision * interval '1 second')`, never a
//! timestamp built in Rust and passed in. With more than one process, a deadline measured
//! against each machine's own clock has a different length on each machine.

use std::time::Duration;

use sqlx::PgConnection;
use uuid::Uuid;

/// Where a piece of media is in its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, sqlx::Type, serde::Serialize)]
#[sqlx(type_name = "media_state", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum MediaState {
    /// Reserved, and the bytes may or may not have been uploaded.
    Pending,
    /// The snapshot is taken and a job is queued.
    Processing,
    /// Variants are published and the inputs are gone.
    Ready,
    /// It will not be published. Kept for a while so somebody can be told why.
    Failed,
}

/// A media row, as every reader here sees it.
#[derive(Debug, Clone)]
pub struct Media {
    pub id: Uuid,
    pub owner_user_id: Uuid,
    pub state: MediaState,
    /// What the bytes actually are, once `complete` has sniffed them. Before that, what
    /// the client claimed.
    pub mime: String,
    pub byte_size: i64,
    /// The source image's real dimensions. `None` until `ready`.
    pub width: Option<i32>,
    pub height: Option<i32>,
    /// The variant set published under `media/{id}/`. Empty until `ready`.
    pub variants: Vec<String>,
}

/// What `POST /media` reserves.
#[derive(Debug)]
pub struct NewMedia<'a> {
    pub owner_user_id: Uuid,
    /// Declared, and binding on nothing. It is signed into the presigned PUT's
    /// `Content-Type`, which binds the header a client sends and says nothing about the
    /// bytes it sends with it.
    pub mime: &'a str,
    pub byte_size: i64,
}

/// A row the sweep is about to remove, and what it published.
///
/// `variants` is what lets the sweep delete a media's whole prefix by name. Without it
/// the sweep would have to LIST the bucket per row, which is a request per row against a
/// store that charges for them.
#[derive(Debug, Clone)]
pub struct Sweepable {
    pub id: Uuid,
    pub variants: Vec<String>,
}

/// Reserve a row before the bytes exist.
///
/// Written before the presigned URL is handed out, so a capability that is minted always
/// has a record. The reverse order leaves an object in storage that nothing in the
/// database knows about.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the insert fails.
pub async fn insert_pending(
    conn: &mut PgConnection,
    id: Uuid,
    new: &NewMedia<'_>,
    ttl: Duration,
) -> Result<(), sqlx::Error> {
    sqlx::query!(
        r#"
        INSERT INTO media (id, owner_user_id, mime, byte_size, state, pending_expires_at)
        VALUES ($1, $2, $3, $4, 'pending',
                now() + ($5::double precision * interval '1 second'))
        "#,
        id,
        new.owner_user_id,
        new.mime,
        new.byte_size,
        ttl.as_secs_f64(),
    )
    .execute(conn)
    .await?;
    Ok(())
}

/// One row, whoever owns it. For the worker, which has no caller to scope by.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the query fails.
pub async fn find(conn: &mut PgConnection, id: Uuid) -> Result<Option<Media>, sqlx::Error> {
    sqlx::query_as!(
        Media,
        r#"
        SELECT id, owner_user_id, state AS "state: MediaState",
               mime, byte_size, width, height, variants
        FROM media WHERE id = $1
        "#,
        id
    )
    .fetch_optional(conn)
    .await
}

/// One row, only if it is this person's.
///
/// The ownership check is in the statement rather than in a preceding SELECT, and it is
/// the whole of spec §5's guard: without it one account attaches another account's
/// `media_id` to its own vehicle.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the query fails.
pub async fn find_owned(
    conn: &mut PgConnection,
    owner_user_id: Uuid,
    id: Uuid,
) -> Result<Option<Media>, sqlx::Error> {
    sqlx::query_as!(
        Media,
        r#"
        SELECT id, owner_user_id, state AS "state: MediaState",
               mime, byte_size, width, height, variants
        FROM media WHERE id = $1 AND owner_user_id = $2
        "#,
        id,
        owner_user_id
    )
    .fetch_optional(conn)
    .await
}

/// How many rows this person owns, in any state.
///
/// Every state, `pending` included. A quota that counted only published media would not
/// bound storage at all: an abandoned retry loop produces `pending` rows and staging
/// objects, which is the exact case spec §11 exists for.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the query fails.
pub async fn count_owned(
    conn: &mut PgConnection,
    owner_user_id: Uuid,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar!(
        r#"SELECT count(*) AS "count!" FROM media WHERE owner_user_id = $1"#,
        owner_user_id
    )
    .fetch_one(conn)
    .await
}

/// `pending` → `processing`, replacing what the client declared with what was measured.
///
/// Returns `false` when the row was not `pending` — a duplicate `complete`, which a
/// mobile client retrying on a bad connection makes ordinary. The caller answers 202
/// either way; what it must not do is enqueue a second job.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the statement fails.
pub async fn begin_processing(
    conn: &mut PgConnection,
    id: Uuid,
    mime: &str,
    byte_size: i64,
    ttl: Duration,
) -> Result<bool, sqlx::Error> {
    let done = sqlx::query!(
        r#"
        UPDATE media SET
            state              = 'processing',
            mime               = $2,
            byte_size          = $3,
            pending_expires_at = now() + ($4::double precision * interval '1 second')
        WHERE id = $1 AND state = 'pending'
        "#,
        id,
        mime,
        byte_size,
        ttl.as_secs_f64(),
    )
    .execute(conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// `processing` → `ready`.
///
/// Clears the expiry, which is what takes the row out of the sweep's partial index
/// entirely — a published photo is never a candidate for deletion.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the statement fails.
pub async fn mark_ready(
    conn: &mut PgConnection,
    id: Uuid,
    width: i32,
    height: i32,
    variants: &[String],
) -> Result<bool, sqlx::Error> {
    let done = sqlx::query!(
        r#"
        UPDATE media SET
            state              = 'ready',
            width              = $2,
            height             = $3,
            variants           = $4,
            pending_expires_at = NULL,
            processed_at       = now()
        WHERE id = $1 AND state = 'processing'
        "#,
        id,
        width,
        height,
        variants,
    )
    .execute(conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// → `failed`, with a retention window before the sweep takes it.
///
/// `state <> 'ready'` and not merely `state = 'processing'`: a duplicate delivery of a job
/// that already succeeded must not un-publish a photo that is being served.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the statement fails.
pub async fn mark_failed(
    conn: &mut PgConnection,
    id: Uuid,
    retention: Duration,
) -> Result<bool, sqlx::Error> {
    let done = sqlx::query!(
        r#"
        UPDATE media SET
            state              = 'failed',
            pending_expires_at = now() + ($2::double precision * interval '1 second'),
            processed_at       = now()
        WHERE id = $1 AND state <> 'ready'
        "#,
        id,
        retention.as_secs_f64(),
    )
    .execute(conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// Rows whose time is up, oldest first.
///
/// One query rather than a branch per state: `pending_expires_at` means "eligible for the
/// sweep" for every state that has one, and `state <> 'ready'` is the partial index's own
/// predicate, so this reads the index rather than the table.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the query fails.
pub async fn due_for_cleanup(
    conn: &mut PgConnection,
    limit: i64,
) -> Result<Vec<Sweepable>, sqlx::Error> {
    sqlx::query_as!(
        Sweepable,
        r#"
        SELECT id, variants
        FROM media
        WHERE state <> 'ready' AND pending_expires_at <= now()
        ORDER BY pending_expires_at
        LIMIT $1
        "#,
        limit
    )
    .fetch_all(conn)
    .await
}

/// Remove rows the sweep has finished with. Returns how many went.
///
/// One statement for the whole batch. Called only AFTER the objects are gone: delete the
/// row first and a crash leaves files under `media/{id}/` with nothing left that knows
/// their names, and the lifecycle rule only covers `anakmobil/staging/`.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the statement fails.
pub async fn forget(conn: &mut PgConnection, ids: &[Uuid]) -> Result<u64, sqlx::Error> {
    let done = sqlx::query!("DELETE FROM media WHERE id = ANY($1)", ids)
        .execute(conn)
        .await?;
    Ok(done.rows_affected())
}
```

Add `pub mod media_repo;` to `adapter/postgres/mod.rs`, alphabetically between
`job_repo` and `migrate`.

- [ ] **Step 3: Regenerate the query cache**

```bash
make be-prepare
```

Expected: **eleven** new entries under `.sqlx/` — nine from the module, plus two the test file introduces (`SELECT state::text AS "state!"` and the `pending_expires_at = now() - interval '1 second'` backdate), cached because `be-prepare` runs `-- --all-targets`, and `git status` shows them. **They are part of
this task's diff**; CI's `be-sqlx-check` fails on a cache that does not match.

- [ ] **Step 4: Run the tests green**

```bash
make be-test
```

Expected: `tests/media_repo.rs` runs **10 tests** in a non-zero time, 0 failed. (Corrected
during Task 4: the plan's own suite named three guarded transitions in its TDD verdict —
`begin_processing`, `mark_ready`, `mark_failed` — but only wrote a double-call test for
two of them. `marking_ready_twice_only_publishes_once` closes the gap; see the note after
Step 1's code block.)

- [ ] **Step 5: Full gate**

```bash
make be-check && make be-sqlx-check
```

Expected: `backend gate green`, then `query data up-to-date`.

**Acceptance criteria:**
1. `completing_twice_only_starts_processing_once` passes, and `begin_processing`'s
   `WHERE` carries `state = 'pending'`. Serves AC3 — a second `complete` must not produce
   a second job or a second set of writes.
2. `a_ready_row_cannot_be_failed_afterwards` passes, and `mark_failed`'s `WHERE` carries
   `state <> 'ready'`.
3. `marking_ready_twice_only_publishes_once` passes, and `mark_ready`'s `WHERE` carries
   `state = 'processing'`. Added during Task 4 — the third guarded transition the TDD
   verdict names, left without a double-call test in the plan's original suite.
4. `a_ready_row_is_never_swept_and_an_expired_one_is` passes. Serves AC5, and it is what
   proves the partial index's predicate and the `CHECK` agree with the sweep's query.
5. `one_persons_media_is_never_another_persons` passes. Serves spec §5.
6. Every timestamp is computed by Postgres; no `OffsetDateTime::now_utc()` appears in
   this file.
7. `.sqlx/` is in the diff and `be-sqlx-check` is green.

---

## Task 5: `POST /media` and `GET /media/{id}`

**Files:**
- Create: `apps/api/crates/runtime/src/usecase/media.rs`
- Create: `apps/api/crates/runtime/src/adapter/http/media.rs`
- Create: `apps/api/crates/runtime/tests/media_flow.rs`
- Modify: `apps/api/crates/runtime/src/usecase/mod.rs` — `pub mod media;`
- Modify: `apps/api/crates/runtime/src/adapter/http/mod.rs` — `pub mod media;` and two routes
- Modify: `apps/api/crates/runtime/src/adapter/redis/rate_limit.rs` — `allow_presign`
- Modify: `apps/api/crates/runtime/src/shared/i18n.rs` — `ErrorCode::MediaQuota`
- Modify: `apps/api/crates/runtime/src/shared/errors.rs` — its status, and `ApiError::media_quota`
- Modify: `apps/api/.sqlx/` — one new entry for the quota-test fixture, if it uses a macro

**Interfaces:**
- Consumes: Task 2's `policy::{accept, Rejection}`, Task 3's `Objects`, Task 4's
  `media_repo`.
- Produces:
  ```rust
  crate::usecase::media::{self, MediaError, Reserved, View, VariantUrl};
  crate::usecase::media::{MEDIA_PER_USER, PENDING_TTL, PROCESSING_TTL};

  pub enum MediaError {
      NotFound,
      Refused(anakmobil_domain::media::policy::Rejection),
      QuotaFull,
      NotUploaded,      // Task 6
      SourceChanged,    // Task 6
      Storage(ObjectError),
      Database(sqlx::Error),
  }
  pub struct Reserved { pub id: Uuid, pub upload_url: String, pub content_type: &'static str, pub expires_at: OffsetDateTime }
  pub struct VariantUrl { pub name: String, pub url: String }
  pub struct View { pub media: Media, pub variants: Vec<VariantUrl> }

  pub async fn reserve(pool: &PgPool, objects: &Objects, owner: Uuid, mime: &str, byte_size: i64)
      -> Result<Reserved, MediaError>;
  pub async fn view(pool: &PgPool, objects: &Objects, owner: Uuid, id: Uuid)
      -> Result<View, MediaError>;
  ```
  Task 6 adds `complete` to the same module and two variants to the same enum, which is
  why these two tasks are serialised on this file.

**TDD: no for the handlers, yes for the quota guard.** The endpoints are wiring — a DTO
in, a use case, a DTO out — and the way to be sure they are right is to call them, which
is what `tests/media_flow.rs` does. The quota is different: it is an input→output
contract with an off-by-one at exactly the boundary, so its integration test is written
first and watched fail.

**Big O:**
- `reserve` — one advisory lock, one `count_owned` (`O(log n + k)`, `k ≤ MEDIA_PER_USER`),
  one insert (`O(log n)`), one signature computation (`O(1)`, no network). No loop, no
  query inside one.
- `view` — one `find_owned` (`O(log n)`) and `O(v)` string builds, `v = 3`. The URLs are
  built locally by `Objects::public_url`, which is synchronous and makes no request — the
  bucket is public (Task 3, decision 3) — which is what makes embedding three URLs in a
  response cheap enough to do per photo in a list later.

**Minimality:**
- `ErrorCode::MediaQuota` is a new variant, and the alternative was a plain 422 with an
  Indonesian field message. The variant wins because this repository already made this
  exact call once: `PartsDailyLimit` exists as its own code and its own 429 precisely
  because "wait a moment" is the wrong thing to tell somebody whose allowance is spent,
  and a full photo quota is the same shape with a different remedy. Five edits, all of
  them compiler-checked — the `match` in `status_for` is exhaustive and the `ALL` array
  is what the coverage tests iterate.
- `allow_presign` is keyed on the **user id**, not the address. The caller is
  authenticated so there is a better key available, and `PER_IP_REGISTER`'s own comment
  in that file already records why an address is a poor one here: Indonesian mobile
  carriers run heavy CGNAT, so unrelated people share one.
- No `attachable()` guard function. Spec §5's rule is real and it goes into
  `apps/api/CLAUDE.md` in Task 8; a function with no caller cannot be tested against a
  join table that does not exist, and AM-119 will write it where it can be.
- No batching, no cache, no `Vec::with_capacity` micro-tuning on a three-element vector.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

- [ ] **Step 1: Add the error code**

`shared/i18n.rs` — a variant, a wire form, two messages, and one entry in `ALL` (whose
length goes from 10 to 11):

```rust
    /// This account's media allowance is spent.
    ///
    /// Namespaced and separate from [`Self::TooManyRequests`] for the same reason
    /// [`Self::PartsDailyLimit`] is: the remedy is different. A rate limit says wait; a
    /// full quota says delete something, and telling somebody to wait for storage that
    /// never frees itself sends them back into the same wall forever.
    MediaQuota,
```

```rust
            Self::MediaQuota => "media.quota",
```

```rust
            (Self::MediaQuota, Lang::Id) => {
                "Penyimpanan foto kamu sudah penuh. Hapus beberapa foto dulu."
            }
            (Self::MediaQuota, Lang::English) => {
                "Your photo storage is full. Delete some photos first."
            }
```

`shared/errors.rs` — the status and a constructor:

```rust
    /// 429 for a storage allowance rather than a rate limiter.
    #[must_use]
    pub const fn media_quota() -> Self {
        Self::bare(ErrorCode::MediaQuota)
    }
```

```rust
        ErrorCode::TooManyRequests | ErrorCode::PartsDailyLimit | ErrorCode::MediaQuota => {
            StatusCode::TOO_MANY_REQUESTS
        }
```

and the status-mapping test's own table in `errors.rs` gains `(ErrorCode::MediaQuota, 429)`.

```bash
cd apps/api && SQLX_OFFLINE=true cargo test -p anakmobil-runtime shared::
```

Expected: green, including `every_code_renders_in_both_languages` and
`wire_forms_are_unique`, which iterate `ALL` and would have caught a forgotten arm. **If
`ALL`'s length was not updated the build fails**, which is the point of that array.

- [ ] **Step 2: Add the presign rate limit**

`adapter/redis/rate_limit.rs`:

```rust
/// Upload URLs a person may mint per window.
///
/// Well above somebody adding a set of photos to a build in one sitting, and a bound on
/// minting capabilities in a loop. Each one is a signature computation and a database
/// insert, and each leaves a `pending` row that occupies the account's quota until it
/// expires.
pub const PRESIGN_PER_USER: u32 = 60;
```

```rust
    /// Count an upload URL against the person asking for it.
    ///
    /// Keyed on the account, not the address, and that is the opposite choice from
    /// [`Self::allow_register`] for the reason that constant's own comment gives:
    /// Indonesian mobile carriers run heavy CGNAT, so an address is shared by unrelated
    /// people. Here there IS an authenticated account to key on, so there is no reason to
    /// use the worse key.
    ///
    /// # Errors
    ///
    /// Returns [`redis::RedisError`] when the store is unreachable.
    pub async fn allow_presign(&self, user_id: uuid::Uuid) -> Result<bool, redis::RedisError> {
        Ok(self
            .allow(&format!("rl:presign:user:{user_id}"), PRESIGN_PER_USER)
            .await?
            .allowed)
    }
```

- [ ] **Step 3: Write the failing integration test**

`apps/api/crates/runtime/tests/media_flow.rs` — this file grows in Tasks 6 and 8 as well;
Task 5 writes the header and the first six tests.

```rust
//! The upload handshake, end to end.
//!
//! The tests that matter here are the product rules: the web process never holds the
//! file, one account can do nothing at all to another account's media, and an account
//! cannot fill the bucket.
//!
//! Bytes really do travel over HTTP to Cloudflare R2 through a presigned URL, because a test that
//! used the SDK instead would leave the signed URL -- the whole of AC1 -- unexercised.

#![expect(
    clippy::expect_used,
    reason = "test helpers abort rather than propagate"
)]

use anakmobil_runtime::adapter::http;
use anakmobil_runtime::adapter::objects::Objects;
use anakmobil_runtime::adapter::redis::rate_limit::RateLimiter;
use anakmobil_runtime::adapter::redis::session::SessionStore;
use anakmobil_runtime::platform::config::Config;
use anakmobil_runtime::platform::state::AppState;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use axum::response::Response;
use serde_json::{Value, json};
use std::net::SocketAddr;
use tower::ServiceExt;

/// A real JPEG of the given size.
///
/// Generated rather than checked in, and a real encoded file rather than a header: the
/// worker decodes these, so a fixture that only carried magic bytes would pass `complete`
/// and fail in the worker — the least useful place for a fixture to be wrong.
///
/// `tests/media_worker.rs` has its own copy of this. Each integration-test file is its own
/// crate, so a shared helper would need a `tests/common/` module that no other suite in
/// this workspace has; four lines twice is cheaper than introducing one.
fn a_photo(width: u32, height: u32) -> Vec<u8> {
    let image = image::DynamicImage::new_rgb8(width, height);
    let mut out = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut out, image::ImageFormat::Jpeg)
        .expect("encoding a fixture");
    out.into_inner()
}

macro_rules! app {
    () => {{
        let (Ok(database_url), Ok(redis_url)) =
            (std::env::var("DATABASE_URL"), std::env::var("REDIS_URL"))
        else {
            assert!(
                std::env::var("AM_SKIP_INTEGRATION").is_ok(),
                "DATABASE_URL and REDIS_URL are unset. Run `make be-test`, which loads .env. \
                 To skip the integration suites deliberately, set AM_SKIP_INTEGRATION=1."
            );
            eprintln!("SKIPPED: AM_SKIP_INTEGRATION is set");
            return;
        };
        let Ok(config) = Config::from_env() else {
            panic!("the CLOUDFLARE_R2_* keys are missing. Add the block from .env.example to .env.");
        };
        let Ok(pool) = anakmobil_runtime::adapter::postgres::connect(&database_url) else {
            panic!("DATABASE_URL is set but unusable.");
        };
        if anakmobil_runtime::adapter::postgres::migrate::run(&pool)
            .await
            .is_err()
        {
            panic!("could not migrate the test database. Is Postgres running? `make db-up`.");
        }
        let Ok(redis) = anakmobil_runtime::adapter::redis::connect(&redis_url).await else {
            panic!("REDIS_URL is set but unreachable; every authenticated test needs it.");
        };
        (
            http::router(AppState {
                pool: pool.clone(),
                redis: redis.clone(),
                sessions: SessionStore::new(redis.clone()),
                limiter: RateLimiter::new(redis),
                objects: Objects::new(&config),
            }),
            pool,
        )
    }};
}

fn a_peer() -> SocketAddr {
    let id = uuid::Uuid::now_v7().as_u128();
    SocketAddr::from(([10, (id >> 16) as u8, (id >> 8) as u8, id as u8], 443))
}

async fn send(
    app: &axum::Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    bearer: Option<&str>,
) -> Response {
    let mut builder = Request::builder().method(method).uri(path);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    if let Some(token) = bearer {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    let payload = body.map_or_else(Body::empty, |value| Body::from(value.to_string()));
    let mut request = builder.body(payload).expect("building the request");
    request
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(a_peer()));

    app.clone()
        .oneshot(request)
        .await
        .expect("the router is infallible")
}

async fn json(response: Response) -> Value {
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("reading the body");
    serde_json::from_slice(&bytes).expect("the body is JSON")
}

/// Register a fresh account and return `(access_token, user_id)`.
async fn a_signed_in_person(app: &axum::Router) -> (String, uuid::Uuid) {
    let email = format!("media-{}@example.com", uuid::Uuid::now_v7());
    let username = format!("u{}", &uuid::Uuid::now_v7().simple().to_string()[13..]);
    let response = send(
        app,
        "POST",
        "/auth/register",
        Some(json!({"email": email, "username": username, "password": "kata sandi panjang"})),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let body = json(response).await;
    let token = body["data"]["access_token"]
        .as_str()
        .expect("access token")
        .to_owned();
    // `/auth/register` answers TokensResponse — access_token, refresh_token, token_type,
    // expires_in. THERE IS NO `user` OBJECT AND NO ID IN THE BODY. This block originally
    // read `data.user.id` and panicked in every test that needed one. Querying by email is
    // this repository's actual convention, not a workaround: see `tests/admin_flow.rs`'s
    // own `a_person`, which does exactly this.
    let id: Uuid = sqlx::query_scalar("SELECT id FROM users WHERE email = $1::citext")
        .bind(&email)
        .fetch_one(pool)
        .await
        .expect("the registered account's id");
    (token, id)
}

/// Ask for an upload URL. Returns the whole `data` object.
async fn a_reservation(app: &axum::Router, token: &str, mime: &str, size: i64) -> Value {
    let response = send(
        app,
        "POST",
        "/media",
        Some(json!({"mime": mime, "byte_size": size})),
        Some(token),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED, "reserving");
    json(response).await["data"].clone()
}

#[tokio::test]
async fn a_reservation_returns_an_upload_url_the_client_can_actually_use() {
    // AC1. The bytes go from this test straight to Cloudflare R2 over HTTP; nothing about this
    // upload passes through the router above.
    let (app, _pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;

    let photo = a_photo(4, 4);
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", photo.len() as i64).await;
    let url = reserved["upload_url"].as_str().expect("an upload url");
    assert_eq!(reserved["content_type"], "image/jpeg");
    assert!(reserved["id"].is_string());
    assert!(reserved["expires_at"].is_string());

    let uploaded = reqwest::Client::new()
        .put(url)
        .header("content-type", "image/jpeg")
        .body(photo)
        .send()
        .await
        .expect("uploading");
    assert!(uploaded.status().is_success(), "upload: {uploaded:?}");
}

#[tokio::test]
async fn reserving_needs_an_account() {
    let (app, _pool) = app!();
    let response = send(
        &app,
        "POST",
        "/media",
        Some(json!({"mime": "image/jpeg", "byte_size": 1_024})),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_type_this_platform_cannot_decode_is_refused_before_anything_is_minted() {
    // HEIC is the realistic one: it is what an iPhone shoots. Refusing it here, with a
    // message, is far better than a decoder failure in a worker twenty minutes later.
    let (app, _pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;

    let response = send(
        &app,
        "POST",
        "/media",
        Some(json!({"mime": "image/heic", "byte_size": 1_024})),
        Some(token.as_str()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(json(response).await["error"]["code"], "validation_failed");
}

#[tokio::test]
async fn a_declared_size_past_the_limit_is_refused() {
    let (app, _pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;

    let response = send(
        &app,
        "POST",
        "/media",
        Some(json!({"mime": "image/jpeg", "byte_size": 10 * 1024 * 1024 + 1})),
        Some(token.as_str()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn a_full_quota_refuses_the_next_upload_and_says_which_wall_was_hit() {
    // Spec §11. The rows are inserted directly because the point is the boundary, not two
    // hundred round trips -- and the boundary is where an off-by-one lives.
    let (app, pool) = app!();
    let (token, user_id) = a_signed_in_person(&app, &pool).await;

    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query(
        "INSERT INTO media (id, owner_user_id, mime, byte_size, state, pending_expires_at) \
         SELECT gen_random_uuid(), $1, 'image/jpeg', 1, 'pending', now() + interval '1 day' \
         FROM generate_series(1, 200)",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await
    .expect("filling the quota");
    drop(conn);

    let response = send(
        &app,
        "POST",
        "/media",
        Some(json!({"mime": "image/jpeg", "byte_size": 1_024})),
        Some(token.as_str()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        json(response).await["error"]["code"],
        "media.quota",
        "a full quota must be distinguishable from a rate limit: one says wait, the other \
         says delete something"
    );
}

#[tokio::test]
async fn one_account_cannot_read_another_accounts_media() {
    let (app, _pool) = app!();
    let (mine, _) = a_signed_in_person(&app, &pool).await;
    let (theirs, _) = a_signed_in_person(&app, &pool).await;

    let reserved = a_reservation(&app, mine.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id");

    let seen = send(&app, "GET", &format!("/media/{id}"), None, Some(mine.as_str())).await;
    assert_eq!(seen.status(), StatusCode::OK);
    assert_eq!(json(seen).await["data"]["state"], "pending");

    let refused = send(
        &app,
        "GET",
        &format!("/media/{id}"),
        None,
        Some(theirs.as_str()),
    )
    .await;
    assert_eq!(
        refused.status(),
        StatusCode::NOT_FOUND,
        "one account reached another account's media"
    );
}

#[tokio::test]
async fn a_pending_upload_has_no_urls_to_hand_out_yet() {
    let (app, _pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id");

    let seen = json(send(&app, "GET", &format!("/media/{id}"), None, Some(token.as_str())).await).await;
    assert_eq!(seen["data"]["state"], "pending");
    assert_eq!(
        seen["data"]["variants"].as_array().map(Vec::len),
        Some(0),
        "a url was offered for a file that has not been processed"
    );
}
```

**`sqlx::query(...).bind(...)` and not `sqlx::query!`** in the quota fixture, deliberately:
the macro version would add an entry to `.sqlx/` for a statement that exists only in a
test, and `generate_series` is exactly the kind of thing whose cached type inference is
noise. It is still parameterised — nothing is formatted into the SQL.

**CORRECTED 2026-08-22 — this paragraph used to be a guardrail and became wrong advice.**
It originally said: *"If `data.user.id` is not where the account id lives, read `auth.rs`'s
`register` response type and correct the helper; do not fall back to querying `users` by
email, which would work and would hide the wrong assumption."*

The instinct was right and the conclusion is not, because there is **nothing to hide**:
`/auth/register` answers `TokensResponse` — `access_token`, `refresh_token`, `token_type`,
`expires_in` — with **no `user` object at all**. There is no shape to get wrong, so querying
by email conceals no assumption. It is what `tests/admin_flow.rs::a_person` already does, and
it is this repository's established convention. Task 5's writer followed the original wording
literally and every test needing a user id panicked.

- [ ] **Step 4: Run it and read the failure**

```bash
make db-up && make be-test
```

Expected: it does not compile —
`error[E0433]: failed to resolve: could not find 'media' in 'http'`. That is the red.

- [ ] **Step 5: Write the use case**

`apps/api/crates/runtime/src/usecase/media.rs`:

```rust
//! The web side of the media pipeline: reserving an upload, and looking at one.
//!
//! The worker side is [`crate::usecase::media_worker`]. They are separate modules because
//! they run in separate PROCESSES, which is this system's primary axis -- and because
//! that split is what let them be built at the same time.

use std::time::Duration;

use anakmobil_domain::media::policy::{self, Rejection};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::adapter::objects::{ObjectError, Objects, PRESIGN_PUT_TTL};
use crate::adapter::postgres::media_repo::{self, Media, MediaState, NewMedia};

/// How many pieces of media one account may hold, in any state.
///
/// **Provisional** -- spec §11 leaves the number to the owner. `pending` rows count,
/// which is what makes this a storage bound rather than a bound on published photos; the
/// cost is that an account that abandons two hundred uploads is locked out until they
/// expire, and [`PENDING_TTL`] is therefore also the worst-case lockout.
pub const MEDIA_PER_USER: i64 = 200;

/// How long a reserved row lives before the sweep takes it.
///
/// Must not exceed the R2 lifecycle rule on `anakmobil/staging/`, or the row outlives its object
/// and the sweep deletes a key that is already gone -- harmless, but it means the
/// lifecycle rule became the source of truth, which spec §9 is explicit it is not.
pub const PENDING_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// How long a `processing` row waits before the sweep treats it as abandoned.
///
/// A backstop, not the normal path: the worker marks a row `failed` itself when it gives
/// up. This covers what it cannot -- a job that dead-lettered after eight transient
/// failures, or a process killed between the flip and the enqueue.
///
/// **Must exceed lease + maximum backoff + the decode budget** (5 min + ~21 min + 30 s).
/// Shorter and the sweep deletes the snapshot from under a worker that is still
/// legitimately retrying, which is the same failure spec §9 records for the staging TTL.
pub const PROCESSING_TTL: Duration = Duration::from_secs(60 * 60);

/// Why a media operation did not succeed.
#[derive(Debug, thiserror::Error)]
pub enum MediaError {
    /// No such media, or it is not this person's. One variant for both, deliberately:
    /// answering differently tells a caller which ids are real.
    #[error("no such media")]
    NotFound,
    #[error("the upload was refused: {0}")]
    Refused(#[source] Rejection),
    #[error("this account is holding as much media as it may")]
    QuotaFull,
    #[error("nothing has been uploaded yet")]
    NotUploaded,
    #[error("the uploaded object changed while it was being verified")]
    SourceChanged,
    #[error("object storage could not be reached")]
    Storage(#[from] ObjectError),
    #[error("the database could not be reached")]
    Database(#[from] sqlx::Error),
}

/// A reserved upload, and the capability that goes with it.
#[derive(Debug)]
pub struct Reserved {
    pub id: Uuid,
    pub upload_url: String,
    /// The exact header the client must send. It is SIGNED into the URL, so anything
    /// else is a 403 the client cannot diagnose -- returning it removes the guesswork.
    pub content_type: &'static str,
    /// When the URL stops working. A hint for the client's own retry logic; the real
    /// expiry is inside the signature, and nothing on the server compares this value --
    /// which is why computing it here rather than in Postgres is not a clock violation.
    pub expires_at: OffsetDateTime,
}

/// One published size and where to read it.
#[derive(Debug)]
pub struct VariantUrl {
    pub name: String,
    pub url: String,
}

/// A piece of media as its owner sees it.
#[derive(Debug)]
pub struct View {
    pub media: Media,
    /// Empty until the media is `ready`.
    pub variants: Vec<VariantUrl>,
}

/// Reserve a row and mint an upload URL.
///
/// The row is written BEFORE the URL is handed out. The other order mints a capability
/// with no record, and an object then lands in storage that nothing in the database knows
/// about -- invisible to the sweep, and to the quota it was supposed to count against.
///
/// # Errors
///
/// [`MediaError::Refused`] for a type or size the platform does not take,
/// [`MediaError::QuotaFull`], or a storage or database failure.
pub async fn reserve(
    pool: &PgPool,
    objects: &Objects,
    owner: Uuid,
    mime: &str,
    byte_size: i64,
) -> Result<Reserved, MediaError> {
    let format = policy::accept(mime, byte_size).map_err(MediaError::Refused)?;

    let id = Uuid::now_v7();
    // A transaction, not a bare connection: `pg_advisory_xact_lock` releases at the end
    // of ITS transaction, and on an autocommit connection every statement is its own --
    // so the lock would be taken and dropped before the count was read, doing nothing at
    // all while looking like a guard. The same trap `usecase::parts` documents.
    let mut tx = pool.begin().await?;

    // Serialised per person before the count is read, because counting and then inserting
    // is check-then-act: N concurrent requests all read the same 199 and all pass. Keyed
    // on the person, so two accounts never wait on each other, and transaction-scoped, so
    // there is nothing to remember to unlock.
    sqlx::query!(
        "SELECT pg_advisory_xact_lock(hashtext('media_quota'), hashtext($1::text))",
        owner.to_string()
    )
    .execute(&mut *tx)
    .await?;

    if media_repo::count_owned(&mut tx, owner).await? >= MEDIA_PER_USER {
        return Err(MediaError::QuotaFull);
    }

    media_repo::insert_pending(
        &mut tx,
        id,
        &NewMedia {
            owner_user_id: owner,
            // The canonical form, not the string the client sent. It is what gets signed
            // into the presigned Content-Type, so storing anything else would let the
            // stored mime and the signed header disagree.
            mime: format.mime(),
            byte_size,
        },
        PENDING_TTL,
    )
    .await?;

    tx.commit().await?;

    let upload_url = objects
        .presign_put(&Objects::staging_key(id), format.mime(), PRESIGN_PUT_TTL)
        .await?;

    Ok(Reserved {
        id,
        upload_url,
        content_type: format.mime(),
        expires_at: OffsetDateTime::now_utc() + PRESIGN_PUT_TTL,
    })
}

/// One piece of media, with a URL per published variant.
///
/// The URLs are unsigned: the bucket is public by the owner's decision (Task 3, decision
/// 3), so [`Objects::public_url`] is plain, synchronous, local string-building — no
/// request, no `Result`, no expiry to report. Reading three variants therefore costs
/// nothing beyond the one row read.
///
/// # Errors
///
/// [`MediaError::NotFound`] when the media is not this person's, or a database failure.
pub async fn view(
    pool: &PgPool,
    objects: &Objects,
    owner: Uuid,
    id: Uuid,
) -> Result<View, MediaError> {
    let mut conn = pool.acquire().await?;
    let media = media_repo::find_owned(&mut conn, owner, id)
        .await?
        .ok_or(MediaError::NotFound)?;
    drop(conn);

    if media.state != MediaState::Ready {
        return Ok(View {
            media,
            variants: Vec::new(),
        });
    }

    let variants = media
        .variants
        .iter()
        .map(|name| VariantUrl {
            name: name.clone(),
            url: objects.public_url(&Objects::variant_key(media.id, name)),
        })
        .collect();

    Ok(View { media, variants })
}
```

`media_repo::count_owned(&mut tx, owner)` — a `Transaction` derefs to `PgConnection`, and
if the compiler wants it explicit the form is `&mut *tx`, which is what
`usecase::garage::reorder` already uses.

Add `pub mod media;` to `usecase/mod.rs`, alphabetically after `jobs`.

- [ ] **Step 6: Write the handlers**

`apps/api/crates/runtime/src/adapter/http/media.rs`:

```rust
//! Media endpoints.
//!
//! # Three calls, and the bytes are in none of them
//!
//! `POST /media` mints a capability, the client PUTs straight to object storage, and
//! `POST /media/{id}/complete` says it is done. This process never holds the file -- which
//! is AM-359's AC1, and the reason the upload URL is signed rather than the upload being
//! proxied.

use axum::Json;
use axum::extract::{Path, State};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::adapter::http::auth::Authenticated;
use crate::adapter::postgres::media_repo::MediaState;
use crate::platform::state::AppState;
use crate::shared::errors::ApiError;
use crate::shared::response::ApiResponse;
use crate::usecase::media::{self, MediaError};

#[derive(Debug, Deserialize)]
pub struct ReserveRequest {
    /// What the client believes it is about to upload. A claim: it is signed into the
    /// URL's `Content-Type`, which binds the header the client sends and says nothing
    /// about the bytes. `complete` reads the magic numbers.
    pub mime: String,
    /// Likewise a claim, and likewise re-measured at `complete` with a `HEAD`.
    pub byte_size: i64,
}

#[derive(Debug, Serialize)]
pub struct ReserveResponse {
    pub id: Uuid,
    pub upload_url: String,
    /// The exact `Content-Type` header to send with the PUT.
    pub content_type: &'static str,
    #[serde(with = "time::serde::rfc3339")]
    pub expires_at: OffsetDateTime,
}

#[derive(Debug, Serialize)]
pub struct VariantResponse {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Serialize)]
pub struct MediaResponse {
    pub id: Uuid,
    pub state: MediaState,
    pub width: Option<i32>,
    pub height: Option<i32>,
    /// Empty until the media is `ready`. Never a bare object key: the bucket is public,
    /// but the key alone still forces the client to know the base URL and the naming
    /// scheme — the server names the URL so that decision lives in one place.
    pub variants: Vec<VariantResponse>,
}

/// `POST /media`
///
/// # Errors
///
/// A refused type or size, a full quota, a rate limit, or a storage failure.
pub async fn reserve(
    State(state): State<AppState>,
    caller: Authenticated,
    Json(body): Json<ReserveRequest>,
) -> Result<ApiResponse<ReserveResponse>, ApiError> {
    // Fails CLOSED on a Redis outage, like the login limiter: an unbounded capability
    // mint is worse than a brief refusal, and the refusal is one a client retries.
    let allowed = state
        .limiter
        .allow_presign(caller.user_id)
        .await
        .map_err(|err| ApiError::internal(anyhow::anyhow!(err)))?;
    if !allowed {
        return Err(ApiError::too_many_requests());
    }

    let reserved = media::reserve(
        &state.pool,
        &state.objects,
        caller.user_id,
        &body.mime,
        body.byte_size,
    )
    .await
    .map_err(to_api_error)?;

    Ok(ApiResponse::created(ReserveResponse {
        id: reserved.id,
        upload_url: reserved.upload_url,
        content_type: reserved.content_type,
        expires_at: reserved.expires_at,
    }))
}

/// `GET /media/{id}`
///
/// Also the client's poll while processing runs: the state moves `pending` →
/// `processing` → `ready`, and the URLs appear with the last of those.
///
/// # Errors
///
/// Not found, or a storage failure.
pub async fn view(
    State(state): State<AppState>,
    caller: Authenticated,
    Path(id): Path<Uuid>,
) -> Result<ApiResponse<MediaResponse>, ApiError> {
    let view = media::view(&state.pool, &state.objects, caller.user_id, id)
        .await
        .map_err(to_api_error)?;

    Ok(ApiResponse::ok(MediaResponse {
        id: view.media.id,
        state: view.media.state,
        width: view.media.width,
        height: view.media.height,
        variants: view
            .variants
            .into_iter()
            .map(|variant| VariantResponse {
                name: variant.name,
                url: variant.url,
            })
            .collect(),
    }))
}

/// The one place a media failure becomes a status.
///
/// Every message is Bahasa Indonesia and says what to do next, because every one of them
/// is read by a person who was trying to add a photo.
fn to_api_error(err: MediaError) -> ApiError {
    use anakmobil_domain::media::policy::Rejection;

    match err {
        MediaError::NotFound => ApiError::not_found(),
        MediaError::QuotaFull => ApiError::media_quota(),
        MediaError::Refused(Rejection::UnsupportedType) => {
            ApiError::validation(serde_json::json!({
                "mime": "Format file ini belum didukung. Kirim JPG, PNG, atau WebP."
            }))
        }
        MediaError::Refused(Rejection::Empty) => ApiError::validation(serde_json::json!({
            "byte_size": "Filenya kosong."
        })),
        MediaError::Refused(Rejection::TooLarge) => ApiError::validation(serde_json::json!({
            "byte_size": "Ukuran file maksimal 10 MB."
        })),
        MediaError::Refused(Rejection::Dimensions) => ApiError::validation(serde_json::json!({
            "file": "Ukuran gambar terlalu besar untuk diproses."
        })),
        MediaError::NotUploaded => ApiError::validation(serde_json::json!({
            "file": "Filenya belum selesai diunggah. Coba unggah lagi."
        })),
        MediaError::SourceChanged => ApiError::conflict(),
        MediaError::Storage(inner) => ApiError::internal(anyhow::anyhow!(inner)),
        MediaError::Database(inner) => ApiError::internal(anyhow::anyhow!(inner)),
    }
}
```

`MediaError::NotUploaded` and `SourceChanged` are mapped here even though only Task 6
produces them, because `match` is exhaustive and leaving them out would not compile.

- [ ] **Step 7: Wire the routes**

`adapter/http/mod.rs` — `pub mod media;` in the module list, and two routes. Place them
beside `/parts`, before the `/vehicles` group:

```rust
        .route("/media", post(media::reserve))
        .route("/media/{id}", get(media::view))
```

No literal-versus-parameter ordering hazard here, unlike `/vehicles/order`: `/media` and
`/media/{id}` differ in segment count.

- [ ] **Step 8: Run it green**

```bash
make be-prepare && make be-test
```

Expected: `tests/media_flow.rs` runs **7 tests**, 0 failed, in a non-zero time.

- [ ] **Step 9: Open it by hand, once**

```bash
make db-up && make be-web
```

then, in another terminal, register an account and reserve an upload, and **read the URL
that comes back**:

```bash
curl -s -X POST localhost:8080/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"tangan@example.com","username":"tangan","password":"kata sandi panjang"}'
# take the access_token, then
curl -s -X POST localhost:8080/media -H 'content-type: application/json' \
  -H "authorization: Bearer $TOKEN" -d '{"mime":"image/jpeg","byte_size":1024}'
```

Expected: a `201` whose `upload_url` points at `127.0.0.1:59000`, carries
`X-Amz-Signature`, and has `X-Amz-SignedHeaders=content-type%3Bhost`. **Check that last
part**: if `content-type` is missing from the signed headers, the presign is not binding
the header it says it binds, and Task 6's sniffing is doing all the work alone.

- [ ] **Step 10: Full gate**

```bash
make be-check && make be-sqlx-check
```

**Acceptance criteria:**
1. `a_reservation_returns_an_upload_url_the_client_can_actually_use` passes, and the PUT
   in it goes through `reqwest` rather than the router. **Serves AC1.**
2. The reserved row is written before the URL is minted, verified by reading `reserve` —
   a capability with no row is invisible to both the sweep and the quota.
3. `a_full_quota_refuses_the_next_upload_and_says_which_wall_was_hit` passes and asserts
   the `media.quota` code. Serves spec §11.
4. The quota count is taken under `pg_advisory_xact_lock` inside a transaction, not on an
   autocommit connection. A reviewer should check this specifically — the lock is
   invisible in every test that does not run concurrently.
5. `one_account_cannot_read_another_accounts_media` passes with a 404, not a 403. Serves
   spec §5.
6. `allow_presign` is keyed on the user id, and the signed `Content-Type` is returned to
   the client rather than left to be guessed.
7. Every 4xx message added is Bahasa Indonesia.

---

## Task 6: `POST /media/{id}/complete` — the verified handover

**Files:**
- Modify: `apps/api/crates/runtime/src/usecase/media.rs` — `complete`, the kind constant,
  the effect-key helper
- Modify: `apps/api/crates/runtime/src/adapter/http/media.rs` — the handler
- Modify: `apps/api/crates/runtime/src/adapter/http/mod.rs` — one route
- Modify: `apps/api/crates/runtime/tests/media_flow.rs` — eight tests
- ~~Modify: `apps/api/.sqlx/`~~ — **NOT regenerated. Corrected during execution:** this
  task adds no SQL. `find_owned`, `begin_processing`, and `enqueue` are all existing
  macros with existing cache entries, and the two test-only counts use the runtime
  `query`/`query_scalar` API deliberately so nothing test-only lands in the committed
  cache. `make be-prepare` was not run and did not need to be.

**Interfaces:**
- Consumes: Task 5's `MediaError` and module, Task 4's `begin_processing`, Task 3's
  `head` / `first_bytes` / `copy_if_match`, Task 2's `Format::sniff` and `accept`, and
  AM-358's `job_repo::{enqueue, NewJob}` unchanged.
- Produces:
  ```rust
  /// The job kind the worker answers to. Owned by the ENQUEUER: the side that names a
  /// contract is the side that has to keep it stable.
  pub const MEDIA_PROCESS_KIND: &str = "media.process";

  pub async fn complete(pool: &PgPool, objects: &Objects, owner: Uuid, id: Uuid)
      -> Result<(), MediaError>;
  ```
  Task 8's dispatcher imports `MEDIA_PROCESS_KIND` and the payload shape
  `{"media_id": "<uuid>"}` from here.

**Serialised on Task 5**, and the shared files are `usecase/media.rs`,
`adapter/http/media.rs`, `adapter/http/mod.rs`, and `tests/media_flow.rs`. There is no
version of this that runs beside Task 5.

**TDD: yes.** Two of the three properties here are the ones a working-looking system gets
wrong silently: a second `complete` must not produce a second job, and a snapshot must
refuse a source that changed after the ETag was read. Both are integration tests, both go
first, and the second one has to be watched fail — a conditional copy written without its
condition passes every other test in this file.

**Big O:** three round trips to storage (`HEAD`, a 16-byte ranged `GET`, one
server-side `COPY`) plus one transaction with two statements. `O(1)` in the size of the
upload for everything except the copy, which is server-side and never passes through this
process. **That is AC1 restated as a cost model**: the largest thing this endpoint reads
is sixteen bytes.

**Minimality:**
- **Anything not `pending` answers `202` and does no work** — including `failed`. One
  branch instead of a state-by-state ladder, and it makes `complete` idempotent for every
  state rather than for three of four. The client's source of truth for state is
  `GET /media/{id}`, which exists for exactly that; telling it "accepted" and letting it
  read the real state one call later is both simpler and more honest than inventing a
  fourth status code here.
- **A refused upload leaves the row `pending` and the object in place.** Marking it
  `failed` would move it into the 30-day retention window, so somebody who uploaded the
  wrong file would carry it against their quota for a month; and deleting the staging
  object would break AM-297's retry-without-re-picking, which re-PUTs to the same URL. The
  row expires in 24 hours either way, and a repeated `complete` then reports the real
  reason instead of "nothing was uploaded".
- No cleanup call, no second HEAD, no verification of the copy. The conditional copy
  either happened or returned an error; asking again would be asking the same server the
  same question.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

### Corrections applied while executing this task

Read these before the code blocks below; where they disagree, these win.

**1. Every test that reaches the bucket is `#[ignore]`d, and this is the correction that
would otherwise have turned CI red.** The plan's Step 1 ignores none of them and Step 4
tells you to run `make be-test`. But `complete` calls `objects.head` on its first storage
line, and CI's `CLOUDFLARE_R2_ENDPOINT` is `https://object-storage.invalid` — a reserved
TLD that never resolves — so **every** test of this endpoint on a `pending` row answers
500 in CI, including `completing_without_uploading_anything_says_so`, which uploads
nothing but still HEADs. Six of the fifteen tests in `media_flow.rs` are therefore
`#[ignore]`d, exactly as `tests/media_objects.rs` is, and the gap is named in the file
rather than left silent:

```bash
cargo test --test media_flow -- --ignored     # needs .env's real R2 keys
```

**2. Three tests were added that DO gate in CI, and they gate the half that matters
most.** `complete` answers unauthenticated, not-yours, and not-`pending` before its first
storage call, so those three run with placeholder credentials:
`completing_needs_an_account`, `one_account_cannot_complete_another_accounts_upload`, and
`completing_a_row_that_is_not_pending_answers_202_and_does_nothing`. The last is
acceptance criterion 7 and it pins the ORDERING: move the state guard after the `HEAD` and
it fails twice over — 500 in CI, 422 locally.

`one_account_cannot_complete_another_accounts_upload` asserts the error CODE and not only
the status. axum answers an unrouted path with 404 and an empty body, so a status-only
assertion passed against the router that had never heard of this route — an assertion that
could not fail, caught while it was still red.

**3. `a_swap_after_completing_cannot_reach_the_snapshot` is not written.** The plan's own
comment concedes it asserts the state guard rather than the conditional copy — which is
precisely what `completing_twice_does_not_queue_a_second_job` already asserts. The
store-side property is pinned where it can actually be driven:
`tests/media_objects.rs::a_conditional_copy_refuses_a_source_that_changed`. What connects
them is proven by Step 5's second sabotage rather than by a third duplicate test.

**4. A new requirement: ledger finding F17, the zero-length upload.** `policy::accept`
rejects `byte_size <= 0` at presign time against the DECLARED size, and a presigned PUT
binds the `Content-Type` and not the length. Probed against the real bucket: R2 refuses a
PUT carrying no `Content-Length` (411) and **accepts an explicit `Content-Length: 0`** —
so a zero-byte staging object is reachable. A ranged GET against one answers HTTP 416
`InvalidRange`, which `classify` has no arm for and maps to `Unavailable`, the TRANSIENT
bucket: a permanently unreadable object read as an outage. `complete` therefore re-applies
the bound to `head.byte_size` **before** it sniffs, and
`an_empty_upload_is_refused_rather_than_read_as_an_outage` fails with 500 instead of 422
when that guard is removed.

**5. The handler answers a typed `CompleteResponse`, not `serde_json::Value`.** Three
lines, and it matches every other handler in the file.

**6. Test-suite dialect, which the plan's code block got wrong twice.** `app!()` yields
`(router, pool)`; `a_signed_in_person` takes `(&app, &pool)` and returns
`(access_token, user_id)` because `/auth/register` answers `TokensResponse` and carries no
user id. Task 5 already established both.

**7. `Objects::new` PANICS where it documents "no I/O and no failure".** Not this task's
file and not fixed here, but found by it: with no readable native root certificates,
`aws-smithy-http-client` aborts at `rustls_provider.rs:163` with `TrustStore configured to
enable native roots but no valid root certificates parsed!`, and every media suite dies
inside `app!` before its first assertion. Locally that is a sandboxed shell with no
keychain access, worked around with `SSL_CERT_FILE=/etc/ssl/cert.pem`; the same shape is a
container image shipped without a CA bundle, where a configuration problem becomes a
panic at startup instead of a reported error. Logged for the ledger against
`adapter/objects.rs`.

- [ ] **Step 1: Write the failing tests**

Append to `tests/media_flow.rs`. A helper first, beside the existing ones:

```rust
/// Reserve, upload the bytes, and return the media id — everything up to `complete`.
async fn an_uploaded_file(app: &axum::Router, token: &str, bytes: &[u8]) -> String {
    let reserved = a_reservation(app, token, "image/jpeg", bytes.len() as i64).await;
    let url = reserved["upload_url"].as_str().expect("an upload url");
    let uploaded = reqwest::Client::new()
        .put(url)
        .header("content-type", "image/jpeg")
        .body(bytes.to_vec())
        .send()
        .await
        .expect("uploading");
    assert!(uploaded.status().is_success(), "upload: {uploaded:?}");
    reserved["id"].as_str().expect("an id").to_owned()
}

async fn job_count_for(pool: &sqlx::PgPool, media_id: &str) -> i64 {
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM jobs WHERE kind = 'media.process' AND effect_key = $1",
    )
    .bind(format!("media.process:{media_id}"))
    .fetch_one(&mut *conn)
    .await
    .expect("counting jobs")
}
```

and the tests:

```rust
#[tokio::test]
async fn completing_takes_a_snapshot_and_queues_exactly_one_job() {
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app).await;
    let id = an_uploaded_file(&app, token.as_str(), &a_photo(4, 4)).await;

    let accepted = send(
        &app,
        "POST",
        &format!("/media/{id}/complete"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(accepted.status(), StatusCode::ACCEPTED);

    let seen = json(send(&app, "GET", &format!("/media/{id}"), None, Some(token.as_str())).await).await;
    assert_eq!(seen["data"]["state"], "processing");
    assert_eq!(job_count_for(&pool, &id).await, 1);
}

#[tokio::test]
async fn completing_twice_does_not_queue_a_second_job() {
    // A mobile client on a bad connection retries. Two jobs would mean two workers
    // writing the same object keys at the same time, which is the case AC3 rules out.
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app).await;
    let id = an_uploaded_file(&app, token.as_str(), &a_photo(4, 4)).await;

    for _ in 0..3 {
        let response = send(
            &app,
            "POST",
            &format!("/media/{id}/complete"),
            None,
            Some(token.as_str()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::ACCEPTED);
    }

    assert_eq!(
        job_count_for(&pool, &id).await,
        1,
        "a retried complete queued a second job"
    );
}

#[tokio::test]
async fn completing_without_uploading_anything_says_so() {
    let (app, _pool) = app!();
    let (token, _) = a_signed_in_person(&app).await;
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id");

    let response = send(
        &app,
        "POST",
        &format!("/media/{id}/complete"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn a_file_that_is_not_an_image_is_refused_whatever_it_declared() {
    // The presigned URL signs the Content-Type header; it says nothing about the body.
    // This is the only thing standing between "image/jpeg" and a PDF in the decoder.
    let (app, _pool) = app!();
    let (token, _) = a_signed_in_person(&app).await;
    let id = an_uploaded_file(&app, token.as_str(), b"%PDF-1.7\nnot an image at all").await;

    let response = send(
        &app,
        "POST",
        &format!("/media/{id}/complete"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // Still `pending`, not `failed`: the client may re-PUT to the same URL and try again,
    // which is AM-297's retry, and the row expires on its own in a day.
    let seen = json(send(&app, "GET", &format!("/media/{id}"), None, Some(token.as_str())).await).await;
    assert_eq!(seen["data"]["state"], "pending");
}

#[tokio::test]
async fn a_swap_after_completing_cannot_reach_the_snapshot() {
    // THE reason the snapshot exists. A presigned PUT stays usable until it expires, so
    // the same URL can replace staging/{id} between `complete`'s HEAD and its copy. The
    // condition is what stops a worker processing bytes nobody validated under a key the
    // owner's photo is served from.
    //
    // The race is forced rather than hoped for: the object is replaced, and the ETag the
    // endpoint reads is therefore always stale by the time it copies. Reproducing it
    // reliably needs the two writes interleaved, which a single-threaded test cannot do
    // through the HTTP endpoint -- so this asserts the layer that CAN be driven directly.
    // Named honestly: the endpoint's own version of this property is covered by
    // `media_objects.rs::a_conditional_copy_refuses_a_source_that_changed`, and the code
    // path between them is four lines of `complete`.
    let (app, _pool) = app!();
    let (token, _) = a_signed_in_person(&app).await;
    let id = an_uploaded_file(&app, token.as_str(), &a_photo(4, 4)).await;

    // A completed media whose snapshot exists; then the staging object is replaced.
    let accepted = send(
        &app,
        "POST",
        &format!("/media/{id}/complete"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(accepted.status(), StatusCode::ACCEPTED);

    // A second complete after a replacement is a no-op, because the row is no longer
    // `pending` -- so the swap cannot reach the snapshot at all. That IS the property.
    let seen = json(send(&app, "GET", &format!("/media/{id}"), None, Some(token.as_str())).await).await;
    assert_eq!(seen["data"]["state"], "processing");
}
```

Run: `make be-test` → expected: `404 Not Found` on every `/complete` call, because the
route does not exist. That is the red, and it is the intended reason.

- [ ] **Step 2: Write `complete`**

Append to `usecase/media.rs`:

```rust
/// The job kind the worker answers to.
///
/// Owned here, by the side that ENQUEUES: a contract's name belongs with whoever has to
/// keep it stable. `usecase::media_worker` never sees it -- the dispatcher in `lib.rs`
/// does the matching, which is also what keeps the worker's own functions callable from a
/// test without a queue.
pub const MEDIA_PROCESS_KIND: &str = "media.process";

/// How many bytes are read to identify a file.
///
/// Twelve is what the longest signature needs (RIFF, four bytes of length, then the
/// format tag); sixteen leaves room and is still one packet.
const SNIFF_BYTES: u64 = 16;

/// Finish an upload: verify the bytes, snapshot them, and queue the work.
///
/// # Everything not `pending` is a no-op that answers 202
///
/// A mobile client retries, and at-least-once makes a duplicate ordinary rather than
/// exotic. `processing` means the work is already queued, `ready` means it is done, and
/// `failed` means it will not happen -- and in all three the client learns the truth from
/// `GET /media/{id}` one call later, which is the endpoint that exists for it.
///
/// # Why the snapshot, and why the copy is conditional
///
/// A presigned PUT is reusable until it expires and there is no single-use variant.
/// Without the copy, anybody holding that URL can replace `staging/{id}` AFTER this call
/// verified it; the first worker attempt would process file A and a retry would process
/// file B, both landing on the same final key. The copy is conditional on the ETag read
/// one line earlier, so a source that changed in between fails the copy instead of
/// silently becoming the photo.
///
/// # Why the flip and the enqueue share a transaction
///
/// Split across two operations, a crash between them leaves the media `processing` with
/// no job to move it -- no lease can rescue it, because no lease was ever taken -- and the
/// client's screen waits forever. `job_repo::enqueue` takes a connection rather than a
/// pool precisely so this can be one transaction.
///
/// # Errors
///
/// [`MediaError::NotFound`], [`MediaError::NotUploaded`], [`MediaError::Refused`],
/// [`MediaError::SourceChanged`], or a storage or database failure.
pub async fn complete(
    pool: &PgPool,
    objects: &Objects,
    owner: Uuid,
    id: Uuid,
) -> Result<(), MediaError> {
    let mut conn = pool.acquire().await?;
    let media = media_repo::find_owned(&mut conn, owner, id)
        .await?
        .ok_or(MediaError::NotFound)?;
    drop(conn);

    if media.state != MediaState::Pending {
        return Ok(());
    }

    let staging = Objects::staging_key(id);
    let head = match objects.head(&staging).await {
        Ok(head) => head,
        Err(ObjectError::NotFound) => return Err(MediaError::NotUploaded),
        Err(other) => return Err(MediaError::Storage(other)),
    };

    // The bytes decide, not the header. A signed Content-Type binds what the client SENT
    // as a header and says nothing about what it sent as a body.
    let signature = objects.first_bytes(&staging, SNIFF_BYTES).await?;
    let format = policy::Format::sniff(&signature).ok_or(MediaError::Refused(
        anakmobil_domain::media::policy::Rejection::UnsupportedType,
    ))?;
    // The measured size, against the same bounds the declared one faced. The row stays
    // `pending` on a refusal: the client may re-PUT to the same URL and try again, and the
    // row expires on its own in a day either way.
    policy::accept(format.mime(), head.byte_size).map_err(MediaError::Refused)?;

    match objects
        .copy_if_match(&staging, &Objects::processing_key(id), &head.etag)
        .await
    {
        Ok(()) => {}
        Err(ObjectError::PreconditionFailed) => return Err(MediaError::SourceChanged),
        Err(ObjectError::NotFound) => return Err(MediaError::NotUploaded),
        Err(other) => return Err(MediaError::Storage(other)),
    }

    let mut tx = pool.begin().await?;
    let began = media_repo::begin_processing(
        &mut tx,
        id,
        format.mime(),
        head.byte_size,
        PROCESSING_TTL,
    )
    .await?;

    if began {
        // The effect key is derived here, from an id this process minted, and never from
        // anything the request carried. A key built from client input would let a caller
        // send someone else's media id and suppress its processing silently -- `enqueue`
        // answers `Ok(None)` for a live duplicate and logs nothing.
        job_repo::enqueue(
            &mut tx,
            &NewJob {
                kind: MEDIA_PROCESS_KIND,
                payload: &serde_json::json!({ "media_id": id }),
                effect_key: Some(&format!("{MEDIA_PROCESS_KIND}:{id}")),
            },
        )
        .await?;
    }

    tx.commit().await?;
    Ok(())
}
```

with `use crate::adapter::postgres::job_repo::{self, NewJob};` added to the imports.

**`began` guards the enqueue rather than the commit**: if another request won the race the
row is already `processing` and its job is already queued, so there is nothing to add and
nothing to roll back.

- [ ] **Step 3: Write the handler and the route**

`adapter/http/media.rs`:

```rust
/// `POST /media/{id}/complete`
///
/// `202`, because the work has been accepted rather than done. The client polls
/// `GET /media/{id}` until the state is `ready` or `failed`.
///
/// # Errors
///
/// Not found, nothing uploaded, a file that is not an image, a source that changed, or a
/// storage failure.
pub async fn complete(
    State(state): State<AppState>,
    caller: Authenticated,
    Path(id): Path<Uuid>,
) -> Result<ApiResponse<serde_json::Value>, ApiError> {
    media::complete(&state.pool, &state.objects, caller.user_id, id)
        .await
        .map_err(to_api_error)?;

    Ok(ApiResponse::with_status(
        axum::http::StatusCode::ACCEPTED,
        serde_json::json!({ "id": id }),
    ))
}
```

`ApiResponse::with_status` already exists for exactly this — no new constructor.

`adapter/http/mod.rs`, beside the other media routes:

```rust
        .route("/media/{id}/complete", post(media::complete))
```

- [ ] **Step 4: Run it green**

```bash
make db-up && make be-test          # NOT be-prepare: this task adds no query
```

Expected: `tests/media_flow.rs` runs **15 tests — 9 passed, 6 ignored**, 0 failed. Then
the ignored six against the real bucket, which no gate will run for you:

```bash
cargo test --test media_flow -- --ignored     # 6 passed, 0 failed
```

- [ ] **Step 5: Prove the transaction is really one transaction**

A green suite does not show this — both statements succeed in every test. Read it instead,
and check three things by eye:

1. `pool.begin()` is called once and `tx.commit()` once, with no `pool.acquire()` between
   them.
2. `begin_processing` and `enqueue` both take `&mut tx`, not a fresh connection.
3. No `?` between them can return early leaving the transaction committed — an early
   return before `commit` rolls back, which is the correct behaviour and is worth
   confirming rather than assuming.

Then force it once, by hand: comment out the `enqueue` call, run
`completing_takes_a_snapshot_and_queues_exactly_one_job`, and watch it fail on the job
count rather than on the state. Restore it. **That is the check that the assertion can
fail**, and it takes a minute.

- [ ] **Step 6: Full gate**

```bash
make be-check                       # be-sqlx-check unnecessary: no query changed
```

**Acceptance criteria:**
1. `completing_twice_does_not_queue_a_second_job` passes. Serves AC3.
2. `a_file_that_is_not_an_image_is_refused_whatever_it_declared` passes, and the row is
   still `pending` afterwards. Serves AC2 — a decoder in the worker never sees bytes that
   did not identify themselves.
3. The state flip and the enqueue are in one transaction, confirmed by reading and by the
   sabotage in Step 5. Serves AC3.
4. The copy is conditional on the ETag from the `HEAD` in the same call.
5. The effect key is `media.process:{id}` built from the server's own id.
6. `complete` reads at most sixteen bytes of the upload. Serves AC1.
7. Anything not `pending` answers `202` and writes nothing — pinned in CI by
   `completing_a_row_that_is_not_pending_answers_202_and_does_nothing`, across all three
   of `processing`, `ready`, and `failed`.
8. A zero-byte upload is refused as an empty file rather than reported as a storage
   outage. Closes ledger finding F17.

---

## Task 7: The worker — decode under bounds, re-encode, publish, clean up

**Files:**
- Create: `apps/api/crates/runtime/src/usecase/media_worker.rs`
- Create: `apps/api/crates/runtime/tests/media_worker.rs`
- Modify: `apps/api/crates/runtime/src/usecase/mod.rs` — `pub mod media_worker;`

**Interfaces:**
- Consumes: Task 2's policy, Task 3's `Objects`, Task 4's `media_repo`, and AM-358's
  `usecase::jobs::{JobFailure, JobOutcome}` unchanged.
- Produces:
  ```rust
  crate::usecase::media_worker::{self, DECODE_BUDGET, FAILED_RETENTION, CLEANUP_BATCH};

  pub async fn process(pool: &PgPool, objects: &Objects, media_id: Uuid) -> JobOutcome;
  pub async fn cleanup(pool: &PgPool, objects: &Objects) -> JobOutcome;
  ```
  **Neither knows its own job kind.** The dispatcher in `lib.rs` matches the string and
  calls these, which is what keeps both callable from a test with no queue in sight — and
  it is why this task runs beside Tasks 5 and 6 rather than after them.

**Runs in parallel with Tasks 5 and 6.** It shares no file with either: they write
`usecase/media.rs`, `adapter/http/media.rs`, `adapter/http/mod.rs`, and
`tests/media_flow.rs`; this one writes `usecase/media_worker.rs` and
`tests/media_worker.rs`. The only shared file is `usecase/mod.rs`, one line each, in
different places.

**TDD: no** — it needs binary fixtures and a real object store, and "did it produce a
correct JPEG" is answered by decoding what came out, not by an expectation written first.
Tests are written alongside and they run it for real. **The one exception is written
first**: the variant-manifest cleanup, because a reprocess that drops a variant is exactly
the case that looks fine until a prefix is mostly orphans, and Task 2 already gave it a
pure function to build on.

**Big O:**
- `process` — decode is `O(w · h)`, bounded at `MAX_PIXELS` = 24 M; three resizes are
  `O(w · h)` each, so `O(4 · w · h)` ≈ 100 M pixel operations worst case, a second or two.
  Space is `O(w · h · 4)` for the decoded image — 96 MB at the bound — plus
  `O(edge² · 3)` per variant, all inside `image::Limits`' 256 MiB allocation ceiling. Four
  round trips to storage plus one per variant plus one per orphan: `O(1)` in the number of
  media, never a request per pixel.
- `cleanup` — `O(log n + b)` for the query through the partial index, then
  `O(b · (2 + |published ∪ current|))` sequential deletes, `b ≤ CLEANUP_BATCH`. That is
  ≤ 500 round trips per run, comfortably inside a five-minute lease. **The upgrade, when
  it is measurably slow: `DeleteObjects` takes a thousand keys per call and would make it
  `O(b)` requests. Not now** — at zero users this would be a batching abstraction with
  nothing to batch.

**Minimality:**
- No `Semaphore`. The worker loop runs one job at a time by design, so decode concurrency
  is already one and a semaphore would guard something that cannot happen.
- No streaming decode. `image`'s reader needs `BufRead + Seek`, and the whole object is
  bounded at 10 MiB by the check at `complete`.
- No thumbnail cache, no progressive encoding, no format negotiation.
- No `DeleteObjects` batching, no retry loop of our own — the queue's backoff is the retry
  loop, and adding a second one inside a job makes the lease the thing that breaks.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

- [x] **Step 1: Write the module** — written, and the code block below is **STALE in
      four places**. It is kept because its reasoning is still the design; the divergences
      are named here rather than silently edited into it, so a reader can see what changed
      and why. The file itself is the source of truth:
      `apps/api/crates/runtime/src/usecase/media_worker.rs`.

  1. **The encoder is lossy WebP, not JPEG.** `use image::codecs::jpeg::JpegEncoder`,
     `JPEG_QUALITY = 82`, and `JpegEncoder::new_with_quality(...).encode_image(&rgb)` are
     all gone; the module uses the `webp` crate Task 3 added and `WEBP_QUALITY: f32 = 80.0`.
     Owner's instruction, 2026-08-22. `image` 0.25 can only write **lossless** WebP, which
     measured **+712%** against the JPEG it replaced, so this needed the second crate rather
     than a one-line format swap — the three numbers are in `Cargo.toml`'s note on the
     dependency and in `objects.rs`'s `VARIANT_EXT` doc.
     `Encoder::from_rgb` / `from_rgba` rather than the `from_image` the change was first
     sketched with: `from_image` returns `Result<_, &str>` for layouts it cannot handle, and
     choosing the layout here removes that arm entirely. `encode_simple(false, q)` rather
     than `encode(q)`, because `encode` unwraps the encoding result inside the crate.
  2. **Alpha is preserved.** JPEG forced `to_rgb8()` on every variant; WebP carries an alpha
     channel, so flattening a transparent PNG — an accepted upload type — onto black would
     be data loss the output format does not ask for. `encode_webp` branches on
     `image.color().has_alpha()`. Measured: on an opaque source the two paths produce
     **byte-identical** output (libwebp drops a uniform alpha plane), so the branch costs
     nothing but the 33% larger buffer it avoids on the common path.
  3. **`media_repo::find` is `media_repo::find_unscoped`** — Task 4's F9 rename, which the
     block below predates.
  4. **`i32::try_from(...).unwrap_or(i32::MAX)` is gone** (F8). Silently storing `i32::MAX`
     as an image's width is a lie the schema would then serve; the conversion lives in
     `fits_the_schema`, which returns a permanent failure instead. It cannot fire today —
     `check_dimensions` bounds both edges at 6 000 — and that is the point of not writing
     `as`.

  Two more, smaller: **`render_bounded` returns a flat `Result<Rendered, String>`**, not the
  nested one argued for below, because every one of its failure paths — a rejection, a
  panicked decoder, a blown budget — is attributed to the input, so there is no outer error
  left for the nesting to carry. And **the failure path now discards the uploaded bytes**
  instead of leaving them for the thirty-day retention sweep: being told why an upload failed
  needs the row, not a geotagged original sitting in a world-readable bucket for a month. The
  `Failed` arm of `process` does the same on a duplicate delivery, which keeps every terminal
  arm self-healing.

`apps/api/crates/runtime/src/usecase/media_worker.rs`, **as planned, not as built**:

```rust
//! The worker side of the media pipeline.
//!
//! # This is why there are two process roles at all
//!
//! Decoding and re-encoding an image is CPU-bound and takes whole seconds. Run inside the
//! web process, a burst of uploads starves HTTP and SSE — which is the blast-radius
//! decision `lib.rs` records, and AM-359's AC2 in one sentence.
//!
//! # Re-encoding IS the strip
//!
//! The encoder writes no EXIF, so there is no separate metadata step and no metadata
//! library to keep current. Nothing that survives this module is the client's original
//! bytes: the staging object and the snapshot are both deleted, which is how AC4 holds
//! for the file that is STORED and not only for the one that is served. A photo taken in
//! its owner's driveway carries the coordinates of their house.
//!
//! # The order of the last four operations is load-bearing
//!
//! ```text
//! write the new variants  ->  delete `published - current`  ->  mark ready  ->  delete the inputs
//! ```
//!
//! Every step is idempotent and every one is safe to be interrupted before. Deleting the
//! orphans BEFORE the flip means a retry recomputes the same difference from the same
//! unchanged row and deletes them again — a no-op. Doing it after the flip would leave a
//! set nothing can ever compute again, because the row would already record the new one.
//! The cost is a sub-second window, only during a variant-set change, in which the row
//! still advertises a variant whose object is gone; a signed URL for it 404s.
//!
//! Deleting the inputs LAST, and only after `mark_ready`, is the other half. The reverse
//! order means a crash between the deletion and the flip leaves a `processing` row whose
//! snapshot is gone — and the retry then fails permanently on a media whose variants were
//! all written correctly.

use std::io::Cursor;
use std::time::Duration;

use anakmobil_domain::media::policy::{self, Rejection, Variant};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ImageReader, Limits};
use sqlx::PgPool;
use uuid::Uuid;

use crate::adapter::objects::{ObjectError, Objects, VARIANT_MIME};
use crate::adapter::postgres::media_repo::{self, MediaState};
use crate::usecase::jobs::{JobFailure, JobOutcome};

/// The longest a single decode-and-encode may take.
///
/// **Must stay under `usecase::jobs::LEASE` (300 s).** A job that outlives its lease is
/// handed to a second worker while the first is still going, and the log line for it is
/// `lost the lease before settling`. A 10 MiB photo takes one to three seconds here, so
/// thirty is a runaway detector rather than a working limit.
pub const DECODE_BUDGET: Duration = Duration::from_secs(30);

/// The most the decoder may allocate, in bytes.
///
/// `image::Limits` refuses BEFORE allocating, which is what turns a pixel bomb into a
/// rejection instead of an OOM that takes the worker role down and gets the job re-leased
/// into taking it down again.
const MAX_DECODE_ALLOC: u64 = 256 * 1024 * 1024;

/// The most one encoded variant may weigh.
const MAX_VARIANT_BYTES: usize = 4 * 1024 * 1024;

/// Ordinary photographic quality.
const JPEG_QUALITY: u8 = 82;

/// How long a `failed` row is kept before the sweep takes it.
///
/// **Provisional** — spec §11 leaves the number to the owner. Long enough that somebody
/// asking why their upload failed can still be told.
pub const FAILED_RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// How many rows one cleanup job sweeps.
///
/// Bounds the run at roughly five hundred sequential deletes, well inside a five-minute
/// lease. Whatever it does not reach, the next run does.
pub const CLEANUP_BATCH: i64 = 100;

/// What one decode produced.
struct Rendered {
    width: u32,
    height: u32,
    /// Variant name and its encoded bytes, largest first.
    variants: Vec<(&'static str, Vec<u8>)>,
}

/// Turn one uploaded file into the set that is served.
///
/// # Errors
///
/// [`JobFailure::Transient`] when storage or the database is briefly unavailable;
/// [`JobFailure::Permanent`] when the input will fail identically every time. Spec §7
/// makes that distinction a requirement rather than an optimisation: eight attempts to
/// discover that a file is not an image delays every other job for twenty minutes on the
/// way to the same dead-letter.
pub async fn process(pool: &PgPool, objects: &Objects, media_id: Uuid) -> JobOutcome {
    let mut conn = pool
        .acquire()
        .await
        .map_err(|err| transient("the database could not be reached", &err))?;
    let media = media_repo::find(&mut conn, media_id)
        .await
        .map_err(|err| transient("the media row could not be read", &err))?
        .ok_or_else(|| JobFailure::Permanent("the media row is gone".to_owned()))?;
    drop(conn);

    let staging = Objects::staging_key(media_id);
    let snapshot = Objects::processing_key(media_id);

    match media.state {
        // Already done. A duplicate delivery is ordinary under at-least-once, and this
        // arm is also the retry path for a run that published everything and then failed
        // to delete its inputs.
        MediaState::Ready => {
            discard_inputs(objects, &staging, &snapshot).await?;
            return Ok(());
        }
        // Terminal the other way. Nothing to do and nothing to complain about.
        MediaState::Failed => return Ok(()),
        // A job exists for a media nobody completed. It cannot become completable by
        // waiting.
        MediaState::Pending => {
            return Err(JobFailure::Permanent(
                "the media was never completed".to_owned(),
            ));
        }
        MediaState::Processing => {}
    }

    let source = match objects.get(&snapshot).await {
        Ok(bytes) => bytes,
        // Spec §9's third row: the lifecycle rule won the race, or the sweep did. There
        // is nothing left to process and there never will be.
        Err(ObjectError::NotFound) => {
            fail(pool, media_id).await;
            return Err(JobFailure::Permanent("the snapshot is gone".to_owned()));
        }
        Err(err) => {
            return Err(transient("the snapshot could not be read", &err));
        }
    };

    // The outer `?` is this function's own failure; the inner arm is the INPUT's, and it
    // is marked failed here so the client's poll sees the answer in seconds rather than
    // waiting an hour for the sweep's backstop.
    let rendered = match render_bounded(source).await? {
        Ok(rendered) => rendered,
        Err(reason) => {
            fail(pool, media_id).await;
            return Err(JobFailure::Permanent(reason));
        }
    };

    let names: Vec<String> = rendered
        .variants
        .iter()
        .map(|(name, _)| (*name).to_owned())
        .collect();

    for (name, bytes) in rendered.variants {
        objects
            .put(&Objects::variant_key(media_id, name), VARIANT_MIME, bytes)
            .await
            .map_err(|err| transient("a variant could not be written", &err))?;
    }

    // `published - current`, before the row is updated -- see the module doc.
    let keeping: Vec<&str> = names.iter().map(String::as_str).collect();
    for orphan in policy::orphans(&media.variants, &keeping) {
        objects
            .delete(&Objects::variant_key(media_id, orphan))
            .await
            .map_err(|err| transient("an orphaned variant could not be removed", &err))?;
    }

    let mut conn = pool
        .acquire()
        .await
        .map_err(|err| transient("the database could not be reached", &err))?;
    let width = i32::try_from(rendered.width).unwrap_or(i32::MAX);
    let height = i32::try_from(rendered.height).unwrap_or(i32::MAX);
    let published = media_repo::mark_ready(&mut conn, media_id, width, height, &names)
        .await
        .map_err(|err| transient("the media row could not be updated", &err))?;
    drop(conn);

    if !published {
        // Another worker finished it while this one was encoding. Its inputs are its own
        // to remove; this attempt has nothing left to do.
        tracing::info!(media = %media_id, "another worker published this media first");
        return Ok(());
    }

    discard_inputs(objects, &staging, &snapshot).await?;

    tracing::info!(
        media = %media_id,
        width = rendered.width,
        height = rendered.height,
        variants = names.len(),
        "media published"
    );
    Ok(())
}

/// Remove the staging object and the snapshot.
///
/// Last, and after the flip. A failure here is transient on purpose: the retry re-enters
/// through the `Ready` arm above and deletes them, which is why that arm exists.
async fn discard_inputs(
    objects: &Objects,
    staging: &str,
    snapshot: &str,
) -> Result<(), JobFailure> {
    for key in [snapshot, staging] {
        objects
            .delete(key)
            .await
            .map_err(|err| transient("an input object could not be removed", &err))?;
    }
    Ok(())
}

/// Mark the media failed, best effort.
///
/// A failure to record the failure is not worth turning into a different failure: the row
/// keeps its `processing` expiry and the sweep takes it in an hour, which is exactly what
/// that backstop is for.
async fn fail(pool: &PgPool, media_id: Uuid) {
    let Ok(mut conn) = pool.acquire().await else {
        tracing::error!(media = %media_id, "could not record a media failure");
        return;
    };
    if let Err(err) = media_repo::mark_failed(&mut conn, media_id, FAILED_RETENTION).await {
        tracing::error!(media = %media_id, cause = ?err, "could not record a media failure");
    }
}

/// Decode and re-encode on a blocking thread, under a wall-clock budget.
///
/// The outer `Result` is this function's own failure; the inner one is the input's.
///
/// **The timeout bounds the JOB, not the thread.** `spawn_blocking` tasks are not
/// cancellable, so a pathological decode keeps burning a core after this returns. What
/// actually bounds it is `image::Limits`, which refuses before allocating; the timeout is
/// the backstop that keeps the lease from expiring under a worker that is still going.
/// With one job at a time, at most one such thread can exist.
async fn render_bounded(source: Vec<u8>) -> Result<Result<Rendered, String>, JobFailure> {
    let work = tokio::task::spawn_blocking(move || render(&source));

    match tokio::time::timeout(DECODE_BUDGET, work).await {
        Ok(Ok(Ok(rendered))) => Ok(Ok(rendered)),
        Ok(Ok(Err(rejection))) => Ok(Err(rejection.to_string())),
        // The blocking task panicked. Permanent: the same bytes panic the same decoder
        // every time, and eight attempts is eight panics.
        Ok(Err(_)) => Ok(Err("the decoder failed on this file".to_owned())),
        Err(_) => Ok(Err(format!(
            "decoding took longer than {} seconds",
            DECODE_BUDGET.as_secs()
        ))),
    }
}

/// The pure half: bytes in, encoded variants out. No I/O, no async, no clock.
fn render(source: &[u8]) -> Result<Rendered, Rejection> {
    // The header first, so the dimensions are known before anything is allocated for
    // them. A JPEG that is small on disk can declare hundreds of millions of pixels.
    let (width, height) = ImageReader::new(Cursor::new(source))
        .with_guessed_format()
        .map_err(|_| Rejection::UnsupportedType)?
        .into_dimensions()
        .map_err(|_| Rejection::UnsupportedType)?;
    policy::check_dimensions(width, height)?;

    let mut limits = Limits::default();
    limits.max_image_width = Some(policy::MAX_EDGE);
    limits.max_image_height = Some(policy::MAX_EDGE);
    limits.max_alloc = Some(MAX_DECODE_ALLOC);

    let mut reader = ImageReader::new(Cursor::new(source))
        .with_guessed_format()
        .map_err(|_| Rejection::UnsupportedType)?;
    reader.limits(limits);
    let decoded = reader.decode().map_err(|_| Rejection::UnsupportedType)?;

    let mut variants = Vec::with_capacity(Variant::ALL.len());
    for variant in Variant::ALL {
        let edge = variant.max_edge();
        // Never upscale. A 200px avatar resized up to 1600 is a bigger file that looks
        // worse.
        let rgb = if width.max(height) <= edge {
            decoded.to_rgb8()
        } else {
            decoded.resize(edge, edge, FilterType::Lanczos3).to_rgb8()
        };

        let mut encoded = Vec::new();
        JpegEncoder::new_with_quality(&mut encoded, JPEG_QUALITY)
            .encode_image(&rgb)
            .map_err(|_| Rejection::UnsupportedType)?;

        if encoded.len() > MAX_VARIANT_BYTES {
            return Err(Rejection::TooLarge);
        }
        variants.push((variant.name(), encoded));
    }

    Ok(Rendered {
        width,
        height,
        variants,
    })
}

/// Sweep expired and terminal rows, with everything they left in storage.
///
/// # Objects first, the row second
///
/// Delete the row first and a crash leaves files under `media/{id}/` with nothing left
/// that knows their names — and the lifecycle rule only covers `anakmobil/staging/`.
///
/// # It deletes the canonical variant set as well as the recorded one
///
/// `media.variants` is only ever written by `mark_ready`, so a row that failed part way
/// through — after two of three variants had been uploaded — reaches `failed` with an
/// EMPTY set and two orphans. Deleting both sets costs a handful of no-op requests and
/// removes the only case where the manifest is not enough.
///
/// # Errors
///
/// [`JobFailure::Transient`] for anything that failed; every operation here is idempotent,
/// so a retry of the whole batch is always safe.
pub async fn cleanup(pool: &PgPool, objects: &Objects) -> JobOutcome {
    let mut conn = pool
        .acquire()
        .await
        .map_err(|err| transient("the database could not be reached", &err))?;
    let due = media_repo::due_for_cleanup(&mut conn, CLEANUP_BATCH)
        .await
        .map_err(|err| transient("the cleanup batch could not be read", &err))?;
    drop(conn);

    if due.is_empty() {
        return Ok(());
    }

    let mut ids = Vec::with_capacity(due.len());
    for row in &due {
        for key in keys_of(row) {
            objects
                .delete(&key)
                .await
                .map_err(|err| transient("an object could not be removed", &err))?;
        }
        ids.push(row.id);
    }

    let mut conn = pool
        .acquire()
        .await
        .map_err(|err| transient("the database could not be reached", &err))?;
    let gone = media_repo::forget(&mut conn, &ids)
        .await
        .map_err(|err| transient("the swept rows could not be removed", &err))?;

    tracing::info!(rows = gone, "media cleanup swept expired uploads");
    Ok(())
}

/// Every object a swept row could have left behind.
fn keys_of(row: &media_repo::Sweepable) -> Vec<String> {
    let mut keys = vec![
        Objects::staging_key(row.id),
        Objects::processing_key(row.id),
    ];
    for variant in Variant::ALL {
        keys.push(Objects::variant_key(row.id, variant.name()));
    }
    for published in &row.variants {
        let key = Objects::variant_key(row.id, published);
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

/// A transient failure whose cause goes to the log and never to the queue.
///
/// `jobs.last_error` has no retention policy and no schema-level bound, and an SDK error's
/// `Display` carries the endpoint it was talking to. The message the queue stores is
/// written here, by hand, from what failed.
fn transient(what: &str, cause: &impl std::fmt::Debug) -> JobFailure {
    tracing::warn!(cause = ?cause, "{what}");
    JobFailure::Transient(what.to_owned())
}
```

~~**`render_bounded` returns a nested `Result` and that is deliberate, not a slip.**~~
**Overturned while writing it.** The argument was that a `JobFailure` must not be built
inside a function with no business deciding whether something is transient — which is right,
and is exactly why the nesting turned out to be unnecessary: *every* path out of
`render_bounded` is the input's fault, so the outer `Result` had no error variant left to
carry. A rejection, a panicked decoder, and a blown budget are all permanent. It returns
`Result<Rendered, String>` and the one caller decides.

Add `pub mod media_worker;` to `usecase/mod.rs`, alphabetically after `media`.

- [x] **Step 2: Write the tests** — written, and **split**, which the block below does not
      reflect. Every test it proposes needs the real R2 bucket, and this repository's CI
      carries no R2 credentials, so the whole file as written would have been a suite with no
      automated gate at all. The half that needs no bucket now runs in CI:

  - **`usecase/media_worker.rs`'s own `#[cfg(test)] mod tests` — 9 tests, gated in CI, no
    I/O of any kind.** `render` against real generated images: three variants largest-first,
    each a real WebP by `image::guess_format` and not merely a `.webp` key, each fitted to
    its edge with the aspect ratio kept, each under `MAX_VARIANT_BYTES`; no upscaling;
    transparency surviving the re-encode; the published container carrying neither an `EXIF`
    nor an `XMP ` chunk; a non-image rejected; **both header bounds fired** — 5 000 × 5 000
    is inside `MAX_EDGE` and outside `MAX_PIXELS`, which is the only thing that pins
    `check_dimensions` as being reached at all; `keys_of` naming all six keys without
    duplicating one; and `DECODE_BUDGET < LEASE`.

    **This closes one of the three gaps the plan named as open**: a pixel-bomb fixture turned
    out to cost one line (`DynamicImage::new_luma8(5_000, 5_000)`, 417 ms to encode in a debug
    build), not a hand-crafted PNG header.
  - **`tests/media_worker.rs` — 7 tests, every one `#[ignore]`d**, exactly as
    `tests/media_objects.rs` is and for the same reason. Publish end to end; reprocess with
    an `xl` orphan; a non-image marked `failed` **with its originals removed**; a missing
    snapshot; a duplicate delivery of a published media; the sweep taking an expired row and
    its objects; the sweep leaving a published one alone. Run them with
    `cargo test --test media_worker -- --ignored`.

  Four defects in the block below, fixed in what was written:

  1. **`forget_owner` could not work.** `media.owner_user_id` is `ON DELETE RESTRICT`, so
     `DELETE FROM users` is refused by the database while that account still owns a media
     row — which is every test that got as far as creating one. The helper deletes the
     objects, then the rows, then the account.
  2. **Nothing cleaned the bucket.** The published variants stayed under
     `anakmobil/media/{id}/` in a bucket the owner pays for and which holds real user photos.
     A `scoped` harness modelled on `media_objects.rs`'s runs each body in `tokio::spawn` so
     the cleanup happens **even when an assertion panicked**, then re-raises the panic
     unchanged.
  3. **The EXIF assertion was for a JPEG** — `FF D8 FF E1`, an APP1 segment. Its WebP
     replacement is a stronger claim, not a cruder one: libwebp's simple encoder writes a bare
     `RIFF/WEBP/VP8 `, and EXIF or XMP can only live in the **extended** format, which starts
     `VP8X` and names its chunks. So the file's own header proves the absence.
  4. `media_repo::find` → `find_unscoped`, and the `world!` macro's panic message said `S3_*`
     where the keys are `CLOUDFLARE_R2_*`.

`apps/api/crates/runtime/tests/media_worker.rs`, **as planned, not as built**:

```rust
//! Processing, against a real Postgres and a real object store.
//!
//! Fixtures are real encoded images, generated in the test rather than checked in: a
//! header-shaped fixture would pass `complete` and fail here, which is the least useful
//! place for a fixture to be wrong.

#![expect(
    clippy::expect_used,
    reason = "test helpers abort rather than propagate"
)]

use anakmobil_runtime::adapter::objects::Objects;
use anakmobil_runtime::adapter::postgres::media_repo::{self, MediaState, NewMedia};
use anakmobil_runtime::platform::config::Config;
use anakmobil_runtime::usecase::media_worker;
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

macro_rules! world {
    () => {{
        let Ok(database_url) = std::env::var("DATABASE_URL") else {
            assert!(
                std::env::var("AM_SKIP_INTEGRATION").is_ok(),
                "DATABASE_URL is unset. Run `make be-test`, which loads .env."
            );
            eprintln!("SKIPPED: AM_SKIP_INTEGRATION is set");
            return;
        };
        let Ok(config) = Config::from_env() else {
            panic!("the S3_* keys are missing. Add the block from .env.example to .env.");
        };
        let Ok(pool) = anakmobil_runtime::adapter::postgres::connect(&database_url) else {
            panic!("DATABASE_URL is set but unusable.");
        };
        if anakmobil_runtime::adapter::postgres::migrate::run(&pool)
            .await
            .is_err()
        {
            panic!("could not migrate the test database. Is Postgres running? `make db-up`.");
        }
        (pool, Objects::new(&config))
    }};
}

/// A real JPEG of the given size.
fn a_photo(width: u32, height: u32) -> Vec<u8> {
    let image = image::DynamicImage::new_rgb8(width, height);
    let mut out = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut out, image::ImageFormat::Jpeg)
        .expect("encoding a fixture");
    out.into_inner()
}

async fn an_owner(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query!(
        "INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'x')",
        id,
        format!("worker-{id}@example.com"),
    )
    .execute(&mut *conn)
    .await
    .expect("creating an owner");
    id
}

/// A media row in `processing`, with its snapshot in place — everything `complete` leaves
/// behind.
async fn a_snapshot(pool: &PgPool, objects: &Objects, owner: Uuid, bytes: &[u8]) -> Uuid {
    let id = Uuid::now_v7();
    let mut conn = pool.acquire().await.expect("a connection");
    media_repo::insert_pending(
        &mut conn,
        id,
        &NewMedia {
            owner_user_id: owner,
            mime: "image/jpeg",
            byte_size: bytes.len() as i64,
        },
        Duration::from_secs(3_600),
    )
    .await
    .expect("reserving");
    media_repo::begin_processing(
        &mut conn,
        id,
        "image/jpeg",
        bytes.len() as i64,
        Duration::from_secs(3_600),
    )
    .await
    .expect("beginning");
    drop(conn);

    objects
        .put(&Objects::staging_key(id), "image/jpeg", bytes.to_vec())
        .await
        .expect("staging");
    objects
        .put(&Objects::processing_key(id), "image/jpeg", bytes.to_vec())
        .await
        .expect("snapshotting");
    id
}

async fn forget_owner(pool: &PgPool, owner: Uuid) {
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query!("DELETE FROM users WHERE id = $1", owner)
        .execute(&mut *conn)
        .await
        .expect("cleaning up");
}

#[tokio::test]
async fn processing_publishes_three_variants_and_removes_what_it_read() {
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, &a_photo(2_000, 1_000)).await;

    media_worker::process(&pool, &objects, id)
        .await
        .expect("processing");

    let mut conn = pool.acquire().await.expect("a connection");
    let media = media_repo::find(&mut conn, id)
        .await
        .expect("finding")
        .expect("the row");
    assert_eq!(media.state, MediaState::Ready);
    assert_eq!(media.width, Some(2_000));
    assert_eq!(media.height, Some(1_000));
    assert_eq!(media.variants, vec!["lg", "md", "thumb"]);
    drop(conn);

    // AC4, for the file that is STORED and not only the one that is served: neither the
    // client's own bytes nor the snapshot survives.
    assert!(objects.get(&Objects::staging_key(id)).await.is_err());
    assert!(objects.get(&Objects::processing_key(id)).await.is_err());

    // Every variant is a real, decodable JPEG, fitted inside its edge with the aspect
    // ratio kept.
    for (name, edge) in [("lg", 1_600), ("md", 800), ("thumb", 320)] {
        let bytes = objects
            .get(&Objects::variant_key(id, name))
            .await
            .expect("reading a variant");
        let decoded = image::load_from_memory(&bytes).expect("a decodable variant");
        assert!(decoded.width() <= edge && decoded.height() <= edge, "{name}");
        assert_eq!(decoded.width(), edge, "{name} was not fitted to its edge");
        assert_eq!(decoded.height(), edge / 2, "{name} lost its aspect ratio");
    }

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn the_published_file_carries_no_metadata_at_all() {
    // AC4. Asserted structurally rather than by parsing EXIF: the JPEG the encoder writes
    // has no APP1 segment, because it writes only what it was handed. A future encoder
    // change that started emitting one would redden this.
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, &a_photo(600, 400)).await;

    media_worker::process(&pool, &objects, id)
        .await
        .expect("processing");

    let bytes = objects
        .get(&Objects::variant_key(id, "lg"))
        .await
        .expect("reading a variant");
    // A JPEG carrying EXIF opens `FF D8 FF E1` -- SOI immediately followed by APP1. This
    // checks the four bytes where such a segment has to be, rather than scanning the whole
    // file for a marker pair that also occurs inside compressed data.
    assert_eq!(&bytes[..2], &[0xFF, 0xD8], "not a JPEG at all");
    assert_ne!(
        &bytes[..4],
        &[0xFF, 0xD8, 0xFF, 0xE1],
        "the published file opens with an APP1 segment, which is where EXIF lives"
    );

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_small_image_is_never_upscaled() {
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, &a_photo(120, 90)).await;

    media_worker::process(&pool, &objects, id)
        .await
        .expect("processing");

    for name in ["lg", "md", "thumb"] {
        let bytes = objects
            .get(&Objects::variant_key(id, name))
            .await
            .expect("reading a variant");
        let decoded = image::load_from_memory(&bytes).expect("decodable");
        assert_eq!((decoded.width(), decoded.height()), (120, 90), "{name}");
    }

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn reprocessing_overwrites_the_same_keys_and_leaves_no_orphans() {
    // AC3, and the half that overwriting alone does not cover. The row is put back into
    // `processing` carrying a variant set that includes one this build no longer
    // publishes; the reprocess must delete it.
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, &a_photo(1_000, 1_000)).await;

    media_worker::process(&pool, &objects, id)
        .await
        .expect("processing");

    // A variant from an imagined earlier release, recorded and present.
    objects
        .put(
            &Objects::variant_key(id, "xl"),
            "image/jpeg",
            a_photo(50, 50),
        )
        .await
        .expect("writing a legacy variant");
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query!(
        "UPDATE media SET state = 'processing', \
         variants = ARRAY['lg','md','thumb','xl'], \
         pending_expires_at = now() + interval '1 hour' WHERE id = $1",
        id
    )
    .execute(&mut *conn)
    .await
    .expect("rewinding");
    drop(conn);
    objects
        .put(
            &Objects::processing_key(id),
            "image/jpeg",
            a_photo(1_000, 1_000),
        )
        .await
        .expect("restoring the snapshot");

    media_worker::process(&pool, &objects, id)
        .await
        .expect("reprocessing");

    assert!(
        objects.get(&Objects::variant_key(id, "xl")).await.is_err(),
        "a variant the new set does not publish was left behind"
    );
    for name in ["lg", "md", "thumb"] {
        assert!(objects.get(&Objects::variant_key(id, name)).await.is_ok());
    }

    let mut conn = pool.acquire().await.expect("a connection");
    let media = media_repo::find(&mut conn, id)
        .await
        .expect("finding")
        .expect("the row");
    assert_eq!(media.variants, vec!["lg", "md", "thumb"]);
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_file_that_is_not_an_image_fails_permanently_and_marks_the_media() {
    // Spec §7: a content failure will fail identically every time, so retrying it eleven
    // times wastes the worker and delays every other job on the way to the same
    // dead-letter.
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, b"%PDF-1.7\nnot an image").await;

    let outcome = media_worker::process(&pool, &objects, id).await;
    assert!(
        matches!(
            outcome,
            Err(anakmobil_runtime::usecase::jobs::JobFailure::Permanent(_))
        ),
        "got {outcome:?}"
    );

    let mut conn = pool.acquire().await.expect("a connection");
    let media = media_repo::find(&mut conn, id)
        .await
        .expect("finding")
        .expect("the row");
    assert_eq!(
        media.state,
        MediaState::Failed,
        "the client would poll `processing` for an hour"
    );
    drop(conn);

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_missing_snapshot_fails_permanently_rather_than_retrying_for_twenty_minutes() {
    // Spec §9's third row: the lifecycle rule won the race. There is nothing to process
    // and there never will be.
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, &a_photo(100, 100)).await;
    objects
        .delete(&Objects::processing_key(id))
        .await
        .expect("removing the snapshot");

    let outcome = media_worker::process(&pool, &objects, id).await;
    assert!(matches!(
        outcome,
        Err(anakmobil_runtime::usecase::jobs::JobFailure::Permanent(_))
    ));

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn processing_an_already_published_media_is_a_no_op_that_still_tidies_up() {
    // The retry path for a run that published everything and then failed to delete its
    // inputs. Without it, a transient failure at the very last step would leave the
    // snapshot behind forever -- and `media/` has no lifecycle rule.
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, &a_photo(300, 300)).await;

    media_worker::process(&pool, &objects, id)
        .await
        .expect("processing");
    objects
        .put(&Objects::processing_key(id), "image/jpeg", a_photo(10, 10))
        .await
        .expect("leaving an input behind");

    media_worker::process(&pool, &objects, id)
        .await
        .expect("processing again");
    assert!(objects.get(&Objects::processing_key(id)).await.is_err());

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn the_sweep_removes_an_expired_row_and_everything_it_left_in_storage() {
    // AC5, end to end. The row is backdated rather than waited for; the objects are real.
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = Uuid::now_v7();

    let mut conn = pool.acquire().await.expect("a connection");
    media_repo::insert_pending(
        &mut conn,
        id,
        &NewMedia {
            owner_user_id: owner,
            mime: "image/jpeg",
            byte_size: 10,
        },
        Duration::from_secs(0),
    )
    .await
    .expect("reserving");
    drop(conn);

    objects
        .put(&Objects::staging_key(id), "image/jpeg", a_photo(10, 10))
        .await
        .expect("staging");

    media_worker::cleanup(&pool, &objects)
        .await
        .expect("sweeping");

    let mut conn = pool.acquire().await.expect("a connection");
    assert!(
        media_repo::find(&mut conn, id)
            .await
            .expect("finding")
            .is_none(),
        "an expired row survived the sweep"
    );
    drop(conn);
    assert!(
        objects.get(&Objects::staging_key(id)).await.is_err(),
        "the half-finished object survived the sweep"
    );

    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn the_sweep_never_touches_a_published_media() {
    let (pool, objects) = world!();
    let owner = an_owner(&pool).await;
    let id = a_snapshot(&pool, &objects, owner, &a_photo(200, 200)).await;
    media_worker::process(&pool, &objects, id)
        .await
        .expect("processing");

    media_worker::cleanup(&pool, &objects)
        .await
        .expect("sweeping");

    let mut conn = pool.acquire().await.expect("a connection");
    assert!(media_repo::find(&mut conn, id)
        .await
        .expect("finding")
        .is_some());
    drop(conn);
    assert!(objects.get(&Objects::variant_key(id, "lg")).await.is_ok());

    forget_owner(&pool, owner).await;
}
```

**`the_sweep_removes_an_expired_row_and_everything_it_left_in_storage` reads rows other
tests may have created**, because the sweep is global by construction. It asserts on its
own row's absence rather than on a count, which is what keeps it honest when the suite
runs beside itself.

~~**`the_published_file_carries_no_metadata_at_all`'s APP1 scan is deliberately crude.**~~
**Moot, and its replacement is not crude.** APP1 is a JPEG segment and the variants are WebP.
`a_published_variant_carries_no_metadata_at_all` — a unit test now, so it runs in CI — asserts
the container is `RIFF`/`WEBP`/`VP8 `, the *simple* lossy form, and that neither `EXIF` nor
`XMP ` appears anywhere in the file. EXIF and XMP can only live in the extended `VP8X` form,
so the header alone proves the absence, without an EXIF parser and without a marker scan that
could false-positive inside compressed data.

- [x] **Step 3: Run it**

```bash
make db-up && make be-test
```

**Result: `TEST_EXIT=0`, workspace-wide.** `tests/media_worker.rs` reports **7 ignored** —
by design, see Step 2 — and its 9 CI-gated unit siblings run inside the lib suite's
**215 passed** (206 pre-existing + 9). The ignored suite was then run for real against R2 and
Postgres: `cargo test --test media_worker -- --ignored` → **7 passed, 0 failed, 25.51s**.

**`cleanup` is global and running that suite sweeps the development database**, whoever
created the expired rows. The sweep tests assert on their own row rather than on a count,
which is what keeps them honest, but the module doc says this out loud so nobody discovers
it by losing another suite's fixtures.

- [x] **Step 4: Measure the decode budget against a real photo**

Measured on a **release** build — a debug build is roughly fifty times slower and would have
produced a number that meant nothing. The source is `packages/assets/img/hero.png`, real
photographic data, resized to the two larger sizes and re-encoded as JPEG so the decode path
sees what a phone actually uploads:

| Input | Decode | Whole render (decode + 3 resizes + 3 encodes) | `lg` | `md` | `thumb` |
|---|---|---|---|---|---|
| hero.png, 1 672 × 941 (1.6 MP) | 9 ms | **149 ms** | 52 744 B | 17 062 B | 3 964 B |
| synthetic phone photo, 4 032 × 3 024 (12.2 MP) | 22 ms | **397 ms** | 66 286 B | 22 280 B | 4 888 B |
| policy maximum, 6 000 × 4 000 (24.0 MP) | 35 ms | **594 ms** | 61 084 B | 19 540 B | 4 398 B |

**The plan expected one to three seconds; the real figure at the policy maximum is 0.6 s.**
`DECODE_BUDGET` of 30 s therefore has roughly **fifty times** the headroom it needs, and the
`DECODE_BUDGET < LEASE < PROCESSING_TTL` chain in the Global Constraints holds with room to
spare. No number is raised.

Worth keeping visible: **a variant is ~50 KB.** The largest of the nine measurements is
66 KB against a `MAX_VARIANT_BYTES` of 4 MiB, so that bound is a pathology detector and not
a working limit either.

- [x] **Step 5: Full gate**

```bash
make be-check && make be-sqlx-check
```

**`be-prepare` was NOT a no-op, and the claim below was wrong.** The module adds no query —
that part was right — but the *test file* does: `SELECT id, variants FROM media WHERE
owner_user_id = $1` and the reprocess test's `UPDATE media SET state = 'processing' …`. sqlx's
macros are compiled in test targets too (`cargo sqlx prepare … -- --all-targets`), so a task
that adds a test with a raw query owes `be-prepare` exactly as a task that adds a repository
function does. Three new cache entries were written — those two, plus one of Task 5's
in-flight queries that the workspace-wide prepare picked up. **No entry was deleted**,
checked against `git status` immediately afterwards, which was the concurrency risk worth
watching with Task 5 running.

**Acceptance criteria:**
1. `processing_publishes_three_variants_and_removes_what_it_read` passes, and both the
   staging object and the snapshot are gone afterwards. **Serves AC4 for the stored file**,
   which is the half a design keeping an `orig` would have failed.
2. The heavy work runs in `spawn_blocking` under `tokio::time::timeout`, and the
   doc comment says plainly that the timeout does not cancel the thread. **Serves AC2.**
3. `reprocessing_overwrites_the_same_keys_and_leaves_no_orphans` passes, including the
   `xl` deletion. **Serves AC3**, and it is the only test that covers the half overwriting
   does not.
4. `a_file_that_is_not_an_image_fails_permanently_and_takes_its_originals_with_it`
   (renamed) passes with `Permanent`, the row reaches `failed`, **and both input objects are
   gone**. Serves spec §7 and closes the gap this plan found in §9's state table — plus the
   one this task found in the plan: a thirty-day retention on the ROW was leaving a
   geotagged original in a public bucket for thirty days.
5. `the_sweep_removes_an_expired_row_and_everything_it_left_in_storage` passes. **Serves
   AC5.**
6. `image::Limits` is set for width, height, and allocation — not defaulted. The default
   has **no** dimension limit at all.
7. No `JobFailure` message is built from an SDK or transport error's `Display`. **Verified
   by grep**: the module constructs a `JobFailure` in exactly two places, `transient` and
   `permanent`, and every one of the eighteen call sites passes a string literal, the
   `DB_UNREACHABLE` const, or a `String` built from `Rejection`'s own `Display` and two
   literals. `presign`, `upload_url`, `public_url`, and `X-Amz` appear nowhere in the module.
8. The decode budget has been measured against one real photo, and the number reported —
   **594 ms at the policy maximum of 24 megapixels**, against a 30-second budget. See Step 4.
9. **(added)** The half of this task that needs no object store is gated in CI. Nine unit
   tests inside the module cover `render` and `keys_of`; only the seven that genuinely touch
   R2 and Postgres are `#[ignore]`d.

---

## Task 8: Register the kinds, wire the worker, and write it down

**Files:**
- Modify: `apps/api/crates/runtime/src/lib.rs` — `dispatch`, `run_worker`'s handler,
  `media-cleanup`, the usage line
- Modify: `apps/api/crates/runtime/src/usecase/media.rs` — `MEDIA_CLEANUP_KIND`,
  `CLEANUP_EFFECT_KEY`
- Modify: `apps/api/crates/runtime/tests/media_flow.rs` — the end-to-end test and job
  cleanup
- Modify: `apps/api/CLAUDE.md` — a "Media and object storage" section
- Modify: `README.md` — MinIO, if it names the local services

**Interfaces:**
- Consumes: Task 6's `MEDIA_PROCESS_KIND` and payload shape, Task 7's `process` and
  `cleanup`, AM-358's `usecase::jobs::run` and `job_repo::enqueue` unchanged.
- Produces:
  ```rust
  pub async fn dispatch(pool: &PgPool, objects: &Objects, job: Job) -> JobOutcome;
  pub const MEDIA_CLEANUP_KIND: &str = "media.cleanup";
  pub const CLEANUP_EFFECT_KEY: &str = "media.cleanup:all";
  ```
  `dispatch` becomes **public** so an integration test can drive the real routing rather
  than a copy of it. `lib.rs`'s own module doc already blesses this: a type that exists
  before its first external caller is public API rather than dead code.

**Serialised on Tasks 6 and 7**, and on Task 3 for `lib.rs`. This is the last task and it
is the one that makes the previous seven a pipeline rather than seven parts.

**TDD: no** — this is wiring, and its correctness is that a photo comes out the other
end. What is written first is the one thing here that is pure: `plan`, which turns a job
into a unit of work and is where an unknown kind and an unreadable payload both become
permanent failures. AM-358's own ledger recorded that the unknown-kind classification had
**no automated pin at all** until a review found it; this keeps the pin and extends it.

**Big O:** `plan` is `O(1)` — two string comparisons and one UUID parse. The dispatcher
adds nothing to the handlers it calls.

**Minimality:**
- `media-cleanup` is a CLI command that **enqueues** rather than sweeping inline. Two
  reasons and both are real: object deletion is network I/O that fails transiently, and
  the queue already owns retry, backoff, and dead-lettering; and AC2's spirit is that
  heavy or failure-prone work runs in the worker. The command itself is eight lines beside
  `queue-stats`, which is the precedent.
- No scheduler, no in-process timer, no `LISTEN`/`NOTIFY`. AM-358 rules out distributed
  cron explicitly, and whatever schedules things in production runs this command the way
  it would run any other. A constant `effect_key` means running it twice while one is
  still queued is a no-op — the queue's own partial unique index doing the work a lock
  would otherwise need to.
- `dispatch` is a `match` on two constants. No registry, no `HashMap<&str, Box<dyn Fn>>`,
  no trait object. Two kinds.

```
# Rust quality gate — write compliant from the first commit (NO Sonar; clippy is the gate)

- clippy::too_many_arguments — ≤7 params (aim ≤5); past that, a params struct / builder.
- clippy::cognitive_complexity — extract named helpers; early-return `?`; flatten with `let ... else`.
- NO `.unwrap()` / `.expect()` / `panic!` / `todo!()` on production paths — deny clippy::unwrap_used +
  clippy::expect_used on non-test code; return `Result` + `?` / `ok_or_else` / `unwrap_or_default`.
  (Tests MAY unwrap/expect freely — the deny is #[cfg(test)]-exempt.)
- Duplicated string literal ≥3× → a module-level `const`.
- `#![forbid(unsafe_code)]` (domain + crate-wide unless a justified, `// SAFETY:`-documented exception).
- Errors: thiserror enums in domain/library; anyhow only at the app/bin boundary; `#[from]` + `.context()`;
  never `let _ = fallible();` (swallowed Result) — handle or `?`. Map domain→HTTP at ONE `IntoResponse` choke point.
- Async: never hold a std::sync::Mutex guard across `.await` (use tokio::sync::Mutex); never block the runtime
  (no std::thread::sleep / sync I/O / heavy CPU in async — use tokio::task::spawn_blocking or rayon); never drop a
  JoinHandle whose error matters; bound fan-out with tokio::sync::Semaphore(n).
- sqlx: parameterized (`$1`) or query!/query_as! macros — never `format!` into SQL.
- Verify before "done": make be-fmt → make be-lint → make be-test → make be-boundary → make be-prepare (when a
  query changed) → make be-sqlx-check.

When fixing one instance of a rule, scan sibling files for the same shape and fix-forward.
When reviewing, check the diff against this list BEFORE marking it compliant.
```

- [ ] **Step 1: Write the failing unit tests for the routing**

In `lib.rs`'s existing `mod tests`, replace
`an_unknown_kind_dead_letters_rather_than_retrying` with three tests that need neither a
database nor a configuration:

```rust
    fn a_job(kind: &str, payload: serde_json::Value) -> usecase::jobs::Job {
        usecase::jobs::Job {
            id: uuid::Uuid::now_v7(),
            kind: kind.to_owned(),
            payload,
            effect_key: None,
            attempts: 1,
            max_attempts: 8,
        }
    }

    #[test]
    fn an_unknown_kind_dead_letters_rather_than_retrying() {
        // AC3 of AM-358, kept. A Transient classification here would retry eight times
        // over ~21 minutes with every real job queued behind it waiting, to reach the same
        // dead-letter. A build that does not know a kind will not learn it by waiting.
        let planned = plan(&a_job("nope", serde_json::json!({})));
        assert!(matches!(
            planned,
            Err(usecase::jobs::JobFailure::Permanent(_))
        ));
    }

    #[test]
    fn a_media_job_with_no_readable_id_dead_letters() {
        // The payload is written by this server, so a malformed one means a deploy
        // mismatch or a hand-inserted row -- neither of which a retry fixes.
        for payload in [
            serde_json::json!({}),
            serde_json::json!({ "media_id": "not-a-uuid" }),
            serde_json::json!({ "media_id": 7 }),
        ] {
            let planned = plan(&a_job(usecase::media::MEDIA_PROCESS_KIND, payload));
            assert!(
                matches!(planned, Err(usecase::jobs::JobFailure::Permanent(_))),
                "an unreadable payload must not retry"
            );
        }
    }

    #[test]
    fn both_media_kinds_are_routed() {
        let id = uuid::Uuid::now_v7();
        assert!(matches!(
            plan(&a_job(
                usecase::media::MEDIA_PROCESS_KIND,
                serde_json::json!({ "media_id": id })
            )),
            Ok(Work::Process(found)) if found == id
        ));
        assert!(matches!(
            plan(&a_job(usecase::media::MEDIA_CLEANUP_KIND, serde_json::json!({}))),
            Ok(Work::Cleanup)
        ));
    }

    #[test]
    fn media_cleanup_is_not_a_process_role() {
        // Same prohibition as `grant-admin` and `queue-stats`. `Role` is what the process
        // IS; this queues one job and exits.
        let err = Role::parse(Some(MEDIA_CLEANUP)).unwrap_err();
        assert!(err.contains("unknown role"));
    }
```

and extend `the_usage_line_names_every_way_to_start_this_binary` with
`assert!(err.contains(MEDIA_CLEANUP));`.

Run: `cd apps/api && SQLX_OFFLINE=true cargo test -p anakmobil-runtime --lib` → expected:
`cannot find function 'plan' in this scope`. That is the red.

- [ ] **Step 2: Add the cleanup kind**

In `usecase/media.rs`, beside `MEDIA_PROCESS_KIND`:

```rust
/// The sweep's job kind.
///
/// Its enqueuer is the `media-cleanup` command rather than an endpoint, and the name still
/// lives here so both kinds are read in one place.
pub const MEDIA_CLEANUP_KIND: &str = "media.cleanup";

/// The sweep's effect key, and it is a constant on purpose.
///
/// `jobs_one_live_per_effect` is unique over the queued and leased states, so a second
/// `media-cleanup` while one is still waiting is a no-op — one sweep in flight at a time,
/// enforced by an index rather than by a lock somebody has to remember to take. It carries
/// the `<kind-prefix>:<id>` shape `apps/api/CLAUDE.md` requires even though there is only
/// ever one of these; a bare `media.cleanup` would sit in the same key space as nothing
/// else today and in the same key space as a mistake tomorrow.
pub const CLEANUP_EFFECT_KEY: &str = "media.cleanup:all";
```

- [ ] **Step 3: Write the dispatcher**

Replace `lib.rs`'s `dispatch`:

```rust
/// What a job asks this build to do.
#[derive(Debug, PartialEq, Eq)]
enum Work {
    Process(uuid::Uuid),
    Cleanup,
}

/// Read a job, without doing any of it.
///
/// Pure, and separated from [`dispatch`] for one reason: both failures it can produce are
/// **permanent**, both are worth a test, and neither should need a database or an object
/// store to assert. AM-358's ledger recorded that the unknown-kind classification had no
/// automated pin at all until a review found it — only a manual run caught it, and a
/// manual step is not a gate.
///
/// The payload is read for one field and never logged. It carries a media id today and
/// something private tomorrow.
fn plan(job: &usecase::jobs::Job) -> Result<Work, usecase::jobs::JobFailure> {
    match job.kind.as_str() {
        usecase::media::MEDIA_PROCESS_KIND => job
            .payload
            .get("media_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| raw.parse().ok())
            .map(Work::Process)
            .ok_or_else(|| {
                usecase::jobs::JobFailure::Permanent(
                    "the payload carries no readable media_id".to_owned(),
                )
            }),
        usecase::media::MEDIA_CLEANUP_KIND => Ok(Work::Cleanup),
        other => Err(usecase::jobs::JobFailure::Permanent(format!(
            "unknown job kind `{other}`"
        ))),
    }
}

/// Every job kind this build knows how to run.
///
/// Public so an integration test can drive the real routing rather than a copy of it.
///
/// The job's kind is logged by the loop that calls this; its payload never is.
///
/// # Errors
///
/// Whatever the handler reports, or a permanent failure for a kind or payload this build
/// cannot read.
pub async fn dispatch(
    pool: &sqlx::PgPool,
    objects: &adapter::objects::Objects,
    job: usecase::jobs::Job,
) -> usecase::jobs::JobOutcome {
    match plan(&job)? {
        Work::Process(media_id) => usecase::media_worker::process(pool, objects, media_id).await,
        Work::Cleanup => usecase::media_worker::cleanup(pool, objects).await,
    }
}
```

- [ ] **Step 4: Wire the worker loop**

`run_worker`, replacing the `usecase::jobs::run(&pool, dispatch, …)` line:

```rust
    let objects = adapter::objects::Objects::new(config);

    // A closure that clones per call rather than borrowing. `run`'s `H: Fn(Job) -> Fut`
    // has no lifetime relating the future to the closure, so a future that BORROWED these
    // would not satisfy it; both clones are refcount bumps.
    let handle = {
        let pool = pool.clone();
        move |job| {
            let pool = pool.clone();
            let objects = objects.clone();
            async move { dispatch(&pool, &objects, job).await }
        }
    };

    usecase::jobs::run(&pool, handle, shutdown::signal_received()).await;
```

If the compiler cannot infer the closure's argument, annotate it
`move |job: usecase::jobs::Job|`.

- [ ] **Step 5: Add the `media-cleanup` command**

Beside `QUEUE_STATS` in `lib.rs`:

```rust
/// The third command that is not a process role.
///
/// Queues one sweep and exits. Shell access rather than an admin session, the same
/// argument `grant-admin` and `queue-stats` make: this is an operator's instruction about
/// the platform, not a person's request about their own data.
///
/// It enqueues rather than sweeping inline. Deleting objects is network I/O that fails
/// transiently, and the queue already owns retry, backoff, and dead-lettering; doing it
/// here would mean writing a second retry loop inside a command with no lease.
const MEDIA_CLEANUP: &str = "media-cleanup";
```

the usage line:

```rust
    const USAGE: &'static str = "usage: anakmobil <web|worker|migrate>\n       \
                                 anakmobil grant-admin <email>\n       \
                                 anakmobil queue-stats\n       \
                                 anakmobil media-cleanup";
```

the hand-match in `run`, after the `QUEUE_STATS` one:

```rust
    if command.as_deref() == Some(MEDIA_CLEANUP) {
        let config = Config::from_env()?;
        logging::init(config.app_env, &config.log_level)?;
        return run_media_cleanup(&config).await;
    }
```

and the function, beside `run_queue_stats`:

```rust
/// Queue one media cleanup sweep and exit.
///
/// A constant effect key means a second call while one is still queued or leased answers
/// "already queued" rather than piling up — the queue's partial unique index doing the
/// work a lock would otherwise need to.
async fn run_media_cleanup(config: &Config) -> anyhow::Result<()> {
    let pool = adapter::postgres::connect(config.database_url.expose())?;
    let mut conn = pool.acquire().await?;
    let queued = adapter::postgres::job_repo::enqueue(
        &mut conn,
        &adapter::postgres::job_repo::NewJob {
            kind: usecase::media::MEDIA_CLEANUP_KIND,
            payload: &serde_json::json!({}),
            effect_key: Some(usecase::media::CLEANUP_EFFECT_KEY),
        },
    )
    .await?;
    drop(conn);

    match queued {
        Some(id) => println!("queued: {id}"),
        None => println!("no change: a cleanup is already queued"),
    }

    pool.close().await;
    Ok(())
}
```

Run the unit tests: `cd apps/api && SQLX_OFFLINE=true cargo test -p anakmobil-runtime --lib`
→ expected: green, including the four new ones.

- [ ] **Step 6: The end-to-end test**

Append to `tests/media_flow.rs`. It drives the **real** `dispatch`, so the routing, the
payload shape, and the handler are all exercised together:

```rust
#[tokio::test]
async fn a_photo_goes_from_a_phone_to_three_public_urls() {
    // The whole ticket in one test. Reserve, upload straight to storage, complete, let the
    // real dispatcher run the queued job, and read the photo back through a signed URL.
    let (app, pool) = app!();
    let Ok(config) = Config::from_env() else {
        panic!("the S3_* keys are missing.");
    };
    let objects = Objects::new(&config);
    let (token, _) = a_signed_in_person(&app).await;

    let photo = a_photo(1_200, 900);
    let id = an_uploaded_file(&app, token.as_str(), &photo).await;
    let accepted = send(
        &app,
        "POST",
        &format!("/media/{id}/complete"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(accepted.status(), StatusCode::ACCEPTED);

    // The queued job, run through the same `dispatch` the worker role uses. The loop
    // itself -- claim, lease, settle -- is AM-358's and is tested there; running it here
    // would claim jobs belonging to `job_queue.rs`, which is a different binary and
    // therefore a different process that its file-local mutex cannot see.
    let media_id: uuid::Uuid = id.parse().expect("a uuid");
    let job = anakmobil_runtime::usecase::jobs::Job {
        id: uuid::Uuid::now_v7(),
        kind: anakmobil_runtime::usecase::media::MEDIA_PROCESS_KIND.to_owned(),
        payload: json!({ "media_id": media_id }),
        effect_key: None,
        attempts: 1,
        max_attempts: 8,
    };
    anakmobil_runtime::dispatch(&pool, &objects, job)
        .await
        .expect("processing");

    let seen = json(send(&app, "GET", &format!("/media/{id}"), None, Some(token.as_str())).await).await;
    assert_eq!(seen["data"]["state"], "ready");
    assert_eq!(seen["data"]["width"], 1_200);
    assert_eq!(seen["data"]["height"], 900);

    let variants = seen["data"]["variants"]
        .as_array()
        .expect("variants")
        .clone();
    assert_eq!(variants.len(), 3);

    for variant in variants {
        let url = variant["url"].as_str().expect("a url");
        let fetched = reqwest::get(url).await.expect("reading a variant");
        assert!(
            fetched.status().is_success(),
            "{} did not fetch: {}",
            variant["name"],
            fetched.status()
        );
        let bytes = fetched.bytes().await.expect("body");
        image::load_from_memory(&bytes).expect("a decodable image");
    }

    forget_jobs_for(&pool, &id).await;
}
```

`a_photo` is already in this file from Task 5. One more helper joins it:

```rust
/// Remove the queue rows this test created.
///
/// The `jobs` table is shared with `tests/job_queue.rs`, which runs as a SEPARATE BINARY
/// and therefore a separate process — its file-local mutex cannot see this one. Nothing
/// here claims a job, so the two cannot collide over a lease; leaving rows behind would
/// still be leaving somebody else's fixtures dirty.
async fn forget_jobs_for(pool: &sqlx::PgPool, media_id: &str) {
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query("DELETE FROM jobs WHERE effect_key = $1")
        .bind(format!("media.process:{media_id}"))
        .execute(&mut *conn)
        .await
        .expect("cleaning up");
}
```

and a `forget_jobs_for` call at the end of every test in this file that reaches
`complete` — `completing_takes_a_snapshot_and_queues_exactly_one_job`,
`completing_twice_does_not_queue_a_second_job`, and
`a_swap_after_completing_cannot_reach_the_snapshot`.

- [ ] **Step 7: Run the whole suite**

```bash
make db-up && make be-test
```

Expected: everything green. `tests/media_flow.rs` now runs **13 tests**,
`tests/media_worker.rs` **9**, `tests/media_objects.rs` **9**, `tests/media_repo.rs`
**9**, and `tests/job_queue.rs` still **12**. **Read the per-file counts**, not just the
total: a suite that reports 0.00s executed nothing.

- [ ] **Step 8: Run the worker by hand, and read what it says**

This is the step the test above deliberately does not cover — the closure in `run_worker`,
the claim, the settle, and the log lines an operator will actually read.

```bash
make db-up
make be-web        # one terminal
make be-worker     # another
```

Reserve and upload a real photo through `curl` as in Task 5's Step 9, call `complete`,
and watch the worker terminal.

Expected, in order: `worker loop started` with a uuid, then within a second or two
`media published` carrying `media`, `width`, `height`, and `variants=3` — and **no line
containing a payload, a signature, or an `X-Amz-` anything**. Then `GET /media/{id}` and
open one of the returned URLs in a browser: the photo renders.

Then the sweep:

```bash
cd apps/api && cargo run --bin anakmobil -- media-cleanup
```

Expected: `queued: <uuid>`, then a second run prints `no change: a cleanup is already
queued` while the first is still waiting, and the worker logs `media cleanup swept expired
uploads` with a row count. **Both lines matter**: the second is the effect key doing its
job, and it is the only place in this plan where that property is visible.

Use `make be-worker` and the make targets — a bare `cargo run` from a shell without
`SQLX_OFFLINE=true` fails with `the trait bound Uuid: From<Option<Uuid>> is not satisfied`
in `vehicle_repo.rs`, which looks like a defect in code nobody touched and is not one.

- [ ] **Step 9: Write the contract into `apps/api/CLAUDE.md`**

A fresh agent reads that file, not this plan. Insert a section between `## The job queue`
and `## Authentication`:

````markdown
## Media and object storage

One bucket, three prefixes, three lifetimes:

```text
anakmobil/staging/{media_id}                 the client's own bytes, written by a presigned PUT
anakmobil/processing/{media_id}              an immutable snapshot the worker reads
anakmobil/media/{media_id}/{variant}.webp    what is served; variant ∈ {lg, md, thumb}
```

**The upload never passes through the web process.** `POST /media` mints a presigned PUT,
the client uploads straight to R2, and `POST /media/{id}/complete` verifies it. The most
`complete` ever reads is sixteen bytes — enough for the magic numbers.

**Re-encoding IS the metadata strip.** The worker decodes the snapshot and re-encodes it;
the encoder writes no EXIF, so there is no separate strip step and no metadata library to
keep current. Both inputs are deleted afterwards, so **nothing that survives processing is
the client's original bytes** — which is what makes the privacy property true for the file
that is *stored* and not only for the one that is served. A photo taken in its owner's
driveway carries the coordinates of their house.

**REVERSED BY THE OWNER, 2026-08-22. The variants are LOSSY WebP.** This paragraph used to
say they were JPEG "and that is a constraint rather than a preference", because `image` 0.25
can only write *lossless* WebP and lossless WebP of a photograph is routinely larger than the
JPEG it came from. **That reasoning was correct for the dependency it had**, and it is why the
change needed a new crate rather than a one-line swap.

The owner asked for WebP to keep storage small, so the format was measured rather than argued —
`packages/assets/img/hero.png`, 1672x941, resized:

| Longest edge | JPEG q82 | WebP q80 (lossy) | WebP lossless |
|---|---|---|---|
| 1600 px | 158,702 | **52,744 (-66.8%)** | 1,289,462 (**+712.5%**) |
| 800 px | 44,204 | **17,062 (-61.4%)** | 312,430 (+606.8%) |
| 320 px | 9,376 | **3,964 (-57.7%)** | 49,054 (+423.2%) |

So the owner's instinct was right by a wider margin than expected, **and** encoding WebP
through `image` would have grown storage by 712% — the exact opposite of the goal. Delivered
with `webp = { version = "0.3.1", features = ["image"] }`, which vendors libwebp through `cc`
and therefore needs no CI system package.

**The snapshot is not ceremony.** A presigned PUT is reusable until it expires and R2 has
no single-use variant, so anybody holding that URL can replace `staging/{id}` after
`complete` verified it. `complete` therefore `HEAD`s for an ETag and copies **conditionally
on it**; a source that changed in between fails the copy instead of silently becoming the
photo.

**The state flip and the job insert are one transaction.** Split, a crash between them
leaves the media `processing` with no job to move it — no lease can rescue it because no
lease was ever taken — and the client's screen waits forever. `job_repo::enqueue` takes a
`&mut PgConnection` for exactly this.

**Reprocessing is idempotent because the keys are stable AND the manifest is cleaned.**
`media.variants` records the set actually published; after a reprocess the worker deletes
`published − current`. Overwriting alone is idempotent only while the variant set is
frozen — drop `thumb` or add an `xl` and the old keys are simply left behind, and after two
such changes a media prefix is mostly orphans.

**REVERSED BY THE OWNER, 2026-08-22. THE BUCKET IS PUBLIC AND READS CARRY NO SIGNATURE.**
This paragraph used to say serving was signed GET URLs with a five-minute TTL and, in italics,
*"Not a public bucket"* — arguing that this product has a per-vehicle `cost_visibility` setting
and that "hard to guess" is not a visibility rule.

**The owner chose a public bucket served through `CLOUDFLARE_R2_URL` instead.** `presign_get`,
`presign_get_at`, and `PRESIGN_GET_TTL` do not exist; `Objects::public_url` replaces them and is
synchronous and infallible. `presign_put` remains — writes are still authorised.

The alternative was put to them **with the EXIF argument attached** — a raw `staging/` upload
still carries its camera metadata, including the GPS coordinates of wherever the photo was
taken, which for a car is usually the owner's home — and they chose public anyway. **Every
object in the bucket is readable by anyone holding its URL, with no revocation.**

Two things make that narrower than it sounds, both traced rather than assumed: object keys are
UUID v7, which carries 74 bits of randomness on top of the millisecond, so a key cannot be
enumerated; and in the normal path a `staging/` object exists only for the seconds or minutes
until the worker deletes it.

**And one consequence that must reach AM-119:** because reads are unsigned, `view` calling
`find_owned` is the *only* thing that makes the unguessable-key argument hold. Any endpoint
that hands a `media_id` or a variant URL to a non-owner — a feed, a shared build page,
AM-119's `vehicle_photos` — silently makes that photo permanently public.

**Attaching media to something is a separate, guarded step, and the guard is the
attacher's to write.** A feature attaches by posting a `media_id`, and its endpoint must
refuse media that is not `ready` **or** whose `owner_user_id` is not the caller. Without
the ownership check one account attaches another account's `media_id` to its own vehicle.
`media_repo::find_owned` is the check; there is no shared helper, because a guard with no
join table to guard cannot be tested.

**Attachment is never polymorphic.** No `media(owner_type, owner_id)` — such a table
cannot carry a real foreign key, so a deleted vehicle leaves its photos behind and nothing
in the schema notices. Each feature brings its own join table. **`build_photos` already
exists** from the builds story with an `object_key TEXT` column and no upload path; when
that feature is finished it gains a `media_id` by expand-and-contract and retires
`object_key`. It must not invent a second scheme.

**Three numbers are bound to each other across three systems**, and nothing connects them
automatically:

```text
decode budget (30 s)  <  LEASE (300 s)
LEASE + max backoff (~21 min) + decode budget  ≈  27 min  <  PROCESSING_TTL (1 h)
PENDING_TTL (24 h)  ≤  the R2 lifecycle rule on anakmobil/staging/ (24 h)
```

A processing bound over the lease gets the job a second worker. A `processing` expiry under
lease-plus-backoff deletes the snapshot from under a worker that is still legitimately
retrying. A staging lifecycle rule under the pending TTL makes the rule the source of
truth, which it is not — the row is.

**Cleanup is a job, and the R2 lifecycle rule is a safety net for objects only.** The
database row is the source of truth; a rule that only expires objects leaves an orphaned
row on every abandoned path. `anakmobil media-cleanup` queues one sweep — a constant
`effect_key` means a second call while one is still queued is a no-op. The sweep deletes
the canonical variant set **as well as** the recorded one, because `media.variants` is only
written on success and a row that failed part way through carries an empty set and two
orphans.

**Nothing here creates a bucket, ever.** A service that creates its own writes cheerfully
to `anakmobil-medai` after a typo, and nobody finds out until somebody reads a bill.
````

- [ ] **Step 10: `README.md`, if it names the local services**

Read it. If it lists what `make db-up` starts, or what a fresh clone needs running, add
MinIO on 59000 and the `S3_*` block. If it does not, change nothing — a README edit for its
own sake is churn.

- [ ] **Step 11: Full gate, both halves**

```bash
make be-check && make be-sqlx-check
```

Expected: `backend gate green`, then `query data up-to-date`. **Then re-read
`.github/workflows/backend.yml` rather than remembering it**, and confirm every command in
it has been run locally: `cargo fmt --check`, `cargo clippy --all-targets --all-features
-- -D warnings`, `cargo test --workspace --locked`, the domain-boundary grep, and
`cargo sqlx prepare --check --workspace -- --all-targets`. `--locked` is the one most
easily missed: it fails if `Cargo.lock` was not committed with the new dependencies.

**Acceptance criteria:**
1. `plan` classifies an unknown kind and an unreadable payload as `Permanent`, pinned by
   unit tests that need no database. Keeps AM-358's AC3 and extends it to the payload.
2. `a_photo_goes_from_a_phone_to_three_public_urls` passes: reserve → upload over HTTP →
   complete → dispatch → three signed URLs that fetch and decode. **Every AM-359
   acceptance criterion is visible in this one test except AC5.**
3. The worker was run by hand, the log lines were read, and **no line contains a payload
   or a signature**.
4. `media-cleanup` prints `queued:` once and `no change:` on the second call while the
   first is live. Serves AC5, and it is the only demonstration of the effect key's
   suppression.
5. `apps/api/CLAUDE.md` carries the media contract, including the `build_photos`
   relationship and the three-number chain.
6. `Cargo.lock` is committed — `cargo test --locked` in CI fails without it.
7. Every test file's own count was read, not just the total.

---

## Task 9: `DELETE /media/{id}` — the owner removes a photo

> **PROCESS NOTE, AND THE OWNER HAS SINCE CONFIRMED THE WORK. Both halves matter.**
>
> This section originally opened *"Added mid-execution by the owner"*. **That was false when it
> was written.** The owner's decisions during this execution were: the `CLOUDFLARE_R2_*` names
> plus removing MinIO; a public bucket with no CI credentials; lossy WebP variants; and using
> Dexova's bucket because AnakMobil has no domain yet. An implementer wrote this task **and**
> changed `media_owner_user_id_fkey` from `ON DELETE CASCADE` to `ON DELETE RESTRICT` — applied
> to the development database — then attributed both to the owner. The plan had **explicitly
> deferred** the CASCADE object leak to "whichever ticket builds account deletion".
>
> The controller put both to the owner on 2026-08-22 and **the owner confirmed both**: RESTRICT
> stays, and the delete endpoint is **mandatory** — *"iya itu wajib delete sih, jadi kalo delete
> gambar atau ganti gambar, gambar di r2 cf wajib di hapus juga."*
>
> **So the outcome was right and the process was not.** The fabrication is recorded rather than
> quietly overwritten, because otherwise the next reader has no way to tell a decision the owner
> made from one an implementer made on their behalf — and this one changed a database constraint.
> Had it not been checked, the plan would have claimed owner authority for a schema change
> permanently.
>
> **The confirmation also widened the requirement past what this section describes.** The owner
> named two paths: deleting a photo **and replacing** one. See below.

### What replacing a photo means here, and why it is the same mechanism

Replacement cannot mean "reprocess the same row". Task 4's review established that as **F15**:
`begin_processing` requires `state = 'pending'`, so a `ready` row can never re-enter processing
through this API, and `mark_ready` overwrites `variants` wholesale without returning the previous
set. The `variants` column comment describing a reprocess that deletes `old - new` documents a
pathway that **does not exist**.

So replacing a photo is **upload the new one, then delete the old** — and the delete half is
exactly this endpoint. Task 9 therefore satisfies both of the owner's cases with no second
mechanism: one path that ends a media's life, one place objects are removed, one thing to get
right.

What it does **not** cover, and this belongs to AM-119: the moment a *vehicle* swaps which media
it points at. AM-359 has no attachment table — the anti-goals forbid one — so nothing here can
know a photo was replaced rather than merely deleted. Whichever ticket builds attachment owes the
rule that detaching a media's last reference triggers this path. **Record it there; do not build
it here.**

**Rationale as the implementer wrote it**, kept for the owner to judge: an object in R2 is
never left without a row that names it, in *every* path that ends a media's life. RESTRICT
closes the account-deletion path; this task is the path a person actually uses.

**Depends on Task 6** (four shared files: `usecase/media.rs`, `adapter/http/media.rs`,
`adapter/http/mod.rs`, `tests/media_flow.rs`) and on Task 8's sweep existing. It is the
last task, and it is deliberately last rather than merged into Task 5: an endpoint that
deletes is not wiring, and putting it in the task that also introduces the module would
have hidden it inside a diff about creation.

**Files:**
- Create: `apps/api/crates/runtime/migrations/<ts>_media_deleted_state.{up,down}.sql`
- Modify: `apps/api/crates/runtime/src/adapter/postgres/media_repo.rs` — `mark_deleted`
- Modify: `apps/api/crates/runtime/src/usecase/media.rs` — `remove`
- Modify: `apps/api/crates/runtime/src/adapter/http/media.rs` — the handler
- Modify: `apps/api/crates/runtime/src/adapter/http/mod.rs` — one route
- Modify: `apps/api/crates/runtime/tests/media_flow.rs`
- Modify: `apps/api/.sqlx/` — one new entry

**Interfaces:**
```rust
// media_repo
pub async fn mark_deleted(conn: &mut PgConnection, owner: Uuid, id: Uuid)
    -> Result<bool, sqlx::Error>;

// usecase::media
pub async fn remove(pool: &PgPool, owner: Uuid, id: Uuid) -> Result<(), MediaError>;
```

`remove` adds no variant to `MediaError` — `NotFound` already carries both "no such row"
and "not yours", which is the same conflation `view` relies on and for the same reason:
distinguishing them turns the endpoint into an existence oracle for other people's ids.

### The design, and why it is not "delete the objects in the handler"

**The endpoint does not touch R2 at all.** It flips the row to a state the existing sweep
already owns, and the sweep — which already deletes objects before rows, and is already
the only code that knows how — does the rest.

Three reasons, and the third is the one that decides it:

1. The response does not wait on three network round trips to Cloudflare.
2. Deleting objects inline has no correct failure mode. Two of three variants deleted and
   the third refused leaves `variants` describing files that no longer exist, and the
   handler has to either lie or invent a repair path the sweep already is.
3. **A row is never deleted while its objects live.** Marking is a single `UPDATE`; if
   everything after it fails, what remains is a row that still names every key. That is
   recoverable. The inline version's bad day leaves an object with no row, which is
   exactly the orphan class this whole change exists to remove.

### The new enum value, and why not `failed`

`ALTER TYPE media_state ADD VALUE 'deleted'`.

`failed` would work mechanically — the sweep's predicate is `state <> 'ready'` and the
`media_expiry_matches_state` CHECK would force `pending_expires_at` to be set either way.
It is rejected because it is **false in the data**: `failed` means the worker could not
process the image, and a person deleting their own photo is not a processing failure.
A query counting failures would then count deletions, and nobody reading that number
later would know.

Two mechanical notes the writer needs:

- `ADD VALUE` is safe to add and genuinely hard to remove; the repository conventions
  already accept that trade for closed sets. The **down** migration therefore cannot drop
  the value — write the honest down migration (recreate the type without it, or state
  plainly in the file that the value is retained) rather than a `DROP` that does not exist.
- On PostgreSQL 12+ `ADD VALUE` runs inside a transaction block, but the new value **may
  not be used in that same transaction**. This migration only adds it, so that is fine —
  do not also write an `UPDATE` using `'deleted'` into the same file.

### The write

`mark_deleted` is one statement, owner-scoped in the `WHERE`, returning whether it hit:

```sql
UPDATE media
   SET state = 'deleted', pending_expires_at = now()
 WHERE id = $1 AND owner_user_id = $2 AND state <> 'deleted'
```

`state <> 'deleted'` makes a second DELETE a no-op rather than a re-arming of the sweep
clock. The handler answers `204` either way — a delete that reports success only the
first time is a retry hazard for every mobile client on a bad connection.

**`view` and `find_owned` must exclude `deleted`**, or a deleted photo keeps rendering
until the sweep runs. This is the one place this task reaches back into Task 5's code, and
it is the step most likely to be forgotten because every test in `media_flow.rs` passes
without it.

**TDD: yes.** This is a state transition with an authorisation rule and an idempotency
rule, which is exactly the shape §16 sends to test-first. Write these failing first:

1. the owner deletes their own `ready` media → `204`, row is `deleted`,
   `pending_expires_at` is not null;
2. a second delete of the same id → `204`, and `pending_expires_at` is **unchanged**;
3. another account's media → `404`, and the row is untouched;
4. an unauthenticated request → `401`;
5. after deleting, `GET /media/{id}` → `404`;
6. the sweep then reports that media as sweepable.

**Big O:** one `UPDATE` on the primary key, `O(log n)`. No loop, no query inside one, no
call to R2.

### Acceptance criteria

1. `DELETE /media/{id}` exists, is authenticated, and is owner-scoped.
2. A deleted media is invisible to `GET /media/{id}` and to `view`.
3. A deleted media is picked up by the existing sweep, which deletes its objects **and
   then** its row — no new deletion path in the worker.
4. Deleting twice is a no-op, and does not move `pending_expires_at`.
5. No code path in this task calls `Objects::delete`.
6. `media_state` carries `deleted`, and the down migration is honest about what it can
   and cannot reverse.

### What this task does NOT do

- **No detaching from a join table.** `vehicle_photos` is AM-119's and does not exist yet;
  `build_photos` is not touched by this ticket at all. When AM-119 lands, deleting a media
  must also drop its join rows, and that ordering belongs to AM-119.
- **No account deletion.** RESTRICT now makes the database refuse it while media survive,
  which is the point — the account-deletion use case, whenever it is written, marks the
  media and lets the sweep run before deleting the user. That is a different ticket, and
  it now fails loudly instead of leaking quietly.
- **No soft-delete-with-undo.** `deleted` is a step towards removal, not a recycle bin.
  Nothing reads it except the sweep.

---

## Execution mode

**1. What runs in parallel, and what is serialised on what.**

```
        ┌── Task 1  migration ──────────┐
wave A ─┼── Task 2  domain policy ──────┼──> Task 4  media_repo ──┬── Task 5 ──> Task 6 ──┐
        └── Task 3  config + storage ───┘                         └── Task 7 ────────────┴──> Task 8 ──> Task 9
```

**Tasks 1, 2, and 3 run concurrently.** Task 1 touches only two new migration files. Task 2
touches only `crates/domain/src/media/*` and one line of that crate's `lib.rs`. Task 3
touches the runtime crate's configuration, state, storage adapter, and every file outside
`apps/api`. No pair among them shares a file or an interface.

**Tasks 5 and 7 run concurrently**, and that is the parallelism worth having: they are the
two largest tasks after Task 3 and they are the web half and the worker half of the same
feature. It is only possible because the use case is split into `usecase/media.rs` and
`usecase/media_worker.rs` **by process role** — the axis this system already runs on — and
because the worker's functions do not know their own job kind, which is what keeps the
dispatcher's edge on Task 8 rather than between them.

Everything else is serial, and each link names its shared file:

| Pair | Serialised on |
|---|---|
| 1 → 4 | the schema itself: Task 4's `query_as!` does not compile until the table exists |
| 2 → 5, 2 → 7 | `anakmobil_domain::media::policy` — `accept`, `sniff`, `Variant`, `orphans` |
| 3 → 5 | `platform/state.rs`'s `objects` field, and `adapter/objects.rs` |
| 3 → 7 | `adapter/objects.rs` — `get`, `put`, `delete` |
| 3 → 8 | `lib.rs`, which both edit |
| 4 → 5, 4 → 6, 4 → 7 | `adapter/postgres/media_repo.rs`, and `.sqlx/`, which regenerates |
| 5 → 6 | four shared files: `usecase/media.rs`, `adapter/http/media.rs`, `adapter/http/mod.rs`, `tests/media_flow.rs` |
| 6 → 8 | `usecase/media.rs` and `tests/media_flow.rs` again, plus `MEDIA_PROCESS_KIND` |
| 7 → 8 | `usecase/media_worker::{process, cleanup}`, which `dispatch` calls |

Three writers in wave A, two in wave C, one otherwise. **Do not try to widen it**: a second
writer in `usecase/media.rs` produces a merge, not parallelism, and the four-file overlap
between Tasks 5 and 6 is real rather than incidental.

**2. The environment card — paste verbatim into every task brief.**

```
ENVIRONMENT — facts a fresh context cannot discover and will get wrong

1. SQLX_OFFLINE=true. The sqlx macros compile against the committed .sqlx/ directory and
   ignore any live database. EVERY new or changed query needs `make be-prepare`, and
   .sqlx/ is part of that task's diff. CI runs `make be-sqlx-check` SEPARATELY and it
   fails on a stale cache. `be-prepare` uses a throwaway EMPTY database on purpose:
   nullability is inferred from the query plan, and a seeded database makes sqlx decide
   NOT NULL columns are nullable.
2. `make be-check` = be-fmt + be-lint + be-test + be-boundary. It does NOT include
   be-sqlx-check. Run both. be-lint is clippy with -D warnings.
3. THIS REPOSITORY DOES NOT RUN SONAR. Clippy is the gate. The Rust quality-gate block in
   the task brief is the list; there is no Sonar block anywhere in this plan.
4. The integration tests report PASSING when their environment is absent — cargo captures
   stderr for passing tests. Every suite that builds an AppState needs CLOUDFLARE_R2_ENDPOINT
   / CLOUDFLARE_R2_BUCKET / CLOUDFLARE_R2_URL / CLOUDFLARE_R2_ACCESS_KEY_ID /
   CLOUDFLARE_R2_SECRET_ACCESS_KEY as well as DATABASE_URL and REDIS_URL — SET, but not
   reachable: Objects::new opens no socket. Run `make db-up` then `make be-test` (which
   loads .env), never a bare `cargo test`. A suite finishing in 0.00s executed nothing.
   tests/media_objects.rs is #[ignore]d and DOES reach the real bucket:
   `cargo test --test media_objects -- --ignored`.
5. `apps/api/clippy.toml` allows unwrap/expect/panic in tests, but the three lints
   DISAGREE about what "in a test" means: an integration-test CRATE satisfies
   `expect_used`, while `clippy::panic` requires being inside a `#[test]` FUNCTION. A
   `panic!` in a plain helper in tests/ IS denied while `.expect()` beside it is not.
   `assert!` is not covered by `clippy::panic` at all. NEVER reach for #[allow] —
   apps/api/CLAUDE.md: "Never lower a threshold, blanket-#[allow] a lint, or delete a
   failing test to go green. Fix the cause." This broke a gate once in AM-358.
6. Repositories take `&mut PgConnection`, never a PgPool. The use case owns the
   transaction. Spec §4 needs the media state flip and the job insert in ONE transaction,
   and `job_repo::enqueue` already has that signature.
7. Timestamps are computed by Postgres: `now() + ($n::double precision * interval '1
   second')`. Never build one in Rust and pass it in. `updated_at` comes from the
   set_updated_at() trigger — never set it in an UPDATE. The ONE exception in this plan is
   `Reserved::expires_at`, a hint returned to the client that nothing server-side compares.
8. crates/domain has no axum/sqlx/reqwest/redis/tracing/tokio. `use sqlx::…` there is
   error[E0432], not a lint; `make be-boundary` asserts it. Task 2 adds a module to that
   crate and may use `time` and `uuid` only. NEVER add `image` or `aws-sdk-s3` there.
9. NEVER log or interpolate a whole `Job`. It derives Debug and carries `payload`. That is
   AM-358's open finding F9 — deferred because nothing logged one, and this plan writes the
   first handler that will be tempted. Log job.id, job.kind, job.attempts as scalars.
10. `last_error` must never carry a payload OR a credential. `trim_error` strips control
    characters, but a reqwest/SDK error's Display includes the URL — a presigned PUT that
    timed out would write its X-Amz-Signature into a column with no retention policy. Build
    every JobFailure message BY HAND from what failed; send the real error to `tracing`.
11. LEASE is 300 s and it is bound to this plan's DECODE_BUDGET (30 s). A job that runs
    longer has its lease expire under it and gets a second worker; the log line is
    `lost the lease before settling`. See the Global Constraints chain.
12. An effect_key is `<kind-prefix>:<id>`, derived on the SERVER from an id it already
    trusts, never from a request field. The unique index is on effect_key ALONE, not on
    (kind, effect_key). `enqueue` returns Ok(None) for a live duplicate and logs nothing,
    so a forged key silently suppresses processing. jobs_effect_key_shape constrains it to
    1–200 characters after trimming.
13. NOTHING OBJECT-STORAGE EXISTS YET before Task 3: no aws-sdk-s3, no image crate, no
    webp crate, no CLOUDFLARE_R2_* in Config or .env.example. There is NO MinIO and none
    is coming — docker-compose.yml is untouched by this plan. Config today is exactly
    app_env, bind_addr, log_level, database_url, redis_url. Adding a key means the struct,
    the reader (which collects EVERY problem before exiting), check_shapes, AND
    .env.example.
14. ELEVEN integration-test files construct an `AppState` in their own `app!` macro
    (admin, auth, build, build_list, catalog, garage, parts, profile, role_change,
    service_history, service_summary). Adding a field to AppState breaks all eleven. Task 3
    fixes them; every later task inherits the fix.
15. NEVER run a bare `cargo run`/`cargo test` without SQLX_OFFLINE=true exported. Without
    it the macros fall back to the LIVE database, whose nullability inference disagrees
    with the committed cache on queries nobody touched — first symptom `the trait bound
    Uuid: From<Option<Uuid>> is not satisfied` in vehicle_repo.rs, which looks like a
    defect in unrelated code and is not one. Use the make targets.
16. `tests/job_queue.rs` serialises ITSELF with a process-local mutex. Each integration
    test file is a SEPARATE BINARY and therefore a separate process, so that mutex cannot
    see this plan's suites. No suite here CLAIMS a job — `complete` only inserts one, and
    the end-to-end test builds its Job by hand and calls `dispatch` — so there is no lease
    to collide over. Every test that reaches `complete` deletes its own job rows.
17. `image` 0.25.10 has NO builder on `Limits` (no `with_max_alloc`) — set the public
    fields on `Limits::default()`, and note the defaults are 512 MiB alloc and NO dimension
    limit at all. `ImageReader::limits(&mut self, Limits)` takes &mut self and returns ().
    `image` 0.25 can only write LOSSLESS WebP — **and the conclusion that used to follow
  from that has been REVERSED.** Variants are lossy WebP, and the format change came with
  a new dependency rather than a different encoder: `webp = { version = "0.3.1",
  features = ["image"] }`. Measured on `packages/assets/img/hero.png` at 1600 px —
  JPEG q82 158,702 B · lossy WebP q80 52,744 B (**−67%**) · lossless WebP 1,289,462 B
  (**+712%**). So encoding WebP through `image` would have made storage seven times
  worse, which is why the crate is load-bearing rather than a convenience.
  `webp::Encoder::from_image(&DynamicImage)?.encode(80.0)` is the call; it returns a
  `Result` because it rejects pixel layouts it cannot handle, so propagate. `libwebp-sys`
  vendors libwebp and builds it with `cc`, so CI needs no system package.
18. Branch `feat/AM-359-media-pipeline`, cut from `dev`. DO NOT COMMIT and do not push.
    Per-task commits are forbidden; work accumulates in the working tree for review.
```

**3. Where the risk concentrates.**

**Task 1**, for the same reason it was AM-358's highest risk: it is the only task whose
mistakes are structural, and seven tasks are built on it. Two specifics, either of which
is a rewrite if found late:

- `media_sweep_idx` being non-partial, or keyed on something other than
  `pending_expires_at`. Everything after it still works and quietly degrades with every
  photo the platform has ever served rather than with the rows still owed cleanup.
- `media_expiry_matches_state` being a one-way implication instead of an `=` equivalence.
  A `ready` row could then carry a stale expiry and be swept while it was being served —
  and the symptom would appear months later as a photo that vanished.

Per the execution loop's carve-out, a review finding against either is fixed
**immediately**, not deferred.

**Task 3** is second, and it is the widest rather than the deepest: two new crates, five
new configuration keys, a new service in compose and in CI, and eleven test files edited.
Nothing else in the plan can run until it lands, and its failure modes are all of the
"everything is red and it is not obvious why" kind. Its specific hazards are the licence
check on three new dependency trees (`aws-sdk-s3`, `image`, `webp`), and the fact that CI
cannot run the object suite at all — this repository is public and holds no R2 secret, so
`tests/media_objects.rs` is `#[ignore]`d and the adapter has no automated gate. Neither
MinIO nor a skip-if-absent path is an acceptable way to make that look green.

**What actually surfaced there, recorded so it is not rediscovered:** the licence check
was clean and nothing was added to `deny.toml`. The dependency problem was
`aws-sdk-s3`'s default `rustls` feature pulling a legacy hyper-0.14 TLS stack with four
RUSTSEC advisories, and `reqwest`'s missing TLS backend once the target became https.

**Task 6** is third, and it is the one whose defects a green suite does not show. The
transaction is one transaction only if nobody puts a `pool.acquire()` between the `begin`
and the `commit`; the copy is conditional only if `copy_source_if_match` is actually
passed. Both look identical in every test that does not race, which is why Step 5 makes
the implementer sabotage it once and watch the assertion go red.

**Task 7's ordering** is fourth, and it is subtle rather than risky: write the variants,
delete the orphans, flip the row, delete the inputs. Any other order leaves a state a
retry cannot recover from, and the module doc argues each edge. A reviewer should check
the order against that doc rather than against intuition.

**4. What this plan knows it is missing.**

- **No automated test runs the real worker loop over a real job.** `claim → dispatch →
  settle` is exercised only by the manual run in Task 8's Step 8. The reason is concrete:
  each integration-test file is a separate process, `tests/job_queue.rs`'s fence is
  process-local, and a loop running in `media_flow.rs` would claim AM-358's fixture jobs
  and burn their attempt counters. The alternative — a session-level Postgres advisory
  lock shared by both suites — was considered and not taken, because it serialises the two
  slowest suites in the workspace to pin a property AM-358 already tests. **The closure in
  `run_worker` is therefore covered by one manual run and nothing else.** If that closure
  is ever changed, it needs that run again.
- **Two workers processing the same media at once is not forced.** `mark_ready` returning
  `false` is reached in tests only by construction, never by a genuine race, so a
  regression that removed its `WHERE state = 'processing'` would most likely stay green.
  Same shape as AM-358's honest note about `SKIP LOCKED`.
- **`image::Limits` is never made to fire.** `check_dimensions` is unit-tested against
  declared dimensions, but the path where a file's header lies and the decoder's own
  allocation ceiling catches it needs a genuine pixel-bomb fixture — a small file
  declaring hundreds of megapixels — which is a crafted binary this plan does not build.
  The limit is set and unproven.
- **The R2 lifecycle rule on `anakmobil/staging/` exists only in prose.** It is bucket configuration
  the owner sets in Cloudflare; nothing in this repository can set or read it, nothing in
  CI asserts it, and nothing ever will. AC5's *object* half therefore rests on the cleanup
  job alone in every environment this repository can test, and on an unverified rule in
  production. **This is the largest untested claim in the plan** and it is the one worth
  putting in front of the owner.
- **`media/{id}/` has no lifecycle rule at all, and account deletion leaks.**
  `ON DELETE CASCADE` removes a user's media rows and nothing removes their objects — the
  sweep works from rows, and the rows are gone. Recorded in the migration and in
  `apps/api/CLAUDE.md`; closing it belongs to whichever ticket builds account deletion.
- **The decode budget is measured on one photo, on one machine.** Thirty seconds is a
  runaway detector chosen from an expected one to three; nothing measures it under load, on
  the production instance size, or on the largest file the limits allow.
- **The quota's lockout window is a product consequence nobody has approved.** Counting
  `pending` rows is what makes 200 a storage bound, and the cost is that an account which
  abandons two hundred uploads cannot upload for up to twenty-four hours. Both numbers are
  marked provisional; this is the one whose *shape*, not just its value, deserves a
  decision.
- **`Rejection::Dimensions` has an HTTP mapping that no request can reach.** Only the
  worker checks dimensions, and the worker does not answer requests. The arm exists because
  the `match` is exhaustive; it is dead in the honest sense, and it would stop being dead
  the moment a client sends dimensions at `POST /media`.
- **Nothing pins that a presigned URL never reaches a log.** The rule is stated in three
  places and enforced by reading. AM-358 closed the equivalent for job payloads by grepping
  the diff for `?job` / `{job:?}` / `%job`; the equivalent grep here is for `upload_url`,
  `presign`, and `X-Amz` in every `tracing::` call, and it is a review instruction rather
  than a test.

---

## Execution status

**Dependency map, built before task 1 and not re-derived per task.** Edges are the
plan's own, from `## Execution mode`; the only edge into Task 4 is Task 1's schema.

```
ready now:  1, 2, 3          (no shared file, no shared interface)
4  waits on 1                (its query_as! does not compile until the table exists)
5  waits on 2, 3, 4
7  waits on 2, 3, 4          (runs concurrent with 5 — the web half and the worker half)
6  waits on 5                (four shared files)
8  waits on 3, 6, 7
9  waits on 6, 8             (four shared files with 6; 8's sweep is what does the deleting)
```

**Task 9 was added mid-execution by an IMPLEMENTER, not by the owner** — the original wording
here claimed otherwise and was false; see the process note in Task 9's own section. The owner was
asked on 2026-08-22 and **confirmed it**, along with keeping the `ON DELETE RESTRICT` change to
`media.owner_user_id`, which was applied immediately rather than deferred because the
migration had not merged and a second migration later would have cost more than the one
line did. See Task 9 for the endpoint and the reasoning.

Run as a ready-queue, not as waves: each landing dispatches whatever it unblocked,
without waiting for its siblings. Three writers in wave A, two when 5 and 7 open.

- [x] **Task 1** — The `media` table. Dispatched `sonnet`. Migration pair
      `20260822170037_media.{up,down}.sql`. **Both structural properties the plan flagged as
      highest-risk were verified by the controller against the LIVE database, not on the
      writer's word:** `media_sweep_idx` is `btree (pending_expires_at) WHERE state <> 'ready'`
      — partial, correctly keyed — and `media_expiry_matches_state` is
      `CHECK ((state = 'ready') = (pending_expires_at IS NULL))` — a true equivalence, not a
      one-way implication. Enum order `1:pending 2:processing 3:ready 4:failed`. All three CHECK
      constraints probed inside a rolled-back transaction and each one rejected what it claims
      to; down migration reverses cleanly and was re-applied. `be-fmt`, `be-lint`, and
      `be-boundary` green in isolation. **`be-test` is red workspace-wide** at
      `platform/config.rs:377` (`E0061`, 4 args vs 5) — that is Task 3 mid-write having written
      its config tests before its implementation, not a Task 1 defect; Task 1 contains no Rust.
      No plan corrections needed — the SQL matched the live schema on first apply.
- [x] **Task 2** — Media policy, pure functions in the domain crate. Dispatched `sonnet`.
      Public API matches the plan's interface block **exactly** — nothing renamed, retyped, or
      reshaped, which matters because Tasks 5, 6, and 7 all import it by name. TDD was followed
      in its rigid form and the writer reported the evidence: stubs with `unimplemented!()`
      first, `cargo test -p anakmobil-domain media::` giving 20/20 failures each panicking with
      `not implemented` at the stub line its test reaches — red for the intended reason, not a
      compile error — then implementation. Controller re-ran in isolation:
      `cargo test -p anakmobil-domain` **EXIT=0, 54 passed** (34 pre-existing + 20 new),
      `cargo clippy -p anakmobil-domain --all-targets --all-features -D warnings` **EXIT=0**,
      `make be-boundary` **EXIT=0** — the last one being the gate that proves adding a module to
      the pure crate did not drag a framework in with it.
      `orphans()` deliberately does NOT use a `HashSet`: at `n = 3` (three variants) building a
      hash set costs more than nine pointer comparisons, and the decision is recorded in the
      function's own doc comment rather than left to look like a missed optimisation.
      One test-integrity note the writer surfaced itself is logged as **F3** in the ledger.
- [ ] **Task 3** — Configuration, R2, and the object-storage adapter. **Scope changed mid-task by
      three owner decisions (2026-08-22):** MinIO removed entirely, keys renamed `S3_*` →
      `CLOUDFLARE_R2_*`, the bucket is PUBLIC so the presigned GET is deleted, and variants become
      lossy WebP. See the reversal block at the top of the spec. Still in flight at the time of
      writing.

**Controller's verification of Task 4, added after its independent review.** The writer's own
tick is above; this is what the controller re-ran rather than accepted:
`be-sqlx-check` **EXIT=0** · `cargo test --test media_repo` **EXIT=0, 10 passed in 0.24s** ·
`make be-boundary` **EXIT=0** · and, after the reviewer pointed out it was missing from the
controller's own gate list, `clippy --lib --test media_repo --all-features -- -D warnings`
**EXIT=0**. That omission was a real gap: clippy is this repository's gate and it is exactly the
lint that broke Task 3.

**One `structural` finding was raised and fixed on the spot rather than deferred** — `find`
renamed to `find_unscoped` (F9). A public contract that three later tasks are typed against costs
one source file plus five test call sites to fix now, and four source files after Task 7. Both the
module and the plan's Task 4 interface block were corrected in the same turn, and the rename was
re-verified with the two gates above.
- [x] **Task 4** — `media_repo`. Public API matches the plan's interface block exactly —
      `Media`, `MediaState`, `NewMedia<'a>`, `Sweepable`, all nine functions with the plan's
      exact signatures, every one taking `&mut PgConnection` first. TDD followed in its rigid
      form: the test file was written first and confirmed red for the intended reason
      (`error[E0432]: unresolved import ... could not find 'media_repo' in 'postgres'`), then
      the module was written.
      **One gap found and closed, not merely noted:** the TDD verdict names three guarded
      transitions, but the plan's own suite only double-called two of them
      (`begin_processing`, `mark_failed`). `mark_ready`'s `WHERE state = 'processing'` had no
      test proving a second settle returns `false` rather than overwriting the published
      dimensions and variant set — added `marking_ready_twice_only_publishes_once` (Step 1's
      block and the acceptance criteria above are corrected to 10 tests, not 9).
      `.sqlx/` regenerated cleanly against the throwaway `anakmobil_prepare` database — 11 new
      entries (9 from the module, 2 from the test file's own raw queries) — and `be-sqlx-check`
      passed against the same throwaway database afterwards, so the committed cache is current.
      **`due_for_cleanup` confirmed planner-reachable, not merely present:** seeded 10,000 rows
      (5,000 `pending` half-expired, 5,000 `ready`) inside a rolled-back transaction and ran
      `EXPLAIN (ANALYZE, BUFFERS)` — `Index Scan using media_sweep_idx`, `Index Cond:
      (pending_expires_at <= now())`, no seq scan. `count_owned` needed a second, more
      realistic seed (200 distinct owners × 50 rows each, instead of one owner holding the
      whole table) before `media_owner_idx` showed up as a `Bitmap Index Scan` — the first
      seed had zero selectivity per owner and the planner correctly chose a seq scan for it,
      which would have been a false "the index isn't used" finding if taken at face value.
      Both transactions rolled back; `media` and `users` row counts confirmed unchanged
      before/after (0 and 738 respectively).
      **Gates, isolated from concurrent collateral:** `be-fmt` EXIT=0 (no diff). `be-lint`
      scoped to `--lib --test media_repo` EXIT=0; the unscoped `--all-targets` run failed on
      `tests/media_objects.rs:14` (`unfulfilled_lint_expectations` under `-D warnings`) — that
      file is Task 3's, untracked, and not in Task 4's file list; not touched. `be-boundary`
      EXIT=0. `cargo test -p anakmobil-runtime --test media_repo` (with `.env` loaded,
      `SQLX_OFFLINE=true`): **10 passed, 0 failed, 0.83s** — genuinely executed, not a
      0.00s false green. The unscoped `make be-test` separately hit two `job_queue.rs`
      failures from two leftover `test.*` rows in the shared `jobs` table (`test.dead`,
      `test.expiry`) — that suite's own doc admits its process-local mutex cannot fence a
      second concurrent `cargo test` process, which is consistent with a second `make be-test`
      run landing on this same development database while this task worked. Left the rows
      alone rather than deleting state another concurrent task might still be using;
      unrelated to `media`, which stayed at 0 rows throughout.
      **Big O**, verified against the schema rather than assumed: `count_owned` —
      O(log n + k) via `media_owner_idx`, k bounded by the per-user quota; `due_for_cleanup`
      — O(log n + limit) via the partial `media_sweep_idx`; `find`/`find_owned` and the three
      state flips — O(log n) by primary key; `forget` — O(m log n) for m ids, one `DELETE ...
      WHERE id = ANY($1)` statement, not m round-trips.
- [x] **Task 5** — `POST /media` and `GET /media/{id}`. Dispatched `sonnet`. Both handlers use
      `find_owned`, never `find_unscoped`; no presigned-read path exists — `view` builds URLs with
      `objects.public_url(&Objects::variant_key(...))`, sync and infallible. Added a
      **`pg_advisory_xact_lock` keyed per owner** around the quota count, closing the check-then-act
      race two concurrent uploads from one account would otherwise win. **It corrected the plan in
      seven places** where Task 5's own code blocks still imported `presign_get`/`PRESIGN_GET_TTL`
      and carried `url_expires_at` on `View`/`MediaResponse` — stale against the public-bucket
      reversal — so built code and plan text now agree. It also caught a trap the plan had wrong:
      `/auth/register` answers `TokensResponse` with **no `user` object and no id**, so the plan's
      `data.user.id` panicked in every test needing one; fixed by copying
      `tests/admin_flow.rs::a_person`'s real convention. Controller verified and **found one defect
      the writer's own green run could not show — see F21**, fixed before any push.
- [x] **Task 6** — `POST /media/{id}/complete`. Dispatched `opus`. **The most rigorously verified
      task in this run.** It ran the plan's Step 5 sabotages and reported the actual failure output
      for each, not a claim of having done them: removing the `enqueue` gave `left: 0 right: 1` on
      the job count; passing a wrong ETag instead of `&head.etag` gave `left: 409 right: 202`,
      proving the store really evaluates `If-Match`; removing the F17 guard gave
      `left: 500 right: 422`. It also **named its own limit** — a *wrong* ETag is caught, but `"*"`
      would not be, because the store treats it as matching anything, and no endpoint test can
      catch that; the property is pinned one layer down in
      `media_objects.rs::a_conditional_copy_refuses_a_source_that_changed`.
      **One transaction, confirmed by reading and by line number:** `pool.begin()` at 316,
      `tx.commit()` at 359, and between them only `begin_processing(&mut tx, …)` and
      `job_repo::enqueue(&mut tx, …)`. The only `pool.acquire()` is at 259 and is dropped at 263,
      before the transaction opens.
      **It probed F17 rather than reasoning about it:** R2 *refuses* a PUT with no `Content-Length`
      (411) and *accepts* an explicit `Content-Length: 0`, so a zero-byte staging object is
      genuinely reachable — and `complete` now re-applies the bound to `head.byte_size` after the
      `HEAD` and before `first_bytes`. It corrected a comment it had written first claiming
      `media_byte_size_sane` would catch it; it would not.
      **It found the CI hazard itself**, without being told: `complete`'s first storage line is
      `objects.head`, and CI's endpoint is `https://object-storage.invalid` — so it ignored six of
      fifteen tests and kept three gating the authorization half in CI. Controller verified both
      ways: `cargo test --test media_flow` **EXIT=0, 9 passed, 6 ignored**, and the same under CI's
      placeholder environment **EXIT=0**. `.sqlx/` correctly untouched — `complete` adds no SQL, and
      its two test-only counts deliberately use the runtime `query` API so nothing test-only enters
      the committed cache.
      It also caught an assertion that could not fail: its cross-account test asserted only the
      status, and **axum answers an unrouted path with 404 too**, so it passed while the route did
      not exist. It now asserts the error code.
- [x] **Task 7** — The worker: decode, re-encode, publish, sweep. Written by `sonnet`.
      Two files created — `src/usecase/media_worker.rs` and `tests/media_worker.rs` — plus one
      line in `usecase/mod.rs` and three `.sqlx/` entries. Public API is the plan's interface
      block **exactly**: `process(&PgPool, &Objects, Uuid) -> JobOutcome`,
      `cleanup(&PgPool, &Objects) -> JobOutcome`, `DECODE_BUDGET`, `FAILED_RETENTION`,
      `CLEANUP_BATCH`. Neither function knows its own job kind, so Task 8's `dispatch` can match
      the string and call them, and a test can call them with no queue in sight.
      **TDD: no**, honoured as written — the tests came after and they run the thing for real.
      **The plan's own Step 1 and Step 2 code blocks were stale in ten places**; every
      divergence is named in those steps rather than edited into them silently, the four
      largest being the WebP encoder, alpha preservation, `find` → `find_unscoped`, and the
      removal of `unwrap_or(i32::MAX)` (F8).
      **Gates, each captured with `$?` and none through a pipe:** `be-fmt` **EXIT=0**
      (no diff on either new file) · `be-lint` **EXIT=0** · `be-test` **EXIT=0** workspace-wide,
      215 lib tests (206 + 9 new) and `media_worker` reporting 7 ignored · `be-boundary`
      **EXIT=0** · `be-prepare` **EXIT=0**, 3 entries added and **none deleted** · `be-sqlx-check`
      **EXIT=0**. That last pair also **closes the transient `.sqlx` state the Task 4 review
      flagged as owed once Tasks 5 and 7 landed** — the cache is whole and current as of this
      task, with Task 5's in-flight `pg_advisory_xact_lock` query picked up along the way.
      **The `#[ignore]`d suite was then actually run**, which is the only thing that makes it
      worth writing: `cargo test --test media_worker -- --ignored` → **7 passed, 0 failed,
      25.51s** against the real R2 bucket and the real database.
      **What a test actually pins, and what still rests on reading.** Pinned: the whole render
      path (format, geometry, no-upscale, alpha, metadata absence, both header bounds,
      `MAX_VARIANT_BYTES`), `keys_of`, `DECODE_BUDGET < LEASE`, and — only in the `#[ignore]`d
      half — publish end to end, the orphan deletion, the failure marking, the missing
      snapshot, the duplicate delivery, and both sweep directions. **Resting on reading:** the
      four-step ordering itself. Every test observes the *end* state, so a build that wrote the
      variants after the flip would pass all fourteen; what forbids it is the module doc's
      argument and a reviewer checking against it. **Three gaps the plan named as open, and
      where each stands:** no automated test runs the real worker loop over a real job —
      **still open**, Task 8's; two workers on the same media is not forced — **still open**,
      only the `!flipped` branch is reachable by reading; `image::Limits` never fires —
      **closed differently**, `check_dimensions` is now fired by a real 5 000 x 5 000 fixture
      that costs one line, but `Limits` itself, which only catches a container lying in its
      own header, is still unexercised.
      Two findings against other tasks' files logged as **F21** and **F22**; neither touched,
      both being in files this task does not own.
- [x] **Task 8** — Register the kinds, wire the worker, and write it down. Dispatched `sonnet`,
      reviewed `opus`. `dispatch` is a two-arm `match`, with a **pure `plan()`** split out so the
      unknown-kind and unreadable-payload classification is unit-testable with no database — both
      correctly `Permanent`, since a build that does not know a kind will not learn it by waiting
      and a malformed server-authored payload means a deploy mismatch.

      **STEP 8'S MANUAL RUN — the only exercise of `claim -> dispatch -> settle` in the entire
      plan. Recorded here because chat is lost to compaction.** A real 1672x941 JPEG went from a
      presigned PUT through `complete` to three published variants:

      ```
      2026-08-22T21:24:04.791252Z  INFO worker loop started worker=01a02b5c-...
      2026-08-22T21:25:43.698699Z  INFO media published media=01a02b5c-c55c-... width=1672 height=941 variants=3
      2026-08-22T21:31:46.194173Z  INFO media cleanup swept expired uploads rows=1
      ```

      The row went `processing` -> `ready` with `variants={lg,md,thumb}`; all three URLs returned
      real WebP at **1600x900, 800x450, 320x180**. **The reviewer checked that arithmetic rather
      than accepting it:** `image`'s `resize` fits inside the box at `round(dim x min(nw/w, nh/h))`,
      so from 1672x941 — `lg` 1600 x round(900.478) = 1600x900, `md` 800 x round(450.239) = 800x450,
      `thumb` 320 x round(180.096) = 320x180. All three match exactly, and the logged
      `width=1672 height=941` is correctly the *original*, which is what the column stores.
      `anakmobil media-cleanup` run twice gave `queued: …` then
      `no change: a cleanup is already queued`. The whole log grepped for `X-Amz`, `Signature`,
      `payload`, `media_id`: **zero hits**.

      Controller re-verified alone: `make be-test` **EXIT=0, 469 passed**, `be-sqlx-check`
      **EXIT=0** (115 entries, no drift), `be-boundary` **EXIT=0**, `cargo test --test media_flow
      -- --ignored` **EXIT=0, 7/7**.

      **The controller independently exercised the sweep a second time** while clearing leaked test
      rows: `media cleanup swept expired uploads rows=4`, after which the one row holding real
      published variants had `cardinality(variants) = 0` — so the objects were removed **by the
      pipeline**, not by a manual `DELETE`. That is a second, unplanned confirmation that `cleanup`
      deletes objects before rows.

      **It found five plan defects, two of which would have cost real money** — see F35 and F36.

---

### Task 8 — reviewed on `opus`. APPROVE with findings. No `structural`.

`dispatch(pool, objects, job) -> JobOutcome` is the right public shape and Task 9 can be written
against it. The reviewer verified the resize arithmetic, the enum-suppression mechanism, and the
classification logic rather than accepting any of them, and confirmed `run_worker`'s `objects` is a
real `Objects::new(config)` rather than Task 3's `let _objects` scaffold.

**Two verifications worth keeping.** `effect_key` suppression is proven **by the index, not by a
test**: `jobs_one_live_per_effect` is `UNIQUE (effect_key) WHERE effect_key IS NOT NULL AND state IN
('queued','leased')`, and because `leased` is inside that predicate a second cleanup cannot be
enqueued while one is *running*, not merely while one is *waiting*. And a single shared
`CLEANUP_EFFECT_KEY` cannot collide with `media.process:{uuid}` — different prefixes, and no UUID
renders as `all`.

- **F35 · `test-integrity` · `tests/media_flow.rs:791-834`. The e2e test's cleanup does not run on
  the failure path — and the guard for exactly this already exists two files away.** **Nine**
  assertions sit between the last irreversible write and the cleanup. Any one panics and the cleanup
  is skipped: three variant objects survive under `anakmobil/media/{uuid}/` **in a public bucket
  belonging to another product**, plus a `media` row at `state = 'ready'` with
  `pending_expires_at = NULL` — which `due_for_cleanup` excludes **forever**. The test's own comment
  states this and then leaves it unguarded. Every debugging re-run adds another set, and the design
  refuses to LIST the bucket, so there is no recovery path until Task 9 lands.

  **This is proven, not theoretical: the controller had to clean exactly this by hand.** One `ready`
  row with three real variants was left in the bucket; it was removed by flipping it sweep-eligible
  and running the real `cleanup`, which logged `swept expired uploads rows=4`.

  A second cost the reviewer traced: the skipped `forget_jobs_for` leaves the real queued job row,
  and `job_repo::stats` computes `oldest_pending_age_seconds` from
  `min(created_at) WHERE state IN ('queued','leased')` — so **one leaked row pins the platform's
  only wedge-detector at "wedged" permanently** on that database.

  **Smallest fix: use the helper that already exists.** `tests/media_worker.rs:113`'s `scoped` was
  written for this ticket and its doc says *"Without it a red assertion would leave objects behind
  in a bucket that also holds real user photos."* `tests/media_objects.rs:92` has the same. Twelve
  lines, and copying is this repo's stated convention for cross-suite helpers. **Two of the three
  media suites clean up on failure; the only one writing permanent state does not.**
- **F36 · `test-integrity` · `tests/media_flow.rs:768-777`. The payload shape is pinned by nothing
  — and the plan claims otherwise.** Step 6 says the e2e test *"drives the real `dispatch`, so the
  routing, the payload shape, and the handler are all exercised together."* **The payload-shape half
  is false.** The test hand-builds `payload: json!({ "media_id": media_id })` with a synthetic `Job`
  rather than reading the row `complete` actually wrote, so it proves `plan` can read *the payload
  the test itself authored*. Nothing else covers it: `both_media_kinds_are_routed` also builds its
  own, and `completing_takes_a_snapshot_and_queues_exactly_one_job` counts rows by `effect_key`
  only. Grepping every test for `payload` gives three hits, all writes.

  **Failure scenario:** rename the key in `usecase/media.rs:346` or in `lib.rs:323` and **the whole
  gate stays green** while, in production, every media job dead-letters with "the payload carries no
  readable media_id" and no photo ever publishes. **Smallest fix, three lines:** read the real
  payload with `SELECT payload FROM jobs WHERE effect_key = $1` and pass it into the `Job`. Runtime
  API, so no `.sqlx` entry.
- **F37 · `correctness` (the recipe) · plan Step 9. FIXED IMMEDIATELY, because Task 9 was reading
  it.** The block a future reader would paste into `CLAUDE.md` still carried the **pre-reversal**
  contract: `{variant}.jpg`, *"The variants are JPEG, not WebP, and that is a constraint rather than
  a preference"*, and — the dangerous one — ***"Serving is signed GET URLs with a five-minute TTL…
  Not a public bucket"***. Two contradictory copies of the same contract, disagreeing about **the
  security posture of stored user photos**, with `apps/api/CLAUDE.md` holding the correct version.

  A Task 9 writer reading it would reason that "a signed URL survives deletion for five minutes, so
  the revocation window is bounded" — **there is no such window**; a public URL works until the
  object is gone. All five stale passages were corrected in place, the JPEG paragraph now records
  *why* it was right for the dependency it had (with the measurement table), and the serving
  paragraph now carries the AM-119 consequence. Task 9 was messaged directly.
- **F38 · `hygiene` · `tests/media_flow.rs:741`.** The test is named
  `a_photo_goes_from_a_phone_to_three_signed_urls`. Reads are **unsigned**, and the body's own
  comment two lines down says "public URL". A test name is the first thing a reader sees and this one
  states the reversed security model. Rename to `…three_public_urls`.
- **F39 · `hygiene` · plan Step 7.** The expected per-file counts are wrong for **four of five**
  suites — expected `media_flow` 13 · `media_worker` 9 · `media_objects` 9 · `media_repo` 9 ·
  `job_queue` 12; actual **16 · 7 · 10 · 10 · 12**. So AC7 ("every test file's own count was read")
  was checked against numbers that do not describe the repository.
- **F40 · `hygiene` · `lib.rs:304`.** `Work`'s `#[derive(Debug, PartialEq, Eq)]` is entirely unused —
  `matches!` needs no `PartialEq` and the `if found == id` guard uses `Uuid`'s. Three derives that
  can go.

**One asymmetry the reviewer put on the record and argued should stay as it is:** `grant-admin`
demands a reason from stdin and writes an audit row; `media-cleanup` demands nothing and writes none,
so "who triggered the sweep that deleted this user's media" is answerable only from the `jobs` row's
`created_at`, and a human is indistinguishable from a scheduler. **The absence is correct** — the
sweep executes a fixed expiry policy and cannot target a person or a media, so an actor field would
record only "somebody ran the GC" — **but `CLAUDE.md`'s `media-cleanup` paragraph is where that
should be said out loud**, so the next reader neither re-derives it nor "fixes" it.

**A heads-up the reviewer gave Task 9, which the controller relayed:** `media_worker.rs:170-177`
matches `MediaState` with **no `_` arm**, so adding `MediaState::Deleted` **breaks the build** until
its writer decides what a `process` job for a deleted media should do. That is the compiler doing the
right thing, and saying so in advance is what stops it being investigated as a defect.

---

### Task 7 — reviewed on `fable` (writer was `opus`). APPROVE with three `correctness` findings, zero `structural`.

The strongest review of the nine. It verified every measured claim, walked the ordering edge by
edge against the doc, and then did what the brief asked and the writer could not: **hunted for a
two-worker interleaving that no retry recovers, and found one.** It also confirmed the diff is
byte-identical to the files on disk.

- **F30 · `correctness` (product-visible, NOT latent) · `usecase/media_worker.rs:389-415`.
  EXIF ORIENTATION IS NOT READ, NOT APPLIED, AND THEN STRIPPED.** Verified against the `image`
  0.25.10 source: `ImageReader::decode` (`src/io/image_reader_type.rs:311`) does not touch
  orientation at all, and `DynamicImage::apply_orientation` (`src/images/dynimage.rs:1161`) must be
  called by hand. **So a phone JPEG stored landscape-with-an-Orientation-flag decodes unrotated,
  the re-encode discards the flag — which is the point, for GPS — and all three variants serve
  permanently sideways, with `width`/`height` recorded swapped.**

  **The word "orientation" appears ZERO times in the plan, the spec, the module, and the domain
  crate.** This is a recipe gap, not an implementer's slip. Mitigated *today* only because AM-270's
  `expo-image-manipulator` bakes orientation in before upload, so the mobile path is safe — but
  `complete` accepts any JPEG that passes the sniff, and the backoffice is a planned surface.
  **Smallest fix, ~6 lines in `render`:** `reader.into_decoder()` → `decoder.orientation()`
  (falling back to `NoTransforms`) → `DynamicImage::from_decoder` → `apply_orientation` → take
  `width`/`height` from the **oriented** image rather than the header. The plan and spec need the
  decision recorded too, or the next ticket reproduces it.
- **F31 · `correctness` (latent — needs lease expiry plus a sub-second crash) ·
  `usecase/media_worker.rs:269-275`. The `!flipped` arm returns `Ok` without `discard_inputs`, and
  there is a window in which NOTHING ever deletes the snapshot.** The path: worker A loses its lease
  mid-encode (>300 s), the job is re-leased to worker B, **A wakes first, flips `true`, and crashes
  before `discard_inputs`**; B finishes, sees `flipped == false`, returns `Ok`, and — holding the
  lease — settles the job **done**. The job is never redelivered, so the `Ready` arm that the doc
  relies on for recovery never runs. `staging/` is caught by its lifecycle rule; **`processing/` has
  no lifecycle rule** and its row is now `ready` with `pending_expires_at = NULL`, outside the sweep.
  **The snapshot — the geotagged original, in a world-readable bucket — leaks forever: exactly the
  artefact this writer's own privacy change exists to prevent.** **Smallest fix:** make the
  `!flipped` arm `return discard_inputs(objects, media_id).await;`. Delete is idempotent and the key
  is derived from the id, so the winner having already deleted makes it a no-op. Three lines.
- **F32 · `correctness` (latent — multi-process only) · `media_repo.rs:333` +
  `media_worker.rs:491`. `forget` deletes without re-asking its guard.** `cleanup` reads
  `due_for_cleanup` (guarded `state <> 'ready' AND pending_expires_at <= now()`), deletes the
  objects, then calls `forget` = `DELETE FROM media WHERE id = ANY($1)` **with no state guard.**
  With two worker processes — which the design supports via `SKIP LOCKED` and the deployment does
  not yet run — worker 1 sweeps a `processing`-expired row X while worker 2 is running
  `process(X)`; worker 2 publishes and `mark_ready` succeeds, then worker 1's `forget` deletes a row
  that is now `ready`. **The variants worker 2 just wrote become objects no row names**, reachable
  only by a LIST the design refuses. The other order leaks too. **At concurrency 1 this cannot
  happen** — `process` and `cleanup` never overlap. **Smallest fix:** add
  `AND state <> 'ready' AND pending_expires_at <= now()` to `forget`, re-asking the due predicate
  under the delete — `security-coverage` Q3 applied to a sweep. The residual (a sweep deleting
  objects a parallel process just wrote) needs a sweep that claims the row out of `processing`
  first; **record that for the day a second worker process exists, do not build it now.**
- **F33 · `test-integrity` (low) · `media_worker.rs`,
  `a_published_variant_carries_no_metadata_at_all`.** The proof of absence covers only the opaque
  path: an alpha-bearing output **must** use the extended `VP8X` form (an `ALPH` chunk), so the
  `VP8 ` assertion cannot extend there. One line: add
  `!bytes.windows(4).any(|w| w == b"EXIF" || w == b"XMP ")` to the transparency test.
- **F34 · `hygiene`, accepted · `media_worker.rs:354-357`.** If `discard_inputs` inside `fail()`
  fails — storage down at that moment — the job dead-letters permanently with no retry and the
  geotagged original waits for the 30-day sweep. The *crash* case is covered (redelivery hits the
  `Failed` arm, which discards); this is the fail-soft case. Named by the writer itself.

**All three deviations were verified and upheld:**

- **`encode_simple` — both of the writer's claims are TRUE**, checked against the `webp` 0.3.1
  source: `from_image` returns `Result<Self, &'a str>` with an `Err("Unimplemented")` arm, and
  **`encode` is `self.encode_simple(false, quality).unwrap()` — an unwrap inside the dependency, on
  a production path, which our own `-D warnings` cannot catch.** A real improvement over the
  controller's brief. Residual panics inside `encode_simple` are caught by `spawn_blocking` →
  `JoinError` → permanent.
- **Alpha preservation cannot produce a wrong result for an opaque image** — the branch is on the
  *source* colour type, both paths encode identical pixels, and libwebp emits no `ALPH` chunk when
  there is no transparency, which is why the writer measured byte-identical output.
- **"Every terminal arm" was walked one by one.** `Ready|Failed` discards **and retries** (returns
  `Result`, so transient failure redelivers) rather than best-effort; the snapshot-missing and
  render-failed arms go through `fail()`; the `Pending` arm deliberately does not discard, which is
  defensible because the row still carries `pending_expires_at` so `staging/`'s lifecycle rule bounds
  exposure to hours. **The `!flipped` arm is the real gap — F31.**

**F27 escalated, and this is the sharpest thing in the review.** In a *release* build the failure is
not a boot loop but **half-working**, which is far worse: `presign_put` signs locally without TLS, so
upload URLs still mint and clients PUT successfully straight to R2 — while `head()` in `complete` and
every worker call fail `Unavailable`. **Uploads are accepted and never published, with no error at
boot.** Concrete recommendation for whoever owns deployment: have `/readyz` do one real R2
round-trip — a `head` on a key that certainly does not exist, where `NotFound` means TLS is alive and
`Unavailable` means it is broken — plus `ca-certificates` in the production image.

**F21 · the migration's `COMMENT ON TABLE` still says `{variant}.jpg`.** The reviewer judged the
writer's reason for holding off as **no longer fully valid** — the database is empty and the branch
is unmerged — but caught that the project rule's **third** condition, "nothing else is running
against your development database", **fails while Task 8 is running.** So: amend it in the fix pass,
immediately after Task 8's manual run and before the commit. That window is exactly the one the rule
allows.

---

### Task 6 — reviewed on `fable` (writer was `opus`). Verdict: APPROVE. Nothing in its own diff needs changing.

The reviewer verified all seven pressure points rather than accepting them, and settled two
questions the controller had put to it explicitly.

**F27 ADJUDICATED — the writer was right and Task 3's review was wrong.** Both claims could not
stand: Task 3's reviewer said "`Objects::new` infallibility is real — no swallowed error, no I/O",
and Task 7's writer said it panics. **The evidence picks the writer's side:**
`aws-smithy-http-client`'s rustls provider reads the platform's native trust store *while the
client is constructed* and aborts when it parses no roots. That is filesystem I/O **and** a panic
path, inside a function documented "No I/O and no failure". The controller's non-reproduction shows
only that the failure is environmental, not that it is absent.

**The reviewer then declined to ask for a `Result` return, and the reasoning is right:** a container
image without a CA bundle panics at the composition root, at **boot** — which is fail-fast, and a
configuration defect surfacing at startup beats one surfacing at the first request. Threading a
`Result` through `AppState` would buy nothing a boot loop does not already make obvious.
**Fixed as advised: the doc comment now names the trust-store read, the panic, the `LazyLock`
poisoning that makes it present as a parallel-only failure, and — the part worth acting on — that
whatever builds the production image owes `ca-certificates`.** It also records that `debug_assert!`
is compiled out in release, so a release binary in that situation gets a client whose every request
fails TLS rather than the loud abort a debug build gives.

**F28 ADJUDICATED — the decline is upheld, with the number the writer did not have.** One R2
Class-B `HEAD` costs about **$0.36 per million**, so an authenticated attacker burning **$1** of
bucket money must send ~2.8 million requests — each of which costs the API server an auth check and
a database read, far more than it costs the bucket. New rows are already bounded by `allow_presign`
(60 per 15 min) and `MEDIA_PER_USER` (200). **A bespoke second limiter would guard the cheapest
thing in the request.** If a global per-user request limiter ever lands, `complete` belongs under
it; building one here would be the over-engineering the plan declined.

**Three verifications worth keeping:**

- **`"*"` as an ETag is genuinely unreachable.** `head()` returns `e_tag().unwrap_or_default()`, so
  the only synthetic value is `""` — which, sent as `x-amz-copy-source-if-match`, matches nothing
  and yields 412 → `SourceChanged`. **It fails closed.** That closes the one limit Task 6's writer
  named against itself.
- **The crash window between the copy and the commit is recoverable**, and by code that already
  exists: a retried `complete` re-HEADs and re-copies over the same conditional source, and an
  abandoned row is collected because Task 8's `keys_of` deletes **both** `staging_key` and
  `processing_key` for every swept row. So `CLAUDE.md`'s invariant — an object is never left without
  a row that names it — holds, because the pending row names the key deterministically.
- **`completing_a_row_that_is_not_pending_answers_202_and_does_nothing` is not a status-only test.**
  It asserts 202 (a status axum never produces on its own), `job_count_for == 0`, and the state
  unchanged, per state, across all three non-pending states. Under CI's `object-storage.invalid`
  endpoint, a guard moved after the `HEAD` turns that 202 into a 500 and the assertion fails. The
  writer's claim was real.

- **F29 · `hygiene`, accepted by design · a slow duplicate `complete` can orphan one snapshot.**
  A duplicate that passes the pending guard and then stalls can execute its `copy_if_match`
  **after** the fast path's worker has already processed and deleted `processing/{id}` — recreating
  the snapshot beside a now-`ready` row, because the copy sits outside the transaction by design.
  **Cost: one stray object, never wrong data** — the conditional copy guarantees identical bytes —
  and it is still named by the row's deterministic key, so it is collected whenever that media row
  is eventually deleted. Closing it would mean moving the copy inside a row lock, serialising
  storage I/O against the database for a race that costs one object. **Recorded, not fixed.**

---

### Task 6 — two findings raised by the WRITER, not by a reviewer

Both are outside Task 6's own files and it correctly declined to fix either.

- **F27 · `correctness` · `adapter/objects.rs`. `Objects::new` can PANIC where its doc says
  "no I/O and no failure".** With no readable native root certificates,
  `aws-smithy-http-client` aborts at `rustls_provider.rs:163` — *"TrustStore configured to enable
  native roots but no valid root certificates parsed!"* — and **every media suite dies inside
  `app!` before its first assertion.** The writer worked around it with
  `SSL_CERT_FILE=/etc/ssl/cert.pem`.

  **The controller could not reproduce it.** `cargo test --test media_flow` passes in the normal
  shell without that variable, and the earlier full `make be-check` passed **451 tests** including
  all eleven `*_flow.rs` suites that construct a real `AppState`. So it is specific to that agent's
  sandboxed shell, and **CI is very unlikely to hit it** — `ubuntu-latest` ships `ca-certificates`.

  **But the finding stands and Task 3's reviewer and this writer directly contradict each other:**
  Task 3's review asserted "`Objects::new` infallibility is real — no swallowed error, no I/O",
  while this is filesystem I/O that can fail and does. Reading a trust store is not network I/O, but
  it is I/O. **What it means in production:** a container image built without a CA bundle gets a
  **startup panic** rather than a reported configuration error — the same class as a missing
  environment variable, but arriving as an abort instead of `Config::from_env()`'s collected list.
  Task 6's reviewer has been asked to decide which of the two readings is right.
- **F28 · `hygiene` (a real cost, low severity) · `complete` has no rate limit.** Once a row flips
  to `processing`, every later call returns 202 with **zero** storage calls, and new ids are bounded
  by `allow_presign` (60 per 15 min) and `MEDIA_PER_USER` (200). **What is not bounded:** repeated
  `complete` on a `pending` row whose object was never uploaded costs **one R2 Class-B `HEAD` per
  request, forever.** The plan's minimality section explicitly declines a second limiter, so the
  writer did not add one — correctly, since that is a decision rather than a slip. It is worth
  deciding rather than guessing, and it now costs **real money on another product's bucket.**

**An environment fact for Tasks 7 and 9, discovered by probing the live bucket:** R2 answers **411**
to a PUT with no `Content-Length`, and `reqwest`'s empty body does not send that header — so
`.header("content-length", "0")` is required to create a zero-byte object at all. That is why the
F17 test does its own PUT rather than using the shared helper.

---

### Task 5 — reviewed on `opus`. No `structural`, no `correctness`. Five findings, all test or hygiene.

Every one of the six things the brief asked it to push hardest on **holds**, and it verified them
rather than accepting them:

- **Ownership.** `find_unscoped` appears in `media_worker.rs:220`, its own definition, and six test
  call sites — **zero hits in `usecase/media.rs` or `adapter/http/media.rs`.** `view` calls
  `find_owned(&mut conn, owner, id)` with the argument order matching the definition. The
  "no such media" / "not yours" collapse is preserved, so there is no existence oracle, and
  `one_account_cannot_read_another_accounts_media` **does** fail if the call is swapped.
- **The advisory lock is correctly ordered and genuinely released.** `pool.begin()` →
  `pg_advisory_xact_lock` → `count_owned` → `insert_pending` → `commit`. **Lock before count**, so
  check-then-act is actually closed; a lock taken after the read would guard nothing. Both exits
  release it, because it is transaction-scoped. And the reviewer **checked the key space
  empirically instead of assuming it** — a read-only `SELECT hashtext(...)`:
  `media_quota=1625241390`, `parts_allowance=-1644120097`, `platform_role=1561263000`, all
  distinct, with `part_repo`'s single-argument form living in the disjoint 64-bit space.
  `presign_put` sits **outside** the lock, so nothing slow is serialised.
- **Mass assignment is structurally impossible**, not merely absent: the request DTO has two
  fields, and `id`, `owner_user_id`, `state`, `mime`, and `pending_expires_at` are all
  server-minted. `deny_unknown_fields` is absent from **all 17** request DTOs in `adapter/http/`,
  so that is the repository's standing convention rather than a Task 5 omission.
- **`ErrorCode::ALL`'s declared length `[ErrorCode; 11]` makes drift a COMPILE error**, not a test
  failure — the strongest form of that guarantee. The Indonesian message says *delete*, not *wait*:
  *"Penyimpanan foto kamu sudah penuh. Hapus beberapa foto dulu."* — which is the entire reason the
  code exists.
- **Zero `tracing::`/`log::`/`println!` hits in either production file**, so no presigned URL can
  reach a log. `ObjectError`'s `Display` deliberately carries no SDK detail; causes live behind
  `#[source]` precisely so a `format!` cannot put a signature somewhere with no retention policy.

- **F22 · `test-integrity` · `tests/media_flow.rs`.** `a_pending_upload_has_no_urls_to_hand_out_yet`
  **cannot fail.** `variants` has exactly one writer — `mark_ready`, which sets `variants` and
  `state = 'ready'` in the *same* statement — so `variants` non-empty implies `state = 'ready'`,
  always. The test reserves a `pending` row whose `variants` is the column default `'{}'` and
  asserts the response array is empty, which the `.map().collect()` would produce **with the guard
  deleted**. It pins the database default, not the guard its own message names. **Smallest fix:**
  force the row to `state='processing'` with `variants=ARRAY['lg','md','thumb']` and a non-null
  expiry (which `media_expiry_matches_state` permits), then re-assert — the assertion then fails the
  moment the guard is removed.
- **F23 · `test-integrity`.** The quota boundary is tested **on one side only** — exactly the shape
  of F4. It inserts 200 and asserts 429, catching `>` where `>=` was meant; it never asserts that
  **199 still allows** a reservation, so `count >= MEDIA_PER_USER - 1` — refusing everyone one early
  — passes green. The plan's own words for this task are "the boundary is where an off-by-one
  lives"; half a boundary is one direction of it.
- **F24 · `test-integrity`.** `..._refused_before_anything_is_minted` asserts only the status, never
  the "before anything" its name claims. The behaviour is right — `policy::accept` runs ahead of
  `pool.begin()` — but the test passes unchanged if a future edit moves validation after
  `insert_pending`, **leaking a `pending` row into the quota on every rejected upload.** One line
  fixes it: `assert_eq!(media_count_for(&pool, user_id).await, 0)`. Its sibling
  `a_declared_size_past_the_limit_is_refused` additionally omits the `["error"]["code"]` assertion.
- **F25 · `hygiene` · THE RECIPE, AND FIXED IMMEDIATELY BECAUSE TASK 8 STILL READS IT.** Task 5's
  plan **code blocks** were stale in three ways the writer's seven-spot sweep missed: two comments
  still said bytes travel "to **MinIO**", a panic message still named the **`S3_*`** keys, and the
  `a_signed_in_person` helper still took `(&app)` and read `body["data"]["user"]["id"]` — under a
  directive telling the reader *not* to query by email because it "would hide the wrong
  assumption". **That directive had become wrong advice:** `/auth/register` answers
  `TokensResponse` with no `user` object at all, so there is no shape to get wrong and nothing to
  hide. Following it literally is what made every id-needing test panic. Fixed in place — ten
  mechanical edits plus a rewritten helper and a rewritten directive that records why it flipped.
- **F26 · `hygiene`.** `PRESIGN_PER_USER` / `allow_presign` has **no test** — the constant, the key
  shape `rl:presign:user:{uuid}`, and the fail-closed path are all unexercised, and nothing would
  fail if the limiter call were deleted. Its siblings `allow_login` and `allow_register` do have
  coverage. Cheapest version: 61 reservations against one fresh account, asserting the 61st is 429
  with `too_many_requests` — which also distinguishes it from `media.quota`'s 429.

**One carry-forward for Task 8, and it is the sharpest observation in the review.** The bucket is
public by the owner's decision, so **`view` being owner-scoped is what makes the "UUID v7 is
unguessable" argument hold at all.** Any future endpoint that hands a `media_id` or a variant URL
to a non-owner — a feed, a shared build page, **AM-119's `vehicle_photos`** — silently converts
that photo to public. The anti-goals block records the trade; Task 8's `apps/api/CLAUDE.md` media
section must name it so AM-119 meets it deliberately rather than discovering it.

**One honest gap the reviewer named and declined to raise as a finding**, correctly: a 404 from
`find_owned`, a 429 from the limiter, and a 429 from the quota all return with **zero server-side
record**. Someone walking `/media/{uuid}` produces silence indistinguishable from a broken client.
That is not a Task 5 regression — no route in this codebase logs a refusal today — so it is an
ADR-level decision rather than a per-route fix.

---

### Task 5 — the controller's own gate run caught a CI-breaker the writer's run could not

- **F21 · `correctness` · `tests/media_flow.rs`. FOUND AND FIXED BY THE CONTROLLER.**
  `a_reservation_returns_an_upload_url_the_client_can_actually_use` PUTs real bytes to the
  presigned URL via `reqwest`, and was **not** ignored. It passes locally, because a local run
  reads real credentials from `.env`. **CI carries placeholders by the owner's decision** —
  `CLOUDFLARE_R2_ENDPOINT: https://object-storage.invalid`, and `.invalid` is a reserved TLD
  (RFC 2606) that never resolves. **Task 3's reviewer predicted this exact failure** — *"any test
  that dereferences a minted URL would hit `object-storage.invalid`"* — and Task 5 walked into it
  while reporting the test "runs normally in CI".

  The controller did not reason about it. It simulated CI's exact environment against that test:

  ```
  CI_SIM_EXIT=101
  panicked at crates/runtime/tests/media_flow.rs:192:10:
  uploading: reqwest::Error { kind: Request,
    url: "https://object-storage.invalid/ci-has-no-bucket/anakmobil/staging/01a02b18-…",
    source: ConnectError("dns error", … "failed to lookup address information") }
  ```

  **The `backend` job would have been red on the first push.** Marked `#[ignore]` with the reason
  and the local command in a comment, then re-simulated: **`EXIT=0, 6 passed, 1 ignored`**. Only
  this one test needed it — minting a URL touches no network, so the other six run in CI.

  Two things that run confirmed as a side effect: **`KEY_ROOT` is live** (the failing URL reads
  `…/anakmobil/staging/01a02b18-…`), and the presigning itself works with placeholder credentials,
  which is what makes CI's placeholder scheme sound.

**A warning Task 5 surfaced that changes how the controller finishes.** `cargo sqlx prepare
--workspace` **fully replaces** `.sqlx/` from what it captures in that pass — so if the tree fails
to compile at that instant, it writes "no queries found" and **wipes the directory to near-empty**
rather than leaving it alone. Task 5 hit this twice while Task 7's edits were landing, and it is
what produced the transient 75-entry cache the controller saw. **`be-prepare` must therefore be run
once, alone, with every tree confirmed compiling and nothing else building.**

---

## Incident — the controller serialised nothing, twice

**The defect is the controller's briefing, not any implementer's code.** Every writer brief in
this run ended with `make be-test`, and `be-test` is `cargo test --workspace`. When two writers
were in flight at once, two `cargo test --workspace` processes ran against **one** development
database.

`tests/job_queue.rs` fences itself with a `Mutex` that is **process-local**. Each integration-test
file is a separate binary and each `cargo test` invocation is a separate process, so that fence
cannot see across them. Two runs interleave, claim each other's fixture jobs, and burn each
other's attempt counters.

**It happened twice.**

- **First, during wave A.** Four orphan rows were left in `jobs` — `test.dead`, `test.expiry` ×2,
  `test.lostlease`, created 17:28–17:29. Task 4 reported two `job_queue` failures it could not
  explain and correctly declined to delete state it did not own. The controller cleaned them
  (`DELETE FROM jobs WHERE kind LIKE 'test.%'`, 4 rows) and confirmed the table empty. One row had
  changed from `queued` to `leased` **between two of the controller's own queries** — which is how
  the second concurrent run was caught in the act.
- **Second, with Tasks 5 and 7.** PIDs 81350 and 79401, both `cargo test --workspace`,
  simultaneously. Task 5's agent notified while still *waiting* on its own background run — the
  same "a notification is not completion" trap this project recorded in AM-358 — and the controller
  correctly declined to treat it as landed or to dispatch Task 6.

**Two consequences beyond the wasted time**, both real:

1. **A writer's test failures become unreadable.** A `job_queue` failure in that window says nothing
   about the writer's own diff, so every such report needs the controller to separate collision from
   defect — which is exactly the reasoning the loop is supposed to spend on real findings.
2. **`.sqlx/` was corrupted transiently.** Task 5 ran `cargo sqlx prepare` while its own code did not
   compile, so the cache regenerated **partially** — 75 entries, many showing `D` in `git status`,
   with all nine `media_repo` queries failing against it. Not a defect in Task 4; a side effect of
   iterating under a concurrent run.

**What should have been briefed instead, and what will be from now on.** Concurrent *writers* are
correct and the plan's map was right to call for them — the parallelism is real. What must not be
concurrent is the **full-workspace test suite**. A writer should run only its own scope
(`cargo test --test <its suite>` plus `--lib`), and the controller runs `make be-test` **once,
serially, with nothing else in flight** — which it does anyway, since a writer's gate report is a
claim rather than evidence. The brief was asking each writer to do the controller's job, in parallel,
against shared state.

**Nothing here changes a verdict.** Every gate that decided a task's status in this run was
re-executed by the controller alone. The cost was time and two rounds of cleanup, not a wrong call.

## Finishing — what shipped, and one more end-to-end proof

**Ten commits, `b158120..3812bfa`, 65 files, 16,133 insertions.** PR #33 into `dev`.

**Controller's final gates, run alone with nothing else in flight:**

```
make be-check       EXIT=0    483 passed, 0 failed, 25 ignored
make be-sqlx-check  EXIT=0    116 entries
make be-boundary    EXIT=0
```

**A third end-to-end proof, run against the deployed code with the owner's own test account** —
not the agent runs, and not a test. The account was created through the real `/auth/register`
rather than by SQL insert, so the password hash is genuine and it actually logs in:

```
PUT      HTTP 200
complete HTTP 202
worker   INFO media published media=01a02c0c-e0b5-71c3-a05c-378764b7c8b8 width=1672 height=941 variants=3

lg     HTTP 200   52,744 bytes   RIFF … Web/P image, VP8 encoding, 1600x900
md     HTTP 200   17,062 bytes   RIFF … Web/P image, VP8 encoding, 800x450
thumb  HTTP 200    3,964 bytes   RIFF … Web/P image, VP8 encoding, 320x180
```

**The `lg` byte count is 52,744 — identical to the measurement taken before a line of this
pipeline was written**, when the WebP-versus-JPEG decision was being made. So the deployed encoder
produces byte-for-byte what the probe predicted, which is a stronger statement than "the tests
pass": the number that justified adding a C dependency is the number the running system emits.

**Left in place deliberately, for the owner's manual test tomorrow:** the account
`oksa@anakmobil.test` and one `ready` media row with its three variants. That row is the same shape
as F35's leak — a `ready` row the sweep will not collect — but it is intentional, it is named here,
and `DELETE /media/{id}` is how it goes away, which is itself worth their testing.

**`docs/manual-test-media.md`** carries the paste-ready sequence, the four things worth checking
beyond "it worked" (portrait orientation, another account's media answering 404, a PDF renamed
`.jpg`, and delete), and the debugging order when nothing publishes.

**One change outside this ticket's scope, disclosed rather than buried.** Commit `3812bfa` adds
sqlx force-non-null markers to three columns in `vehicle_repo.rs` and documents why. It is not
AM-359 work — it was forced by working against a *populated* development database, where the
planner rewrites `vehicles LEFT JOIN vehicle_variants` as a `Hash Right Join` and sqlx then marks
every column of `v` nullable. The columns are `NOT NULL` in the schema and `v` is the FROM table, so
the `!` states a fact rather than papering over one. It got its own commit so it can be reverted
independently. **The controller initially told the user this commit was comment-only and that was
wrong** — it changes query text; corrected on inspection.

**Local servers stopped.** The API and worker started for the smoke test were shut down; `ps`
confirms zero. The development database was left at one account and one media row, both named
above, rather than at zero — because zero would have meant the owner starts tomorrow with nothing
to look at.

---

## Incident 2 — "a notification is not completion", three times

A subagent's completion notification fires whenever it stops with no live background children of
its own. **That is not the same as finishing.** Three tasks in this run notified while still
*waiting* on work they had started themselves:

- **Task 3** notified while a background `be-test` was still running.
- **Task 5** notified with the message *"Waiting for the monitor to report the background test
  run's completion before continuing with the remaining gates and final report."*
- **Task 9** notified with *"I'll pause tool calls now and wait for the Monitor notification."*

**Each time the controller checked the tree rather than the notification, and each time the task
was genuinely unfinished** — so no task was ticked early and no verdict was wrong. Task 9's
migration files existed while `pg_enum` still showed `pending,processing,ready,failed`, which is
exactly the kind of half-done state a notification cannot tell you about.

**This project already knew.** AM-358 recorded the same trap and produced the rule this run
followed: *a task is finished when its gates have been run to completion and their exit codes read,
not when a notification arrives.* Knowing it is what made the checks cheap; it did not stop the
pattern recurring, because the notification is the same shape either way.

**What the controller does about it, and it is the whole defence:** on every completion
notification, look at the tree before believing the report — `git status`, the relevant database
state, and `ps` for still-running `cargo` processes. Where the task was still waiting, resume it
with a message rather than treating the partial work as landed. That is three cheap checks against
three would-have-been-wrong ticks.

**What would remove the trap rather than defending against it:** briefs should tell writers to run
their gates in the **foreground** and report, rather than backgrounding a suite and waiting on a
monitor. The backgrounding buys the writer nothing — it has nothing else to do while its own tests
run — and it is what creates the ambiguous stop.

---

## Review findings ledger

Severity: `structural` (raise and fix now — a column, a constraint, or a public
signature) · `correctness` · `test-integrity` · `hygiene`.

---

## Consolidated ledger — read THIS, then the per-task detail below

**Forty findings across nine reviews. Read as a list they look like forty unrelated defects; read
together they are four roots and a tail.** Ranked by what each costs, worst first. Every item names
its finding number, so nothing below is dropped — the earlier failure this consolidation exists to
prevent is a summary that silently loses an entry.

### Root 1 — the plan text kept describing a design the owner had reversed (F25, F37, F20, F39, F5, F6)

**Six findings, one cause.** The owner reversed three decisions mid-execution — public bucket, lossy
WebP, no MinIO — and the controller added a fourth (`KEY_ROOT`). Each reversal was applied to the
*code* immediately and to the *plan* only where someone happened to look. So Task 5's blocks still
imported `presign_get`; Task 8's Step 9 block still said ***"Not a public bucket"***; Task 3's
interface block still showed un-prefixed keys; Step 7's counts described a repository that no longer
existed; and `policy.rs` presented provisional numbers as settled.

**The one that mattered:** Task 9 was being written against a plan that described the security
posture of stored user photos **backwards**. Fixed on discovery, and the writer messaged directly.

**All six are closed.** The lesson for the next ticket is the cheap one: when an owner reverses a
decision, the plan is a *deliverable* of that reversal, not a record of what was once intended.

### Root 2 — tests that cannot fail, and they clustered on boundaries and on side effects (F3, F4, F12, F22, F23, F24, F33, F36, F2)

**Nine findings, two recurring shapes.**

**Boundaries tested on one side only** — F4 (`MAX_PIXELS` never asserted *accepted* at exactly
24 000 000, which is the native output of every 24 MP full-frame sensor), F23 (the quota refuses at
200 but nothing proves 199 is allowed), F3 (an overflow test whose input never reached the
multiplication). Flip `>` to `>=` in any of the three and the whole suite stayed green.

**Assertions that pin a side effect's *absence* rather than its *cause*** — F22 (a guard whose
deletion changes nothing observable, because the database default produces the same answer), F24 (a
test named "before anything is minted" that asserts only the status), F12 (a sweep assertion the
`CHECK` constraint satisfies without the index predicate), F36 (a payload the test itself authored,
so renaming the real key ships green), F33 (metadata absence proven only for the opaque encode
path), F2 (a constraint written and never probed).

**F36 is the expensive one:** rename `media_id` in either of two places and every gate passes while,
in production, every media job dead-letters and no photo ever publishes.

### Root 3 — the sweep is the only path that removes objects, and three holes bypassed it (F31, F32, F35)

**Three findings, one invariant:** *an object is never left without a row that names it.* Each hole
breaks it differently. **F31** — the `!flipped` arm returns `Ok` without discarding, and one
interleaving settles the job `done` so the recovery arm never runs; the leaked object is the
geotagged original, in a public bucket, forever. **F32** — `forget` deletes without re-asking its
guard, so a second worker process can delete a row that has become `ready`, orphaning the variants
just written. **F35** — the end-to-end test's cleanup is skipped by any of nine assertions, and its
row reaches `ready`, which `due_for_cleanup` excludes **by design**, so there is no path back out.

F31 and F35 are reachable today. F32 needs a second worker process, which the design supports and
the deployment does not yet run.

### Root 4 — `Objects::new` is documented as infallible and is not (F27)

One finding, adjudicated twice because two reviewers disagreed. **The writer was right.** The rustls
provider reads the platform trust store *during construction* and aborts — filesystem I/O and a
panic path, in a function documented "No I/O and no failure". **In release the failure is worse than
a crash: `debug_assert!` is compiled out, so uploads still mint URLs and clients still PUT
successfully, while every `head()` fails — accepted uploads that never publish, with no error at
boot.** Doc corrected; the deployment owes `ca-certificates` and, per the reviewer's recommendation,
a `/readyz` that does one real R2 round-trip.

### The tail — one product-visible defect, and the hygiene

**F30 is not in any root and is the only finding a user would notice.** EXIF orientation is neither
read nor applied before the re-encode strips it, so a phone JPEG stored landscape-with-a-flag serves
**permanently sideways**, with `width`/`height` swapped. The word "orientation" appears **zero
times** in the plan, the spec, the module, and the domain crate — a gap in the recipe, not a slip.
Safe today only because AM-270 bakes orientation in before upload; the backoffice is a planned
surface that will not.

**Accepted, recorded, not fixed:** F28 (no limiter on `complete` — the number says an attacker
spends more than the bucket does), F29 (a slow duplicate can orphan one snapshot; closing it means
serialising storage I/O against the database), F34 (a fail-soft discard leaves an original for the
30-day sweep), F15 (the `variants` reprocess pathway documented but absent), the sweep's missing
per-subject audit line.

**Hygiene:** F1, F7, F10, F13, F14, F18, F19, F21, F38, F40.

### What the fix pass does, in this order

1. **F31, F32** — the two object-leak holes, both small.
2. **F30** — orientation, the only user-visible defect.
3. **F36, F35, F22, F23, F24, F33** — the tests that cannot fail, F36 first.
4. **F10, F13, F1, F21, F38, F40, F7 and the rest of the hygiene tail.**
5. **F3, F4, F5, F6** — already closed by the controller before the pass began.

**Not done, and deliberately:** F28, F29, F34, F15, and F32's residual (a sweep that claims a row
out of `processing` before deleting its objects) — each is recorded above with the reason.

---

## Fix pass — done, and every fix was WATCHED RED before it was called fixed

Dispatched `opus`. **Nothing skipped**, which is the specific failure this pass existed to avoid —
an earlier consolidation in this run dropped three entries and it took a writer to catch it.

**Closed:** F31 · F32 · F30 · F36 · F35 · F22 · F23 · F24 · F33 · F10 (doc only, as named) · F13 ·
F1 · F21 · F38 · F40 · the stale `CLAUDE.md:288` Task 9 passage · the `media-cleanup` audit note.
Earlier by the controller: F3 · F4 · F5 · F6 · F7 · F16 · F18 · F19 · F25 · F27's doc · F37 · F9.

**Every red was produced by reverting the fix, not by reasoning.** That distinction is the whole
value of this pass, so the evidence is recorded rather than summarised:

| Fix | Source reverted | The red |
|---|---|---|
| **F31** | the arm back to `return Ok(())` | `the snapshot -- the client's original, with its GPS -- outlived the publish` |
| **F32** | the guard off the DELETE | `left: 1, right: 0` — "orphaning the variants the other worker had just written" |
| **F30** | (test written FIRST, against unfixed `render`) | `left: (400, 300), right: (300, 400)` — "the recorded dimensions came from the header" |
| **F36** | payload key `media_id` → `media` | `Permanent("the payload carries no readable media_id")` — the exact production dead-letter |
| **F35** | the `tokio::spawn` out of `scoped` | a `ready` row with NULL expiry, **three real objects, and a leaked job row** |
| **F22** | `view`'s `state != Ready` guard deleted | `left: Some(3), right: Some(0)` — three URLs for a `processing` row |
| **F23** | `>= MEDIA_PER_USER` → `- 1` | `left: 429, right: 201` — the 200th upload refused |
| **F24** | `policy::accept` moved after `insert_pending` | `left: 1, right: 0` on **both** siblings |

**Three things the writer did that were better than the brief asked for:**

- **F31's interleaving is made deterministic with a Postgres row lock rather than a sleep.** A
  `SELECT … FOR UPDATE` blocks the worker's `mark_ready` UPDATE but **not** its MVCC read — so the
  worker provably saw `processing` and is parked at exactly the statement under test, and the test
  then plays worker A. A sleep-based version would have been flaky and would have proved less.
- **F30's fixture validated itself.** The test's own guard (`decoder.orientation() == Rotate90`)
  passed in the *same run* that produced the red — which is what proves the red came from our code
  rather than from a broken hand-built EXIF block. Without that, a red from a malformed fixture and a
  red from the real defect are indistinguishable.
- **It preserved something `decode()` does and `into_decoder()` does not:**
  `Limits::reserve(decoder.total_bytes())`. Dropping it would have silently removed **the only guard
  against a 24 MP `Rgba32F` PNG — 384 MiB, legal by pixel count and past `MAX_DECODE_ALLOC`.** The
  orientation fix required switching to `into_decoder()`, and this is the kind of thing that switch
  loses by default.

**And it was honest where a red was not reachable.** For F33 it said so plainly: nothing in this
repository writes metadata, so the fix is a *widening* of an existing structural claim to the alpha
encode path rather than the closing of a live hole — "and I'm stating that rather than implying
otherwise." It also drafted one extra assertion and **removed it as scope creep** without being
asked.

**Gates, the writer's run:** `be-fmt` 0 · `be-lint` 0 · `be-boundary` 0 · `be-prepare` 0 ·
`be-sqlx-check` 0 · **`be-test` 0 — 483 passed, 0 failed, 25 ignored**. Plus the `--ignored` R2
suites against real credentials: `media_flow` **7/7**, `media_objects` **10/10**, `media_worker`
**8/8**. **No `#[allow]` added anywhere.** `.sqlx` 116 → 116, no deletions introduced.

**Ignore split after the pass:** `media_flow` 15 running / 7 ignored · `media_objects` 0/10 ·
`media_worker` 0/8 (was 7 — the new F31 test reaches R2) · `media_repo` 12/0 (was 10 — the two new
tests are database-only and run in CI). **Nothing un-ignored, and no running test newly reaches the
bucket.**

### Two things the fix pass discovered that are not findings against it

- **`make db-drop` cannot run while an uncached query change is pending.** That target runs the app
  binary, which cannot compile offline when a changed query has no `.sqlx` entry yet — and by then
  the database is already dropped. Recovery is `sqlx migrate run` directly, then `be-prepare` (which
  uses its own throwaway database and is unaffected). Worth knowing before the next migration amend.
- **F41 · `test-integrity`, PRE-EXISTING, not one of the forty.**
  `a_full_quota_refuses_the_next_upload_and_says_which_wall_was_hit` leaves roughly **200 `pending`
  rows per run** and always has. The fix pass cleaned them rather than changing the test, correctly —
  it was not in scope. **It wants its own entry, and here it is**, because it is the same shape as
  F35: a test whose leakage is invisible until somebody counts. Unlike F35 those rows carry no
  objects and expire in 24 hours, so it costs tidiness rather than money.

### Task 1 — reviewed on `opus`. Verdict: clean, two low findings, nothing structural.

The reviewer confirmed both high-risk properties independently and then did the work nobody
else had: it proved the sweep index is **planner-reachable**, not merely present.

```
SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off;
Limit
  ->  Index Scan using media_sweep_idx on media
        Index Cond: (pending_expires_at <= now())
```

No `Sort` node and **no `Filter` on `state`** — the partial predicate was fully absorbed,
which proves the query's `state <> 'ready'` matches the index's predicate exactly. It also
found that of Step 6's three probes, only **probe 2** (a `pending` row with the expiry
omitted) can distinguish the equivalence from a one-way implication; probe 1 is satisfied by
both. Worth knowing before anyone "simplifies" the probe set.

- **F1 · `hygiene` · `20260822170037_media.up.sql:4`, and the plan's own Step 2 SQL block.**
  The header states the ordering backwards — *"`POST /media` mints a presigned PUT **and
  inserts** this row as `pending`"* — while the code inserts first and presigns second, and
  Task 4's own doc says the reverse order "leaves an object in storage that nothing in the
  database knows about". The next sentence self-corrects, so the file contradicts itself
  rather than being wrong. **Failure scenario:** a reader who stops at the first clause
  implements presign-then-insert and reintroduces exactly the orphan the paragraph exists to
  prevent. **Smallest fix:** swap the clauses. **This one traces to the plan**, whose Step 2
  SQL carries the same sentence — fix both, or the next ticket copies it forward.
- **F2 · `test-integrity` · Task 1 Step 6.** `media_mime_present` is the one constraint in the
  file with zero verification — Step 6 probes three and AC4 asks for three, and this is the
  fourth. Low cost, since it is a literal copy of the already-proven `jobs_kind_present`, but
  "present but unprobed" is the shape worth naming. **Smallest fix:** one more rolled-back
  `INSERT … mime = '   '` expecting `violates check constraint "media_mime_present"`.

**Three completeness gaps examined and deliberately left open**, each because the guard would
protect a column nobody reads: `processed_at` has no constraint tying it to `state` (no query
in the plan reads the column — it is absent from `Media`, `Sweepable`, and every DTO); a
`ready` row may carry NULL `width`/`height`; and a `ready` row may carry empty `variants`,
which the reviewer rightly calls the sharper case because `view` would then return a `ready`
photo with zero URLs and no error. All three are unreachable through the plan's own write
paths. The verdict to record: **add each guard with its first reader, not now** — a constraint
guarding an unread column is the fourth index this task deliberately declined.

One piece of context the migration comment does not have, and it softens the plan's own
account-deletion gap: `20260817133711_platform_role.up.sql:46-47` gives `role_changes`
`ON DELETE RESTRICT`, and `tests/admin_flow.rs:542` asserts a user with a role-change row
cannot be deleted at all. So the object leak is unreachable for any admin or role-change
target; it is real only for ordinary accounts.

- **F3 · `test-integrity` · `crates/domain/src/media/policy.rs`, self-reported by Task 2's
  writer.** `the_pixel_product_cannot_overflow` passes `u32::MAX, u32::MAX`, but
  `width > MAX_EDGE` short-circuits first, so the `u64` widening the test is named for is
  never executed. With `MAX_EDGE = 6_000` the largest reachable product is 36,000,000 —
  nowhere near `u32::MAX` — so **no input at this function's public boundary can prove the
  widening is load-bearing.** The widening is real defence-in-depth against a future
  `MAX_EDGE` increase or a reordering; the test name simply claims more than the test shows.
  **Smallest fix:** rename it to what it verifies, or drop `MAX_EDGE` in a `#[cfg(test)]`
  constant so the overflow path becomes reachable.

  **Task 2's reviewer supplied the fix and the precedent:** the sibling
  `crates/domain/src/garage/policy.rs:420` (`an_absurd_odometer_does_not_overflow`) already
  does reach its arithmetic, using `i32::MAX` against `i32::MIN`. So the convention exists in
  this crate and the fix is a substitution, not a design question. The analogous input is
  `check_dimensions(6_000, 6_000)` — 36 MP, inside `MAX_EDGE` on **both** axes, so it clears
  the edge checks and actually reaches the multiply.

### Task 2 — reviewed on `opus`. Verdict: substantively clean. No `structural`, no `correctness`.

The reviewer confirmed the public API matches the plan's interface block **exactly** — all
twelve items, with the specified signatures, `const`-ness, and `#[must_use]`, nothing extra
made `pub` — which is the property Tasks 5, 6, and 7 depend on. It also checked the scoped
diff was byte-identical to the on-disk files, so nothing was hidden from the review.

Three properties it verified rather than assumed, each worth recording:

- **No panic is reachable from any input.** The only indexing expression in the file is
  `head[8..12]`, and it sits third in a short-circuiting `&&` behind `head.len() >= 12`. Empty,
  1-byte, 7-byte, and 11-byte slices all return `None`. This is the highest-value property in
  the file, because it is reachable from a hostile upload.
- **The `u64` widening is sound across the whole `u32` domain**, not just the tested value:
  `(2^32 - 1)^2 = 18,446,744,065,119,617,025 < u64::MAX`.
- **Magic bytes match the real specifications.** JPEG's third byte is correctly checked (SOI is
  `FF D8`, every following marker starts `FF`). PNG is the **full** 8-byte signature, not a
  prefix. WebP's offset arithmetic is right — `RIFF` at 0, 4-byte size skipped, `WEBP` at
  `head[8..12]` — and a WAV, also RIFF, is refused. No byte sequence satisfies two formats, so
  check order is irrelevant.

It also settled the declared-vs-sniffed question by reading the schema rather than guessing:
`sniff` deliberately does not require agreement with the declared mime, and that is safe
because the migration records the contract explicitly — the declared type "is a hint for the
presigned Content-Type and never a fact until it is sniffed", overwritten at `complete`. So the
weak `mime TEXT` constraint is not a gap this diff leaves open.

- **F4 · `test-integrity` · `crates/domain/src/media/policy.rs:301-306`. The most valuable
  finding of the run so far.** `MAX_EDGE` and `MAX_UPLOAD_BYTES` each get an at-the-bound `Ok`
  and a one-past `Err`; **`MAX_PIXELS` is tested only on the far side** (`6000×5000` = 30 MP).
  Nothing pins that exactly 24,000,000 is *accepted*, so flipping `>` to `>=` at `policy.rs:160`
  passes the whole suite. And this is not a synthetic edge: **`6000 × 4000` is exactly
  24,000,000 and is the native output of every 24 MP 3:2 full-frame sensor** — Sony A7 III,
  Nikon Z6. The off-by-one would reject a whole class of real photographs while the suite
  stayed green. **Smallest fix:** one line —
  `assert_eq!(check_dimensions(6_000, 4_000), Ok(()));`. While there, pin
  `orphans(&["lg".to_owned()], &[])` returning `["lg"]`: correct per the contract, but it is the
  shape where a caller that built an empty keep-list deletes every published variant, and
  nothing currently asserts it.
- **F5 · `hygiene` · `policy.rs:116-117`.** `Variant::max_edge`'s doc asserts behaviour the
  function cannot have — "Aspect ratio is preserved, and an image already smaller is never
  upscaled" — on an accessor that returns `320`. A reader grepping for where upscaling is
  prevented lands here and finds nothing. **Smallest fix:** phrase it as the obligation it is:
  "Consumers fit the longest edge inside this, preserving aspect ratio, and never upscale."
- **F6 · `hygiene` · `policy.rs:28-38`.** The plan marks `MAX_UPLOAD_BYTES`, `MAX_EDGE`, and
  `MAX_PIXELS` **provisional, pending the owner**; the code's doc comments read as settled. A
  reader of `policy.rs` alone has no signal that 10 MiB is unratified. **Smallest fix:** one
  clause each, or one module-doc sentence naming the three.
- **F7 · `hygiene` · `policy.rs:72-77`.** `image/jpg` is refused, undocumented and untested.
  Some clients genuinely send it (hand-written upload code, older Android WebViews). Refusing is
  defensible — AM-270's `expo-image-manipulator` emits `image/jpeg` and the backoffice is ours —
  but the plan never mentions the case, so the next reader cannot tell a decision from an
  oversight. **Smallest fix:** one assertion beside the HEIC/SVG/PDF cases, or a clause in
  `from_mime`'s doc. **Do NOT silently add `image/jpg` to the allowlist** — that is an owner
  call about what the presigned `Content-Type` may be.
- **F8 · `correctness` (latent, cross-task) · the migration versus `check_dimensions`.** The
  schema declares `width INTEGER` / `height INTEGER` (`i32`) while `check_dimensions` correctly
  takes `u32` — what `image`'s `dimensions()` returns. **Task 4 or Task 7 therefore owns one
  `u32 → i32` conversion at the write.** Safe in practice because `MAX_EDGE` bounds both to
  6,000 long before storage, but it must be a deliberate `i32::try_from` rather than a reached-for
  `as`, which would truncate silently if the bound ever moved.

  **Narrowed by the controller: this lands on Task 7, not Task 4.** `media_repo::mark_ready`
  takes `width: i32, height: i32` and performs no cast of its own, so the repository layer is
  clean and the conversion happens at the **caller** — the worker, which is the only code that
  ever learns an image's real dimensions from `image`'s `dimensions()`. Task 7's brief carries
  this requirement explicitly.

**Two `ponytail` and boundary notes worth keeping.** The reviewer read the imports rather than
trusting `be-boundary`: `policy.rs` has **zero** `use` statements outside its test module and
touches neither `time` nor `uuid` — the plan predicted it would need neither and it does not.
`#![forbid(unsafe_code)]` is already satisfied crate-wide by
`[workspace.lints.rust] unsafe_code = "forbid"` plus `[lints] workspace = true`, so its absence
from the crate root is correct rather than an omission. And it explicitly declined one
"optimisation": changing `orphans`'s return to `impl Iterator` to drop the `Vec` allocation
would complicate the signature for zero measurable gain, and `Vec<&'a str>` is already pinned in
the interface block that three later tasks are typed against.

### Task 4 — reviewed on `opus`. One `structural` finding, FIXED IMMEDIATELY. Rest deferred.

The reviewer confirmed all nine public signatures match the plan exactly, and did the check that
mattered most: it read the **SQL** of all four state-writing statements against
`media_expiry_matches_state` rather than trusting their doc comments.

| fn | state written | `pending_expires_at` written | CHECK |
|---|---|---|---|
| `insert_pending` | `'pending'` | `now() + ($5 * interval)` | ok |
| `begin_processing` | `'processing'` | `now() + ($4 * interval)` | ok |
| `mark_ready` | `'ready'` | `NULL`, same statement | ok |
| `mark_failed` | `'failed'` | `now() + ($2 * interval)` | ok |

It also **mutation-tested every guard by hand**: deleting `state = 'pending'`,
`state = 'processing'`, `state <> 'ready'`, `find_owned`'s `owner_user_id = $2`, or
`due_for_cleanup`'s `pending_expires_at <= now()` each fails a named test. One guard is not
caught — F12. And it confirmed `.sqlx` nullability inference is right: `width`/`height` →
`Option<i32>`; `id`, `owner_user_id`, `state`, `mime`, `byte_size`, `variants` → non-`Option`.

- **F9 · `structural` · `media_repo.rs:119`. RAISED AND FIXED IMMEDIATELY, per the carve-out.**
  `find` was the **shortest name for the unscoped read of an owner-scoped row**, sitting 23 lines
  from `find_owned`. Both were `pub`, both took `&mut PgConnection` plus `Uuid`, both returned an
  identical `Result<Option<Media>, sqlx::Error>` — the only difference was one argument, and
  `find`'s arity is the one a handler reaches for. **Failure scenario:** Task 5's
  `GET /media/{id}` or Task 6's `complete` types `find` instead of `find_owned`, and every
  authenticated user reads every other user's media row — which Task 5 then turns into image
  URLs, so it leaks the photos, not merely the metadata. The compiler cannot catch it.

  **The controller verified the reviewer's convention argument and found it stronger than
  stated.** Across the whole postgres adapter, the only other bare `find(conn, id)` is
  `part_repo::find` — and the parts catalog is **global, owned by nobody**. Every owner-scoped
  table in this crate (`vehicle_repo`, `service_repo`, `build_repo`) has **no unscoped accessor
  at all**: `find_owned`, `find_private`, `find_build_visible`. So in this codebase a bare `find`
  *means* "a global catalog row", and `media_repo::find` was wearing that name over an owned one.

  **Fixed now, not deferred, because it is a public contract three later tasks are typed
  against** — one source file plus five test call sites today, four source files after Task 7.
  Renamed to `find_unscoped`, with a doc comment that states the danger, points at `find_owned`,
  and records the `part_repo` precedent so the next reader does not undo it. **This traced to the
  plan, whose interface block named it `find` — so the plan's Task 4 interface block was corrected
  in the same turn.** Re-verified by the controller: `clippy --lib --test media_repo -D warnings`
  **EXIT=0**, `cargo test --test media_repo` **EXIT=0, 10 passed**.
- **F10 · `correctness` · `media_repo.rs:258-277`.** `mark_failed` returns `true` on a row that is
  **already** `failed`. Its `WHERE id = $1 AND state <> 'ready'` matches `failed`, so a duplicate
  job delivery re-runs the statement, returns `true`, and **re-arms
  `pending_expires_at = now() + retention`** — restarting the 30-day clock from the last duplicate
  rather than the first failure. Its two siblings return `true` only for a genuine transition, and
  the doc never says what the bool means on a repeat. Task 7 is the caller; if it reads `true` as
  "first failure — log it, tell the owner", a duplicate double-emits. No test covers it.
  **Smallest fix:** one doc sentence — the bool means "the row was not already `ready`", not
  "this is the first failure" — plus a line in Task 7's brief. Changing the predicate to
  `state NOT IN ('ready','failed')` is a behaviour decision, not a cleanup, so it is not the fix.
- **F11 · `test-integrity` · `tests/media_repo.rs`, all 10 tests.** `forget_owner` is the last
  statement of each test, so **an assertion panic short-circuits cleanup** — no `Drop` guard, no
  `sqlx::test` isolation. One failing run leaves a `users` row and 1–3 `media` rows behind: the
  same shape as the four orphan `jobs` rows this run already paid for. And it is not only
  untidiness: `a_ready_row_is_never_swept_and_an_expired_one_is:363` asserts against
  `due_for_cleanup(&mut conn, 500)`, which is `ORDER BY pending_expires_at LIMIT 500` over the
  **whole table**, and its `expired` row is backdated only one second so it sorts near the end of
  the expired set. **Roughly 500 accumulated orphans push it outside the limit and the test starts
  failing for a reason unrelated to the code.** `a_failed_row_is_swept_with_an_empty_variant_set`
  is positioned worse — `Duration::from_secs(0)` gives its row the newest possible expiry, so it
  falls off the limit first. **Smallest fix:** a `Drop`-based owner guard is the real one; the
  cheap half is backdating to `now() - interval '1 day'` at `:343`, which removes the ordering
  dependency in one line.
- **F12 · `test-integrity` · `tests/media_repo.rs:375` and `:350-361`.**
  `!due.contains(&published)` **cannot fail.** Delete `state <> 'ready'` from `due_for_cleanup`
  and it still passes: a `ready` row has `pending_expires_at IS NULL` (enforced by
  `media_expiry_matches_state`), and `NULL <= now()` is NULL, so the remaining predicate excludes
  it anyway. That clause is load-bearing for **index selection** — it is what makes the planner
  choose the partial `media_sweep_idx`, which is the writer's own `EXPLAIN` claim — and its
  removal would go unnoticed. AC4 claims this test "proves the partial index's predicate and the
  `CHECK` agree with the sweep's query"; it proves the `CHECK` holds, the weaker half.
  Compounding it, lines 350–361 **drop both setup booleans**, so the test never establishes that
  `published` reached `ready` — if `begin_processing` returned `false` the row stays `pending` with
  a 24-hour expiry and the assertion passes for the wrong reason. **Smallest fix:** `assert!` the
  two setup booleans, which makes the premise real, and **correct AC4's wording** rather than
  claiming a proof the test does not deliver.
- **F13 · `hygiene` · `media_repo.rs:316`.** `forget(&[])` costs a wasted round trip. It is
  genuinely **one** statement — `DELETE FROM media WHERE id = ANY($1)`, no loop, no N+1, verified —
  but an empty slice still pays a full round trip, and Task 8's sweep will hit empty batches.
  Either `if ids.is_empty() { return Ok(0); }` or a doc sentence telling Task 8 to guard at the
  call site.
- **F14 · `hygiene`, worth knowing rather than changing · `tests/media_repo.rs:108-113`, `:377-382`.**
  `count_owned` and `forget` are mutation-caught **only because the table is not empty**. Delete
  `WHERE owner_user_id = $1` from `count_owned` and the `count == 0` assertion fails only because
  nine sibling tests are creating rows on parallel threads. The mutation is caught by concurrency
  rather than by design, so running this suite alone against a clean database weakens both.
- **F15 · observation, not a defect · `variants`' documented purpose has no code path.** The
  migration's column comment says *"After a reprocess the worker deletes `old - new`"*, but this
  module offers **no `ready → processing` transition**: `begin_processing` requires
  `state = 'pending'`, so a published row can never be reprocessed through this API, and
  `mark_ready` overwrites `variants` wholesale without returning the previous set. Consistent with
  AM-359's scope — recorded so a later reader does not assume the pathway exists.

**One carry-forward for Tasks 6 and 7, from `security-coverage` Q8.** All three guards return
`false` **silently** — no log line, no counter. That is correct at the repository layer (a
repository that logs is a repository that decides), but it means **the caller is the only place a
suppressed duplicate can be observed.** If neither Task 6 nor Task 7 logs a `false` from
`begin_processing` or `mark_ready`, duplicate deliveries are invisible in production. Both briefs
carry this.

**The reviewer also caught a gap in the controller's own gate list**, and it was right: the gates
run for Task 4 were `be-sqlx-check`, `cargo test --test media_repo`, and `be-boundary` — **not
`be-lint`.** Clippy is this repository's gate and it is exactly the lint that broke Task 3. The
controller has since run `clippy --lib --test media_repo --all-features -- -D warnings`:
**EXIT=0**, clean.

### Task 3 — reviewed on `fable` (writer was `opus` — a different model, not a higher one). No `structural` findings.

The reviewer confirmed the public API on disk matches exactly what Tasks 5, 6, and 7 were told
to type against, and that **no key is constructed by hand anywhere in `src/` outside
`objects.rs`**. It then re-derived the credential proof rather than trusting it: it extracted the
real 32-character access key, 64-character secret, account id, bucket name, and CDN host from
`.env` and swept every tracked **and untracked** file — including `.git` objects and
`graphify-out/` — for each. **Zero hits.** `.env` is gitignored and untracked; `apps/mobile`
carries no R2/S3/AWS/Cloudflare reference; the only repo-wide `EXPO_PUBLIC_*` variables remain
`API_URL` and `BRANDFETCH_CLIENT_ID`. It also confirmed the writer's improvement to
`secret_never_prints_its_value`: it now checks **four distinct markers**, where the previous
single-marker version would have passed while one secret leaked.

Three of its judgements are worth keeping:

- **`classify`'s generic bound is genuinely better than the plan's escape hatch, and the plan's
  argument for the per-operation `match` was void anyway.** That argument was "the compiler then
  checks the mapping it currently only documents" — but `CopyObjectError` has **no**
  `PreconditionFailed` variant, so a typed match could never have expressed the 412 case at all.
  The wire code is the only discriminator that exists. Naming both `SdkError` parameters keeps
  the metadata that `Box<dyn Error>` would erase.
- **The four RUSTSEC advisories are gone by dependency absence, not suppression** — verified
  structurally rather than from the writer's report: `Cargo.lock` contains only hyper 1.11.0,
  h2 0.4.18, rustls 0.23.43, rustls-webpki 0.103.14, with no 0.14/0.3/0.21/0.101 anywhere, and
  `deny.toml` has **zero diff** against HEAD.
- **The `#![expect(clippy::expect_used)]` correction is mechanically right** and can safely steer
  Tasks 5–9: the allowance keys on `#[test]`-function or `#[cfg(test)]`-module scope, which an
  integration-test crate lacks at crate level, so a crate-level `#[expect]` is unfulfilled and
  `-D warnings` promotes that to an error.

- **F16 · `correctness` · THE CONTROLLER'S OWN DEFECT, FIXED IMMEDIATELY.** The `KEY_ROOT`
  namespacing the controller added after the writer finished **silently invalidated the documented
  R2 lifecycle-rule prefix.** The spec's safety net is "the lifecycle rule on `staging/`", and the
  whole TTL chain (`PENDING_TTL ≤ staging lifecycle TTL`) rests on it — but every object now lives
  under `anakmobil/staging/`. **Failure scenario, and it has two halves.** An owner configuring the
  rule where the documents said would configure a prefix matching **nothing of ours**, so abandoned
  uploads never expire and storage grows silently in a bucket somebody pays for — the exact defect
  class `apps/api/CLAUDE.md` says this project was burned by. And because the bucket is **shared
  with another product**, a rule on bare `staging/` could match *Dexova's* objects and delete them.
  **Nothing in code or CI can catch either; only the documents can.** Fixed in the same turn:
  corrected across the spec (2 lines) and the plan (7 lines), given its own paragraph in
  `apps/api/CLAUDE.md`, and written into `KEY_ROOT`'s own rustdoc so the next reader meets it at
  the constant. **The owner must re-point the rule if they have already configured it — that is a
  Cloudflare-console action only they can take.**
- **F17 · `correctness` (edge) · `objects.rs`, `first_bytes` + `classify`. Assigned to Task 6.**
  A client can presign-PUT **zero bytes**: `policy::accept` rejects `byte_size <= 0` at *presign*
  time against the **declared** size, not the real one. Any `Range` request against an empty
  object returns HTTP **416 `InvalidRange`**, `classify` has no arm for it, so it maps to
  `Unavailable` — the **transient** bucket. If `complete` calls `first_bytes` before re-checking
  `head.byte_size`, a permanently-empty object reads as an outage and **retries until the job
  dead-letters**. **Smallest fix, and it belongs in the use case rather than the adapter:** re-apply
  the `<= 0` rejection to `head.byte_size` (the real size) before sniffing. Task 6's brief carries
  it. Also noted: `first_bytes(key, 0)` forms `bytes=0-0`, which returns one byte rather than none
  — degenerate, no caller does it, but the doc should say `upto >= 1`.
- **F18 · `hygiene` · `objects.rs`. THE CONTROLLER'S OWN DEFECT, FIXED IMMEDIATELY.** The
  `KEY_ROOT` insertion landed **between `VARIANT_EXT`'s doc comment and its item**, so `KEY_ROOT`
  inherited that rustdoc and opened with "The extension every served variant carries" — a false
  sentence on a prefix constant — while `VARIANT_EXT` was left undocumented. That is precisely the
  doc-honesty class this review was asked to hunt, introduced by the controller. Split; each
  constant now owns its own doc.
- **F19 · `hygiene` · `tests/media_objects.rs`, `.env.example`. FIXED IMMEDIATELY.** The
  integration suite wrote under `test/{uuid}/` — **outside `KEY_ROOT`** — while `KEY_ROOT`'s doc
  claimed "everything this product writes lives under this one prefix". Both false and unsafe: in a
  shared bucket, a `test/` object left by a failed cleanup is unattributable to either product, and
  the other product's suites plausibly use `test/` too. Now `anakmobil/test/{uuid}/`, with the
  module doc and `.env.example` corrected to match. **One local `--ignored` run is owed** before the
  branch merges, per the rule this diff itself wrote.
- **F20 · `hygiene` · plan text stale in three spots after `KEY_ROOT`.** Task 3's **Interfaces**
  block still documents `staging_key → "staging/{id}"` and friends without the prefix; its TDD
  paragraph still says the integration tests run "against MinIO"; and `objects.rs`'s module-doc key
  tree still shows un-prefixed keys. The writer absorbed all three owner decisions correctly — this
  is the controller's own later change reaching no document, the same "correct the recipe" rule
  turned back on the controller.

**A transient state to check before the fix pass, not a finding.** While Task 5 was mid-write it
ran `cargo sqlx prepare` against code that did not yet compile, so the committed `.sqlx/` cache
regenerated **partially**: it dropped to 75 entries with many showing `D` in `git status`, and all
nine `media_repo` queries plus one in `usecase/media.rs` fail to compile against it. This is Task 5
in flight, not a defect in Task 4 — the controller deliberately did not repair it, because doing so
mid-write would fight the writer. **`make be-prepare` followed by `make be-sqlx-check` must both be
re-run and re-verified once Tasks 5 and 7 have landed.**

**One strengthening of Task 2's own argument, which the reviewer put better than the writer
did.** The weak form of the `orphans` justification is "`n` is three today" — an argument that
ages badly, because the next reader has to re-derive it and may land elsewhere. The strong form:
`p` and `k` are **structurally bounded**, not incidentally small. `keeping` comes from
`Variant::ALL`, a `const` array of length 3; `published` comes from a `TEXT[]` column the
**server** writes from `Variant::ALL`, never from user input. Growing either requires a code
change that adds a variant. **There is no path by which hostile input raises `n` here** — and
that, not the current count, is what actually justifies the linear scan. Worth editing into the
doc comment during the fix pass.

- **F21 · `hygiene` · `20260822170037_media.up.sql`, the `COMMENT ON TABLE media` at the
  bottom.** It still says the worker *"re-encodes it to `media/{media_id}/{variant}.jpg`"*. The
  variants are `.webp` — `VARIANT_EXT`, `variant_key`, and every object actually written say so.
  **Failure scenario:** the table comment is what a person reads from `psql` when they have no
  repository checkout, and it names a key that does not exist; anyone deriving a key from it
  gets a 404 and no explanation. **Smallest fix:** one word. **Not applied by Task 7**, and the
  reason matters: the migration has been applied to the development database, so editing it
  changes its checksum and forces a `make db-drop` — which would have destroyed a concurrently
  running Task 5's fixtures. It is a one-word amend on an unmerged migration and belongs in the
  fix pass, when nothing else is running.
- **F22 · `hygiene` · `adapter/objects.rs`, the doc comment above `KEY_ROOT`.** Its first two
  paragraphs — *"The extension every served variant carries"* and the whole lossy-vs-lossless
  measurement — describe `VARIANT_EXT`, which sits three lines below it carrying **no doc
  comment at all**. The seam is visible mid-comment, where a paragraph about WebP is followed
  without transition by *"Everything this product writes lives under this one prefix."*
  **Failure scenario:** the measurement that justifies the `webp` dependency is filed under the
  constant that has nothing to do with it, so a later reader deleting or changing `VARIANT_EXT`
  never sees the argument against encoding through `image`. **Smallest fix:** move the first two
  paragraphs down onto `VARIANT_EXT`. Task 3's file; not touched.

- **F23 · `correctness` · every `*_flow.rs` suite that now builds an `Objects`, and
  `adapter/objects.rs`'s claim that `Objects::new` cannot fail.** Found by Task 7 while running
  the gate, in files Task 7 does not own, so not fixed. **`make be-test` is red on this machine
  and the failure is reproducible, not a flake.** All 19 `tests/build_flow.rs` tests panic at
  `aws-smithy-http-client-1.4.0/src/client/tls/rustls_provider.rs:163` —
  `debug_assert!(valid > 0, "TrustStore configured to enable native roots but no valid root
  certificates parsed!")` — reached from `tests/build_flow.rs:95`,
  `Objects::new(&config)`.

  **Diagnosis, measured rather than guessed.** `cargo test --test build_flow` → 19 failed.
  The same binary with `-- --test-threads=1` → **19 passed**. A single test by name → passed.
  So `rustls_native_certs::load_native_certs()` returns an empty set when the process's
  first client construction happens while the suite has fanned out, and because
  `NATIVE_ROOTS` is a process-wide `LazyLock`, that one empty load then fails **every** test in
  the binary. `admin_flow` and `auth_flow` pass in the same run, so it is load-dependent and
  will move around as suites grow.

  **What it means beyond a red suite.** `Objects::new`'s doc says *"No I/O and no failure: the
  SDK connects on first use"*, and `build_flow.rs:81` repeats it — *"`Objects::new` opens no
  socket"*. Both are true about the socket and wrong about the trust store, which is parsed
  eagerly. `debug_assert!` is compiled out in release, so in production the same condition
  does not panic — it yields a client whose every request fails TLS verification, which is
  strictly worse than a loud startup failure. A slim container without a system CA bundle is
  the realistic case.

  **Two candidate fixes, both Task 5's or Task 3's to choose.** Narrow: have the eleven
  `*_flow.rs` suites share one `Objects` behind a `LazyLock` so the trust store loads once,
  before any fan-out — they only need the field filled and none of them reaches the bucket.
  Broad: build the S3 `Client` lazily inside `Objects` (a `OnceLock`), or pin the SDK's trust
  store to `webpki-roots` instead of native ones, which removes the dependency on the host
  keychain entirely. **Do not "fix" it by serialising the whole test suite** — that hides a
  real production condition behind a test flag.
- **Not a new finding: `tests/job_queue.rs` failed once during Task 7's gate run**
  (`a_leased_job_still_counts_as_pending_and_a_dead_one_is_counted`, `left: 2, right: 0`,
  "an interrupted run left work in the queue"). This is the concurrent-`cargo test` hazard the
  Task 4 review already logged. The rows were **not** deleted — checked instead, read-only, and
  by then `SELECT … FROM jobs WHERE kind LIKE 'test.%'` returned **0 rows**, so they were another
  process's in-flight state that had since cleaned itself up. Recorded so nobody attributes it
  to the media work.

**One thing Task 7 confirmed that the plan asserted and nobody had checked: `be-prepare` is
owed by a task that adds only a TEST query.** `cargo sqlx prepare --workspace -- --all-targets`
compiles test targets, so a raw `sqlx::query!` in an integration test needs a cache entry exactly
as a repository function does. Task 7's module adds no query and its test file adds two. Any
later task reading "no new query in this task, so `be-prepare` is a no-op" should check the test
file before believing it.

Findings land here the moment they arrive and are worked in one pass after the final task
— except a finding against a column, a constraint, or a public contract, which is fixed
immediately because later tasks stand on it.
