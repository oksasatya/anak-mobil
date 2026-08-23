/// <reference types="bun-types" />
/**
 * The upload state machine in `features/media/machine.ts`.
 *
 * Two properties are worth a net, and neither is visible in a screenshot.
 *
 * AM-297's definition of done says a failed photo can be retried "tanpa
 * memilih ulang" — so a retry must resume at the step that failed and keep
 * everything the earlier steps produced. A reducer that reset the item to
 * `queued` would satisfy every visual check and quietly make the person pick
 * the photo again.
 *
 * And every event here arrives from an async callback, so events land after
 * their item was removed, and progress lands after a failure. Both must be
 * no-ops rather than resurrections.
 */
import { expect, test } from "bun:test";

import {
  isResumed,
  reduce,
  startStepFor,
  type ItemStatus,
  type ResumeStep,
  type UploadEvent,
  type UploadItem,
} from "@/features/media/machine";

const RESERVED = {
  id: "media-1",
  upload_url: "https://r2.example/anakmobil/staging/media-1?sig=x",
  content_type: "image/jpeg",
  expires_at: "2026-08-23T10:15:00.000Z",
} as const;

/** Walk a list of events from empty, which is how the hook drives it. */
function run(...events: readonly UploadEvent[]): readonly UploadItem[] {
  return events.reduce(reduce, [] as readonly UploadItem[]);
}

const ADDED: UploadEvent = {
  type: "added",
  key: "k1",
  sourceUri: "file:///src.heic",
  width: 4032,
  height: 3024,
};
const PREPARED: UploadEvent = {
  type: "prepared",
  key: "k1",
  uri: "file:///out.jpg",
  byteSize: 512_000,
};
const RESERVED_EVENT: UploadEvent = { type: "reserved", key: "k1", reserved: RESERVED };

test("an added item starts queued and carries its source", () => {
  const [item] = run(ADDED);
  expect(item.status.step).toBe("queued");
  expect(item.sourceUri).toBe("file:///src.heic");
  expect(item.sourceWidth).toBe(4032);
  expect(item.sourceHeight).toBe(3024);
  expect(item.preparedUri).toBeNull();
});

test("the happy path reaches ready with its variants", () => {
  const [item] = run(
    ADDED,
    PREPARED,
    RESERVED_EVENT,
    { type: "progress", key: "k1", fraction: 0.5 },
    { type: "uploaded", key: "k1" },
    { type: "accepted", key: "k1" },
    { type: "ready", key: "k1", variants: [{ name: "lg", url: "https://cdn/lg.webp" }] },
  );
  expect(item.status).toEqual({
    step: "ready",
    variants: [{ name: "lg", url: "https://cdn/lg.webp" }],
  });
});

test("a retry resumes at the failed step and keeps the prepared file", () => {
  // The whole point of AM-297's "tanpa memilih ulang". Resetting to queued
  // would pass every visual check and make the person pick the photo again.
  const [item] = run(
    ADDED,
    PREPARED,
    RESERVED_EVENT,
    { type: "failed", key: "k1", reason: "Koneksi terputus.", resumeAt: "uploading" },
    { type: "retried", key: "k1" },
  );
  expect(item.status.step).toBe("uploading");
  expect(item.preparedUri).toBe("file:///out.jpg");
  expect(item.reserved).toEqual(RESERVED);
});

const RESUME_STEPS: readonly {
  readonly resumeAt: ResumeStep;
  readonly want: ItemStatus["step"];
}[] = [
  // "preparing" resumes to "queued", not "preparing" — nothing on a first
  // attempt ever shows "preparing", so resuming there just re-enters the
  // queue instead of a status the rest of the machine never produces.
  { resumeAt: "preparing", want: "queued" },
  { resumeAt: "reserving", want: "reserving" },
  { resumeAt: "uploading", want: "uploading" },
  { resumeAt: "completing", want: "completing" },
  { resumeAt: "processing", want: "processing" },
];

