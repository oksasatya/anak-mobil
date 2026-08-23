import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { File } from "expo-file-system";
import { Linking } from "react-native";

import { errorBody } from "@/features/shell/errorCopy";
import type { ApiError } from "@/shared";
import { MEDIA_QUOTA_CODE } from "@/shared/api/errors";

import { completeMedia, discardMedia, reserveMedia, viewMedia } from "./api";
import { isResumed, reduce, startStepFor, type ResumeStep, type UploadItem } from "./machine";
import { isPresignUsable, nextPollDelay, POLL_GIVE_UP_MS } from "./policy";
import { MetadataNotStripped, pickAssets, prepareForUpload, type PickSource } from "./prepare";
import type { ReserveResponse } from "./types";
import { putToStorage } from "./upload";

/**
 * The shared uploader, as a hook.
 *
 * Everything worth a test was extracted out of this file on purpose — the byte
 * scan into `exif.ts`, the numbers into `policy.ts`, the transitions into
 * `machine.ts` — because `bun test` cannot render a hook and cannot even load
 * a module that reaches `expo-image-picker`. What is left here is wiring.
 *
 * Uploads live with the screen. Unmounting cancels whatever is in flight;
 * there is no background queue, and no ticket asks for one yet.
 */

export interface MediaUpload {
  readonly items: readonly UploadItem[];
  /** True while anything is still moving — a Simpan button waits on this. */
  readonly busy: boolean;
  /** The media ids a feature may attach. Only `ready` ones appear here. */
  readonly readyIds: readonly string[];
  /**
   * Set after the last `add()` call was refused by the OS permission dialog,
   * as opposed to cancelled — ready to show under a "Buka Pengaturan" action.
   * Cleared on the next `add()` call.
   */
  readonly permissionMessage: string | null;
  add: (source: PickSource) => Promise<void>;
  retry: (key: string) => void;
  remove: (key: string) => void;
  /** Opens the OS Settings app, for `permissionMessage`'s action. */
  openSettings: () => void;
}

export interface MediaUploadOptions {
  readonly max?: number;
}

