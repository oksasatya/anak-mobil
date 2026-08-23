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
    sqlx::query_scalar!(
        r#"SELECT state::text AS "state!" FROM media WHERE id = $1"#,
        id
    )
    .fetch_one(&mut *conn)
    .await
    .expect("reading the state")
}

/// Delete an account, media first.
///
/// The order is not tidiness. `media.owner_user_id` is `ON DELETE RESTRICT`, so the
/// database refuses to delete a user while any of their media rows survive, and this
/// helper models the exact ordering production account deletion owes: get rid of the
/// media -- objects before rows -- and only then the user.
///
/// This helper deletes rows without touching R2 because these tests never put an object
/// there. Real account deletion may not take that shortcut; see
/// `an_account_with_media_cannot_be_deleted` for the constraint that makes skipping it
/// loud rather than silent.
async fn forget_owner(pool: &PgPool, owner: Uuid) {
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query!("DELETE FROM media WHERE owner_user_id = $1", owner)
        .execute(&mut *conn)
        .await
        .expect("cleaning up media");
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

    media_repo::begin_processing(
        &mut conn,
        id,
        "image/png",
        4_096,
        Duration::from_secs(3_600),
    )
    .await
    .expect("beginning");

    let media = media_repo::find_unscoped(&mut conn, id)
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

    media_repo::begin_processing(
        &mut conn,
        id,
        "image/jpeg",
        4_096,
        Duration::from_secs(3_600),
    )
    .await
    .expect("beginning");
    let published = vec!["lg".to_owned(), "md".to_owned(), "thumb".to_owned()];
    assert!(
        media_repo::mark_ready(&mut conn, id, 1_600, 1_200, &published)
            .await
            .expect("marking ready")
    );

    let media = media_repo::find_unscoped(&mut conn, id)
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
async fn marking_ready_twice_only_publishes_once() {
    // The third guarded transition, and the one the plan's own test list left
    // unpinned: `mark_ready`'s `WHERE state = 'processing'` is exercised once by every
    // other test here but never itself double-called, so a dropped guard on this
    // statement alone would still show a fully green suite. At-least-once delivery makes
    // a duplicate `ready` settle ordinary -- a worker retrying after a lost response, or
    // two attempts of the same job racing past their lease -- and without the guard the
    // second one would overwrite the already-published dimensions and variant set with
    // whatever the duplicate decode produced.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;
    let mut conn = pool.acquire().await.expect("a connection");

    media_repo::begin_processing(
        &mut conn,
        id,
        "image/jpeg",
        4_096,
        Duration::from_secs(3_600),
    )
    .await
    .expect("beginning");
    assert!(
        media_repo::mark_ready(&mut conn, id, 800, 600, &["lg".to_owned()])
            .await
            .expect("marking ready")
    );
    assert_eq!(state_of(&pool, id).await, "ready");

    assert!(
        !media_repo::mark_ready(&mut conn, id, 999, 999, &["thumb".to_owned()])
            .await
            .expect("marking ready again"),
        "a second mark_ready republished an already-ready row"
    );

    let media = media_repo::find_unscoped(&mut conn, id)
        .await
        .expect("finding")
        .expect("the row");
    assert_eq!(
        media.width,
        Some(800),
        "the second call must not overwrite the row the first call published"
    );
    assert_eq!(media.variants, vec!["lg".to_owned()]);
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

    media_repo::begin_processing(
        &mut conn,
        id,
        "image/jpeg",
        4_096,
        Duration::from_secs(3_600),
    )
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

    assert!(
        due.contains(&expired),
        "an expired pending row was not swept"
    );
    assert!(!due.contains(&live), "a live pending row was swept early");
    assert!(!due.contains(&published), "a ready row was swept");

    assert_eq!(
        media_repo::forget(&mut conn, &[expired])
            .await
            .expect("forgetting"),
        1
    );
    assert!(
        media_repo::find_unscoped(&mut conn, expired)
            .await
            .expect("finding")
            .is_none()
    );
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

    media_repo::begin_processing(
        &mut conn,
        id,
        "image/jpeg",
        4_096,
        Duration::from_secs(3_600),
    )
    .await
    .expect("beginning");
    // Retention of zero: due immediately, so the sweep can be observed without waiting.
    assert!(
        media_repo::mark_failed(&mut conn, id, Duration::from_secs(0))
            .await
            .expect("failing")
    );

    let swept: Vec<_> = media_repo::due_for_cleanup(&mut conn, 500)
        .await
        .expect("sweeping")
        .into_iter()
        .filter(|row| row.id == id)
        .collect();
    assert_eq!(
        swept.len(),
        1,
        "a failed row past its retention was not swept"
    );
    assert!(
        swept[0].variants.is_empty(),
        "a failed row carried a variant set, so this test no longer pins what it says it does"
    );

    media_repo::forget(&mut conn, &[id])
        .await
        .expect("forgetting");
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

    assert!(
        media_repo::find_owned(&mut conn, mine, id)
            .await
            .expect("finding")
            .is_some()
    );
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
async fn an_account_with_media_cannot_be_deleted() {
    // ON DELETE RESTRICT, asserted rather than trusted, and this is the constraint that
    // keeps the pipeline's central rule enforceable: an object in R2 is never left
    // without a row that names it.
    //
    // This column was CASCADE, and under CASCADE this test asserted the opposite -- that
    // deleting a user silently took its media rows with it. That left the objects
    // orphaned with nothing to find them by, because `variants` holds the only record of
    // which keys were published. Now the database refuses, so account deletion must
    // delete the media first, which is the only order that can also delete the objects.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let id = a_pending_upload(&pool, owner).await;

    let mut conn = pool.acquire().await.expect("a connection");
    let refused = sqlx::query!("DELETE FROM users WHERE id = $1", owner)
        .execute(&mut *conn)
        .await
        .expect_err("deleting an owner with media must be refused");

    // 23503 is foreign_key_violation. Asserted by code rather than by message text, which
    // is localised and version-dependent.
    assert_eq!(
        refused
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("23503"),
        "expected a foreign key violation, got: {refused}"
    );

    // And the row is still there -- a refused delete is not a partial one.
    assert!(
        media_repo::find_unscoped(&mut conn, id)
            .await
            .expect("finding")
            .is_some()
    );

    drop(conn);
    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn a_row_that_became_ready_between_the_read_and_the_delete_survives() {
    // AM-359 finding F32, and `security-coverage` Q3 applied to a sweep: a guard checked
    // against an unlocked read and not re-asked under the write permits both writers.
    // `cleanup` reads `due_for_cleanup`, deletes the objects, then calls `forget` -- so
    // with two worker processes a `processing`-expired row can be published in between,
    // and an unguarded DELETE would remove a row whose variants the other worker had just
    // written. Those objects would be named by nothing, and this design refuses to LIST
    // the bucket, so there is no way back to them.
    let pool = pool!();
    let owner = an_owner(&pool).await;
    let mut conn = pool.acquire().await.expect("a connection");

    let id = a_pending_upload(&pool, owner).await;
    sqlx::query!(
        "UPDATE media SET pending_expires_at = now() - interval '1 second' WHERE id = $1",
        id
    )
    .execute(&mut *conn)
    .await
    .expect("backdating");

    // The sweep reads it as due, and this connection keeps holding that stale answer.
    let due: Vec<Uuid> = media_repo::due_for_cleanup(&mut conn, 500)
        .await
        .expect("sweeping")
        .into_iter()
        .map(|row| row.id)
        .collect();
    assert!(due.contains(&id), "the fixture was not due for the sweep");

    // The other worker publishes it, on its own connection, through the real transitions.
    let mut other = pool.acquire().await.expect("a second connection");
    media_repo::begin_processing(
        &mut other,
        id,
        "image/jpeg",
        4_096,
        Duration::from_secs(3_600),
    )
    .await
    .expect("beginning");
    assert!(
        media_repo::mark_ready(&mut other, id, 10, 10, &["lg".to_owned()])
            .await
            .expect("publishing"),
        "the other worker's flip did not take"
    );
    drop(other);

    assert_eq!(
        media_repo::forget(&mut conn, &[id])
            .await
            .expect("forgetting"),
        0,
        "the sweep deleted a row that had become ready, orphaning the variants the other \
         worker had just written"
    );
    assert_eq!(state_of(&pool, id).await, "ready");

    drop(conn);
    forget_owner(&pool, owner).await;
}

#[tokio::test]
async fn forgetting_nothing_asks_the_database_nothing() {
    // The sweep calls `forget` once per batch and an empty batch is the common case on a
    // quiet database. "Returns 0 without a round trip" and "returns 0 after one" are
    // indistinguishable from out here, so this pins the contract rather than the saving.
    let pool = pool!();
    let mut conn = pool.acquire().await.expect("a connection");
    assert_eq!(
        media_repo::forget(&mut conn, &[])
            .await
            .expect("forgetting nothing"),
        0
    );
}
