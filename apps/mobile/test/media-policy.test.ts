/// <reference types="bun-types" />
/**
 * The pure decisions in `features/media/policy.ts` — how far to shrink a
 * photo, whether a presigned URL can still be used, and how long to wait
 * between polls.
 *
 * Each is small and each is wrong silently. An upscale wastes bytes and
 * quality on every upload; a presign judged usable one second after it
 * expires turns a retry into a 403 the person cannot act on; a backoff that
 * returns 0 hammers the API while a worker is busy.
 */
import { expect, test } from "bun:test";

import {
  isPresignUsable,
  JPEG_QUALITY,
  nextPollDelay,
  targetSize,
  TARGET_MAX_EDGE,
} from "@/features/media/policy";

test("a landscape photo is fitted to the long edge with its aspect kept", () => {
  // 4032x3024 is what an iPhone shoots.
  expect(targetSize(4032, 3024)).toEqual({ width: 2048, height: 1536 });
});

test("a portrait photo is fitted on its own long edge", () => {
  expect(targetSize(3024, 4032)).toEqual({ width: 1536, height: 2048 });
});

test("an image already inside the bound is left alone rather than upscaled", () => {
  // Null means "no resize", not "no answer". Upscaling would add bytes and no
  // detail, and the server downsizes again anyway.
  expect(targetSize(1600, 900)).toBeNull();
  expect(targetSize(TARGET_MAX_EDGE, 100)).toBeNull();
});

test("an image one pixel over the bound is resized", () => {
  // Both sides of the boundary, so flipping > to >= is caught.
  expect(targetSize(TARGET_MAX_EDGE + 1, 100)).not.toBeNull();
});

test("the resized edges never round down to zero", () => {
  // An extreme panorama: 12000x3 scales to a height below half a pixel.
  const size = targetSize(12_000, 3);
  expect(size?.width).toBe(TARGET_MAX_EDGE);
  expect(size?.height).toBeGreaterThanOrEqual(1);
});

test("the resized edges are rounded, not truncated", () => {
  // Task 3's review: both aspect tests above land on exact integers, and the
  // panorama case is swallowed by the `Math.max(1, …)` clamp — so swapping
  // `Math.round` for `Math.floor` passed the whole suite. 2500 * (2048/3000)
  // is 1706.67, which is the difference between the two.
  expect(targetSize(3000, 2500)).toEqual({ width: 2048, height: 1707 });
});

test("nonsense dimensions ask for no resize rather than producing one", () => {
  expect(targetSize(0, 100)).toBeNull();
  expect(targetSize(-1, 100)).toBeNull();
  expect(targetSize(Number.NaN, 100)).toBeNull();
});

test("the quality is the ratified constant", () => {
  expect(JPEG_QUALITY).toBe(0.8);
  expect(TARGET_MAX_EDGE).toBe(2048);
});

test("a presign is usable until it expires and not after", () => {
  const expires = "2026-08-23T10:15:00.000Z";
  const at = (iso: string) => Date.parse(iso);
  expect(isPresignUsable(expires, at("2026-08-23T10:00:00.000Z"))).toBe(true);
  expect(isPresignUsable(expires, at("2026-08-23T10:20:00.000Z"))).toBe(false);
});

test("a presign about to expire is already treated as unusable", () => {
  // A PUT started with four seconds left arrives after it. The margin is what
  // stops a retry burning its one attempt on a URL that dies mid-flight.
  const expires = "2026-08-23T10:15:00.000Z";
  expect(isPresignUsable(expires, Date.parse("2026-08-23T10:14:55.000Z"))).toBe(false);
});

test("a presign exactly at the margin is already unusable", () => {
  // Task 3's review: the nearest case used a 5 s gap, so mutating `>` to `>=`
  // flipped the exact-boundary point with every test still green. The margin
  // is 10 s, and at exactly 10 s the answer must still be false — starting a
  // PUT there is starting one that arrives after its own signature dies.
  const expires = "2026-08-23T10:15:00.000Z";
  expect(isPresignUsable(expires, Date.parse(expires) - 10_000)).toBe(false);
  expect(isPresignUsable(expires, Date.parse(expires) - 10_001)).toBe(true);
});

test("an unparseable expiry is treated as unusable, not as valid forever", () => {
  expect(isPresignUsable("not a date", Date.now())).toBe(false);
});

test("the poll backoff climbs and then holds at the cap", () => {
  expect(nextPollDelay(0)).toBe(500);
  expect(nextPollDelay(1)).toBe(1000);
  expect(nextPollDelay(2)).toBe(2000);
  expect(nextPollDelay(3)).toBe(3000);
  expect(nextPollDelay(50)).toBe(3000);
});

test("the poll backoff never returns zero for a negative attempt", () => {
  // Defensive: a caller counting down instead of up would otherwise spin.
  expect(nextPollDelay(-1)).toBe(500);
});
