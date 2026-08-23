import type { MediaVariant, ReserveResponse } from "./types";

/**
 * One photo's journey, as data.
 *
 * A reducer rather than state scattered through the hook, for one reason: the
 * two properties worth guaranteeing are both about transitions, and both are
 * invisible on screen. A retry has to resume where it failed and keep what the
 * earlier steps produced — that is AM-297's "coba lagi tanpa memilih ulang" —
 * and every event arrives from an async callback, so events land after their
 * item is gone and progress lands after a failure.
 *
 * Imports only types, so `bun test` can load it.
 *
 * Each event names what just FINISHED; the reducer sets the step now starting.
 */

export type ResumeStep = "preparing" | "reserving" | "uploading" | "completing" | "processing";

export type ItemStatus =
  | { readonly step: "queued" }
  | { readonly step: "preparing" }
  | { readonly step: "reserving" }
  | { readonly step: "uploading"; readonly progress: number }
  | { readonly step: "completing" }
  | { readonly step: "processing" }
  | { readonly step: "ready"; readonly variants: readonly MediaVariant[] }
  | { readonly step: "failed"; readonly reason: string; readonly resumeAt: ResumeStep | null };

export interface UploadItem {
  /** Stable across retries. The picker's URI is not — the same file can be picked twice. */
  readonly key: string;
  readonly sourceUri: string;
  /**
   * The picked asset's own dimensions, straight from the picker. Carried here
   * so `prepareForUpload` can compute a real resize instead of skipping it —
   * `targetSize(0, 0)` reads as "already fits" and silently uploads at full
   * camera resolution.
   */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** The re-encoded, EXIF-checked file. Held so a retry never re-picks. */
  readonly preparedUri: string | null;
  readonly byteSize: number | null;
  readonly mediaId: string | null;
  readonly reserved: ReserveResponse | null;
  readonly status: ItemStatus;
}

export type UploadEvent =
  | {
      readonly type: "added";
      readonly key: string;
      readonly sourceUri: string;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly type: "prepared";
      readonly key: string;
      readonly uri: string;
      readonly byteSize: number;
    }
  | { readonly type: "reserved"; readonly key: string; readonly reserved: ReserveResponse }
  | { readonly type: "progress"; readonly key: string; readonly fraction: number }
  | { readonly type: "uploaded"; readonly key: string }
  | { readonly type: "accepted"; readonly key: string }
  | { readonly type: "ready"; readonly key: string; readonly variants: readonly MediaVariant[] }
  | {
      readonly type: "failed";
      readonly key: string;
      readonly reason: string;
      readonly resumeAt: ResumeStep | null;
    }
  | { readonly type: "retried"; readonly key: string }
  | { readonly type: "removed"; readonly key: string };

/** Where a fresh call to `run` (in `useMediaUpload.ts`) should start: everything before this step is already done. */
export function startStepFor(item: UploadItem): ResumeStep {
  const { step } = item.status;
  if (
    step === "reserving" ||
    step === "uploading" ||
    step === "completing" ||
    step === "processing"
  ) {
    return step;
  }
  return "preparing";
}

/** A step `resume()` can put a failed item into — and so a step `run` may be re-entered on directly. */
export function isResumed(item: UploadItem): boolean {
  const { step } = item.status;
  return (
    step === "reserving" || step === "uploading" || step === "completing" || step === "processing"
  );
}

export function reduce(items: readonly UploadItem[], event: UploadEvent): readonly UploadItem[] {
  if (event.type === "added") {
    return [
      ...items,
      {
        key: event.key,
        sourceUri: event.sourceUri,
        sourceWidth: event.width,
        sourceHeight: event.height,
        preparedUri: null,
        byteSize: null,
        mediaId: null,
        reserved: null,
        status: { step: "queued" },
      },
    ];
  }
  if (event.type === "removed") {
    return items.filter((item) => item.key !== event.key);
  }
  // Every other event names an existing item. One that does not is dropped —
  // a callback landing after its photo was removed must not re-add it.
  return items.map((item) => (item.key === event.key ? advance(item, event) : item));
}

