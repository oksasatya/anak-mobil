/// <reference types="bun-types" />
/**
 * The vehicle cascade in `features/onboarding/cascade.ts`.
 *
 * Why this exists now: the six-step wizard became one screen, so a stale
 * generation under a freshly-chosen brand went from invisible-until-you-
 * navigate to sitting in view, two rows below a brand that no longer contains
 * it. A vehicle saved that way is the "confident answer about the wrong car"
 * the product rules exist to prevent, so the invalidation earns a net that
 * fails before a screenshot would.
 *
 * Nothing is mocked, and that is the point of `cascade.ts` being its own file.
 * `draft.ts` cannot be imported by a test at all — it reaches
 * `react-native-mmkv` at module load, so `session.test.ts` fakes that whole
 * specifier, and `mock.module` replaces a specifier for the entire process. A
 * first version of this file imported `draft.ts` and passed alone, then failed
 * ten tests in the full suite against that stub.
 *
 * NOT covered here, stated rather than implied: `draft.ts`'s own wiring —
 * persistence, the version bump, and `adoptUser` discarding another account's
 * draft. Reaching it means mocking mmkv in a process where another file has
 * already replaced the module, which costs more than the five lines are worth.
 */
import { expect, test } from "bun:test";

import {
  canSave,
  NO_CHOICES,
  withBrand,
  withGeneration,
  withModel,
  withVariant,
  withVariantSkipped,
  withYear,
  type VehicleChoices,
} from "@/features/onboarding/cascade";

const TOYOTA = { id: "brand-toyota", name: "Toyota" };
const HONDA = { id: "brand-honda", name: "Honda" };
const AVANZA = { id: "model-avanza", name: "Avanza" };
const GEN = {
  id: "gen-avanza-3",
  name: "W100",
  yearStart: 2021,
  yearEnd: null,
  years: "2021–sekarang",
};
const VARIANT = { id: "variant-15g", name: "1.5 G CVT" };

/** Every choice made — the only state `canSave` accepts. */
function complete(): VehicleChoices {
  let choices = withBrand(NO_CHOICES, TOYOTA);
  choices = withModel(choices, AVANZA);
  choices = withGeneration(choices, GEN);
  choices = withYear(choices, 2023);
  return withVariant(choices, VARIANT);
}

test("a complete set of choices may be saved", () => {
  expect(canSave(complete())).toBe(true);
});

test("choosing a different brand clears every level below it", () => {
  const after = withBrand(complete(), HONDA);

  expect(after.brand).toEqual(HONDA);
  expect(after.model).toBeNull();
  expect(after.generation).toBeNull();
  expect(after.year).toBeNull();
  expect(after.variant).toBeNull();
  expect(after.variantSkipped).toBe(false);
  expect(canSave(after)).toBe(false);
});

test("re-choosing the SAME brand clears nothing", () => {
  // A different object with the same id — what reopening the sheet and
  // confirming produces, since the option list is rebuilt from the query.
  const after = withBrand(complete(), { ...TOYOTA });

  expect(after.model).toEqual(AVANZA);
  expect(after.year).toBe(2023);
  expect(canSave(after)).toBe(true);
});

test("choosing a different model clears the generation, year, and variant", () => {
  const after = withModel(complete(), { id: "model-rush", name: "Rush" });

  expect(after.brand).toEqual(TOYOTA);
  expect(after.generation).toBeNull();
  expect(after.year).toBeNull();
  expect(after.variant).toBeNull();
  expect(after.variantSkipped).toBe(false);
});

test("re-choosing the same model clears nothing", () => {
  const after = withModel(complete(), { ...AVANZA });
  expect(canSave(after)).toBe(true);
});

test("choosing a different generation clears the year and variant, keeping the model", () => {
  const after = withGeneration(complete(), {
    ...GEN,
    id: "gen-avanza-2",
    yearStart: 2011,
    yearEnd: 2021,
  });

  expect(after.model).toEqual(AVANZA);
  expect(after.year).toBeNull();
  expect(after.variant).toBeNull();
  expect(after.variantSkipped).toBe(false);
});

test("year does NOT cascade — the variant list is keyed by the generation alone", () => {
  const after = withYear(complete(), 2022);

  // The assertion that matters: had `withYear` been given a cascade to match
  // its siblings, this variant would be null and someone would lose a choice
  // for changing a field it never depended on.
  expect(after.variant).toEqual(VARIANT);
  expect(after.year).toBe(2022);
  expect(canSave(after)).toBe(true);
});

test("canSave stays false until every required choice is made", () => {
  let choices = NO_CHOICES;
  expect(canSave(choices)).toBe(false);

  choices = withBrand(choices, TOYOTA);
  expect(canSave(choices)).toBe(false);

  choices = withModel(choices, AVANZA);
  expect(canSave(choices)).toBe(false);

  choices = withGeneration(choices, GEN);
  expect(canSave(choices)).toBe(false);

  choices = withYear(choices, 2023);
  // Still false: the variant is the last gate, and it has two ways to pass.
  expect(canSave(choices)).toBe(false);

  expect(canSave(withVariant(choices, VARIANT))).toBe(true);
});

test("skipping the variant satisfies the last gate — AM-113 AC3", () => {
  let choices = withBrand(NO_CHOICES, TOYOTA);
  choices = withModel(choices, AVANZA);
  choices = withGeneration(choices, GEN);
  choices = withYear(choices, 2023);
  expect(canSave(choices)).toBe(false);

  const after = withVariantSkipped(choices);

  expect(after.variant).toBeNull();
  // "not chosen yet" and "skipped" are both a null variant, and only one of
  // them may save. That distinction is the whole reason the flag exists.
  expect(after.variantSkipped).toBe(true);
  expect(canSave(after)).toBe(true);
});

test("picking a variant after skipping clears the skip", () => {
  const skipped = withVariantSkipped(complete());
  expect(skipped.variantSkipped).toBe(true);

  expect(withVariant(skipped, VARIANT).variantSkipped).toBe(false);
});

test("a skipped variant does not survive a changed generation", () => {
  // The dangerous combination: skip the variant, then change the generation.
  // If `variantSkipped` outlived the generation it was skipped under, the form
  // would still be saveable while the row above it had moved.
  const after = withGeneration(withVariantSkipped(complete()), {
    ...GEN,
    id: "gen-other",
  });

  expect(after.variantSkipped).toBe(false);
  expect(canSave(after)).toBe(false);
});

test("the choice functions never mutate what they are given", () => {
  const before = complete();
  const snapshot = JSON.stringify(before);

  withBrand(before, HONDA);
  withModel(before, { id: "model-rush", name: "Rush" });
  withGeneration(before, { ...GEN, id: "gen-other" });
  withYear(before, 1999);
  withVariantSkipped(before);

  expect(JSON.stringify(before)).toBe(snapshot);
});
