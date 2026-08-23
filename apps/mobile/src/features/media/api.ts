import { apiRequest } from "@/shared";

import type { MediaView, ReserveResponse } from "./types";

/**
 * The three calls that surround the upload, plus the one that cleans up after
 * a presign expired.
 *
 * The PUT itself is NOT here — see `upload.ts`. It goes to Cloudflare rather
 * than to the API, and `apiRequest` attaches the session's Authorization
 * header, which must never be sent to a third-party host.
 */

/** `POST /media` — mints a capability. 429 when the presign limiter refuses. */
export function reserveMedia(mime: string, byteSize: number): Promise<ReserveResponse> {
  return apiRequest<ReserveResponse>("/media", {
    method: "POST",
    body: { mime, byte_size: byteSize },
  });
}

/**
 * `POST /media/{id}/complete` — 202, the work is accepted rather than done.
 *
 * The response carries only the id and is deliberately discarded: the state is
 * absent from it because a worker may already have moved it, so anything read
 * here would be stale on arrival. Poll `viewMedia` instead.
 */
export async function completeMedia(id: string): Promise<void> {
  await apiRequest<{ id: string }>(`/media/${encodeURIComponent(id)}/complete`, {
    method: "POST",
  });
}

/** `GET /media/{id}` — also the poll while processing runs. */
export function viewMedia(id: string): Promise<MediaView> {
  return apiRequest<MediaView>(`/media/${encodeURIComponent(id)}`);
}

/**
 * `DELETE /media/{id}` — hands the row to the cleanup sweep.
 *
 * Called when a presign expired and a new id was taken, so the abandoned row
 * does not become an orphan that only the sweep will ever notice. Idempotent:
 * 204 whether or not it has already been applied.
 *
 * The caller swallows a failure rather than surfacing it — the sweep is the
 * backstop, and there is nothing actionable to tell somebody mid-retry. It is
 * NOT logged anywhere, and the previous version of this comment said it was.
 * Task 4's review caught that: a comment describing a control that does not
 * exist is worse than no comment, because the next reader stops looking for
 * the one that should.
 */
export async function discardMedia(id: string): Promise<void> {
  await apiRequest<void>(`/media/${encodeURIComponent(id)}`, { method: "DELETE" });
}
