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
//! The encoder writes no metadata, so there is no separate EXIF step and no metadata
//! library to keep current. Nothing that survives this module is the client's original
//! bytes: the staging object and the snapshot are both deleted, which is how AC4 holds
//! for the file that is STORED and not only for the one that is served. A photo taken in
//! its owner's driveway carries the coordinates of their house.
//!
//! Variants are written as **lossy WebP**, not JPEG. That needed a second crate: `image`
//! can only write *lossless* WebP, which measured **seven times larger** than the JPEG it
//! replaced — see `Cargo.toml`'s note on the `webp` dependency for the three numbers.
//!
//! # The order of the last four operations is load-bearing
//!
//! ```text
//! write the new variants  ->  delete `published - current`  ->  mark ready  ->  delete the inputs
//! ```
//!
//! Every step is idempotent and every one is safe to be interrupted before. Each edge,
//! separately, because a reviewer should be able to check the order against an argument
//! rather than against intuition:
//!
//! **Variants before the flip.** A row that says `ready` has `pending_expires_at = NULL`,
//! so it is outside the sweep's partial index and outside every retry path — the `Ready`
//! arm below returns without re-encoding. Flipping first and crashing before the writes
//! would therefore leave a row advertising variants that do not exist, permanently, with
//! nothing left that would ever notice.
//!
//! **Orphans before the flip.** The orphan set is `published - current`, and `published`
//! is `media.variants` as it stands now. `mark_ready` overwrites that column, so after the
//! flip the old set is gone from the database and nothing can compute the difference
//! again — the objects would be unreachable except by LISTing the bucket, which this
//! design refuses to do. Deleting them first means a retry recomputes the same difference
//! from the same unchanged row and deletes them again, a no-op. The cost is a sub-second
//! window, only during a variant-set change, in which the row still advertises a variant
//! whose object is gone; it is invisible to any reader that serves variants only for a
//! `ready` row.
//!
//! **The flip is the commit point.** `mark_ready` matches `state = 'processing'` inside
//! the statement, so two workers cannot both publish; the loser gets `false` and stops.
//!
//! **Inputs last, and only after the flip.** The reverse order means a crash between the
//! deletion and the flip leaves a `processing` row whose snapshot is gone — and the retry
//! then reads `NotFound`, marks the media `failed`, and dead-letters a media whose
//! variants were all written correctly. Deleting last means a crash there leaves a `ready`
//! row with stale inputs, which the retry cleans through the `Ready` arm. That arm is not
//! defensive padding; it is the other half of this decision.
//!
//! The two inputs are not equally urgent, and it is worth knowing which. `staging/` has
//! an R2 lifecycle rule behind it, so an object left there — including one a client
//! re-creates with a presigned PUT that has not expired yet, which nothing can prevent —
//! is swept within a day. `processing/` has **no** lifecycle rule. Losing that delete is
//! the one that leaks forever, which is why it is retried rather than best-effort.
//!
//! # A rejected upload's originals go now, not in thirty days
//!
//! `mark_failed` gives the row a thirty-day retention so somebody can be told why their
//! upload failed. Being told needs the row, not the bytes — and leaving the bytes means a
//! geotagged original sitting in a world-readable bucket for a month. So the failure path
//! discards the inputs too, and the `Failed` arm below does the same on a duplicate
//! delivery. The cleanup sweep would eventually get them; a month later is not eventually
//! enough for someone's home address.

use std::io::Cursor;
use std::time::Duration;

use anakmobil_domain::media::policy::{self, Rejection, Variant};
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits};
use sqlx::PgPool;
use uuid::Uuid;

use crate::adapter::objects::{ObjectError, Objects, VARIANT_MIME};
use crate::adapter::postgres::media_repo::{self, MediaState};
use crate::usecase::jobs::{JobFailure, JobOutcome};

/// The longest a single decode-and-encode may take.
///
/// **Must stay under `usecase::jobs::LEASE` (300 s).** A job that outlives its lease is
/// handed to a second worker while the first is still going, and the log line for it is
/// `lost the lease before settling`. A 10 MiB photo takes well under a second here, so
/// thirty is a runaway detector rather than a working limit.
///
/// A timeout is attributed to the INPUT and dead-letters, rather than retrying. That is
/// spec §7's rule and it has a cost worth naming: a machine loaded by something else
/// could in principle push a legitimate photo past the budget and reject it. The bound on
/// the work is `policy::MAX_PIXELS`, which puts the real figure two orders of magnitude
/// below this number, so the trade is a false rejection under pathological load against
/// eight thirty-second attempts for every genuine pixel bomb.
pub const DECODE_BUDGET: Duration = Duration::from_secs(30);

