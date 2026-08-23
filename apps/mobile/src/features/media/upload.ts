import { File, UploadType } from "expo-file-system";

import type { ReserveResponse } from "./types";

/**
 * The one request in this app that does not go to our API.
 *
 * It PUTs to Cloudflare R2 through the presigned URL, which carries its own
 * authorisation in the query string. `apiRequest` is deliberately not used:
 * it attaches the session's bearer token, and sending that to a third-party
 * host is a credential leak that cannot be recalled.
 *
 * `Content-Type` is the exact string the server signed. R2 verifies it against
 * the signature, so a header that merely means the same thing — `image/jpg`
 * for `image/jpeg` — is a 403. Verified surviving to the wire on both
 * platforms: OkHttp's `BridgeInterceptor` overwrites a user-set `Content-Type`
 * only when the request body declares one, and the binary body here is built
 * with `asRequestBody(null)`; iOS sets headers verbatim and injects its own
 * only on the multipart branch, which this does not take.
 *
 * # A failed upload paints 100% before it fails
 *
 * `expo-file-system` fires a synthetic final `onProgress` with
 * `bytesSent === totalBytes` whenever the task reaches `completed` — and
 * `uploadAsync` RESOLVES for a non-2xx too, so an R2 403 fills the bar and
 * only then throws below. **A consumer must never read `fraction === 1` as
 * success**; the only success signal is `done` resolving. Found by Task 5's
 * review.
 */

export interface UploadHandle {
  /** Resolves when the bytes are in the bucket; rejects on failure or cancel. */
  readonly done: Promise<void>;
  /** Cancels in flight. Called when the screen that owns the upload unmounts. */
  readonly cancel: () => void;
}

export function putToStorage(
  fileUri: string,
  reserved: ReserveResponse,
  onProgress: (fraction: number) => void,
): UploadHandle {
  const controller = new AbortController();

  const task = new File(fileUri).createUploadTask(reserved.upload_url, {
    uploadType: UploadType.BINARY_CONTENT,
    httpMethod: "PUT",
    headers: { "Content-Type": reserved.content_type },
    // FOREGROUND, and this has to be said rather than left to the default.
    //
    // `UploadTaskOptions.sessionType` defaults to `background` on iOS, which
    // hands the request — presigned URL and SigV4 signature included — to
    // `nsurlsessiond`, where it is persisted outside this process and survives
    // the app being killed. That contradicts what this handle promises one line
    // above: an upload owned by a screen and cancelled when the screen goes.
    // It also leaves bytes landing in R2 for a media row nothing tracks any
    // more, and `sessionSendsLaunchEvents` can relaunch the app on completion
    // with no handler waiting for it. Found by Task 5's review.
    sessionType: "foreground",
    signal: controller.signal,
    onProgress: ({ bytesSent, totalBytes }) => {
      // totalBytes is 0 before the first chunk on some platforms; dividing
      // then yields NaN and a progress bar that disappears.
      if (totalBytes > 0) onProgress(Math.min(1, bytesSent / totalBytes));
    },
  });

  const done = task.uploadAsync().then((result) => {
    // R2 answers 200 with an empty body. Anything else is a real failure and
    // the status is the only thing that says which — a rejected promise here
    // would lose it.
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`storage refused the upload (${result.status})`);
    }
  });

  return { done, cancel: () => controller.abort() };
}
