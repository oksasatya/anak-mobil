//! Processing and sweeping, against a real Postgres and the real object store.
//!
//! Fixtures are real encoded images, generated here rather than checked in: a
//! header-shaped fixture would pass `complete` and fail here, which is the least useful
//! place for a fixture to be wrong.
//!
//! # These tests are `#[ignore]`d, and that is a NAMED GAP rather than a convenience
//!
//! Every test here needs the R2 bucket. This repository is public and its CI carries no
//! credentials, so none of this runs in the gate — exactly as `tests/media_objects.rs`
//! records for the same reason. Run them where `.env` has the keys:
//!
//! ```bash
//! make db-up && cd apps/api && cargo test --test media_worker -- --ignored
//! ```
//!
//! **What DOES run in CI is the half that needs no bucket**: `render`, `keys_of`, the
//! variant geometry, the format and metadata assertions, and both header bounds are unit
//! tests inside `usecase/media_worker.rs`. Only the parts that genuinely touch storage
//! and the database are here.
//!
//! # This suite writes the PRODUCT's key prefixes, unlike `media_objects.rs`
//!
//! That suite confines itself to `test/{uuid}/` because it is testing the adapter and can.
//! This one is testing the real key derivation end to end, so it writes
//! `anakmobil/staging/{id}`, `anakmobil/processing/{id}`, and `anakmobil/media/{id}/`.
//! Every id is a fresh UUID v7, so it cannot collide with a real photo — and [`scoped`]
//! deletes every object and every row afterwards, **including when the body panicked**.
//!
//! # `cleanup` is global, and running this suite sweeps the whole development database
//!
//! `media_worker::cleanup` reads whatever is due, whoever created it. The sweep tests
//! assert on their own row's presence or absence rather than on a count, which is what
//! keeps them honest — but be aware that an `--ignored` run will delete any expired media
//! row left behind by an earlier one, along with its objects.

#![expect(
    clippy::expect_used,
    reason = "test helpers abort rather than propagate"
)]

use std::future::Future;

use anakmobil_runtime::adapter::objects::{Objects, VARIANT_MIME};
use anakmobil_runtime::adapter::postgres::media_repo::{self, MediaState, NewMedia};
use anakmobil_runtime::usecase::jobs::JobFailure;
use anakmobil_runtime::usecase::media_worker;
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