/// The most the decoder may allocate, in bytes.
///
/// `image::Limits` refuses BEFORE allocating, which is what turns a pixel bomb into a
/// rejection instead of an OOM that takes the worker role down and gets the job re-leased
/// into taking it down again. `policy::MAX_PIXELS` at four bytes a pixel is 96 MiB, so
/// this leaves the decoder room for its own working buffers and nothing like room for a
/// declared-huge image.
const MAX_DECODE_ALLOC: u64 = 256 * 1024 * 1024;

/// The most one encoded variant may weigh.
const MAX_VARIANT_BYTES: usize = 4 * 1024 * 1024;

/// Ordinary photographic quality, on libwebp's 0..=100 scale.
const WEBP_QUALITY: f32 = 80.0;

/// How long a `failed` row is kept before the sweep takes it.
///
/// **Provisional** — spec §11 leaves the number to the owner. Long enough that somebody
/// asking why their upload failed can still be told. It does **not** keep the uploaded
/// bytes that long; see the module documentation.
pub const FAILED_RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// How many rows one cleanup job sweeps.
///
/// Bounds the run at roughly five hundred sequential deletes, well inside a five-minute
/// lease. Whatever it does not reach, the next run does.
pub const CLEANUP_BATCH: i64 = 100;

/// Said four times, and `last_error` is the wrong place to discover a typo.
const DB_UNREACHABLE: &str = "the database could not be reached";

/// What one decode produced.
struct Rendered {
    width: u32,
    height: u32,
    /// Variant name and its encoded bytes, largest first.
    variants: Vec<(&'static str, Vec<u8>)>,
}

/// Sizes, never bytes.
///
/// Derived `Debug` on this struct would render several megabytes of image data into
/// whatever asked for it — a log line, a panic message, a test failure. This module's
/// whole subject is keeping payloads out of places that keep them, so the one type that
/// holds a payload states its own shape instead.
impl std::fmt::Debug for Rendered {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let sizes: Vec<(&str, usize)> = self
            .variants
            .iter()
            .map(|(name, bytes)| (*name, bytes.len()))
            .collect();
        f.debug_struct("Rendered")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("variants", &sizes)
            .finish()
    }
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
    let media = load(pool, media_id).await?;

    match media.state {
        // Terminal, all three ways. A duplicate delivery is ordinary under at-least-once,
        // `Ready | Failed` is also the retry path for a run that published everything and
        // then failed to delete its inputs, and `Deleted` is the race where
        // `DELETE /media/{id}` won against a `media.process` job already in flight for the
        // same id -- see the module documentation.
        MediaState::Ready | MediaState::Failed | MediaState::Deleted => {
            return discard_inputs(objects, media_id).await;
        }
        // A job exists for a media nobody completed. `complete` is what enqueues, so this
        // should be unreachable; waiting cannot make it completable either way.
        MediaState::Pending => return Err(permanent(media_id, "the media was never completed")),
        MediaState::Processing => {}
    }

    let snapshot = Objects::processing_key(media_id);
    let source = match objects.get(&snapshot).await {
        Ok(bytes) => bytes,
        // Spec §9's third row: the lifecycle rule won the race, or the sweep did. There
        // is nothing left to process and there never will be.
        Err(ObjectError::NotFound) => {
            fail(pool, objects, media_id).await;
            return Err(permanent(media_id, "the snapshot is gone"));
        }
        Err(err) => return Err(transient("the snapshot could not be read", &err)),
    };

    // Marked failed here rather than left to the sweep's one-hour backstop, so the
    // client's poll sees the answer in seconds.
    let rendered = match render_bounded(source).await {
        Ok(rendered) => rendered,
        Err(reason) => {
            fail(pool, objects, media_id).await;
            return Err(permanent(media_id, &reason));
        }
    };

    publish(pool, objects, media_id, &media.variants, rendered).await
}

