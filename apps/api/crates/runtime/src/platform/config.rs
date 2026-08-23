//! Configuration, read once at startup from the environment.
//!
//! Two properties matter here and both are acceptance criteria on AM-350:
//!
//! 1. **All bad keys are reported at once.** Fixing configuration one
//!    error per restart is a miserable loop, and it is entirely avoidable
//!    — collect every problem, then fail.
//! 2. **Secrets never print.** [`Secret`] has a `Debug` that shows
//!    nothing, so `dbg!(&config)` or a panic backtrace cannot leak a
//!    database password into a log aggregator.

use std::env::{self, VarError};
use std::fmt;
use std::str::FromStr;

/// A value that must never appear in logs, errors, or debug output.
///
/// The inner value is reachable through [`Secret::expose`], which is
/// deliberately noisy to read at a call site — seeing it in a diff should
/// prompt the question "does this end up in a log?".
#[derive(Clone, PartialEq, Eq)]
pub struct Secret<T>(T);

impl<T> Secret<T> {
    pub fn new(value: T) -> Self {
        Self(value)
    }

    pub fn expose(&self) -> &T {
        &self.0
    }
}

impl<T> fmt::Debug for Secret<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

impl<T> fmt::Display for Secret<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

/// The region every request to R2 is signed for.
///
/// Always the literal `auto` — that is R2's own answer, not a placeholder.
/// SigV4 requires *a* region string to exist; R2 does not care which, and
/// there is exactly one valid value, so this is a constant rather than a
/// configuration key.
pub const R2_REGION: &str = "auto";

/// Which environment the process believes it is running in.
///
/// This drives log format and a handful of safety checks — production
/// refuses to start with a placeholder secret, development does not care.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppEnv {
    Development,
    Production,
}

