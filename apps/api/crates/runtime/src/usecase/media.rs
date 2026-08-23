//! The web side of the media pipeline: reserving an upload, and looking at one.
//!
//! The worker side is `crate::usecase::media_worker` (AM-359 Task 7, built separately).
//! They are separate modules because they run in separate PROCESSES, which is this
//! system's primary axis -- and because that split is what let them be built at the same
//! time.

use std::time::Duration;

use anakmobil_domain::media::policy::{self, Rejection};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::adapter::objects::{ObjectError, Objects, PRESIGN_PUT_TTL};
use crate::adapter::postgres::job_repo::{self, NewJob};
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
/// Must not exceed the R2 lifecycle rule on `staging/`, or the row outlives its object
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
/// The URLs are unsigned: the bucket is public by the owner's decision (2026-08-22), so
/// [`Objects::public_url`] is plain, synchronous, local string-building -- no request, no
/// `Result`, no expiry to report. Reading three variants therefore costs nothing beyond
/// the one row read.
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

/// The job kind the worker answers to.
///
/// Owned here, by the side that ENQUEUES: a contract's name belongs with whoever has to
/// keep it stable. `usecase::media_worker` never sees it -- the dispatcher in `lib.rs`
/// does the matching, which is also what keeps the worker's own functions callable from a
/// test without a queue.
pub const MEDIA_PROCESS_KIND: &str = "media.process";

/// The sweep's job kind.
///
/// Its enqueuer is the `media-cleanup` command rather than an endpoint, and the name
/// still lives here so both kinds are read in one place.
pub const MEDIA_CLEANUP_KIND: &str = "media.cleanup";

/// The sweep's effect key, and it is a constant on purpose.
///
/// `jobs_one_live_per_effect` is unique over the queued and leased states, so a second
/// `media-cleanup` while one is still waiting is a no-op -- one sweep in flight at a
/// time, enforced by an index rather than by a lock somebody has to remember to take.
/// It carries the `<kind-prefix>:<id>` shape `apps/api/CLAUDE.md` requires even though
/// there is only ever one of these; a bare `media.cleanup` would sit in the same key
/// space as nothing else today and in the same key space as a mistake tomorrow.
pub const CLEANUP_EFFECT_KEY: &str = "media.cleanup:all";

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
/// The guard is also the FIRST thing after the ownership read, before any storage call.
/// Ordering it after the `HEAD` would answer a `processing` row with 422 for the object
/// its own worker had already consumed.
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

    // The MEASURED size, and it is checked BEFORE the ranged read rather than after.
    //
    // `policy::accept` rejected `byte_size <= 0` at presign time against the DECLARED
    // size, and a signature binds the `Content-Type` and not the length -- so a client
    // can PUT zero bytes at a URL it was granted for a megabyte. A ranged GET against an
    // empty object answers HTTP 416 `InvalidRange`, which `classify` maps to
    // `Unavailable`: the TRANSIENT bucket. Sniffing first would therefore report a
    // permanently unreadable object as an outage, and the worker's copy of the same call
    // would retry it until the job dead-lettered.
    //
    // Verified against the real bucket rather than reasoned about: R2 refuses a PUT with
    // no `Content-Length` at all (411), and ACCEPTS an explicit `Content-Length: 0` --
    // so a zero-byte staging object is reachable, and removing this guard turns the test
    // below from 422 into 500.
    if head.byte_size <= 0 {
        return Err(MediaError::Refused(Rejection::Empty));
    }

    // The bytes decide, not the header. A signed Content-Type binds what the client SENT
    // as a header and says nothing about what it sent as a body.
    let signature = objects.first_bytes(&staging, SNIFF_BYTES).await?;
    let format =
        policy::Format::sniff(&signature).ok_or(MediaError::Refused(Rejection::UnsupportedType))?;
    // The measured size against the same bounds the declared one faced. The row stays
    // `pending` on a refusal: the client may re-PUT to the same URL and try again, and
    // the row expires on its own in a day either way.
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

    // ONE transaction from here to the commit, and nothing between them acquires its own
    // connection. `begin_processing` re-asks `state = 'pending'` inside its own UPDATE, so
    // the guard above is an early exit rather than the check half of a check-then-act.
    let mut tx = pool.begin().await?;
    let began =
        media_repo::begin_processing(&mut tx, id, format.mime(), head.byte_size, PROCESSING_TTL)
            .await?;

    if began {
        // The effect key is derived here, from an id this process minted, and never from
        // anything the request carried. A key built from client input would let a caller
        // suppress someone else's processing silently -- `enqueue` answers `Ok(None)` for
        // a live duplicate and logs nothing.
        let effect_key = format!("{MEDIA_PROCESS_KIND}:{id}");
        let payload = serde_json::json!({ "media_id": id });
        let queued = job_repo::enqueue(
            &mut tx,
            &NewJob {
                kind: MEDIA_PROCESS_KIND,
                payload: &payload,
                effect_key: Some(&effect_key),
            },
        )
        .await?;

        if queued.is_none() {
            // The row was `pending` and yet a live job already names it. Not a failure --
            // the work is on its way either way -- but `enqueue` records nothing, so this
            // is the only place it is observable. Scalars only: a `Job` derives `Debug`
            // and carries `payload`.
            tracing::warn!(
                media_id = %id,
                kind = MEDIA_PROCESS_KIND,
                "a live job already named this media; nothing was queued"
            );
        }
    } else {
        // `begin_processing` returns `false` with no log and no counter -- correct at the
        // repository layer, and it makes this the only place a suppressed duplicate
        // `complete` can be seen at all.
        tracing::info!(
            media_id = %id,
            "a duplicate complete arrived after the row had already moved"
        );
    }

    tx.commit().await?;
    Ok(())
}