/// The row, whoever owns it.
///
/// [`media_repo::find_unscoped`] and not `find_owned`, and this is the one caller in the
/// codebase entitled to it: a worker acts on a media id taken from a job payload and has
/// no session to scope by. Nothing here turns a row into a URL a person sees, so there is
/// no ownership decision to get wrong — which is exactly what stops being true the moment
/// a request handler reaches for the same function.
async fn load(pool: &PgPool, media_id: Uuid) -> Result<media_repo::Media, JobFailure> {
    let mut conn = pool
        .acquire()
        .await
        .map_err(|err| transient(DB_UNREACHABLE, &err))?;
    media_repo::find_unscoped(&mut conn, media_id)
        .await
        .map_err(|err| transient("the media row could not be read", &err))?
        .ok_or_else(|| permanent(media_id, "the media row is gone"))
}

/// Write the variants, drop the orphans, flip the row, drop the inputs — in that order.
///
/// Extracted from [`process`] so the order reads as four statements rather than as four
/// steps buried under the state machine that decides whether to take them. The argument
/// for the order is in the module documentation.
async fn publish(
    pool: &PgPool,
    objects: &Objects,
    media_id: Uuid,
    published: &[String],
    rendered: Rendered,
) -> JobOutcome {
    let (width, height) = fits_the_schema(media_id, rendered.width, rendered.height)?;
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

    let keeping: Vec<&str> = names.iter().map(String::as_str).collect();
    for orphan in policy::orphans(published, &keeping) {
        objects
            .delete(&Objects::variant_key(media_id, orphan))
            .await
            .map_err(|err| transient("an orphaned variant could not be removed", &err))?;
    }

    let mut conn = pool
        .acquire()
        .await
        .map_err(|err| transient(DB_UNREACHABLE, &err))?;
    let flipped = media_repo::mark_ready(&mut conn, media_id, width, height, &names)
        .await
        .map_err(|err| transient("the media row could not be updated", &err))?;
    drop(conn);

    if !flipped {
        // Another worker finished it while this one was encoding. Said out loud because
        // `mark_ready` returns `false` silently and this is the only place a suppressed
        // duplicate delivery can be observed at all.
        //
        // **Discarding here is not redundant with the winner's own discard** (AM-359
        // finding F31). The winner can flip the row and die before its
        // `discard_inputs`, and the loser -- holding the lease -- then settles the job
        // `done`, so the redelivery the `Ready` arm of [`process`] relies on never
        // happens. The row is `ready` with `pending_expires_at = NULL`, outside the
        // sweep, and `processing/` has no lifecycle rule behind it: the snapshot is the
        // client's geotagged original and it would live in a world-readable bucket
        // forever. Delete is idempotent and both keys derive from the id, so the winner
        // having already deleted them makes this a no-op.
        tracing::info!(media = %media_id, "another worker published this media first");
        return discard_inputs(objects, media_id).await;
    }

    discard_inputs(objects, media_id).await?;

    tracing::info!(
        media = %media_id,
        width,
        height,
        variants = names.len(),
        "media published"
    );
    Ok(())
}

/// The measured dimensions, as the schema can hold them.
///
/// `width` and `height` are `INTEGER`, and `media_repo::mark_ready` takes `i32` without a
/// cast of its own, so the conversion happens here. `i32::try_from` and never `as`:
/// `policy::check_dimensions` has already bounded both at
/// [`policy::MAX_EDGE`](anakmobil_domain::media::policy::MAX_EDGE) = 6 000, so this cannot
/// fail today — and `as` would silently truncate to a plausible-looking number on the day
/// that bound moves.
fn fits_the_schema(media_id: Uuid, width: u32, height: u32) -> Result<(i32, i32), JobFailure> {
    let (Ok(width), Ok(height)) = (i32::try_from(width), i32::try_from(height)) else {
        return Err(permanent(
            media_id,
            "the image's dimensions do not fit the schema",
        ));
    };
    Ok((width, height))
}

/// Remove the staging object and the snapshot.
///
/// Both keys are derived from the id rather than passed in, so no caller can pair a media
/// with another media's inputs. A failure here is transient on purpose: the retry re-enters
/// through the terminal arm of [`process`] and deletes them again.
async fn discard_inputs(objects: &Objects, media_id: Uuid) -> Result<(), JobFailure> {
    for key in [
        Objects::processing_key(media_id),
        Objects::staging_key(media_id),
    ] {
        objects
            .delete(&key)
            .await
            .map_err(|err| transient("an input object could not be removed", &err))?;
    }
    Ok(())
}