export function useMediaUpload(options: MediaUploadOptions = {}): MediaUpload {
  const max = options.max ?? 1;
  const [items, dispatch] = useReducer(reduce, [] as readonly UploadItem[]);
  // Keys, minted here rather than from a module-level counter.
  //
  // Stable across retries, and unique even when the same file is picked
  // twice — a key identifies the ATTEMPT, not the photo, so two picks of one
  // image are two independent uploads.
  //
  // The scope matters and is the whole reason this is a ref. A key only has
  // to be unique among siblings, and every sibling comes from `items` — so
  // the counter belongs at the same scope as the list it keys. When it was a
  // module `let`, the two could fall out of step: Metro's Fast Refresh
  // re-evaluates a module's importers when it changes, which reset the
  // counter to 0 while this component's `useReducer` state survived, and the
  // next pick minted a key the list was already using. React then reported
  // "Encountered two children with the same key, `upload-1`", collapsed the
  // two items onto one identity, and a failure on the new one marked the
  // finished one failed — which the unmount rule then correctly discarded,
  // deleting an upload nobody asked to delete. Production has no Fast
  // Refresh, so this was never a user-facing defect; it cost real debugging
  // time twice in one session, and a ref resets exactly when the list does.
  const sequence = useRef(0);
  const nextKey = useCallback(() => {
    sequence.current += 1;
    return `upload-${sequence.current}`;
  }, []);

  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);

  // The latest `items`, for callbacks that must stay referentially stable
  // (`remove`, the unmount cleanup) but still need the current list rather
  // than the one from the render that created them.
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  // Cancels for uploads in flight, so unmount does not leave a request running
  // against a screen that is gone.
  const cancels = useRef(new Map<string, () => void>());
  // A synchronous shadow of `preparedUri`, kept separate from `itemsRef`
  // because that ref only updates in a passive effect after a render
  // commits. `stepPrepare` writes here at the exact moment the file is
  // known — before the "prepared" dispatch — so a discrete tap on
  // `remove()` landing in the gap between that dispatch and its commit
  // still finds the file instead of reading a stale, still-null
  // `itemsRef` and leaking 400-700 KB of plaintext photograph.
  const preparedFiles = useRef(new Map<string, string>());
  // Same shape, same reason, for the reservation `stepReserve` opens: without
  // it, `remove()` called during the reserve round-trip finds `mediaId` still
  // null in `itemsRef`, skips `discardMedia`, and the row survives as an
  // orphan that counts against MEDIA_PER_USER until the sweep notices it.
  const liveMediaIds = useRef(new Map<string, string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const running = cancels.current;
    const prepared = preparedFiles.current;
    return () => {
      alive.current = false;
      for (const cancel of running.values()) cancel();
      running.clear();
      // The re-encoded JPEG `prepareForUpload` writes to the cache is ours
      // alone and nothing else ever deletes it. Whatever is still local
      // when the screen closes — done, failed, or mid-flight — is cleaned
      // up here rather than left to outlive the screen that made it. Reads
      // `prepared`, not `itemsRef`, for the same staleness reason `remove()`
      // does below.
      for (const uri of prepared.values()) deletePreparedFile(uri);
      prepared.clear();
      for (const item of itemsRef.current) {
        // A reservation still open when the screen closes is abandoned —
        // there is no background queue, so it will never complete. `ready`
        // items are excluded: their mediaId is a finished upload a caller
        // may already be attaching, not an open reservation to close.
        if (item.mediaId !== null && item.status.step !== "ready") {
          void discardMedia(item.mediaId).catch(() => {});
        }
      }
    };
  }, []);

  const fail = useCallback((key: string, reason: string, resumeAt: ResumeStep | null) => {
    if (alive.current) dispatch({ type: "failed", key, reason, resumeAt });
  }, []);

  const run = useCallback(
    async (item: UploadItem) => {
      // `at` is where this pass actually is, and it drives every branch below
      // — it is NOT re-derived from `item`, which is a snapshot from when
      // `run` was called and never updates as dispatches land. Reading
      // `item.status.step` in the catch block used to report "preparing" for
      // a failure that happened after the PUT, so a retry re-uploaded the
      // whole file no matter where it actually failed. A retry now starts
      // exactly at `at`, skipping whatever already happened.
      let at: ResumeStep = startStepFor(item);
      let prepared = item.preparedUri;
      let byteSize = item.byteSize;
      let reserved = item.reserved;
      let mediaId = item.mediaId;

      try {
        if (at === "preparing") {
          // A resume that reaches all the way back here (the poll's
          // "gagal diproses" timeout hardcodes this) re-encodes from the
          // original source. The file this replaces is deleted only once
          // its replacement exists: deleting it up front — as this used to
          // — left `item.preparedUri` pointing at nothing for the whole
          // re-encode, blanking the preview, and left it dangling for good
          // whenever `stepPrepare` threw (MetadataNotStripped, or a file
          // not yet readable on disk).
          const previousPrepared = prepared;
          const file = await stepPrepare(item, dispatch, alive, itemsRef, preparedFiles.current);
          if (file === null) return;
          deletePreparedFile(previousPrepared);
          prepared = file.uri;
          byteSize = file.byteSize;
          at = "reserving";
        }

        // Reserve and upload as one step: `stepReserve` already decides
        // reuse-vs-fresh on its own, so resuming directly at "uploading"
        // (a retry that arrives long after the presign was minted — the
        // person went offline, came back an hour later, and the 15-minute
        // TTL does not care which step the machine says it failed at) goes
        // through the exact same call as resuming at "reserving".
        if (at === "reserving" || at === "uploading") {
          reserved = await stepReserveAndUpload(
            reserved,
            need(byteSize, "a prepared byte size"),
            need(prepared, "a prepared file"),
            item,
            dispatch,
            alive,
            cancels.current,
            liveMediaIds.current,
          );
          if (reserved === null) return;
          mediaId = reserved.id;
          at = "completing";
        }

        if (at === "completing") {
          // `reserved` may already be null here — `machine.ts` clears it the
          // moment the upload finishes, since the presign is spent either
          // way. Only `mediaId` is needed past this point.
          const accepted = await stepComplete(need(mediaId, "a media id"), item, dispatch, alive);
          if (!accepted) return;
          at = "processing";
        }

        if (at === "processing") {
          await pollUntilReady(need(mediaId, "a media id"), item.key, dispatch, alive);
        }
      } catch (error: unknown) {
        cancels.current.delete(item.key);
        handleRunFailure(item, at, error, fail);
      }
    },
    [fail],
  );

  // Drive whatever is queued or was just moved back into a working step by a
  // retry. `ready` and `failed` never match either clause, so nothing extra
  // is needed to exclude them.
  const running = useRef(new Set<string>());
  useEffect(() => {
    // ponytail: no semaphore — every eligible item runs at once, so `n`
    // photos means `n` parallel PUTs. Safe at max = 6 (today's largest
    // caller); add a concurrency cap here if a caller ever wants more than
    // a handful queued together.
    for (const item of items) {
      if (running.current.has(item.key)) continue;
      if (item.status.step === "queued" || isResumed(item)) {
        running.current.add(item.key);
        void run(item).finally(() => running.current.delete(item.key));
      }
    }
  }, [items, run]);

  const add = useCallback(
    async (source: PickSource) => {
      setPermissionMessage(null);
      const room = max - items.length;
      if (room <= 0) return;
      const result = await pickAssets(source, room);
      if (result.outcome === "denied") {
        setPermissionMessage(
          source === "camera"
            ? "Izin kamera belum aktif. Buka Pengaturan."
            : "Izin galeri belum aktif. Buka Pengaturan.",
        );
        return;
      }
      if (result.outcome === "cancelled") return;
      for (const asset of result.assets) {
        dispatch({
          type: "added",
          key: nextKey(),
          sourceUri: asset.uri,
          width: asset.width,
          height: asset.height,
        });
      }
    },
    [items.length, max, nextKey],
  );

  const openSettings = useCallback(() => {
    void Linking.openSettings();
  }, []);

  const retry = useCallback((key: string) => dispatch({ type: "retried", key }), []);
  const remove = useCallback((key: string) => {
    cancels.current.get(key)?.();
    cancels.current.delete(key);
    const item = itemsRef.current.find((candidate) => candidate.key === key);

    // The maps, not `item`, are read first: they are written synchronously
    // at the moment each value becomes known, while `item` comes from
    // `itemsRef`, which only catches up on the next render's passive
    // effect. A tap landing in that gap must still find both.
    const mediaId = liveMediaIds.current.get(key) ?? item?.mediaId ?? null;
    liveMediaIds.current.delete(key);
    // Cancelling the PUT above stops the bytes arriving; it does not close
    // the row `reserveMedia` already opened. Without this, removing a photo
    // mid-upload — or after it finished — left a row that only the sweep
    // would ever clean up, and orphans count against MEDIA_PER_USER same as
    // a real photo (`count_owned` has no state filter).
    if (mediaId !== null) void discardMedia(mediaId).catch(() => {});

    const preparedUri = preparedFiles.current.get(key) ?? item?.preparedUri ?? null;
    preparedFiles.current.delete(key);
    deletePreparedFile(preparedUri);

    dispatch({ type: "removed", key });
  }, []);

  const readyIds = useMemo(
    () =>
      items.flatMap((item) =>
        item.status.step === "ready" && item.mediaId !== null ? [item.mediaId] : [],
      ),
    [items],
  );

  return {
    items,
    busy: items.some(isMoving),
    readyIds,
    permissionMessage,
    add,
    retry,
    remove,
    openSettings,
  };
}