impl FromStr for AppEnv {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_ascii_lowercase().as_str() {
            "development" | "dev" => Ok(Self::Development),
            "production" | "prod" => Ok(Self::Production),
            other => Err(format!(
                "expected `development` or `production`, got `{other}`"
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Config {
    pub app_env: AppEnv,
    pub bind_addr: String,
    pub log_level: String,
    pub database_url: Secret<String>,
    pub redis_url: Secret<String>,
    /// The S3-compatible endpoint of the Cloudflare R2 bucket.
    ///
    /// There is no companion region key, and that is not an omission: R2's
    /// region is always the literal `auto`, so [`R2_REGION`] is a constant. A
    /// key with one valid value would only lie about being tunable.
    pub r2_endpoint: String,
    pub r2_bucket: String,
    /// The PUBLIC base URL objects are served from.
    ///
    /// The bucket is world-readable, by the owner's decision: a read needs no
    /// signature, so there is no presigned GET anywhere in this codebase. The
    /// exposure that buys: anyone holding an object's URL can read it. Object
    /// keys are UUID v7 — 74 bits of randomness, so not enumerable — and a
    /// `staging/` object normally exists only until the worker deletes it.
    pub r2_public_url: String,
    pub r2_access_key_id: Secret<String>,
    pub r2_secret_access_key: Secret<String>,
}

/// Every problem found while reading the environment, not just the first.
#[derive(Debug, Default)]
pub struct ConfigError {
    problems: Vec<String>,
}

impl ConfigError {
    fn push(&mut self, problem: impl Into<String>) {
        self.problems.push(problem.into());
    }

    fn is_empty(&self) -> bool {
        self.problems.is_empty()
    }
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "configuration is invalid ({} problem(s)):",
            self.problems.len()
        )?;
        for problem in &self.problems {
            writeln!(f, "  - {problem}")?;
        }
        f.write_str("see .env.example for the expected keys")
    }
}

impl std::error::Error for ConfigError {}

/// Read a required key. Records a problem and returns `None` when absent
/// or empty, so the caller can keep collecting instead of bailing out.
fn required(errors: &mut ConfigError, key: &str) -> Option<String> {
    match env::var(key) {
        Ok(value) if value.trim().is_empty() => {
            errors.push(format!("`{key}` is set but empty"));
            None
        }
        Ok(value) => Some(value),
        Err(VarError::NotPresent) => {
            errors.push(format!("`{key}` is required but not set"));
            None
        }
        Err(VarError::NotUnicode(_)) => {
            errors.push(format!("`{key}` is not valid unicode"));
            None
        }
    }
}

/// Read an optional key, falling back to `default`. An empty value is
/// treated as absent — `FOO=` in a `.env` file almost always means "I
/// meant to unset this", not "I want the empty string".
fn optional(key: &str, default: &str) -> String {
    match env::var(key) {
        Ok(value) if !value.trim().is_empty() => value,
        _ => default.to_owned(),
    }
}

/// Read an optional key and parse it, recording a problem if the value is
/// present but malformed.
fn parse_optional<T>(errors: &mut ConfigError, key: &str, default: T) -> T
where
    T: FromStr,
    T::Err: fmt::Display,
{
    match env::var(key) {
        Ok(value) if !value.trim().is_empty() => match value.parse::<T>() {
            Ok(parsed) => parsed,
            Err(err) => {
                errors.push(format!("`{key}` is invalid: {err}"));
                default
            }
        },
        _ => default,
    }
}

/// The `host:port` portion of a connection URL, with credentials removed.
///
/// Safe to log. It answers the question an operator actually has at boot
/// — *which server am I pointed at* — without revealing how the process
/// authenticates. `postgres://user:pw@db.internal:5432/anakmobil` becomes
/// `db.internal:5432`.
pub fn connection_target(url: &str) -> &str {
    let after_scheme = url.split_once("://").map_or(url, |(_, rest)| rest);
    let after_credentials = after_scheme
        .split_once('@')
        .map_or(after_scheme, |(_, rest)| rest);
    after_credentials
        .split(['/', '?'])
        .next()
        .unwrap_or(after_credentials)
}

/// Shape and cross-field checks.
///
/// Takes the values as read rather than a built `Config`, so it can run
/// in the SAME pass as reading. An earlier version validated only after
/// reading succeeded, which meant a malformed `APP_ENV` hid a malformed
/// `DATABASE_URL` until the next restart — the exact one-error-per-restart
/// loop this module exists to avoid.
///
/// Keys that failed to read are `None` and are skipped: they already have
/// a problem recorded, and adding "must start with postgres" on top of
/// "is required but not set" is noise, not help.
fn check_shapes(
    errors: &mut ConfigError,
    app_env: AppEnv,
    bind_addr: &str,
    database_url: Option<&str>,
    redis_url: Option<&str>,
    r2_endpoint: Option<&str>,
) {
    if !bind_addr.contains(':') {
        errors.push(format!(
            "`BIND_ADDR` must include a port, got `{bind_addr}`"
        ));
    }

    for (key, url, scheme) in [
        ("DATABASE_URL", database_url, "postgres"),
        ("REDIS_URL", redis_url, "redis"),
    ] {
        let Some(url) = url else { continue };

        if !url.starts_with(scheme) {
            errors.push(format!("`{key}` must start with `{scheme}`"));
        }

        if app_env == AppEnv::Production && (url.contains("localhost") || url.contains("127.0.0.1"))
        {
            errors.push(format!("`{key}` points at localhost in production"));
        }
    }

    // Not folded into the loop above: the scheme is one of two rather than
    // one, and production additionally insists on the encrypted one. A
    // presigned URL carries its signature in the query string, so over plain
    // HTTP that signature is a write capability anything on the path can read
    // and replay until it expires.
    if let Some(url) = r2_endpoint {
        if !url.starts_with("http://") && !url.starts_with("https://") {
            errors.push(format!(
                "`CLOUDFLARE_R2_ENDPOINT` must start with http:// or https://, got `{url}`"
            ));
        } else if app_env == AppEnv::Production {
            if !url.starts_with("https://") {
                errors.push("`CLOUDFLARE_R2_ENDPOINT` must use https in production".to_owned());
            }
            if url.contains("localhost") || url.contains("127.0.0.1") {
                errors
                    .push("`CLOUDFLARE_R2_ENDPOINT` points at localhost in production".to_owned());
            }
        }
    }
}

impl Config {
    /// Build the configuration from the process environment.
    ///
    /// Reports every problem found in one pass — missing keys, malformed
    /// values, and shape violations together — then fails. The process
    /// never starts half-configured.
    pub fn from_env() -> Result<Self, ConfigError> {
        let mut errors = ConfigError::default();

        let app_env = parse_optional(&mut errors, "APP_ENV", AppEnv::Development);
        let bind_addr = optional("BIND_ADDR", "0.0.0.0:8080");
        let log_level = optional("LOG_LEVEL", "info");
        let database_url = required(&mut errors, "DATABASE_URL");
        let redis_url = required(&mut errors, "REDIS_URL");
        // Cloudflare's own names, matching the keys already in the owner's
        // .env. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are
        // deliberately NOT read: they authenticate Cloudflare's management
        // API, `aws-sdk-s3` needs only the access key and secret, and reading
        // a credential nothing uses widens the blast radius for nothing.
        // `CLOUDFLARE_R2_URL` IS read -- the bucket is public, so it is the base
        // a client fetches an object from.
        let r2_endpoint = required(&mut errors, "CLOUDFLARE_R2_ENDPOINT");
        let r2_bucket = required(&mut errors, "CLOUDFLARE_R2_BUCKET");
        let r2_public_url = required(&mut errors, "CLOUDFLARE_R2_URL");
        let r2_access_key_id = required(&mut errors, "CLOUDFLARE_R2_ACCESS_KEY_ID");
        let r2_secret_access_key = required(&mut errors, "CLOUDFLARE_R2_SECRET_ACCESS_KEY");

        check_shapes(
            &mut errors,
            app_env,
            &bind_addr,
            database_url.as_deref(),
            redis_url.as_deref(),
            r2_endpoint.as_deref(),
        );

        // `Option::zip` on the two credentials keeps this at six arms rather
        // than seven: both are `None` for the same reason and neither is
        // usable without the other.
        match (
            errors.is_empty(),
            database_url,
            redis_url,
            r2_endpoint,
            r2_bucket.zip(r2_public_url),
            r2_access_key_id.zip(r2_secret_access_key),
        ) {
            (
                true,
                Some(database_url),
                Some(redis_url),
                Some(r2_endpoint),
                Some((r2_bucket, r2_public_url)),
                Some((r2_access_key_id, r2_secret_access_key)),
            ) => Ok(Self {
                app_env,
                bind_addr,
                log_level,
                database_url: Secret::new(database_url),
                redis_url: Secret::new(redis_url),
                r2_endpoint,
                r2_bucket,
                r2_public_url,
                r2_access_key_id: Secret::new(r2_access_key_id),
                r2_secret_access_key: Secret::new(r2_secret_access_key),
            }),
            _ => Err(errors),
        }
    }

