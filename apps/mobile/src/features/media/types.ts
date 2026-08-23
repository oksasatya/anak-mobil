/**
 * `POST /media`, `GET /media/{id}`, on the wire.
 *
 * Hand-written against `ReserveResponse`, `MediaResponse`, and
 * `VariantResponse` in `apps/api/crates/runtime/src/adapter/http/media.rs`.
 * Those structs carry no `#[serde(rename_all)]`, so every key is the Rust
 * field name unchanged — snake_case. `MediaState` DOES rename to snake_case.
 *
 * Type-only: nothing here is imported at runtime, which keeps this file
 * loadable from a test.
 */

export type MediaState = "pending" | "processing" | "ready" | "failed";

export interface ReserveResponse {
  readonly id: string;
  /** Presigned PUT, valid for PRESIGN_PUT_TTL (15 minutes). */
  readonly upload_url: string;
  /** The exact `Content-Type` header the PUT must send. */
  readonly content_type: string;
  /** RFC 3339. */
  readonly expires_at: string;
}

export interface MediaVariant {
  readonly name: string;
  readonly url: string;
}

export interface MediaView {
  readonly id: string;
  readonly state: MediaState;
  readonly width: number | null;
  readonly height: number | null;
  /** Empty until `ready`. */
  readonly variants: readonly MediaVariant[];
}