type Dispatch = (event: Parameters<typeof reduce>[1]) => void;
type Alive = { current: boolean };
type ItemsSnapshot = { readonly current: readonly UploadItem[] };

/**
 * The re-encode-and-scan step. `null` means the file was prepared but is no
 * longer wanted — the screen unmounted, or the person removed this exact
 * photo — while the re-encode was still running.
 */
async function stepPrepare(
  item: UploadItem,
  dispatch: Dispatch,
  alive: Alive,
  items: ItemsSnapshot,
  preparedFiles: Map<string, string>,
): Promise<{ readonly uri: string; readonly byteSize: number } | null> {
  const file = await prepareForUpload({
    uri: item.sourceUri,
    width: item.sourceWidth,
    height: item.sourceHeight,
  });
  // Either way, nothing holds a reference to `file.uri` any more — the
  // unmount cleanup only walks the items already in state, and `remove()`
  // already ran and found `preparedUri` still null (this call had not
  // dispatched yet). Left undeleted, it leaks: 400-700 KB of plaintext
  // photograph that nothing will ever clean up.
  const stillWanted =
    alive.current && items.current.some((candidate) => candidate.key === item.key);
  if (!stillWanted) {
    deletePreparedFile(file.uri);
    return null;
  }
  // Written BEFORE the dispatch, synchronously — `preparedFiles` is what
  // `remove()` and unmount consult instead of `itemsRef`, which only
  // reflects this at the next render's passive effect.
  preparedFiles.set(item.key, file.uri);
  dispatch({ type: "prepared", key: item.key, uri: file.uri, byteSize: file.byteSize });
  return file;
}

