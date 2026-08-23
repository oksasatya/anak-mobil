//! The upload handshake, end to end.
//!
//! The tests that matter here are the product rules: the web process never holds the
//! file, one account can do nothing at all to another account's media, and an account
//! cannot fill the bucket.
//!
//! Bytes really do travel over HTTP to R2 through a presigned URL, because a test that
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
use std::future::Future;
use std::net::SocketAddr;
use tower::ServiceExt;

/// A real JPEG of the given size.
///
/// Generated rather than checked in, and a real encoded file rather than a header: the
/// worker decodes these, so a fixture that only carried magic bytes would pass `complete`
/// and fail in the worker -- the least useful place for a fixture to be wrong.
///
/// `tests/media_worker.rs` (Task 7) has its own copy of this. Each integration-test file
/// is its own crate, so a shared helper would need a `tests/common/` module that no other
/// suite in this workspace has; four lines twice is cheaper than introducing one.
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
            panic!(
                "the CLOUDFLARE_R2_* keys are missing. Add the block from .env.example to .env."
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
///
/// The id comes from the database rather than from the response: `/auth/register`
/// answers `TokensResponse` (`access_token`/`refresh_token`/`token_type`/`expires_in`)
/// and says nothing about who the account is. `tests/admin_flow.rs::a_person` already
/// establishes this exact shape for the same reason.
async fn a_signed_in_person(app: &axum::Router, pool: &sqlx::PgPool) -> (String, uuid::Uuid) {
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
    let token = json(response).await["data"]["access_token"]
        .as_str()
        .expect("an access token")
        .to_owned();

    let id = sqlx::query_scalar!("SELECT id FROM users WHERE email = $1::citext", email)
        .fetch_one(pool)
        .await
        .expect("the account we just registered");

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
// IGNORED, and CI is the reason rather than a preference.
//
// This is the only test in this file that DEREFERENCES the minted URL, and CI carries
// placeholder credentials by the owner's decision — `CLOUDFLARE_R2_ENDPOINT` is
// `https://object-storage.invalid`, a reserved TLD (RFC 2606) that never resolves. The
// controller simulated CI's environment against this exact test and it fails with
// `dns error ... failed to lookup address information`, so leaving it unignored would
// have turned the `backend` job red on the first push.
//
// Minting a URL needs no network — that is why the other six tests here run in CI. Only
// the PUT does, so only this one is ignored, exactly as `tests/media_objects.rs` is.
//
//     cargo test --test media_flow -- --ignored     # needs .env's real R2 keys
//
// Anyone changing `POST /media`'s presigning owes that run. `apps/api/CLAUDE.md` records
// the same debt for `adapter/objects.rs`.
#[ignore = "dereferences the presigned URL; CI has placeholder R2 credentials"]
async fn a_reservation_returns_an_upload_url_the_client_can_actually_use() {
    // AC1. The bytes go from this test straight to R2 over HTTP; nothing about this
    // upload passes through the router above.
    let (app, pool) = app!();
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
    let (app, pool) = app!();
    let (token, user_id) = a_signed_in_person(&app, &pool).await;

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
    // AM-359 finding F24: the "before anything is minted" half of the name, which nothing
    // asserted. `policy::accept` does run ahead of `pool.begin()`, but the test passed
    // unchanged if a later edit moved validation after `insert_pending` — which would leak
    // a `pending` row into the quota on every rejected upload.
    assert_eq!(media_count_for(&pool, user_id).await, 0);
}

/// How many media rows this account owns.
///
/// The runtime query API rather than `query!`, for the reason `job_count_for` gives: a
/// test-only count does not belong in the committed `.sqlx` cache.
async fn media_count_for(pool: &sqlx::PgPool, owner: uuid::Uuid) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM media WHERE owner_user_id = $1")
        .bind(owner)
        .fetch_one(pool)
        .await
        .expect("counting media")
}

#[tokio::test]
async fn a_declared_size_past_the_limit_is_refused() {
    let (app, pool) = app!();
    let (token, user_id) = a_signed_in_person(&app, &pool).await;

    let response = send(
        &app,
        "POST",
        "/media",
        Some(json!({"mime": "image/jpeg", "byte_size": 10 * 1024 * 1024 + 1})),
        Some(token.as_str()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    // Its sibling above asserts the code and this one did not. Same finding, F24.
    assert_eq!(json(response).await["error"]["code"], "validation_failed");
    assert_eq!(media_count_for(&pool, user_id).await, 0);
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
         FROM generate_series(1, 199)",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await
    .expect("filling the quota to one short of it");
    drop(conn);

    // AM-359 finding F23: the accepting side of the boundary, which nothing pinned. With
    // only the refusal below, `count >= MEDIA_PER_USER - 1` — refusing everybody one
    // upload early — passes green. This reservation is also the two-hundredth row, so the
    // refusal that follows needs no second insert.
    let allowed = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    assert!(allowed["id"].is_string(), "the 200th upload was refused");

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
    let (app, pool) = app!();
    let (mine, _) = a_signed_in_person(&app, &pool).await;
    let (theirs, _) = a_signed_in_person(&app, &pool).await;

    let reserved = a_reservation(&app, mine.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id");

    let seen = send(
        &app,
        "GET",
        &format!("/media/{id}"),
        None,
        Some(mine.as_str()),
    )
    .await;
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
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id");

    let seen = json(
        send(
            &app,
            "GET",
            &format!("/media/{id}"),
            None,
            Some(token.as_str()),
        )
        .await,
    )
    .await;
    assert_eq!(seen["data"]["state"], "pending");
    assert_eq!(
        seen["data"]["variants"].as_array().map(Vec::len),
        Some(0),
        "a url was offered for a file that has not been processed"
    );

    // AM-359 finding F22. The assertion above pins the COLUMN DEFAULT, not the guard:
    // `variants` has exactly one writer, `mark_ready`, which sets it and `state = 'ready'`
    // in the same statement — so a non-empty `variants` implies `ready`, always, and a
    // `pending` row's empty array would produce the same answer with the guard deleted.
    // Forcing the combination the guard actually exists for is what makes the assertion
    // able to fail. `media_expiry_matches_state` is an equivalence on `ready` alone, so a
    // `processing` row with a non-null expiry is legal.
    let mut conn = pool.acquire().await.expect("a connection");
    sqlx::query(
        "UPDATE media SET state = 'processing', variants = ARRAY['lg','md','thumb'], \
         pending_expires_at = now() + interval '1 hour' WHERE id = $1::uuid",
    )
    .bind(id)
    .execute(&mut *conn)
    .await
    .expect("forcing a state no legitimate path produces");
    drop(conn);

    let mid_flight = json(
        send(
            &app,
            "GET",
            &format!("/media/{id}"),
            None,
            Some(token.as_str()),
        )
        .await,
    )
    .await;
    assert_eq!(mid_flight["data"]["state"], "processing");
    assert_eq!(
        mid_flight["data"]["variants"].as_array().map(Vec::len),
        Some(0),
        "a url was offered for a file still being processed"
    );
}

/// Reserve, PUT the bytes at the minted URL, and return the media id.
///
/// Everything up to `complete`. **Reaches R2**, so every test that uses it is
/// `#[ignore]`d for the reason
/// `a_reservation_returns_an_upload_url_the_client_can_actually_use` records above: CI
/// carries placeholder credentials pointing at a reserved TLD that never resolves.
async fn an_uploaded_file(app: &axum::Router, token: &str, bytes: &[u8]) -> String {
    let reserved = a_reservation(app, token, "image/jpeg", bytes.len().max(1) as i64).await;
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

/// How many live jobs name this media's side effect.
///
/// The runtime query API rather than `query!`: this is a test-only count, and a macro
/// here would put an entry in the committed `.sqlx` cache that no production code needs.
async fn job_count_for(pool: &sqlx::PgPool, media_id: &str) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM jobs WHERE effect_key = $1")
        .bind(format!("media.process:{media_id}"))
        .fetch_one(pool)
        .await
        .expect("counting jobs")
}

/// A row in a state `complete` must refuse to work on, written straight to the table.
///
/// Directly, because the point is the state guard and there is no legitimate path to
/// `processing` that does not first do the work this test asserts is skipped.
async fn a_media_row(pool: &sqlx::PgPool, owner: uuid::Uuid, state: &str) -> String {
    let id = uuid::Uuid::now_v7();
    sqlx::query(
        "INSERT INTO media (id, owner_user_id, mime, byte_size, state, pending_expires_at) \
         VALUES ($1, $2, 'image/jpeg', 1024, $3::media_state, now() + interval '1 hour')",
    )
    .bind(id)
    .bind(owner)
    .bind(state)
    .execute(pool)
    .await
    .expect("inserting a media row");
    id.to_string()
}

// ---------------------------------------------------------------------------
// `POST /media/{id}/complete` — the three that gate in CI.
//
// Everything below these reaches the bucket, so everything below these is ignored.
// These three do not: each returns before `complete` makes its first storage call, and
// that ordering is exactly what they pin.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn completing_needs_an_account() {
    let (app, _pool) = app!();
    let response = send(
        &app,
        "POST",
        &format!("/media/{}/complete", uuid::Uuid::now_v7()),
        None,
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn one_account_cannot_complete_another_accounts_upload() {
    // The same guard `one_account_cannot_read_another_accounts_media` pins for reads, on
    // the endpoint that does work rather than the one that reports. Without it, anybody
    // holding an id could drive somebody else's media into `processing` -- and, because
    // the effect key is derived from that id, could queue work against it.
    let (app, pool) = app!();
    let (mine, my_id) = a_signed_in_person(&app, &pool).await;
    let (theirs, _) = a_signed_in_person(&app, &pool).await;
    let id = a_media_row(&pool, my_id, "pending").await;

    let refused = send(
        &app,
        "POST",
        &format!("/media/{id}/complete"),
        None,
        Some(theirs.as_str()),
    )
    .await;
    assert_eq!(
        refused.status(),
        StatusCode::NOT_FOUND,
        "one account completed another account's upload"
    );
    // The code, not just the status: axum answers an UNROUTED path with 404 and an empty
    // body, so a status-only assertion here would pass against a router that never
    // learned this route -- which is precisely the state this test was written in.
    assert_eq!(json(refused).await["error"]["code"], "not_found");
    assert_eq!(
        job_count_for(&pool, &id).await,
        0,
        "a refused complete still queued work"
    );

    // And the owner's own row is untouched, so the refusal was not merely a different
    // answer to the same work.
    let seen = json(
        send(
            &app,
            "GET",
            &format!("/media/{id}"),
            None,
            Some(mine.as_str()),
        )
        .await,
    )
    .await;
    assert_eq!(seen["data"]["state"], "pending");
}

#[tokio::test]
async fn completing_a_row_that_is_not_pending_answers_202_and_does_nothing() {
    // Acceptance criterion 7, and the reason this one can run in CI at all: a row that is
    // not `pending` must be answered BEFORE the first storage call. Reverse the two and
    // this test fails twice over -- 500 in CI, where the endpoint cannot resolve, and 422
    // locally, where the HEAD finds no object under a key nothing ever uploaded to.
    let (app, pool) = app!();
    let (token, user_id) = a_signed_in_person(&app, &pool).await;

    for state in ["processing", "ready", "failed"] {
        // `ready` carries no expiry, so it is inserted then moved rather than written
        // straight -- the CHECK is an equivalence.
        let id = a_media_row(
            &pool,
            user_id,
            if state == "ready" { "failed" } else { state },
        )
        .await;
        if state == "ready" {
            sqlx::query(
                "UPDATE media SET state = 'ready', pending_expires_at = NULL WHERE id = $1::uuid",
            )
            .bind(&id)
            .execute(&pool)
            .await
            .expect("publishing the row");
        }

        let response = send(
            &app,
            "POST",
            &format!("/media/{id}/complete"),
            None,
            Some(token.as_str()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::ACCEPTED, "state {state}");
        assert_eq!(
            job_count_for(&pool, &id).await,
            0,
            "completing a {state} row queued work"
        );

        let seen = json(
            send(
                &app,
                "GET",
                &format!("/media/{id}"),
                None,
                Some(token.as_str()),
            )
            .await,
        )
        .await;
        assert_eq!(seen["data"]["state"], state, "the state moved");
    }
}

// ---------------------------------------------------------------------------
// `DELETE /media/{id}` -- Task 9. Every one of these gates in CI: the endpoint never
// touches R2 at all, it only flips a row and hands it to the existing cleanup sweep, so
// there is no bucket call anywhere in this section to be blocked by CI's placeholder
// credentials.
// ---------------------------------------------------------------------------

/// The row's own `pending_expires_at`, read straight from the table.
async fn pending_expires_at(pool: &sqlx::PgPool, id: &str) -> Option<time::OffsetDateTime> {
    sqlx::query_scalar("SELECT pending_expires_at FROM media WHERE id = $1::uuid")
        .bind(id)
        .fetch_one(pool)
        .await
        .expect("reading pending_expires_at")
}

#[tokio::test]
async fn deleting_needs_an_account() {
    let (app, _pool) = app!();
    let response = send(
        &app,
        "DELETE",
        &format!("/media/{}", uuid::Uuid::now_v7()),
        None,
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn an_owner_can_delete_their_own_media() {
    // AC2, and TDD cases 1 and 5: the row moves to `deleted` with an expiry, and a `GET`
    // right after answers 404 -- `find_owned`'s new exclusion is what this pins.
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id").to_owned();

    let deleted = send(
        &app,
        "DELETE",
        &format!("/media/{id}"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);

    let state: String = sqlx::query_scalar("SELECT state::text FROM media WHERE id = $1::uuid")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .expect("reading state");
    assert_eq!(state, "deleted");
    assert!(
        pending_expires_at(&pool, &id).await.is_some(),
        "a deleted row must carry a sweep expiry -- media_expiry_matches_state requires it"
    );

    let seen = send(
        &app,
        "GET",
        &format!("/media/{id}"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(
        seen.status(),
        StatusCode::NOT_FOUND,
        "a deleted media is still visible to GET"
    );
}

#[tokio::test]
async fn deleting_twice_is_a_no_op() {
    // TDD case 2. `mark_deleted`'s `WHERE state <> 'deleted'` is what this pins: a second
    // delete must not re-arm the sweep clock, or a client that retries a slow DELETE keeps
    // pushing its own photo's cleanup further into the future forever.
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id").to_owned();

    for attempt in 0..2 {
        let response = send(
            &app,
            "DELETE",
            &format!("/media/{id}"),
            None,
            Some(token.as_str()),
        )
        .await;
        assert_eq!(
            response.status(),
            StatusCode::NO_CONTENT,
            "attempt {attempt}"
        );
    }

    let first_expiry = pending_expires_at(&pool, &id).await;
    assert!(first_expiry.is_some());

    let third = send(
        &app,
        "DELETE",
        &format!("/media/{id}"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(third.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        pending_expires_at(&pool, &id).await,
        first_expiry,
        "a repeated delete moved the sweep clock"
    );
}

#[tokio::test]
async fn one_account_cannot_delete_another_accounts_media() {
    // TDD case 3, the write-side sibling of `one_account_cannot_read_another_accounts_media`.
    let (app, pool) = app!();
    let (mine, _) = a_signed_in_person(&app, &pool).await;
    let (theirs, _) = a_signed_in_person(&app, &pool).await;
    let reserved = a_reservation(&app, mine.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id").to_owned();

    let refused = send(
        &app,
        "DELETE",
        &format!("/media/{id}"),
        None,
        Some(theirs.as_str()),
    )
    .await;
    assert_eq!(
        refused.status(),
        StatusCode::NOT_FOUND,
        "one account deleted another account's media"
    );
    assert_eq!(json(refused).await["error"]["code"], "not_found");

    let seen = json(
        send(
            &app,
            "GET",
            &format!("/media/{id}"),
            None,
            Some(mine.as_str()),
        )
        .await,
    )
    .await;
    assert_eq!(
        seen["data"]["state"], "pending",
        "the owner's row was touched by a refused delete"
    );
}

#[tokio::test]
async fn deleting_a_processing_or_failed_row_works_too() {
    // The owner may delete more than a `ready` photo -- an abandoned or rejected upload is
    // still theirs to remove immediately rather than wait out its own expiry.
    let (app, pool) = app!();
    let (token, user_id) = a_signed_in_person(&app, &pool).await;

    for state in ["pending", "processing", "failed"] {
        let id = a_media_row(&pool, user_id, state).await;
        let response = send(
            &app,
            "DELETE",
            &format!("/media/{id}"),
            None,
            Some(token.as_str()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT, "state {state}");
    }
}

#[tokio::test]
async fn a_deleted_media_is_picked_up_by_the_cleanup_sweep() {
    // TDD case 6, and AC3: the sweep is the only thing that ever removes the row or its
    // objects. `media_sweep_idx` is already partial on `state <> 'ready'`, so this is
    // proving the existing index and query, not adding a new one.
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    let id = reserved["id"].as_str().expect("an id").to_owned();
    let media_id: uuid::Uuid = id.parse().expect("a uuid");

    let deleted = send(
        &app,
        "DELETE",
        &format!("/media/{id}"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);

    let mut conn = pool.acquire().await.expect("a connection");
    let due = anakmobil_runtime::adapter::postgres::media_repo::due_for_cleanup(&mut conn, 1_000)
        .await
        .expect("reading the sweep batch");
    assert!(
        due.iter().any(|row| row.id == media_id),
        "a deleted media was not picked up by the cleanup sweep"
    );
}

// ---------------------------------------------------------------------------
// Everything below reaches the bucket, and is ignored for the same reason
// `tests/media_objects.rs` is: this repository is public and CI's R2 variables are
// placeholders pointing at a reserved TLD.
//
//     cargo test --test media_flow -- --ignored     # needs .env's real R2 keys
//
// Anyone changing `complete` owes that run. It is a NAMED gap, not a silent one.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "uploads to R2 and reads it back; CI has placeholder R2 credentials"]
async fn completing_takes_a_snapshot_and_queues_exactly_one_job() {
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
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

    let seen = json(
        send(
            &app,
            "GET",
            &format!("/media/{id}"),
            None,
            Some(token.as_str()),
        )
        .await,
    )
    .await;
    assert_eq!(seen["data"]["state"], "processing");
    assert_eq!(job_count_for(&pool, &id).await, 1);

    forget_jobs_for(&pool, &id).await;
}

#[tokio::test]
#[ignore = "uploads to R2 and reads it back; CI has placeholder R2 credentials"]
async fn completing_twice_does_not_queue_a_second_job() {
    // A mobile client on a bad connection retries. Two jobs would mean two workers
    // writing the same object keys at the same time, which is the case AC3 rules out.
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
    let id = an_uploaded_file(&app, token.as_str(), &a_photo(4, 4)).await;

    for attempt in 0..3 {
        let response = send(
            &app,
            "POST",
            &format!("/media/{id}/complete"),
            None,
            Some(token.as_str()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::ACCEPTED, "attempt {attempt}");
    }

    assert_eq!(
        job_count_for(&pool, &id).await,
        1,
        "a retried complete queued a second job"
    );

    forget_jobs_for(&pool, &id).await;
}

#[tokio::test]
#[ignore = "reads R2; CI has placeholder R2 credentials"]
async fn completing_without_uploading_anything_says_so() {
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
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
    assert_eq!(job_count_for(&pool, id).await, 0);
}

#[tokio::test]
#[ignore = "uploads to R2 and reads it back; CI has placeholder R2 credentials"]
async fn a_file_that_is_not_an_image_is_refused_whatever_it_declared() {
    // The presigned URL signs the Content-Type header; it says nothing about the body.
    // This is the only thing standing between "image/jpeg" and a PDF in the decoder.
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;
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
    assert_eq!(
        job_count_for(&pool, &id).await,
        0,
        "a refused upload still queued a decode"
    );

    // Still `pending`, not `failed`: the client may re-PUT to the same URL and try again,
    // which is AM-297's retry, and the row expires on its own in a day.
    let seen = json(
        send(
            &app,
            "GET",
            &format!("/media/{id}"),
            None,
            Some(token.as_str()),
        )
        .await,
    )
    .await;
    assert_eq!(seen["data"]["state"], "pending");
}

#[tokio::test]
#[ignore = "uploads to R2 and reads it back; CI has placeholder R2 credentials"]
async fn an_empty_upload_is_refused_rather_than_read_as_an_outage() {
    // Ledger finding F17. `policy::accept` rejects `byte_size <= 0` at PRESIGN time,
    // against the DECLARED size -- and nothing stops a client then PUTting zero bytes,
    // because the signature binds the Content-Type and not the length.
    //
    // A ranged GET against a zero-byte object answers HTTP 416 `InvalidRange`, which
    // `classify` has no arm for and therefore maps to `Unavailable` -- the TRANSIENT
    // bucket. So an object that will never be readable reads as an outage: 500 here, and
    // in the worker's version of the same call, retries until the job dead-letters.
    //
    // The fix belongs in the use case rather than in `classify`: the real size is already
    // in hand from the HEAD one line earlier, and re-applying the bound there refuses the
    // upload for what it actually is.
    let (app, pool) = app!();
    let (token, _) = a_signed_in_person(&app, &pool).await;

    // Its own PUT rather than `an_uploaded_file`: an empty body needs `content-length: 0`
    // stated explicitly, or R2 answers 411 and the object is never written at all.
    let reserved = a_reservation(&app, token.as_str(), "image/jpeg", 1_024).await;
    let url = reserved["upload_url"].as_str().expect("an upload url");
    let uploaded = reqwest::Client::new()
        .put(url)
        .header("content-type", "image/jpeg")
        .header("content-length", "0")
        .body(Vec::new())
        .send()
        .await
        .expect("uploading nothing");
    assert!(uploaded.status().is_success(), "empty upload: {uploaded:?}");
    let id = reserved["id"].as_str().expect("an id").to_owned();

    let response = send(
        &app,
        "POST",
        &format!("/media/{id}/complete"),
        None,
        Some(token.as_str()),
    )
    .await;
    assert_eq!(
        response.status(),
        StatusCode::UNPROCESSABLE_ENTITY,
        "an empty upload was reported as a storage failure rather than as an empty file"
    );
    assert_eq!(json(response).await["error"]["code"], "validation_failed");
    assert_eq!(job_count_for(&pool, &id).await, 0);
}

/// Remove the queue rows this test created.
///
/// The `jobs` table is shared with `tests/job_queue.rs`, which runs as a SEPARATE BINARY
/// and therefore a separate process -- its file-local mutex cannot see this one. Nothing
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

/// Run `body` with a freshly registered account, then remove every media row that account
/// owns, every object those rows could name, and every queue row naming one of them —
/// **even if `body` panicked**.
///
/// `tokio::spawn` is what makes the "even if" true: it turns a panic into a `JoinError`
/// rather than letting it unwind straight out of the test, so the cleanup gets to run
/// before the failure is re-raised unchanged.
///
/// A third copy of a helper that already exists in `tests/media_worker.rs` and
/// `tests/media_objects.rs`, and deliberately so: each integration-test file is its own
/// crate, and a shared one would need a `tests/common/` module no other suite in this
/// workspace has. `a_photo` above records the same call for the same reason.
///
/// **This suite's e2e test is the only one whose row reaches `ready`,** which
/// `due_for_cleanup` excludes by design — and nine assertions sit between its last
/// irreversible write and its end. Any one of them panicking used to leave three real
/// objects and a permanent row in a bucket that also holds another product's photos, with
/// no path back out; that had to be cleaned by hand once. The skipped `forget_jobs_for`
/// cost more than tidiness too: `job_repo::stats` reads `oldest_pending_age_seconds` from
/// `min(created_at)` over queued and leased rows, so one leaked job pins the platform's
/// only wedge detector at "wedged" for good.
async fn scoped<F, Fut>(app: &axum::Router, pool: &sqlx::PgPool, objects: &Objects, body: F)
where
    F: FnOnce(axum::Router, sqlx::PgPool, Objects, String) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let (token, owner) = a_signed_in_person(app, pool).await;
    let outcome = tokio::spawn(body(app.clone(), pool.clone(), objects.clone(), token)).await;

    forget_media_of(pool, objects, owner).await;

    if let Err(err) = outcome {
        // `assert!` rather than `panic!`: `clippy::panic` is denied in a plain helper like
        // this one even though it is allowed inside a test function.
        assert!(err.is_panic(), "the test task was cancelled: {err}");
        std::panic::resume_unwind(err.into_panic());
    }
}

/// Every object and row one account's media could have left, gone.
///
/// Both key slots and the full variant set are deleted unconditionally as well as
/// whatever `variants` names, because a run that died mid-publish has objects the column
/// does not list yet. The runtime query API rather than `query!`, for the reason
/// `job_count_for` gives: a test-only read does not belong in the committed `.sqlx` cache.
async fn forget_media_of(pool: &sqlx::PgPool, objects: &Objects, owner: uuid::Uuid) {
    let rows: Vec<(uuid::Uuid, Vec<String>)> =
        sqlx::query_as("SELECT id, variants FROM media WHERE owner_user_id = $1")
            .bind(owner)
            .fetch_all(pool)
            .await
            .expect("listing this account's media");

    for (id, variants) in &rows {
        let mut keys = vec![Objects::staging_key(*id), Objects::processing_key(*id)];
        for name in ["lg", "md", "thumb"] {
            keys.push(Objects::variant_key(*id, name));
        }
        for name in variants {
            keys.push(Objects::variant_key(*id, name));
        }
        for key in keys {
            // Best effort, and `drop` rather than `let _` to say so out loud: a cleanup
            // that cannot reach the bucket must not mask the assertion that failed.
            drop(objects.delete(&key).await);
        }
        forget_jobs_for(pool, &id.to_string()).await;
    }

    sqlx::query("DELETE FROM media WHERE owner_user_id = $1")
        .bind(owner)
        .execute(pool)
        .await
        .expect("removing this account's media");
}

#[tokio::test]
#[ignore = "uploads to R2 and runs the real decode/publish pipeline; CI has placeholder R2 credentials"]
async fn a_photo_goes_from_a_phone_to_three_public_urls() {
    // The whole ticket in one test. Reserve, upload straight to storage, complete, let the
    // real dispatcher run the queued job, and read the photo back through a public URL.
    //
    // Under [`scoped`], because this is the one test here whose row reaches `ready` and
    // nine assertions stand between its last irreversible write and its end. See that
    // helper for what a red run used to leave behind.
    let (app, pool) = app!();
    let Ok(config) = Config::from_env() else {
        panic!("the CLOUDFLARE_R2_* keys are missing.");
    };
    let objects = Objects::new(&config);

    scoped(
        &app,
        &pool,
        &objects,
        |app, pool, objects, token| async move {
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
            // itself -- claim, lease, settle -- is AM-358's and is tested there; running it
            // here would claim jobs belonging to `job_queue.rs`, which is a different binary
            // and therefore a different process that its file-local mutex cannot see.
            // The payload the SERVER wrote, read back out of the queue rather than composed
            // here (AM-359 finding F36). Hand-building it proves only that `plan` can read a
            // payload this test authored: rename the key in either `usecase::media` or `plan`
            // and the whole gate stays green while, in production, every media job
            // dead-letters with "the payload carries no readable media_id" and no photo ever
            // publishes.
            //
            // Runtime API rather than `query!`, like `job_count_for` above: a test-only read
            // does not belong in the committed `.sqlx` cache.
            let payload: serde_json::Value =
                sqlx::query_scalar("SELECT payload FROM jobs WHERE effect_key = $1")
                    .bind(format!("media.process:{id}"))
                    .fetch_one(&pool)
                    .await
                    .expect("the job `complete` queued");
            let job = anakmobil_runtime::usecase::jobs::Job {
                id: uuid::Uuid::now_v7(),
                kind: anakmobil_runtime::usecase::media::MEDIA_PROCESS_KIND.to_owned(),
                payload,
                effect_key: None,
                attempts: 1,
                max_attempts: 8,
            };
            anakmobil_runtime::dispatch(&pool, &objects, job)
                .await
                .expect("processing");

            let seen = json(
                send(
                    &app,
                    "GET",
                    &format!("/media/{id}"),
                    None,
                    Some(token.as_str()),
                )
                .await,
            )
            .await;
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
        },
    )
    .await;
}