/// Mark the media failed and remove what it uploaded, best effort.
///
/// A failure to record the failure is not worth turning into a different failure: the row
/// keeps its `processing` expiry and the sweep takes it in an hour, which is exactly what
/// that backstop is for.
///
/// **The `bool` is deliberately not read as "this is the first failure".** `mark_failed`
/// matches `state <> 'ready'`, which `failed` satisfies, so a second call returns `true`
/// and re-arms the retention window from the later moment. Its two siblings return `true`
/// only for a genuine transition; this one does not, and treating it as a transition
/// signal is AM-359 finding F10.
async fn fail(pool: &PgPool, objects: &Objects, media_id: Uuid) {
    let Ok(mut conn) = pool.acquire().await else {
        tracing::error!(media = %media_id, "could not record a media failure");
        return;
    };
    match media_repo::mark_failed(&mut conn, media_id, FAILED_RETENTION).await {
        Ok(true) => {}
        // The row is gone, or it reached `ready` between the read and here. Either is
        // surprising enough to say out loud, because the statement itself says nothing.
        Ok(false) => {
            tracing::warn!(media = %media_id, "a rejected media was not in a failable state");
        }
        Err(err) => {
            tracing::error!(media = %media_id, cause = ?err, "could not record a media failure");
        }
    }
    drop(conn);

    if discard_inputs(objects, media_id).await.is_err() {
        // `transient` has already logged the real cause. What this adds is that the
        // originals outlived their rejection, which the sweep will fix in thirty days.
        tracing::warn!(media = %media_id, "a rejected upload's originals were left in storage");
    }
}

/// Decode and re-encode on a blocking thread, under a wall-clock budget.
///
/// Every way this fails is attributed to the input, which is why it returns a plain
/// `String` rather than a `JobFailure`: a decoder that panics panics on the same bytes
/// every time, and a decode that outruns [`DECODE_BUDGET`] on work bounded by
/// `policy::MAX_PIXELS` is not going to fit on the next attempt either.
///
/// **The timeout bounds the JOB, not the thread.** `spawn_blocking` tasks are not
/// cancellable, so a pathological decode keeps burning a core after this returns. What
/// actually bounds the work is `image::Limits`, which refuses before allocating; the
/// timeout is the backstop that keeps the lease from expiring under a worker that is still
/// going. With one job at a time and no retry after a permanent failure, at most one such
/// thread can exist per timeout.
async fn render_bounded(source: Vec<u8>) -> Result<Rendered, String> {
    let work = tokio::task::spawn_blocking(move || render(&source));

    match tokio::time::timeout(DECODE_BUDGET, work).await {
        Ok(Ok(Ok(rendered))) => Ok(rendered),
        Ok(Ok(Err(rejection))) => Err(rejection.to_string()),
        Ok(Err(_)) => Err("the decoder failed on this file".to_owned()),
        Err(_) => Err(format!(
            "decoding took longer than {} seconds",
            DECODE_BUDGET.as_secs()
        )),
    }
}