/**
 * A reservation good enough to upload against — `current`, reused as-is, if
 * it still has life left; a fresh one otherwise. `null` means the screen
 * unmounted mid-call.
 */
async function stepReserve(
  current: ReserveResponse | null,
  byteSize: number,
  item: UploadItem,
  dispatch: Dispatch,
  alive: Alive,
  liveMediaIds: Map<string, string>,
): Promise<ReserveResponse | null> {
  let reserved = current;
  if (reserved !== null && !isPresignUsable(reserved.expires_at, Date.now())) {
    // The parent design wanted a fresh presign for the same media_id; no
    // endpoint does that. Take a new id and delete the old one, so the
    // abandoned row is closed here rather than left for the sweep.
    //
    // AWAITED, not fire-and-forget: MEDIA_PER_USER is counted by
    // count_owned, which has no state filter, so an un-awaited discard races
    // the reserveMedia() call below. Losing that race at the quota ceiling
    // comes back as a 429/media.quota, which handleRunFailure maps to
    // resumeAt: null — permanently unretryable, over one lost round-trip.
    await discardMedia(reserved.id).catch(() => {});
    reserved = null;
  }
  if (reserved !== null) return reserved;

  const fresh = await reserveMedia("image/jpeg", byteSize);
  // Written BEFORE the dispatch, same reason as `preparedFiles` in
  // `stepPrepare`: `remove()` called during this round-trip must find the
  // id even though `itemsRef` will not reflect it until the next commit —
  // otherwise the reservation survives as an orphan against MEDIA_PER_USER.
  liveMediaIds.set(item.key, fresh.id);
  if (!alive.current) {
    // Unmounted while this round-trip was in flight, so nothing downstream
    // will ever use this reservation and nothing upstream can close it: the
    // cleanup walks `itemsRef.current`, where `mediaId` is still null because
    // the dispatch below never ran. `remove()` reads `liveMediaIds` for
    // exactly this window; the unmount path could not, and cannot be taught
    // to — that map also holds `ready` ids, which are finished uploads a
    // caller may already be attaching and must NOT be discarded. So the
    // discard belongs here, where the id is known and its fate is not in
    // doubt. Found by Task 9's review.
    void discardMedia(fresh.id).catch(() => {});
    return null;
  }
  dispatch({ type: "reserved", key: item.key, reserved: fresh });
  return fresh;
}

/** The PUT to R2. Resolves `false` when the screen unmounted mid-call. */
async function stepUpload(
  prepared: string,
  reserved: ReserveResponse,
  item: UploadItem,
  dispatch: Dispatch,
  alive: Alive,
  cancels: Map<string, () => void>,
): Promise<boolean> {
  const handle = putToStorage(prepared, reserved, (fraction) => {
    if (alive.current) dispatch({ type: "progress", key: item.key, fraction });
  });
  cancels.set(item.key, handle.cancel);
  await handle.done;
  cancels.delete(item.key);
  if (!alive.current) return false;
  dispatch({ type: "uploaded", key: item.key });
  return true;
}

/**
 * Reserve a presigned PUT — reusing `current` if it still has life left,
 * minting a fresh one otherwise — then put the bytes there. One call
 * regardless of whether the resume point was "reserving" or "uploading":
 * `stepReserve` already decides reuse-vs-fresh on its own, so there is
 * nothing left for a caller to branch on. `null` means the screen
 * unmounted mid-call.
 */
async function stepReserveAndUpload(
  current: ReserveResponse | null,
  byteSize: number,
  prepared: string,
  item: UploadItem,
  dispatch: Dispatch,
  alive: Alive,
  cancels: Map<string, () => void>,
  liveMediaIds: Map<string, string>,
): Promise<ReserveResponse | null> {
  const reserved = await stepReserve(current, byteSize, item, dispatch, alive, liveMediaIds);
  if (reserved === null) return null;

  const uploaded = await stepUpload(prepared, reserved, item, dispatch, alive, cancels);
  return uploaded ? reserved : null;
}

/** Tells the server the bytes are in the bucket. Resolves `false` when the screen unmounted mid-call. */
async function stepComplete(
  mediaId: string,
  item: UploadItem,
  dispatch: Dispatch,
  alive: Alive,
): Promise<boolean> {
  await completeMedia(mediaId);
  if (!alive.current) return false;
  dispatch({ type: "accepted", key: item.key });
  return true;
}

