//! The object-storage adapter against the real Cloudflare R2 bucket.
//!
//! There is no local substitute. MinIO was built for this and then removed at the owner's
//! instruction, so what passes here is literally what runs in production — no
//! S3-compatibility gap to reason about, and no second definition to drift.
//!
//! # The bucket holds real user photos, so this suite is a guest in it
//!
//! Two rules follow, and neither is optional:
//!
//! 1. **Every key lives under `anakmobil/test/{uuid-v7}/`.** Nothing here writes `staging/…`,
//!    `processing/…`, or `media/…` — those are the product's keyspace, and a test that
//!    wrote `media/{id}/lg.jpg` would be writing where the product serves from.
//! 2. **What it writes, it deletes — including when it fails.** See [`scoped`]. An
//!    assertion that panicked would otherwise leave objects in a bucket the owner pays
//!    for.
//!
//! # These tests are `#[ignore]`d, and that is a NAMED GAP rather than a convenience
//!
//! This repository is public and its CI carries no R2 credentials, so nothing here runs
//! in the gate. Run them locally, where `.env` has the keys:
//!
//! ```bash
//! make db-up && cd apps/api && cargo test --test media_objects -- --ignored
//! ```
//!
//! They are `#[ignore]`d rather than deleted because this suite is the only thing that
//! can answer what R2 actually returns for a failed `copy_source_if_match` — the wire
//! code `classify` discriminates on. And they are `#[ignore]`d rather than made to skip
//! silently on a missing key, because a suite that reports success having executed
//! nothing is the specific failure this repository has already been burned by twice.
//! **Anyone who changes `adapter/objects.rs` owes this run**; `apps/api/CLAUDE.md`
//! records that obligation.
//!
//! # No fence, unlike `job_queue.rs`
//!
//! Every test works under a prefix derived from a fresh UUID, so two tests cannot see
//! each other's objects and there is nothing to serialise. The queue needed a mutex
//! because a claim cannot be told which job to take; a GET can always be told which key.

// No crate-level `#![expect(clippy::expect_used)]`, unlike `job_queue.rs` and the
// `*_flow.rs` suites. Those have `.expect()` inside plain helper functions, where the
// lint genuinely fires and the expectation is fulfilled. Every `.expect()` here is
// inside a test function or an async block within one, which `clippy.toml`'s
// `allow-expect-in-tests` already permits -- so the expectation would be UNFULFILLED,
// and `-D warnings` promotes that to an error.

use std::future::Future;

use anakmobil_runtime::adapter::objects::{KEY_ROOT, ObjectError, Objects, PRESIGN_PUT_TTL};
use uuid::Uuid;

/// An adapter, or a loud failure.
///
/// Same discipline as `tests/job_queue.rs`: cargo captures stderr for passing tests, so
/// a suite that returned early on a missing key would report green having executed
/// nothing.
macro_rules! objects {
    () => {{
        let Ok(config) = anakmobil_runtime::platform::config::Config::from_env() else {
            assert!(
                std::env::var("AM_SKIP_INTEGRATION").is_ok(),
                "the CLOUDFLARE_R2_* keys are unset. Run `make be-test`, which loads \
                 .env. To skip the integration suites deliberately, set \
                 AM_SKIP_INTEGRATION=1."
            );
            eprintln!("SKIPPED: AM_SKIP_INTEGRATION is set");
            return;
        };
        Objects::new(&config)
    }};
}

const JPEG: &[u8] = &[
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0, 0,
];

/// How many key slots one test gets under its scratch prefix.
///
/// Two, because the widest test here is a copy and needs a source and a destination.
/// [`scoped`] deletes both blind afterwards, which is safe precisely because deleting an
/// object that was never written is not an error -- itself asserted below.
const SLOTS: [&str; 2] = ["a", "b"];