/// Remove a piece of media its owner no longer wants.
///
/// # This never touches R2
///
/// It flips the row to `deleted` and lets the existing cleanup sweep do the rest -- the
/// same sweep that already deletes objects before rows for every other terminal state, and
/// the only code in this pipeline that knows how. `apps/api/CLAUDE.md`'s "Media and object
/// storage" section gives the reasons: the response should not wait on Cloudflare round
/// trips, deleting objects inline has no correct failure mode when only some of them
/// succeed, and a row is never deleted while its objects still live -- marking is a single
/// `UPDATE`, and what survives a crash right after it is a row that still names every key.
///
/// # Idempotent, at the cost of one extra read on the miss path only
///
/// [`media_repo::mark_deleted`]'s `WHERE` cannot tell "this id is not this caller's" from
/// "this id is the caller's own, already deleted" -- both fail the same `UPDATE`, and they
/// must answer differently: 404 for the first, success for the second, the same way a
/// retried `complete` succeeds without re-queuing work. So a miss falls back to
/// [`media_repo::find_unscoped`] and compares `owner_user_id` by hand. That function's own
/// doc warns against handing an unscoped row to a request-handling caller; this is the one
/// deliberate exception, because the row is never returned to anyone here -- the comparison
/// only decides between [`MediaError::NotFound`] and success.
///
/// # A variant URL keeps answering until the sweep runs, not until this call returns
///
/// The bucket is public and reads are unsigned -- `Objects::public_url` is plain string
/// building, there is no presigned GET and no TTL on a read. So there is no revocation
/// window to reason about: anybody who already has a variant's URL can still fetch it for
/// as long as the object exists, which is until the cleanup sweep deletes it, not until
/// this function returns. That is the trade the owner made when the bucket went public
/// (`apps/api/CLAUDE.md`), not a gap in this endpoint.
///
/// # Errors
///
/// [`MediaError::NotFound`] when the media is not this person's -- the same conflation
/// [`view`] relies on, for the same reason: answering differently would make the endpoint
/// an existence oracle. No new variant: an id that is this owner's own, already deleted, is
/// success rather than an error.
pub async fn remove(pool: &PgPool, owner: Uuid, id: Uuid) -> Result<(), MediaError> {
    let mut conn = pool.acquire().await?;
    if media_repo::mark_deleted(&mut conn, owner, id).await? {
        return Ok(());
    }

    match media_repo::find_unscoped(&mut conn, id).await? {
        Some(media) if media.owner_user_id == owner => {
            // Owned, and already `deleted` -- a retried DELETE from a mobile client on a
            // bad connection. `mark_deleted` returns `false` with no log of its own, so
            // this is the only place a suppressed duplicate can be observed at all.
            tracing::info!(media_id = %id, "a duplicate delete arrived after the row had already moved");
            Ok(())
        }
        _ => Err(MediaError::NotFound),
    }
}