/**
 * Turns whatever `run` threw into a `failed` dispatch, with the right
 * `resumeAt` for each cause.
 */
function handleRunFailure(
  item: UploadItem,
  at: ResumeStep,
  error: unknown,
  fail: (key: string, reason: string, resumeAt: ResumeStep | null) => void,
): void {
  if (error instanceof MetadataNotStripped) {
    // Neither "Foto" nor "gagal" leads this sentence — both `describeStatus`
    // (AmPhotoTile) and `AmPhotoErrors` prepend their own "Foto N" (and, on
    // the tile, "gagal") before showing a reason, and a reason repeating
    // either word reads as a stutter: "Foto 2. Foto ini masih…".
    fail(item.key, "Masih membawa data lokasi. Coba foto lain.", null);
    return;
  }
  const apiError = error as ApiError;
  if (apiError.kind === "rateLimited" && apiError.code === MEDIA_QUOTA_CODE) {
    // The presign limiter's refusal and a full media quota both answer 429
    // and share one `kind` — only the server's error code tells them apart,
    // and only this one means retrying can never succeed.
    fail(item.key, apiError.message, null);
    return;
  }
  if (apiError.kind === "validation") {
    // reserve() and complete() can refuse mime or byte_size (permanent
    // either way) or — only from complete(), keyed under "file" —
    // MediaError::NotUploaded, an R2 read-after-write gap right after a
    // successful PUT. complete() never returns a Dimensions rejection (that
    // only happens in the async worker, surfaced through the poll instead),
    // so "file" unambiguously means NotUploaded here today. If that ever
    // stops being true, this collapses back to always non-retryable rather
    // than wrongly retryable.
    const transient = apiError.fields?.file !== undefined;
    fail(item.key, errorBody(error), transient ? "completing" : null);
    return;
  }
  fail(item.key, errorBody(error), at);
}

/**
 * While anything is still moving — a Simpan button waits on this.
 *
 * Not "will anything happen without the person acting?": a retryable
 * failure is not moving, but it is also not done — it is waiting on "Coba
 * lagi" — and a check that folded those two questions together used to keep
 * Simpan disabled on exactly that photo.
 */
function isMoving(item: UploadItem): boolean {
  const { step } = item.status;
  return step !== "ready" && step !== "failed";
}

/** Deletes the re-encoded JPEG `prepareForUpload` wrote to the cache, if there is one. */
function deletePreparedFile(uri: string | null): void {
  if (uri === null) return;
  try {
    new File(uri).delete();
  } catch {
    // Already gone, or never existed — nothing left to clean up.
  }
}

/**
 * Narrows a value the linear pass in `run` guarantees is set by this point.
 * Throws rather than casts: a violated invariant here is a bug in `run`
 * itself, and a thrown error surfaces as a normal retryable failure instead
 * of a silent wrong upload.
 */
function need<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`upload resumed at a state missing ${what}`);
  return value;
}

async function pollUntilReady(
  mediaId: string,
  key: string,
  dispatch: (event: Parameters<typeof reduce>[1]) => void,
  alive: { current: boolean },
): Promise<void> {
  const deadline = Date.now() + POLL_GIVE_UP_MS;
  for (let attempt = 0; Date.now() < deadline; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, nextPollDelay(attempt)));
    if (!alive.current) return;

    const view = await viewMedia(mediaId);
    if (view.state === "ready") {
      dispatch({ type: "ready", key, variants: view.variants });
      return;
    }
    if (view.state === "failed") {
      dispatch({
        type: "failed",
        key,
        // Same rule as MetadataNotStripped's reason above: no leading
        // "Foto" or "gagal". The old wording ("Foto gagal diproses…") sat
        // behind the tile's "Foto 1 gagal. " prefix as "Foto 1 gagal. Foto
        // gagal diproses." — "gagal" twice in six words.
        reason: "Proses unggah belum berhasil. Coba unggah lagi.",
        resumeAt: "preparing",
      });
      return;
    }
  }
  // The bytes are already in the bucket, so a retry polls again rather than
  // uploading a second copy.
  dispatch({
    type: "failed",
    key,
    reason: "Pemrosesan lama sekali. Coba periksa lagi.",
    resumeAt: "processing",
  });
}