/// Run `body` under a fresh `anakmobil/test/{uuid}/` prefix, then delete both of its key slots —
/// **even if `body` panicked**.
///
/// `tokio::spawn` is what makes the "even if" true: it turns a panic into a `JoinError`
/// rather than letting it unwind straight out of the test, so the deletes get to run
/// before the failure is re-raised unchanged. Without it a red assertion would leave
/// objects behind in a bucket that also holds real user photos.
async fn scoped<F, Fut>(objects: &Objects, body: F)
where
    F: FnOnce(Objects, String) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let prefix = format!("{KEY_ROOT}/test/{}", Uuid::now_v7());
    let outcome = tokio::spawn(body(objects.clone(), prefix.clone())).await;

    for slot in SLOTS {
        // Best effort, and `drop` rather than `let _` to say so out loud: a cleanup that
        // cannot reach the bucket must not mask the assertion that actually failed.
        drop(objects.delete(&format!("{prefix}/{slot}")).await);
    }

    if let Err(err) = outcome {
        // `assert!` rather than `panic!`: `clippy::panic` is denied in a plain helper
        // like this one even though it is allowed inside a test function.
        assert!(err.is_panic(), "the test task was cancelled: {err}");
        std::panic::resume_unwind(err.into_panic());
    }
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn an_object_round_trips() {
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let key = format!("{prefix}/a");

        o.put(&key, "image/jpeg", JPEG.to_vec())
            .await
            .expect("putting");
        assert_eq!(o.get(&key).await.expect("getting"), JPEG);

        let head = o.head(&key).await.expect("heading");
        assert_eq!(head.byte_size, JPEG.len() as i64);
        assert!(
            !head.etag.is_empty(),
            "no etag, so the copy cannot be conditional"
        );

        o.delete(&key).await.expect("deleting");
        assert!(matches!(o.get(&key).await, Err(ObjectError::NotFound)));
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn deleting_something_that_is_not_there_is_not_an_error() {
    // The cleanup sweep deletes a media's whole canonical variant set without asking
    // which of them were ever written. If this were an error the sweep would fail on
    // every `pending` row it touched -- and `scoped` above would fail on every test.
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        o.delete(&format!("{prefix}/a"))
            .await
            .expect("deleting a key that never existed");
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn heading_something_that_is_not_there_says_so() {
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let missing = o.head(&format!("{prefix}/a")).await;
        assert!(
            matches!(missing, Err(ObjectError::NotFound)),
            "a missing staging object must be distinguishable from an outage: one is a \
             422 for the client, the other is a retry. Got: {missing:?}"
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn only_the_requested_prefix_is_read() {
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let key = format!("{prefix}/a");
        let mut big = JPEG.to_vec();
        big.extend(std::iter::repeat_n(0u8, 100_000));

        o.put(&key, "image/jpeg", big).await.expect("putting");
        assert_eq!(o.first_bytes(&key, 12).await.expect("ranged get"), JPEG);
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn a_conditional_copy_succeeds_when_the_source_is_unchanged() {
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let (from, to) = (format!("{prefix}/a"), format!("{prefix}/b"));

        o.put(&from, "image/jpeg", JPEG.to_vec())
            .await
            .expect("putting");
        let head = o.head(&from).await.expect("heading");
        o.copy_if_match(&from, &to, &head.etag)
            .await
            .expect("copying");

        assert_eq!(o.get(&to).await.expect("getting the snapshot"), JPEG);
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn a_conditional_copy_refuses_a_source_that_changed() {
    // THE property the snapshot exists for. A presigned PUT stays usable until it
    // expires, so somebody holding it can replace staging/{id} after `complete` read its
    // ETag -- and without this condition the worker would process bytes nobody validated,
    // under a key the owner's photo is served from.
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let (from, to) = (format!("{prefix}/a"), format!("{prefix}/b"));

        o.put(&from, "image/jpeg", JPEG.to_vec())
            .await
            .expect("putting");
        let head = o.head(&from).await.expect("heading");

        let mut different = JPEG.to_vec();
        different.extend_from_slice(b"swapped after the head");
        o.put(&from, "image/jpeg", different)
            .await
            .expect("replacing");

        let refused = o.copy_if_match(&from, &to, &head.etag).await;
        assert!(
            matches!(refused, Err(ObjectError::PreconditionFailed)),
            "the copy must refuse a source that changed under it. Got: {refused:?}"
        );
        assert!(matches!(o.get(&to).await, Err(ObjectError::NotFound)));
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn a_presigned_put_uploads_without_the_bytes_passing_through_this_process() {
    // AC1, and the reason `reqwest` is a dev-dependency. Using the SDK's own put_object
    // here would prove the SDK works and leave the signed URL -- the actual subject of
    // AC1 -- unexercised.
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let key = format!("{prefix}/a");
        let url = o
            .presign_put(&key, "image/jpeg", PRESIGN_PUT_TTL)
            .await
            .expect("presigning");

        let response = reqwest::Client::new()
            .put(&url)
            .header("content-type", "image/jpeg")
            .body(JPEG.to_vec())
            .send()
            .await
            .expect("uploading");
        assert!(response.status().is_success(), "upload: {response:?}");

        assert_eq!(o.get(&key).await.expect("getting"), JPEG);
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn a_presigned_put_refuses_a_content_type_it_did_not_sign() {
    // `content_type` is in X-Amz-SignedHeaders, so it is bound. It binds the HEADER and
    // says nothing about the body -- which is exactly why `complete` sniffs magic bytes
    // instead of trusting either.
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let key = format!("{prefix}/a");
        let url = o
            .presign_put(&key, "image/jpeg", PRESIGN_PUT_TTL)
            .await
            .expect("presigning");

        let response = reqwest::Client::new()
            .put(&url)
            .header("content-type", "application/pdf")
            .body(JPEG.to_vec())
            .send()
            .await
            .expect("uploading");
        assert!(
            response.status().is_client_error(),
            "a signed content-type must be binding, got {}",
            response.status()
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn an_expired_presigned_put_is_refused() {
    // The PUT TTL is real, not decorative. This costs three seconds of wall clock and
    // uses only the public surface -- the plan's `presign_get_at`, which existed so a
    // signing window could be faked, went away with the presigned GET, and adding a
    // `presign_put_at` for one test would be API nobody else calls.
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let key = format!("{prefix}/a");
        let url = o
            .presign_put(&key, "image/jpeg", std::time::Duration::from_secs(1))
            .await
            .expect("presigning");

        tokio::time::sleep(std::time::Duration::from_secs(3)).await;

        let refused = reqwest::Client::new()
            .put(&url)
            .header("content-type", "image/jpeg")
            .body(JPEG.to_vec())
            .send()
            .await
            .expect("uploading");
        assert!(
            refused.status().is_client_error(),
            "an expired signature was accepted, got {}",
            refused.status()
        );
        assert!(matches!(o.get(&key).await, Err(ObjectError::NotFound)));
    })
    .await;
}

#[tokio::test]
#[ignore = "needs real R2 credentials; see the module documentation"]
async fn a_public_url_reads_without_a_signature() {
    // The read path, end to end, against the real bucket. It asserts the thing the
    // owner chose: an object is readable by URL alone, with no signature and no
    // expiry.
    //
    // It is therefore ALSO the test that would catch the bucket silently becoming
    // private -- at which point every photo in the product would 403 and nothing else
    // here would notice, because there is no presigned GET left to fall back on.
    let objects = objects!();
    scoped(&objects, |o, prefix| async move {
        let key = format!("{prefix}/a");
        o.put(&key, "image/jpeg", JPEG.to_vec())
            .await
            .expect("putting");

        let url = o.public_url(&key);
        assert!(!url.contains('?'), "a public url carries no query: {url}");

        let response = reqwest::get(&url).await.expect("reading");
        assert!(
            response.status().is_success(),
            "the public base does not serve this bucket, got {} for {url}",
            response.status()
        );
        assert_eq!(response.bytes().await.expect("body").as_ref(), JPEG);
    })
    .await;
}