/// A database and an object store, or a loud failure.
///
/// Same discipline as the other integration suites: cargo captures stderr for passing
/// tests, so a suite that returned early on a missing key would report green having
/// executed nothing.
macro_rules! world {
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
        let Ok(config) = anakmobil_runtime::platform::config::Config::from_env() else {
            panic!(
                "the CLOUDFLARE_R2_* keys are missing. Add the block from .env.example \
                 to .env."
            );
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

/// A photograph-shaped fixture, JPEG because that is what a phone sends.
fn a_photo(width: u32, height: u32) -> Vec<u8> {
    let pixels = image::RgbImage::from_fn(width, height, |x, y| {
        let component = |v: u32| u8::try_from(v % 251).unwrap_or_default();
        image::Rgb([component(x * 3), component(y * 5), component(x + y)])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(pixels)
        .write_to(&mut out, image::ImageFormat::Jpeg)
        .expect("encoding a fixture");
    out.into_inner()
}

/// Run `body` with a freshly created account, then delete every media row that account
/// owns, every object those rows could name, and the account itself — **even if `body`
/// panicked**.
///
/// `tokio::spawn` is what makes the "even if" true: it turns a panic into a `JoinError`
/// rather than letting it unwind straight out of the test, so the cleanup gets to run
/// before the failure is re-raised unchanged. Without it a red assertion would leave
/// objects behind in a bucket that also holds real user photos.
///
/// The rows have to go before the account does. `media.owner_user_id` is
/// `ON DELETE RESTRICT`, deliberately — see the migration — so deleting a user who still
/// owns media is refused by the database, and a helper that tried it would fail every
/// test that had actually created something.
async fn scoped<F, Fut>(pool: &PgPool, objects: &Objects, body: F)
where
    F: FnOnce(PgPool, Objects, Uuid) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let owner = an_owner(pool).await;
    let outcome = tokio::spawn(body(pool.clone(), objects.clone(), owner)).await;

    forget_owner(pool, objects, owner).await;

    if let Err(err) = outcome {
        // `assert!` rather than `panic!`: `clippy::panic` is denied in a plain helper
        // like this one even though it is allowed inside a test function.
        assert!(err.is_panic(), "the test task was cancelled: {err}");
        std::panic::resume_unwind(err.into_panic());
    }
}

/// An account, created directly. The same shortcut the other media suites take.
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

/// Everything this account left in the bucket and in the table, then the account.
async fn forget_owner(pool: &PgPool, objects: &Objects, owner: Uuid) {
    let mut conn = pool.acquire().await.expect("a connection");
    let rows = sqlx::query!(
        "SELECT id, variants FROM media WHERE owner_user_id = $1",
        owner
    )
    .fetch_all(&mut *conn)
    .await
    .expect("listing this account's media");
    drop(conn);

    for row in &rows {
        let mut keys = vec![
            Objects::staging_key(row.id),
            Objects::processing_key(row.id),
        ];
        for name in ["lg", "md", "thumb"] {
            keys.push(Objects::variant_key(row.id, name));
        }
        for name in &row.variants {
            keys.push(Objects::variant_key(row.id, name));
        }
        for key in keys {
            // Best effort, and `drop` rather than `let _` to say so out loud: a cleanup
            // that cannot reach the bucket must not mask the assertion that failed.
            drop(objects.delete(&key).await);
        }
    }

    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query!("DELETE FROM media WHERE owner_user_id = $1", owner)
        .execute(&mut *conn)
        .await
        .expect("removing this account's media");
    sqlx::query!("DELETE FROM users WHERE id = $1", owner)
        .execute(&mut *conn)
        .await
        .expect("removing the owner");
}

/// A media row in `processing`, with its snapshot in place — everything `complete` leaves
/// behind.
async fn a_snapshot(pool: &PgPool, objects: &Objects, owner: Uuid, bytes: &[u8]) -> Uuid {
    let id = Uuid::now_v7();
    let size = i64::try_from(bytes.len()).expect("a sane fixture size");
    let mut conn = pool.acquire().await.expect("a connection");
    media_repo::insert_pending(
        &mut conn,
        id,
        &NewMedia {
            owner_user_id: owner,
            mime: "image/jpeg",
            byte_size: size,
        },
        Duration::from_secs(3_600),
    )
    .await
    .expect("reserving");
    media_repo::begin_processing(
        &mut conn,
        id,
        "image/jpeg",
        size,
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

async fn state_of(pool: &PgPool, id: Uuid) -> Option<media_repo::Media> {
    let mut conn = pool.acquire().await.expect("a connection");
    media_repo::find_unscoped(&mut conn, id)
        .await
        .expect("finding")
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn processing_publishes_three_variants_and_removes_what_it_read() {
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
        let id = a_snapshot(&pool, &objects, owner, &a_photo(2_000, 1_000)).await;

        media_worker::process(&pool, &objects, id)
            .await
            .expect("processing");

        let media = state_of(&pool, id).await.expect("the row");
        assert_eq!(media.state, MediaState::Ready);
        assert_eq!(media.width, Some(2_000));
        assert_eq!(media.height, Some(1_000));
        assert_eq!(media.variants, vec!["lg", "md", "thumb"]);

        // AC4, for the file that is STORED and not only the one that is served: neither
        // the client's own bytes nor the snapshot survives.
        assert!(objects.get(&Objects::staging_key(id)).await.is_err());
        assert!(objects.get(&Objects::processing_key(id)).await.is_err());

        // Every variant is really in the bucket, at the key the row advertises, and is a
        // decodable WebP fitted inside its edge. The geometry itself is pinned by the
        // unit tests; what this adds is that the bytes reached storage under the right
        // key with the right media type.
        for (name, edge) in [("lg", 1_600), ("md", 800), ("thumb", 320)] {
            let key = Objects::variant_key(id, name);
            assert!(key.ends_with(".webp"), "{key}");
            let bytes = objects.get(&key).await.expect("reading a variant");
            let decoded = image::load_from_memory(&bytes).expect("a decodable variant");
            assert_eq!(decoded.width(), edge, "{name} was not fitted to its edge");
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn reprocessing_overwrites_the_same_keys_and_leaves_no_orphans() {
    // AC3, and the half that overwriting alone does not cover. The row is put back into
    // `processing` carrying a variant set that includes one this build no longer
    // publishes; the reprocess must delete it.
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
        let id = a_snapshot(&pool, &objects, owner, &a_photo(1_000, 1_000)).await;
        media_worker::process(&pool, &objects, id)
            .await
            .expect("processing");

        // A variant from an imagined earlier release, recorded and present.
        objects
            .put(
                &Objects::variant_key(id, "xl"),
                VARIANT_MIME,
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
        assert_eq!(
            state_of(&pool, id).await.expect("the row").variants,
            vec!["lg", "md", "thumb"]
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn a_file_that_is_not_an_image_fails_permanently_and_takes_its_originals_with_it() {
    // Spec §7: a content failure will fail identically every time, so retrying it seven
    // more times wastes the worker and delays every other job on the way to the same
    // dead-letter. And the originals go now rather than in thirty days -- a rejected
    // upload is still somebody's geotagged photograph.
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
        let id = a_snapshot(&pool, &objects, owner, b"%PDF-1.7\nnot an image").await;

        let outcome = media_worker::process(&pool, &objects, id).await;
        assert!(
            matches!(outcome, Err(JobFailure::Permanent(_))),
            "got {outcome:?}"
        );

        assert_eq!(
            state_of(&pool, id).await.expect("the row").state,
            MediaState::Failed,
            "the client would poll `processing` for an hour"
        );
        assert!(objects.get(&Objects::staging_key(id)).await.is_err());
        assert!(objects.get(&Objects::processing_key(id)).await.is_err());
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn a_missing_snapshot_fails_permanently_rather_than_retrying_for_twenty_minutes() {
    // Spec §9's third row: the lifecycle rule won the race. There is nothing to process
    // and there never will be.
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
        let id = a_snapshot(&pool, &objects, owner, &a_photo(100, 100)).await;
        objects
            .delete(&Objects::processing_key(id))
            .await
            .expect("removing the snapshot");

        let outcome = media_worker::process(&pool, &objects, id).await;
        assert!(
            matches!(outcome, Err(JobFailure::Permanent(_))),
            "got {outcome:?}"
        );
        assert_eq!(
            state_of(&pool, id).await.expect("the row").state,
            MediaState::Failed
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn processing_an_already_published_media_is_a_no_op_that_still_tidies_up() {
    // The retry path for a run that published everything and then failed to delete its
    // inputs. Without it, a transient failure at the very last step would leave the
    // snapshot behind forever -- and `processing/` has no lifecycle rule.
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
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
        assert_eq!(
            state_of(&pool, id).await.expect("the row").state,
            MediaState::Ready,
            "a duplicate delivery un-published a photo that was being served"
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn the_sweep_removes_an_expired_row_and_everything_it_left_in_storage() {
    // AC5, end to end. The row expires immediately rather than being waited for; the
    // objects are real.
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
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

        assert!(
            state_of(&pool, id).await.is_none(),
            "an expired row survived the sweep"
        );
        assert!(
            objects.get(&Objects::staging_key(id)).await.is_err(),
            "the half-finished object survived the sweep"
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn the_sweep_never_touches_a_published_media() {
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
        let id = a_snapshot(&pool, &objects, owner, &a_photo(200, 200)).await;
        media_worker::process(&pool, &objects, id)
            .await
            .expect("processing");

        media_worker::cleanup(&pool, &objects)
            .await
            .expect("sweeping");

        assert!(state_of(&pool, id).await.is_some());
        assert!(objects.get(&Objects::variant_key(id, "lg")).await.is_ok());
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn losing_the_publish_race_still_removes_the_original() {
    // AM-359 finding F31. The interleaving that leaks: worker A loses its lease
    // mid-encode, the job is re-leased to B, A wakes first and flips the row `ready` --
    // and dies before deleting its inputs. B then finds `mark_ready` returning `false`,
    // and if that arm simply returned `Ok` it would settle the job `done` while holding
    // the lease, so the redelivery the `Ready` arm relies on never happens. The row is
    // `ready` with a NULL expiry, outside the sweep, and `processing/` has no lifecycle
    // rule: the client's geotagged original stays in a world-readable bucket forever.
    //
    // The race is made deterministic with a Postgres row lock rather than a sleep. A
    // `SELECT ... FOR UPDATE` held in this test blocks the worker's `mark_ready` UPDATE
    // -- but not its `find_unscoped` read, which is MVCC -- so the worker is guaranteed
    // to have seen `processing` and to be parked at exactly the statement whose failure
    // this test is about. The variant object appearing is the happens-after signal that
    // it got past its read.
    let (pool, objects) = world!();
    scoped(&pool, &objects, |pool, objects, owner| async move {
        let id = a_snapshot(&pool, &objects, owner, &a_photo(400, 300)).await;

        let mut tx = pool.begin().await.expect("a transaction");
        sqlx::query("SELECT 1 FROM media WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .expect("locking the row");

        let worker = tokio::spawn({
            let (pool, objects) = (pool.clone(), objects.clone());
            async move { media_worker::process(&pool, &objects, id).await }
        });

        // The last variant `publish` writes before it reaches `mark_ready`.
        let mut waited = 0;
        while objects
            .get(&Objects::variant_key(id, "thumb"))
            .await
            .is_err()
        {
            waited += 1;
            assert!(waited < 200, "the worker never wrote its variants");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        // Worker A, in the instant before it dies: the flip, and nothing after it.
        assert!(
            media_repo::mark_ready(
                &mut tx,
                id,
                400,
                300,
                &["lg".to_owned(), "md".to_owned(), "thumb".to_owned()],
            )
            .await
            .expect("publishing as the other worker"),
            "the other worker's flip did not take"
        );
        tx.commit().await.expect("committing the other worker");

        worker
            .await
            .expect("joining the worker")
            .expect("the loser must not fail the job");

        assert!(
            objects.get(&Objects::processing_key(id)).await.is_err(),
            "the snapshot -- the client's original, with its GPS -- outlived the publish"
        );
        assert!(
            objects.get(&Objects::staging_key(id)).await.is_err(),
            "the staged upload outlived the publish"
        );
        assert_eq!(
            state_of(&pool, id).await.expect("the row").state,
            MediaState::Ready
        );
    })
    .await;
}
