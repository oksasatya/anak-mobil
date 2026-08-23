//! Object storage.
//!
//! One bucket, three prefixes, three lifetimes:
//!
//! ```text
//! staging/{media_id}                  the client's own bytes, written by a presigned PUT
//! processing/{media_id}               an immutable snapshot the worker reads
//! media/{media_id}/{variant}.webp     what is served, publicly
//! ```
//!
//! # Why the snapshot exists, and it is not ceremony
//!
//! A presigned PUT is reusable until it expires, and there is no such thing as a
//! single-use one. Without the copy, anybody holding that URL — including a mobile
//! client whose network layer retried — can replace `staging/{id}` AFTER `complete` has
//! been called. The first attempt would process file A and a retry after a lease expiry
//! would process file B, both landing on the same final key: "deterministic key" would
//! mean "last writer wins", which is the exact opposite of idempotent, and it is a
//! content-swap vector besides. The copy is conditional on the ETag `complete` read, so
//! both are closed for one extra request.
//!
//! # Reads need no signature, and that is a decision with a cost
//!
//! The bucket is world-readable. There is no presigned GET in this file, because a
//! signature that guards nothing is worse than none — it reads as a security control
//! while being decoration. [`Objects::public_url`] is the whole read path.
//!
//! What that buys and what it costs: anyone holding an object's URL can read it,
//! forever, with no revocation. It is not enumerable — every key is a UUID v7, 74 bits
//! of randomness — and in the normal path a `staging/` object exists only for the
//! seconds or minutes until the worker deletes it. The owner chose this knowingly over
//! a 5-minute presigned GET.
//!
//! Writes are still authorised: [`Objects::presign_put`] is what lets a client upload
//! without the bytes passing through this process, and it pins the `Content-Type`.
//!
//! # Nothing here creates a bucket
//!
//! Not even when it is missing. A service that creates its own bucket writes cheerfully
//! to `anakmobil-medai` after a typo and nobody finds out until somebody looks at a
//! bill. There is exactly one bucket — the owner created it in Cloudflare, and
//! development, CI, and production all use it. That is why `tests/media_objects.rs`
//! confines itself to a `test/` prefix and deletes what it writes: the suite shares a
//! keyspace with real user photos.

use std::time::Duration;

use aws_sdk_s3::Client;
use aws_sdk_s3::config::{Credentials, Region};
use aws_sdk_s3::error::{ProvideErrorMetadata, SdkError};
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::ByteStream;
use uuid::Uuid;

use crate::platform::config::{Config, R2_REGION};

/// Every key this product derives begins here.
///
/// The bucket is shared with another product — it is Dexova's bucket and CDN, used because
/// AnakMobil has no domain of its own yet (owner's decision, 2026-08-22). That makes this
/// prefix load-bearing rather than tidy, for two reasons.
///
/// First, collision. `staging/`, `processing/`, and `media/` are generic names: if the other
/// product writes `media/{uuid}/...` too, the two would overwrite each other's objects, and
/// nothing in either key would say which product owned it. A UUID is not a namespace.
///
/// Second, the move. When AnakMobil gets its own bucket, migrating is copying one prefix —
/// not deciding, object by object, which of two products each key belonged to.
///
/// **The R2 lifecycle rule must target `anakmobil/staging/`, not `staging/`.** That rule is
/// the only thing that expires an abandoned upload's object, it lives in the Cloudflare
/// console rather than in this repository, and nothing here can assert it. Pointed at bare
/// `staging/` it matches nothing of ours — and in a shared bucket it could match the *other*
/// product's objects and delete them.
///
/// Changing this value orphans every object already written under the old one, and every
/// `variants` array already stored in the `media` table still names the old keys. It is a
/// data migration, not a configuration change.
pub const KEY_ROOT: &str = "anakmobil";