    /// Where the database lives, credentials removed — safe to log.
    pub fn database_target(&self) -> &str {
        connection_target(self.database_url.expose())
    }

    /// Where Redis lives, credentials removed — safe to log.
    pub fn redis_target(&self) -> &str {
        connection_target(self.redis_url.expose())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Config {
        Config {
            app_env: AppEnv::Development,
            bind_addr: "0.0.0.0:8080".to_owned(),
            log_level: "info".to_owned(),
            // Each secret carries its own marker so
            // `secret_never_prints_its_value` can name what leaked. It used to
            // look for the platform name, which stopped distinguishing a leak
            // from a field that is meant to print the moment `r2_bucket`
            // arrived carrying that name legitimately.
            database_url: Secret::new("postgres://u:dbpassword@localhost/anakmobil".to_owned()),
            redis_url: Secret::new("redis://:redispassword@localhost:6379".to_owned()),
            r2_endpoint: "https://account.r2.cloudflarestorage.com".to_owned(),
            r2_bucket: "anakmobil-media".to_owned(),
            r2_public_url: "https://media.example.com".to_owned(),
            r2_access_key_id: Secret::new("r2keyid".to_owned()),
            r2_secret_access_key: Secret::new("r2secretkey".to_owned()),
        }
    }

    #[test]
    fn secret_never_prints_its_value() {
        let secret = Secret::new("hunter2".to_owned());
        assert_eq!(format!("{secret:?}"), "Secret(<redacted>)");
        assert_eq!(format!("{secret}"), "<redacted>");

        // Every secret field, each by its own marker. `r2_bucket` and
        // `r2_endpoint` are deliberately not in this list: an operator needs
        // to see which bucket a process is writing to, and neither is a
        // credential.
        let rendered = format!("{:?}", base());
        for marker in ["dbpassword", "redispassword", "r2keyid", "r2secretkey"] {
            assert!(!rendered.contains(marker), "`{marker}` printed: {rendered}");
        }
    }

    #[test]
    fn all_problems_are_reported_together() {
        let mut errors = ConfigError::default();
        errors.push("first");
        errors.push("second");
        let rendered = errors.to_string();
        assert!(rendered.contains("2 problem(s)"));
        assert!(rendered.contains("first"));
        assert!(rendered.contains("second"));
    }

    /// Run the shape checks over a well-formed set, letting a test
    /// override just the field it cares about.
    fn shapes(
        app_env: AppEnv,
        bind_addr: &str,
        database_url: Option<&str>,
        redis_url: Option<&str>,
        r2_endpoint: Option<&str>,
    ) -> ConfigError {
        let mut errors = ConfigError::default();
        check_shapes(
            &mut errors,
            app_env,
            bind_addr,
            database_url,
            redis_url,
            r2_endpoint,
        );
        errors
    }

    const DB: &str = "postgres://localhost/anakmobil";
    const REDIS: &str = "redis://localhost:6379";
    /// An R2 endpoint. There is no local variant any more — development and
    /// CI both talk to the real bucket, so `https` is the only shape there is.
    const R2: &str = "https://account.r2.cloudflarestorage.com";

    #[test]
    fn bind_addr_without_port_is_rejected() {
        let errors = shapes(
            AppEnv::Development,
            "0.0.0.0",
            Some(DB),
            Some(REDIS),
            Some(R2),
        );
        assert!(errors.to_string().contains("must include a port"));
    }

    #[test]
    fn wrong_url_scheme_is_rejected() {
        let errors = shapes(
            AppEnv::Development,
            "0.0.0.0:8080",
            Some("mysql://localhost/x"),
            Some(REDIS),
            Some(R2),
        );
        assert!(errors.to_string().contains("must start with `postgres`"));
    }

    #[test]
    fn production_rejects_localhost() {
        let errors = shapes(
            AppEnv::Production,
            "0.0.0.0:8080",
            Some(DB),
            Some(REDIS),
            Some(R2),
        );
        let rendered = errors.to_string();
        assert!(rendered.contains("DATABASE_URL"));
        assert!(rendered.contains("REDIS_URL"));
        assert!(rendered.contains("2 problem(s)"));
    }

    #[test]
    fn development_allows_localhost() {
        let errors = shapes(
            AppEnv::Development,
            "0.0.0.0:8080",
            Some(DB),
            Some(REDIS),
            Some(R2),
        );
        assert!(errors.is_empty());
    }

    #[test]
    fn a_missing_key_does_not_also_get_a_shape_complaint() {
        // `None` means the key was already reported as missing. Piling
        // "must start with postgres" on top of that is noise.
        let errors = shapes(
            AppEnv::Development,
            "0.0.0.0:8080",
            None,
            Some(REDIS),
            Some(R2),
        );
        assert!(errors.is_empty());
    }

    #[test]
    fn shape_problems_surface_alongside_read_problems() {
        // The regression this test exists for: an earlier version bailed
        // out after reading, so a malformed APP_ENV hid a malformed
        // BIND_ADDR until the next restart.
        let mut errors = ConfigError::default();
        errors.push("`APP_ENV` is invalid: expected `development` or `production`");
        check_shapes(
            &mut errors,
            AppEnv::Development,
            "0.0.0.0",
            Some("mysql://x"),
            Some(REDIS),
            Some(R2),
        );

        let rendered = errors.to_string();
        assert!(rendered.contains("3 problem(s)"), "got: {rendered}");
        assert!(rendered.contains("APP_ENV"));
        assert!(rendered.contains("BIND_ADDR"));
        assert!(rendered.contains("DATABASE_URL"));
    }

    #[test]
    fn an_r2_endpoint_without_a_scheme_is_rejected() {
        let errors = shapes(
            AppEnv::Development,
            "0.0.0.0:8080",
            Some(DB),
            Some(REDIS),
            Some("account.r2.cloudflarestorage.com"),
        );
        assert!(errors.to_string().contains("CLOUDFLARE_R2_ENDPOINT"));
    }

    #[test]
    fn production_requires_https_for_object_storage() {
        // A presigned URL carries its signature in the query string. Over plain
        // HTTP that signature is readable by anything between the phone and R2,
        // and it is a write capability for someone else's object until it
        // expires.
        let errors = shapes(
            AppEnv::Production,
            "0.0.0.0:8080",
            Some("postgres://db:5432/x"),
            Some("redis://cache:6379"),
            Some("http://r2.example.com"),
        );
        assert!(errors.to_string().contains("must use https in production"));
    }

    #[test]
    fn production_rejects_object_storage_on_localhost() {
        let errors = shapes(
            AppEnv::Production,
            "0.0.0.0:8080",
            Some("postgres://db:5432/x"),
            Some("redis://cache:6379"),
            Some("https://127.0.0.1:9000"),
        );
        assert!(errors.to_string().contains("points at localhost"));
    }

    #[test]
    fn development_is_happy_with_the_real_bucket() {
        // Development talks to the same R2 bucket production does — MinIO was
        // removed. So the development case is simply the production endpoint
        // without the production-only checks.
        let errors = shapes(
            AppEnv::Development,
            "0.0.0.0:8080",
            Some(DB),
            Some(REDIS),
            Some(R2),
        );
        assert!(errors.is_empty());
    }

    #[test]
    fn connection_target_strips_credentials() {
        assert_eq!(
            connection_target("postgres://user:pw@db.internal:5432/anakmobil"),
            "db.internal:5432"
        );
        assert_eq!(
            connection_target("redis://localhost:6379"),
            "localhost:6379"
        );
        assert_eq!(
            connection_target("postgres://db:5432/x?sslmode=require"),
            "db:5432"
        );
        assert_eq!(connection_target("db.internal:5432"), "db.internal:5432");
    }

    #[test]
    fn connection_target_never_leaks_a_password() {
        let url = "postgres://admin:sup3rs3cret@db.internal:5432/anakmobil";
        assert!(!connection_target(url).contains("sup3rs3cret"));
    }

    #[test]
    fn app_env_parses_short_and_long_forms() {
        assert_eq!("dev".parse::<AppEnv>(), Ok(AppEnv::Development));
        assert_eq!("PRODUCTION".parse::<AppEnv>(), Ok(AppEnv::Production));
        assert!("staging".parse::<AppEnv>().is_err());
    }
}
