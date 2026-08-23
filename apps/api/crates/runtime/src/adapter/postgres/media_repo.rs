//! Uploaded media, and the five states a row moves through.
//!
//! ```text
//! pending ──complete──> processing ──worker──> ready
//!    │                       │                    │
//!    └──────expiry───────────┴──failure──> failed ──retention──> gone
//!
//! any of the above ──DELETE /media/{id}──> deleted ──sweep──> gone
//! ```
//!
//! # Every transition is guarded inside its own statement
//!
//! `begin_processing` matches `state = 'pending'`, `mark_ready` matches
//! `state = 'processing'`, `mark_failed` matches `state <> 'ready'`, and `mark_deleted`
//! matches `state <> 'deleted'`. Each returns `true` only when it actually moved a row. A
//! read-then-write would leave a window in which a duplicate `complete` -- or a duplicate
//! job delivery, which at-least-once makes ordinary -- moved the row twice, and this way
//! there is no window.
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
    /// The owner removed it. Reachable only through `DELETE /media/{id}` -- nothing else
    /// in this codebase writes this state. Not `Failed`: that means the worker could not
    /// process the image, and a person deleting their own photo is not a processing
    /// failure. Kept until the sweep takes it, the same as every other non-`Ready` state.
    Deleted,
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

/// One row, whoever owns it. **This does not check ownership — read the name.**
///
/// For the worker alone, which acts on a media id taken from a job payload and has no
/// session to scope by. Every request-handling path wants [`find_owned`] instead: this
/// function hands any caller any person's row, and the caller that turns a row into
/// image URLs cannot tell whose it was.
///
/// The name carries the `_unscoped` suffix because the danger is invisible at the call
/// site otherwise. Both functions take `&mut PgConnection` and a `Uuid` and return the
/// same `Result<Option<Media>, sqlx::Error>`; the only difference is one argument, and
/// this is the one a handler reaches for first. Note also that in this crate a bare
/// `find(conn, id)` means a *global catalog* row — `part_repo::find` is the precedent —
/// so an owner-scoped table must not use that name. Every other owned table here
/// (`vehicle_repo`, `service_repo`, `build_repo`) has no unscoped accessor at all.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the query fails.
pub async fn find_unscoped(
    conn: &mut PgConnection,
    id: Uuid,
) -> Result<Option<Media>, sqlx::Error> {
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

/// One row, only if it is this person's -- and only if it is not `deleted`.
///
/// The ownership check is in the statement rather than in a preceding SELECT, and it is
/// the whole of spec §5's guard: without it one account attaches another account's
/// `media_id` to its own vehicle.
///
/// The `deleted` exclusion is what makes `GET /media/{id}` answer 404 after
/// `DELETE /media/{id}`, and what stops `complete` acting on a row its owner has since
/// removed. Every caller of this function is a request-handling path that decides what a
/// person sees or can act on; [`usecase::media::remove`](crate::usecase::media::remove) is
/// the one place in this codebase that needs to see a `deleted` row it owns, which is why
/// it reaches for [`find_unscoped`] instead, deliberately, with the ownership check done by
/// hand.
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
        FROM media WHERE id = $1 AND owner_user_id = $2 AND state <> 'deleted'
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
pub async fn count_owned(conn: &mut PgConnection, owner_user_id: Uuid) -> Result<i64, sqlx::Error> {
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
/// **The `bool` means "the row was not already `ready`", NOT "this is the first failure"**
/// (AM-359 finding F10). `failed` satisfies `state <> 'ready'`, so a duplicate delivery of
/// a job that already failed matches the same row, returns `true` again, and re-arms
/// `pending_expires_at` from the later moment -- restarting the retention clock rather
/// than reporting a transition. [`mark_ready`] and [`mark_deleted`] both return `true`
/// only for a genuine transition; this one does not, and a caller that reads it as one
/// will double-emit whatever it does on a first failure. Narrowing the predicate to
/// `state NOT IN ('ready','failed')` would change the retention behaviour, which is a
/// decision rather than a cleanup, so it has not been made.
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

/// → `deleted`, whichever state it was in.
///
/// `state <> 'deleted'` and not `state = 'ready'`: the owner may delete a `pending`,
/// `processing`, or `failed` row too, not only a published one. It also makes a second
/// `DELETE` a no-op rather than a re-arm of the sweep clock -- `usecase::media::remove`
/// answers `204` either way, and a delete that reports success only the first time is a
/// retry hazard for every mobile client on a bad connection.
///
/// Sets `pending_expires_at` in the same statement as `state`: `media_expiry_matches_state`
/// is an equivalence, `(state = 'ready') = (pending_expires_at IS NULL)`, so a `deleted` row
/// with a null expiry would violate the CHECK rather than merely be wrong.
///
/// This never touches R2. It flips the row into `media_sweep_idx` -- already partial on
/// `state <> 'ready'`, so no index change was needed -- and the existing cleanup sweep does
/// the rest, for the reasons `apps/api/CLAUDE.md`'s "Media and object storage" section
/// gives: deleting objects inline has no correct failure mode, and a row is never deleted
/// while its objects still live.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the statement fails.
pub async fn mark_deleted(
    conn: &mut PgConnection,
    owner_user_id: Uuid,
    id: Uuid,
) -> Result<bool, sqlx::Error> {
    let done = sqlx::query!(
        r#"
        UPDATE media SET
            state              = 'deleted',
            pending_expires_at = now()
        WHERE id = $1 AND owner_user_id = $2 AND state <> 'deleted'
        "#,
        id,
        owner_user_id,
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
/// their names, and the lifecycle rule only covers `staging/`.
///
/// **The DELETE re-asks [`due_for_cleanup`]'s own predicate** (AM-359 finding F32).
/// Checking it once, in the read, and then deleting unconditionally is the classic
/// read-then-write race: with two worker processes -- which the design supports through
/// `SKIP LOCKED` and the deployment does not yet run -- a `processing` row can be swept
/// while another worker is publishing it, and an unguarded DELETE would then remove a row
/// that has become `ready`, leaving the variants that worker just wrote named by nothing.
/// A row deleted here is therefore still due at the moment it goes, which is why the
/// count this returns can be lower than the batch handed in.
///
/// **The residual is deliberately not closed here.** A sweep can still delete objects a
/// parallel process is about to write, because the objects go before the row and nothing
/// claims the row out of `processing` first. Closing that needs the sweep to take the row
/// -- `UPDATE ... WHERE state = 'processing' RETURNING`, or a lease of its own -- and that
/// is a design change worth making on the day a second worker process exists, not before.
///
/// An empty slice returns `Ok(0)` without a round trip: the sweep calls this once per
/// batch and an empty batch is the common case on a quiet database.
///
/// # Errors
///
/// Returns [`sqlx::Error`] when the statement fails.
pub async fn forget(conn: &mut PgConnection, ids: &[Uuid]) -> Result<u64, sqlx::Error> {
    if ids.is_empty() {
        return Ok(0);
    }
    let done = sqlx::query!(
        r#"
        DELETE FROM media
        WHERE id = ANY($1) AND state <> 'ready' AND pending_expires_at <= now()
        "#,
        ids
    )
    .execute(conn)
    .await?;
    Ok(done.rows_affected())
}