/// The extension every served variant carries.
///
/// LOSSY WebP, and the measurement is the argument. On `packages/assets/img/hero.png`
/// resized to 1600 px: JPEG q82 is 158,702 bytes, lossy WebP q80 is 52,744 (−67%), and
/// *lossless* WebP is 1,289,462 (+712%). That last number is why this needs the `webp`
/// crate rather than `image`, whose WebP encoder is lossless-only — encoding through
/// `image` would have made storage seven times worse.
///
/// The privacy property in AC4 comes from re-encoding, not from the container: the
/// encoder writes no metadata, so the re-encode IS the EXIF strip either way.
pub const VARIANT_EXT: &str = "webp";

/// The media type every variant is written and served with.
pub const VARIANT_MIME: &str = "image/webp";

/// How long a client has to use an upload URL.
pub const PRESIGN_PUT_TTL: Duration = Duration::from_secs(15 * 60);

/// Why an object operation did not succeed.
///
/// The causes are carried as `#[source]` rather than in the message. A `Display` that
/// interpolated an SDK error would be one `format!` away from a job's `last_error`, which
/// has no retention policy — see `JobFailure::message`.
#[derive(Debug, thiserror::Error)]
pub enum ObjectError {
    #[error("the object is not there")]
    NotFound,
    /// The copy's source changed between the `HEAD` and the copy.
    #[error("the source object changed under the copy")]
    PreconditionFailed,
    #[error("object storage could not be reached")]
    Unavailable(#[source] anyhow::Error),
    #[error("a presigned url could not be built")]
    Presign(#[source] anyhow::Error),
}

/// What a `HEAD` reports.
#[derive(Debug, Clone)]
pub struct Head {
    /// The entity tag, quoted exactly as the store returned it. It is passed back
    /// verbatim to [`Objects::copy_if_match`]; unquoting it makes the condition never
    /// match.
    pub etag: String,
    pub byte_size: i64,
}

/// The object store.
///
/// Cloning is a refcount bump — the SDK client is internally shared — which is what
/// lets the worker's handler closure clone one per job.
#[derive(Debug, Clone)]
pub struct Objects {
    client: Client,
    bucket: String,
    /// The public base objects are served from, with any trailing slash already
    /// removed so a join can never produce `//`.
    public_base: String,
}

impl Objects {
    /// Build the client.
    ///
    /// **No NETWORK I/O — but not "no I/O and no failure", which is what this comment used
    /// to claim.** It opens no socket: the SDK connects on first use, the same way
    /// `postgres::connect` does, so a store that is briefly unreachable does not stop a
    /// process from starting. That much is true and it is the useful half.
    ///
    /// What is not true is that nothing can fail here. `aws-smithy-http-client`'s rustls
    /// provider reads the platform's **native trust store while the client is
    /// constructed**, and aborts when it parses no roots:
    ///
    /// ```text
    /// rustls_provider.rs:163
    /// debug_assert!(valid > 0, "TrustStore configured to enable native roots but no
    ///                           valid root certificates parsed!")
    /// ```
    ///
    /// That is filesystem I/O and it is a panic path. It was found by Task 7 of AM-359,
    /// whose sandboxed shell had no readable keychain: every suite constructing an
    /// `AppState` died inside `app!` before its first assertion. `NATIVE_ROOTS` is a
    /// process-wide `LazyLock`, so one empty load poisons every test in the binary — which
    /// is why it presents as 19 tests failing in parallel and passing under
    /// `--test-threads=1`. It does not reproduce in a normal shell; the controller's
    /// `make be-test` passed 469 tests.
    ///
    /// **What it means for a deployment, which is the part worth acting on: a container
    /// image without a CA bundle panics at the composition root, at boot.** That is
    /// fail-fast and therefore acceptable — a configuration defect surfacing at startup
    /// beats one surfacing at the first request — so this deliberately still returns
    /// `Self` rather than `Result`, which would ripple through `AppState` for a case a boot
    /// loop already makes obvious. **Whatever eventually builds the production image owes
    /// `ca-certificates`.** Note also that `debug_assert!` is compiled out in release, so a
    /// release binary in that situation gets a client whose every request fails TLS instead
    /// of the loud abort a debug build gives.
    ///
    /// `force_path_style` because R2's S3 endpoint serves `endpoint/bucket/key` rather
    /// than `bucket.endpoint/key`, and there is no second environment to branch on: this
    /// talks to the real bucket in development, in CI, and in production.
    #[must_use]
    pub fn new(config: &Config) -> Self {
        let credentials = Credentials::new(
            config.r2_access_key_id.expose(),
            config.r2_secret_access_key.expose(),
            None,
            None,
            "anakmobil-static",
        );
        let sdk = aws_sdk_s3::Config::builder()
            .region(Region::new(R2_REGION))
            .endpoint_url(&config.r2_endpoint)
            .credentials_provider(credentials)
            .force_path_style(true)
            .build();

        Self {
            client: Client::from_conf(sdk),
            bucket: config.r2_bucket.clone(),
            // Trimmed once, here, rather than at every join: a base configured
            // with a trailing slash would otherwise yield `https://host//key`,
            // which some CDNs treat as a different path than `/key`.
            public_base: config.r2_public_url.trim_end_matches('/').to_owned(),
        }
    }

    /// Where a client fetches this object from.
    ///
    /// No I/O, no `Result`, and no signature — the bucket is public, so a read is a
    /// plain GET. See the module documentation for what that costs.
    #[must_use]
    pub fn public_url(&self, key: &str) -> String {
        format!("{}/{key}", self.public_base)
    }

    /// Where the client's own bytes land.
    #[must_use]
    pub fn staging_key(id: Uuid) -> String {
        format!("{KEY_ROOT}/staging/{id}")
    }

    /// The immutable snapshot the worker reads.
    #[must_use]
    pub fn processing_key(id: Uuid) -> String {
        format!("{KEY_ROOT}/processing/{id}")
    }

    /// What is served.
    #[must_use]
    pub fn variant_key(id: Uuid, variant: &str) -> String {
        format!("{KEY_ROOT}/media/{id}/{variant}.{VARIANT_EXT}")
    }

    /// A URL a client may PUT to, once, for `ttl`.
    ///
    /// `content_type` is SIGNED, so the client must send exactly that header. That binds
    /// the header and says nothing about the body — which is why `complete` sniffs the
    /// magic bytes rather than believing either.
    ///
    /// # Errors
    ///
    /// [`ObjectError::Presign`] when the URL cannot be built.
    pub async fn presign_put(
        &self,
        key: &str,
        content_type: &str,
        ttl: Duration,
    ) -> Result<String, ObjectError> {
        let config =
            PresigningConfig::expires_in(ttl).map_err(|err| ObjectError::Presign(err.into()))?;
        let request = self
            .client
            .put_object()
            .bucket(&self.bucket)
            .key(key)
            .content_type(content_type)
            .presigned(config)
            .await
            .map_err(|err| ObjectError::Presign(err.into()))?;
        Ok(request.uri().to_owned())
    }

    /// The size and entity tag of an object, without reading it.
    ///
    /// # Errors
    ///
    /// [`ObjectError::NotFound`] when there is no such object, [`ObjectError::Unavailable`]
    /// otherwise.
    pub async fn head(&self, key: &str) -> Result<Head, ObjectError> {
        let output = self
            .client
            .head_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
            .map_err(classify)?;

        Ok(Head {
            etag: output.e_tag().unwrap_or_default().to_owned(),
            byte_size: output.content_length().unwrap_or_default(),
        })
    }

    /// The first `upto` bytes, for sniffing a file's magic numbers.
    ///
    /// A ranged GET rather than a whole one: deciding whether something is a JPEG costs
    /// twelve bytes, and pulling ten megabytes through the web process to learn it is the
    /// thing AC1 exists to prevent.
    ///
    /// # Errors
    ///
    /// [`ObjectError::NotFound`] or [`ObjectError::Unavailable`].
    pub async fn first_bytes(&self, key: &str, upto: u64) -> Result<Vec<u8>, ObjectError> {
        let output = self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(key)
            .range(format!("bytes=0-{}", upto.saturating_sub(1)))
            .send()
            .await
            .map_err(classify)?;

        let bytes = output
            .body
            .collect()
            .await
            .map_err(|err| ObjectError::Unavailable(err.into()))?;
        Ok(bytes.into_bytes().to_vec())
    }

    /// Snapshot `from` to `to`, but only if `from` still has this ETag.
    ///
    /// # Errors
    ///
    /// [`ObjectError::PreconditionFailed`] when the source changed, [`ObjectError::NotFound`]
    /// when it is gone, [`ObjectError::Unavailable`] otherwise.
    pub async fn copy_if_match(&self, from: &str, to: &str, etag: &str) -> Result<(), ObjectError> {
        self.client
            .copy_object()
            .bucket(&self.bucket)
            .key(to)
            .copy_source(format!("{}/{from}", self.bucket))
            .copy_source_if_match(etag)
            .send()
            .await
            .map_err(classify)?;
        Ok(())
    }

    /// The whole object.
    ///
    /// Resident in memory, bounded by the upload limit checked at `complete`. `image`'s
    /// reader needs `BufRead + Seek`, so streaming would not help even if the bound were
    /// removed.
    ///
    /// # Errors
    ///
    /// [`ObjectError::NotFound`] or [`ObjectError::Unavailable`].
    pub async fn get(&self, key: &str) -> Result<Vec<u8>, ObjectError> {
        let output = self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
            .map_err(classify)?;

        let bytes = output
            .body
            .collect()
            .await
            .map_err(|err| ObjectError::Unavailable(err.into()))?;
        Ok(bytes.into_bytes().to_vec())
    }

    /// Write an object, overwriting whatever was there.
    ///
    /// # Errors
    ///
    /// [`ObjectError::Unavailable`].
    pub async fn put(
        &self,
        key: &str,
        content_type: &str,
        body: Vec<u8>,
    ) -> Result<(), ObjectError> {
        self.client
            .put_object()
            .bucket(&self.bucket)
            .key(key)
            .content_type(content_type)
            .body(ByteStream::from(body))
            .send()
            .await
            .map_err(classify)?;
        Ok(())
    }

    /// Remove an object. Removing one that is not there is not an error, which is what
    /// makes the cleanup sweep safe to run twice.
    ///
    /// # Errors
    ///
    /// [`ObjectError::Unavailable`].
    pub async fn delete(&self, key: &str) -> Result<(), ObjectError> {
        self.client
            .delete_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
            .map_err(classify)?;
        Ok(())
    }
}

/// Turn an SDK failure into one of ours.
///
/// By the wire error code rather than by the typed error enum: `CopyObjectError` has no
/// `PreconditionFailed` variant at all — a failed `x-amz-copy-source-if-match` arrives as
/// `Unhandled` with the code in its metadata — so the code is the only reliable
/// discriminator. Verified against a real R2 bucket: a failed
/// `x-amz-copy-source-if-match` returns HTTP 412 with `ErrorMetadata`
/// `code: Some("PreconditionFailed")` inside `CopyObjectError::Unhandled`, so the typed
/// enum genuinely cannot express it. The integration test pins both mappings; if one is
/// wrong the test is red and prints what the store actually said.
///
/// Bound on `SdkError<E, R>` concretely rather than on `ProvideErrorMetadata` alone. The
/// blanket bound the plan proposed — `E: ProvideErrorMetadata + std::error::Error` — does
/// not resolve: `SdkError` implements `ProvideErrorMetadata` only when its inner error
/// does, and `std::error::Error` only when `R: Debug`, and inference cannot see both
/// through one type parameter. Naming both parameters fixes it without weakening
/// anything, and emphatically without reaching for `Box<dyn Error>`, which would erase
/// exactly the metadata this function reads.
fn classify<E, R>(err: SdkError<E, R>) -> ObjectError
where
    SdkError<E, R>: ProvideErrorMetadata + std::error::Error + Send + Sync + 'static,
{
    match err.code() {
        Some("NoSuchKey" | "NotFound") => ObjectError::NotFound,
        Some("PreconditionFailed") => ObjectError::PreconditionFailed,
        _ => ObjectError::Unavailable(err.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_three_prefixes_do_not_overlap() {
        // A key derivation that collided would let a staging object be served, which is
        // the one object in this design that still carries the owner's coordinates.
        let id = Uuid::now_v7();
        let staging = Objects::staging_key(id);
        let processing = Objects::processing_key(id);
        let variant = Objects::variant_key(id, "lg");

        assert!(staging.starts_with("anakmobil/staging/"));
        assert!(processing.starts_with("anakmobil/processing/"));
        assert!(variant.starts_with("anakmobil/media/"));
        assert_ne!(staging, processing);
        assert_ne!(staging, variant);
        assert_ne!(processing, variant);
    }

    #[test]
    fn a_variant_key_is_deterministic() {
        // AC3 in one line: the same media and the same variant always name the same
        // object, so reprocessing overwrites rather than accumulating.
        let id = Uuid::now_v7();
        assert_eq!(
            Objects::variant_key(id, "md"),
            Objects::variant_key(id, "md")
        );
        assert_eq!(
            Objects::variant_key(id, "md"),
            format!("anakmobil/media/{id}/md.webp")
        );
    }

    /// A `Config` differing from the fixture only in its public base.
    fn with_public_base(base: &str) -> crate::platform::config::Config {
        use crate::platform::config::{AppEnv, Secret};
        crate::platform::config::Config {
            app_env: AppEnv::Development,
            bind_addr: "0.0.0.0:8080".to_owned(),
            log_level: "info".to_owned(),
            database_url: Secret::new("postgres://localhost/anakmobil".to_owned()),
            redis_url: Secret::new("redis://localhost:6379".to_owned()),
            r2_endpoint: "https://account.r2.cloudflarestorage.com".to_owned(),
            r2_bucket: "anakmobil-media".to_owned(),
            r2_public_url: base.to_owned(),
            r2_access_key_id: Secret::new("keyid".to_owned()),
            r2_secret_access_key: Secret::new("secretkey".to_owned()),
        }
    }

    #[test]
    fn a_public_url_joins_with_exactly_one_slash() {
        // The whole read path, and the one part of it CI can gate: the integration
        // suite needs credentials this public repository does not put in its
        // workflow. A base configured with a trailing slash would otherwise yield
        // `https://host//media/...`, which some CDNs cache as a different path
        // than the one the product links to.
        let id = Uuid::now_v7();
        let key = Objects::variant_key(id, "lg");

        for base in [
            "https://media.anakmobil.id",
            "https://media.anakmobil.id/",
            "https://media.anakmobil.id///",
        ] {
            let url = Objects::new(&with_public_base(base)).public_url(&key);
            assert_eq!(
                url,
                format!("https://media.anakmobil.id/{key}"),
                "base {base}"
            );
            assert!(!url.contains("id//"), "double slash in {url}");
        }
    }

    #[test]
    fn a_public_url_carries_no_signature() {
        // Reads are unsigned by decision, not by oversight. A query string here
        // would mean somebody reintroduced a presigned GET through the back door,
        // and the module documentation would then be lying about the read path.
        let url = Objects::new(&with_public_base("https://media.anakmobil.id"))
            .public_url(&Objects::variant_key(Uuid::now_v7(), "thumb"));
        assert!(
            !url.contains('?'),
            "a public url must carry no query: {url}"
        );
        assert!(url.ends_with(".webp"));
    }

    #[test]
    fn a_variant_key_is_scoped_to_its_media() {
        // The prefix is what lets the cleanup sweep delete a media's whole set without
        // ever LISTing the bucket.
        let id = Uuid::now_v7();
        for variant in ["lg", "md", "thumb"] {
            assert!(
                Objects::variant_key(id, variant).starts_with(&format!("{KEY_ROOT}/media/{id}/"))
            );
        }
    }
}