/// The pure half: bytes in, encoded variants out. No I/O, no async, no clock.
fn render(source: &[u8]) -> Result<Rendered, Rejection> {
    // The header first, so the dimensions are known before anything is allocated for
    // them. A JPEG that is small on disk can declare hundreds of millions of pixels.
    //
    // These are the STORED dimensions and they are used for this check only; the ones
    // that get recorded come from the oriented image further down. Both of
    // `check_dimensions`'s bounds are symmetric -- an edge ceiling on each axis and a
    // product -- so applying a rotation cannot turn an accepted image into a rejected one
    // or the reverse, which is why the cheap pre-check can safely run first.
    let (declared_width, declared_height) = ImageReader::new(Cursor::new(source))
        .with_guessed_format()
        .map_err(|_| Rejection::UnsupportedType)?
        .into_dimensions()
        .map_err(|_| Rejection::UnsupportedType)?;
    policy::check_dimensions(declared_width, declared_height)?;

    // `Limits` has no builder in 0.25, and its default has NO dimension limit at all --
    // only a 512 MiB allocation ceiling. Both edges are set here as well, so a container
    // whose header understates its real size is refused by the decoder rather than by the
    // check above.
    let mut limits = Limits::default();
    limits.max_image_width = Some(policy::MAX_EDGE);
    limits.max_image_height = Some(policy::MAX_EDGE);
    limits.max_alloc = Some(MAX_DECODE_ALLOC);

    let mut reader = ImageReader::new(Cursor::new(source))
        .with_guessed_format()
        .map_err(|_| Rejection::UnsupportedType)?;
    reader.limits(limits.clone());
    // The accepted-format allowlist is the `image` feature set in Cargo.toml -- jpeg,
    // png, webp, and nothing else is compiled in -- so a GIF reaches this line and is
    // refused here rather than needing a second check against `policy::Format`.
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| Rejection::UnsupportedType)?;

    // The EXIF orientation, read while the decoder still exists and applied below.
    // `ImageReader::decode` does not do this and `apply_orientation` has to be called by
    // hand -- and re-encoding STRIPS the flag, which is the whole point of this module for
    // the GPS, so a rotation left in metadata is a rotation lost. Without it a phone JPEG
    // stored landscape-with-a-flag serves permanently sideways. A file whose EXIF cannot
    // be read is not a file to reject; it is a file with no rotation to apply.
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);

    // `ImageReader::decode` reserves the DECODED buffer against `max_alloc` before
    // allocating it; `into_decoder` does not, so the same reservation is made here rather
    // than silently dropped. `check_dimensions` bounds the pixel COUNT, and a 24 MP image
    // at four bytes a pixel is 96 MiB -- but the same count at sixteen bytes a pixel, an
    // Rgba32F PNG, is 384 MiB and only this catches it.
    limits
        .reserve(decoder.total_bytes())
        .map_err(|_| Rejection::UnsupportedType)?;
    decoder
        .set_limits(limits)
        .map_err(|_| Rejection::UnsupportedType)?;

    let mut decoded =
        DynamicImage::from_decoder(decoder).map_err(|_| Rejection::UnsupportedType)?;
    decoded.apply_orientation(orientation);
    // From the ORIENTED image, not from the header: a Rotate90 file records 400x300 and
    // is a 300x400 photograph, and `mark_ready` stores whatever is returned here.
    let (width, height) = (decoded.width(), decoded.height());

    let mut variants = Vec::with_capacity(Variant::ALL.len());
    for variant in Variant::ALL {
        let edge = variant.max_edge();
        // Never upscale. A 200px avatar resized up to 1600 is a bigger file that looks
        // worse. `resize` fits inside the box and keeps the aspect ratio, so passing the
        // edge for both dimensions is what "longest edge" means.
        let fitted = if width.max(height) <= edge {
            None
        } else {
            Some(decoded.resize(edge, edge, FilterType::Lanczos3))
        };
        let encoded = encode_webp(fitted.as_ref().unwrap_or(&decoded))?;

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

/// One already-fitted image as lossy WebP.
///
/// `Encoder::from_rgb` / `from_rgba` rather than `from_image`: the latter returns a
/// `Result<_, &str>` for the pixel layouts it cannot handle, and choosing the layout here
/// removes that arm entirely. `encode_simple` rather than `encode`, because `encode`
/// unwraps the encoding result inside the crate.
///
/// Alpha is kept when the source has it. A JPEG output forced it flat; WebP carries an
/// alpha channel, so flattening a transparent PNG onto black would be data loss this
/// format does not ask for.
fn encode_webp(image: &DynamicImage) -> Result<Vec<u8>, Rejection> {
    let (width, height) = (image.width(), image.height());
    if image.color().has_alpha() {
        let pixels = image.to_rgba8();
        let encoded = webp::Encoder::from_rgba(pixels.as_raw(), width, height)
            .encode_simple(false, WEBP_QUALITY)
            .map_err(|_| Rejection::UnsupportedType)?;
        Ok(encoded.to_vec())
    } else {
        let pixels = image.to_rgb8();
        let encoded = webp::Encoder::from_rgb(pixels.as_raw(), width, height)
            .encode_simple(false, WEBP_QUALITY)
            .map_err(|_| Rejection::UnsupportedType)?;
        Ok(encoded.to_vec())
    }
}

/// Sweep expired and terminal rows, with everything they left in storage.
///
/// # Objects first, the row second
///
/// Delete the row first and a crash leaves files under `media/{id}/` with nothing left
/// that knows their names — and the lifecycle rule only covers `staging/`.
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
/// so a retry of the whole batch is always safe. The batch is read oldest-first, so an
/// object that could never be deleted would block everything behind it — there is no such
/// failure today, because deleting an absent key succeeds and the only remaining cause is
/// storage being unreachable, which is transient for the whole batch at once.
pub async fn cleanup(pool: &PgPool, objects: &Objects) -> JobOutcome {
    let mut conn = pool
        .acquire()
        .await
        .map_err(|err| transient(DB_UNREACHABLE, &err))?;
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
        .map_err(|err| transient(DB_UNREACHABLE, &err))?;
    let gone = media_repo::forget(&mut conn, &ids)
        .await
        .map_err(|err| transient("the swept rows could not be removed", &err))?;

    tracing::info!(rows = gone, "media cleanup swept expired uploads");
    Ok(())
}

/// Every object a swept row could have left behind.
///
/// Complexity: `O(k²)` in the number of keys, `k ≤ 8` — the `contains` is over a list that
/// cannot grow past the canonical set plus whatever one row published. A `HashSet` here
/// would hash eight short strings to avoid twenty pointer comparisons.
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

/// A permanent failure, named in the log as well as in the queue.
///
/// The reason is always a literal from this module, for the same reason [`transient`]'s is.
/// It is logged with the media id because the loop's own dead-letter line carries the job
/// kind and attempt count but not the subject — so without this, a rejected upload leaves
/// no trace an operator can search for.
fn permanent(media_id: Uuid, why: &str) -> JobFailure {
    tracing::warn!(media = %media_id, "{why}");
    JobFailure::Permanent(why.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::metadata::Orientation;
    use image::{ImageDecoder, ImageFormat, RgbImage, RgbaImage};

    /// A photograph-shaped fixture, encoded as JPEG because that is what a phone sends.
    ///
    /// A gradient rather than a flat field: a uniform image compresses to nothing and
    /// would flatter any quality setting, which makes the size assertions meaningless.
    fn a_photo(width: u32, height: u32) -> Vec<u8> {
        let pixels = RgbImage::from_fn(width, height, |x, y| {
            let component = |v: u32| u8::try_from(v % 251).unwrap_or_default();
            image::Rgb([component(x * 3), component(y * 5), component(x + y)])
        });
        to_bytes(&DynamicImage::ImageRgb8(pixels), ImageFormat::Jpeg)
    }

    fn to_bytes(image: &DynamicImage, format: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        image
            .write_to(&mut out, format)
            .expect("encoding a fixture");
        out.into_inner()
    }

    #[test]
    fn three_variants_are_published_largest_first_as_real_webp() {
        let rendered = render(&a_photo(2_000, 1_000)).expect("rendering");

        assert_eq!((rendered.width, rendered.height), (2_000, 1_000));
        let names: Vec<&str> = rendered.variants.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, ["lg", "md", "thumb"]);

        for ((name, bytes), edge) in rendered.variants.iter().zip([1_600_u32, 800, 320]) {
            assert_eq!(
                image::guess_format(bytes).expect("a known format"),
                ImageFormat::WebP,
                "{name} is not WebP -- the variant key says .webp"
            );
            assert!(
                bytes.len() <= MAX_VARIANT_BYTES,
                "{name} is {} bytes",
                bytes.len()
            );
            let decoded = image::load_from_memory(bytes).expect("a decodable variant");
            assert_eq!(decoded.width(), edge, "{name} was not fitted to its edge");
            assert_eq!(decoded.height(), edge / 2, "{name} lost its aspect ratio");
        }
    }

    #[test]
    fn an_image_smaller_than_a_variant_is_never_upscaled() {
        // A 200px avatar resized up to 1600 is a bigger file that looks worse.
        let rendered = render(&a_photo(120, 90)).expect("rendering");

        for (name, bytes) in &rendered.variants {
            let decoded = image::load_from_memory(bytes).expect("a decodable variant");
            assert_eq!((decoded.width(), decoded.height()), (120, 90), "{name}");
        }
    }

    #[test]
    fn transparency_survives_the_re_encode() {
        // The reason the variants are WebP and not JPEG reaches further than size: JPEG
        // has no alpha channel, so this content would have been flattened onto black.
        let pixels = RgbaImage::from_fn(64, 64, |x, _| {
            let alpha = if x < 32 { 0 } else { 255 };
            image::Rgba([200, 30, 30, alpha])
        });
        let source = to_bytes(&DynamicImage::ImageRgba8(pixels), ImageFormat::Png);

        let rendered = render(&source).expect("rendering");
        let (_, bytes) = rendered.variants.first().expect("a variant");
        let decoded = image::load_from_memory(bytes).expect("a decodable variant");

        assert!(
            decoded.color().has_alpha(),
            "the alpha channel did not survive"
        );
        assert_eq!(
            decoded.to_rgba8().get_pixel(4, 4).0[3],
            0,
            "a transparent pixel became opaque"
        );
        assert_eq!(
            decoded.to_rgba8().get_pixel(60, 4).0[3],
            255,
            "an opaque pixel became transparent"
        );
        // AM-359 finding F33. `a_published_variant_carries_no_metadata_at_all` proves the
        // absence only for the OPAQUE encode path, whose container is the simple `VP8 `
        // form that has nowhere to put EXIF. An alpha-bearing output must use the extended
        // `VP8X` form, which names its chunks and therefore CAN carry it -- so the
        // transparency path needs the claim asserted separately.
        assert!(
            !bytes.windows(4).any(|w| w == b"EXIF" || w == b"XMP "),
            "a transparent variant names a metadata chunk"
        );
    }

    #[test]
    fn a_published_variant_carries_no_metadata_at_all() {
        // AC4, asserted on the container rather than by parsing it. libwebp's simple
        // encoder writes a bare RIFF/WEBP with one `VP8 ` chunk; EXIF and XMP can only
        // live in the EXTENDED format, which starts `VP8X` and names its chunks. So the
        // absence of both markers is a real structural claim, and an encoder change that
        // began preserving metadata would redden this.
        let rendered = render(&a_photo(600, 400)).expect("rendering");
        let (_, bytes) = rendered.variants.first().expect("a variant");

        assert_eq!(&bytes[..4], b"RIFF", "not a RIFF container");
        assert_eq!(&bytes[8..12], b"WEBP", "not a WebP");
        assert_eq!(&bytes[12..16], b"VP8 ", "not the simple lossy format");
        assert!(
            !bytes.windows(4).any(|w| w == b"EXIF" || w == b"XMP "),
            "the published file names a metadata chunk"
        );
    }

    /// The same photograph, with an EXIF orientation tag spliced in ahead of it.
    ///
    /// Hand-built, because `image`'s JPEG encoder writes no metadata at all — there is no
    /// way to produce one of these through the crate, and a checked-in binary fixture
    /// would hide the twenty-six bytes that are the entire point. One APP1 segment, one
    /// little-endian TIFF header, one IFD, one entry: tag `0x0112`.
    fn a_photo_shot_sideways(width: u32, height: u32, exif_orientation: u16) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II\x2a\x00"); // little-endian, magic 42
        tiff.extend_from_slice(&8_u32.to_le_bytes()); // IFD0 begins immediately after
        tiff.extend_from_slice(&1_u16.to_le_bytes()); // one entry in it
        tiff.extend_from_slice(&0x0112_u16.to_le_bytes()); // Orientation
        tiff.extend_from_slice(&3_u16.to_le_bytes()); // SHORT
        tiff.extend_from_slice(&1_u32.to_le_bytes()); // one of them
        tiff.extend_from_slice(&exif_orientation.to_le_bytes());
        tiff.extend_from_slice(&[0, 0]); // the value field is four bytes wide
        tiff.extend_from_slice(&0_u32.to_le_bytes()); // no next IFD

        let mut app1 = vec![0xFF, 0xE1];
        let length = u16::try_from(tiff.len() + 6 + 2).expect("a small segment");
        app1.extend_from_slice(&length.to_be_bytes()); // JPEG lengths are big-endian
        app1.extend_from_slice(b"Exif\0\0");
        app1.extend_from_slice(&tiff);

        let photo = a_photo(width, height);
        let (soi, rest) = photo.split_at(2);
        [soi, &app1, rest].concat()
    }

    #[test]
    fn a_photo_shot_sideways_is_rotated_before_the_flag_is_stripped() {
        // AM-359 finding F30, and the only one of the forty a user would have seen.
        // `ImageReader::decode` does not apply orientation, and re-encoding discards the
        // flag — which is the POINT, for the GPS — so a phone JPEG stored
        // landscape-with-a-flag would serve permanently sideways with its width and
        // height recorded swapped. Exif 6 is Rotate90: the file holds 400x300 and the
        // photograph is 300x400.
        let source = a_photo_shot_sideways(400, 300, 6);

        // The fixture first. A hand-built EXIF block no decoder read would redden the
        // assertions below for a reason that has nothing to do with this module.
        let mut decoder = ImageReader::new(Cursor::new(&source))
            .with_guessed_format()
            .expect("a format")
            .into_decoder()
            .expect("a decoder");
        assert_eq!(
            decoder.orientation().expect("the orientation"),
            Orientation::Rotate90,
            "the fixture's EXIF block was not read, so this test proves nothing"
        );

        let rendered = render(&source).expect("rendering");

        assert_eq!(
            (rendered.width, rendered.height),
            (300, 400),
            "the recorded dimensions came from the header rather than from the photograph"
        );
        for (name, bytes) in &rendered.variants {
            let decoded = image::load_from_memory(bytes).expect("a decodable variant");
            assert!(
                decoded.height() > decoded.width(),
                "{name} is still landscape: {}x{}",
                decoded.width(),
                decoded.height()
            );
        }
    }

    #[test]
    fn a_photo_that_asked_for_no_rotation_is_left_alone() {
        // The other side of the boundary, and the one that would break the shipped app:
        // AM-270's `expo-image-manipulator` bakes the rotation in and writes Exif 1, so
        // rotating on 1 would turn every mobile upload sideways instead.
        let rendered = render(&a_photo_shot_sideways(400, 300, 1)).expect("rendering");
        assert_eq!((rendered.width, rendered.height), (400, 300));
    }

    #[test]
    fn something_that_is_not_an_image_is_rejected() {
        assert_eq!(
            render(b"%PDF-1.7\nnot an image").unwrap_err(),
            Rejection::UnsupportedType
        );
    }

    #[test]
    fn an_image_over_the_pixel_bound_is_rejected_on_its_header() {
        // 5 000 x 5 000 is inside MAX_EDGE (6 000) and outside MAX_PIXELS (24 M), which
        // is the whole reason the two bounds are separate. This is also the only thing
        // that pins `check_dimensions` as being reached at all: nothing else here fails
        // if that call is deleted.
        let bomb = to_bytes(&DynamicImage::new_luma8(5_000, 5_000), ImageFormat::Png);
        assert_eq!(render(&bomb).unwrap_err(), Rejection::Dimensions);
    }

    #[test]
    fn an_image_over_the_edge_bound_is_rejected_on_its_header() {
        let wide = to_bytes(&DynamicImage::new_luma8(7_000, 4), ImageFormat::Png);
        assert_eq!(render(&wide).unwrap_err(), Rejection::Dimensions);
    }

    #[test]
    fn the_sweep_names_every_object_a_row_could_have_left() {
        // Including a variant from an imagined earlier release that the current set no
        // longer publishes, and without naming any key twice.
        let id = Uuid::now_v7();
        let row = media_repo::Sweepable {
            id,
            variants: vec!["lg".to_owned(), "xl".to_owned()],
        };

        let keys = keys_of(&row);
        let mut unique = keys.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), keys.len(), "a key was named twice");

        for expected in [
            Objects::staging_key(id),
            Objects::processing_key(id),
            Objects::variant_key(id, "lg"),
            Objects::variant_key(id, "md"),
            Objects::variant_key(id, "thumb"),
            Objects::variant_key(id, "xl"),
        ] {
            assert!(keys.contains(&expected), "{expected} was not swept");
        }
        assert_eq!(keys.len(), 6);
    }

    #[test]
    fn the_decode_budget_stays_under_the_lease() {
        // The relationship the whole retry chain rests on, and nothing else enforces it:
        // a job that outruns its lease is handed to a second worker while the first is
        // still going. Measured on a release build, the policy maximum of 24 megapixels
        // renders in ~0.6 s, so this is a runaway detector with fifty times the headroom.
        assert!(DECODE_BUDGET < crate::usecase::jobs::LEASE);
    }
}