/** Every event `advance` handles — "added" and "removed" are routed by `reduce` itself. */
type AdvanceEvent = Exclude<UploadEvent, { type: "added" } | { type: "removed" }>;

/**
 * One item, one event.
 *
 * Split out so `reduce` stays a router and this stays a table. Each branch
 * returns a NEW object: React compares by identity, and a mutating reducer
 * renders stale in a way that looks like "progress does not move".
 */
function advance(item: UploadItem, event: AdvanceEvent): UploadItem {
  switch (event.type) {
    case "prepared":
      return {
        ...item,
        preparedUri: event.uri,
        byteSize: event.byteSize,
        status: { step: "reserving" },
      };
    case "reserved":
      return {
        ...item,
        mediaId: event.reserved.id,
        reserved: event.reserved,
        status: { step: "uploading", progress: 0 },
      };
    case "progress":
      // Only while uploading. The task fires once more after it rejects, and
      // that late tick must not pull a failed item back into flight.
      if (item.status.step !== "uploading") return item;
      return { ...item, status: { step: "uploading", progress: event.fraction } };
    case "uploaded":
      // `reserved` carries a 15-minute presigned PUT — a bearer capability —
      // and it is spent the moment the bytes land, successfully or not.
      // Clearing it here is what stops it riding in React state (and in a
      // tile's props) for the rest of the item's life on screen.
      return { ...item, status: { step: "completing" }, reserved: null };
    case "accepted":
      return { ...item, status: { step: "processing" } };
    case "ready":
      return { ...item, status: { step: "ready", variants: event.variants } };
    case "failed":
      return {
        ...item,
        status: { step: "failed", reason: event.reason, resumeAt: event.resumeAt },
        // `reserved` is deliberately KEPT here, unlike in `uploaded`.
        //
        // Task 9's review proposed clearing it, reasoning that a dead presign
        // serves nothing and that holding it leaves a live 15-minute R2 write
        // capability in state for as long as a failed tile sits on screen.
        // The exposure is real; the fix is not. `useMediaUpload`'s
        // `stepReserve` only closes the previous row on the branch where it
        // still HAS the previous reservation — so with this null, a retry
        // skips that branch, mints a fresh id, and `liveMediaIds.set`
        // overwrites the old one, leaving a row nothing tracks against
        // MEDIA_PER_USER until the 24-hour sweep. Someone retrying five times
        // on a bad connection would burn five slots. `media-machine.test.ts`
        // caught this the moment it was tried.
        //
        // The exposure is closed where it actually occurs instead: at the
        // component boundary. `AmPhotoTile`, `AmPhotoErrors`, and
        // `ServedVariants` all take structural projections rather than the
        // item, so nothing carries `reserved` into props or a crash report.
      };
    case "retried":
      return resume(item);
    default:
      return assertNever(event);
  }
}

/**
 * Makes a future `UploadEvent` member that nobody taught `advance` about a
 * compile error instead of a silent no-op — the `default: return item` this
 * replaced disabled exhaustiveness checking entirely.
 *
 * Logs `value.type` only, never the whole event: `reserved` carries a live
 * presigned PUT, and this message reaches the crash reporter.
 */
function assertNever(value: never): never {
  const unhandled = value as { readonly type: string };
  throw new Error(`unhandled upload event: ${JSON.stringify(unhandled.type)}`);
}

/**
 * Put a failed item back at the step it failed at, keeping everything the
 * earlier steps produced.
 */
function resume(item: UploadItem): UploadItem {
  if (item.status.step !== "failed") return item;
  const { resumeAt } = item.status;
  if (resumeAt === null) return item;
  if (resumeAt === "preparing") {
    // "preparing" is never shown on a first attempt — nothing sets it, only
    // `resume` used to — so resuming there just re-enters the queue instead
    // of a status the rest of the machine never otherwise produces.
    return { ...item, status: { step: "queued" } };
  }
  if (resumeAt === "uploading") {
    return { ...item, status: { step: "uploading", progress: 0 } };
  }
  return { ...item, status: { step: resumeAt } };
}
