//! Media endpoints.
//!
//! # Three calls, and the bytes are in none of them
//!
//! `POST /media` mints a capability, the client PUTs straight to object storage, and
//! `POST /media/{id}/complete` (Task 6) says it is done. This process never holds the
//! file -- which is AM-359's AC1, and the reason the upload URL is signed rather than the
//! upload being proxied.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::adapter::http::auth::Authenticated;
use crate::adapter::postgres::media_repo::MediaState;
use crate::platform::state::AppState;
use crate::shared::errors::ApiError;
use crate::shared::response::{ApiResponse, NoContent};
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
    /// scheme -- the server names the URL so that decision lives in one place.
    pub variants: Vec<VariantResponse>,
}

#[derive(Debug, Serialize)]
pub struct CompleteResponse {
    pub id: Uuid,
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
/// Not found, or a database failure.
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

/// `POST /media/{id}/complete`
///
/// `202`, because the work has been accepted rather than done. The client polls
/// `GET /media/{id}` until the state is `ready` or `failed`.
///
/// The body carries the id and nothing else. The state is deliberately absent: by the
/// time this response is read a worker may already have moved it, so reporting it here
/// would hand the client a value that is stale on arrival.
///
/// # Errors
///
/// Not found, nothing uploaded, a file that is not an image, a source that changed, or a
/// storage failure.
pub async fn complete(
    State(state): State<AppState>,
    caller: Authenticated,
    Path(id): Path<Uuid>,
) -> Result<ApiResponse<CompleteResponse>, ApiError> {
    media::complete(&state.pool, &state.objects, caller.user_id, id)
        .await
        .map_err(to_api_error)?;

    Ok(ApiResponse::with_status(
        StatusCode::ACCEPTED,
        CompleteResponse { id },
    ))
}

/// `DELETE /media/{id}`
///
/// `204` whether this is the first delete or a retry of one already applied -- see
/// [`media::remove`]. It never calls Cloudflare: the row is handed to the existing cleanup
/// sweep, which is the only code that deletes objects.
///
/// # Errors
///
/// Not found (also covers "not yours"), or a database failure.
pub async fn remove(
    State(state): State<AppState>,
    caller: Authenticated,
    Path(id): Path<Uuid>,
) -> Result<NoContent, ApiError> {
    media::remove(&state.pool, caller.user_id, id)
        .await
        .map_err(to_api_error)?;
    Ok(NoContent)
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