for (const { resumeAt, want } of RESUME_STEPS) {
  test(`retrying a failure with resumeAt "${resumeAt}" resumes at "${want}"`, () => {
    // Every ResumeStep value the driver can produce, not just "uploading" —
    // a mutant that special-cased one value and sent every other one to
    // "preparing" passed the whole suite before this loop existed, and the
    // driver silently never retried "completing" or "processing" as a result.
    const [item] = run(
      ADDED,
      { type: "failed", key: "k1", reason: "x", resumeAt },
      { type: "retried", key: "k1" },
    );
    expect(item.status.step).toBe(want);

    // `startStepFor(resume(failedWith(resumeAt)))` round-trips to `resumeAt`
    // itself for all five values: "preparing" resumes to "queued", and
    // `startStepFor` sends "queued" straight back to "preparing"; every
    // other value resumes to a status `startStepFor` returns unchanged.
    // `useMediaUpload.ts`'s `run` reads `startStepFor(item)` to decide where
    // a retry actually starts, so a wrong answer here means a resumed
    // upload starts at the wrong step, not merely displays one.
    expect(startStepFor(item)).toBe(resumeAt);

    // `isResumed` is the other half of the same driver decision (whether the
    // effect in `useMediaUpload.ts` picks this item back up at all) — true
    // for every step the machine can resume into directly, false for
    // "preparing", which re-enters through the "queued" branch instead.
    // Dropping "processing" from `isResumed` once passed the whole suite
    // silently; this loop now covers every value that can regress the same
    // way.
    expect(isResumed(item)).toBe(resumeAt !== "preparing");
  });
}

test("a retry of a failure that is not retryable does nothing", () => {
  const [item] = run(
    ADDED,
    PREPARED,
    { type: "failed", key: "k1", reason: "Kuota foto penuh.", resumeAt: null },
    { type: "retried", key: "k1" },
  );
  expect(item.status).toEqual({ step: "failed", reason: "Kuota foto penuh.", resumeAt: null });
});

test("a retry of an item that has not failed does nothing", () => {
  const [item] = run(ADDED, PREPARED, { type: "retried", key: "k1" });
  expect(item.status.step).toBe("reserving");
});

test("progress arriving after a failure does not resurrect the item", () => {
  // The upload task's onProgress fires once more after the request rejects.
  const [item] = run(
    ADDED,
    PREPARED,
    RESERVED_EVENT,
    { type: "progress", key: "k1", fraction: 0.4 },
    { type: "failed", key: "k1", reason: "Koneksi terputus.", resumeAt: "uploading" },
    { type: "progress", key: "k1", fraction: 0.6 },
  );
  expect(item.status.step).toBe("failed");
});

test("an event for a key that is gone is dropped rather than re-adding it", () => {
  // Every event here comes from an async callback, and a person can remove a
  // photo while its upload is in flight.
  const items = run(ADDED, PREPARED, { type: "removed", key: "k1" }, RESERVED_EVENT);
  expect(items).toHaveLength(0);
});

test("an event for a key that never existed is dropped", () => {
  const items = run(ADDED, { type: "ready", key: "ghost", variants: [] });
  expect(items).toHaveLength(1);
  expect(items[0].status.step).toBe("queued");
});

test("two items advance independently", () => {
  const items = run(
    ADDED,
    { type: "added", key: "k2", sourceUri: "file:///second.jpg", width: 1080, height: 1920 },
    PREPARED,
    { type: "failed", key: "k2", reason: "Koneksi terputus.", resumeAt: "preparing" },
  );
  expect(items[0].status.step).toBe("reserving");
  expect(items[1].status.step).toBe("failed");
});

test("reduce never mutates the list it was given", () => {
  // React compares by identity. A mutating reducer renders stale and the bug
  // looks like "progress does not move". (`reduce(before, ...)` returning a
  // different array reference cannot fail — every path is map/filter/spread,
  // which allocate unconditionally — so the teeth here are entirely in the
  // assertion that `before` itself was left untouched.)
  const before = run(ADDED);
  reduce(before, PREPARED);
  expect(before[0].status.step).toBe("queued");
});
