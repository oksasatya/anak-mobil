/**
 * The vehicle cascade, as pure functions over a plain object.
 *
 * Separated from `draft.ts` for two reasons, and the second one is why it is a
 * file rather than a section.
 *
 * The rules are worth testing on their own: choosing a different brand has to
 * invalidate everything below it, and re-choosing the SAME brand has to clear
 * nothing. On the old six-step wizard a stale generation under a fresh brand
 * was invisible until you navigated forward. On the single screen it sits in
 * view, two rows below a brand that no longer contains it — and a vehicle saved
 * that way is the "confident answer about the wrong car" the product rules
 * exist to prevent.
 *
 * And `draft.ts` cannot be imported by a test at all. It reaches
 * `react-native-mmkv` at module load, so `session.test.ts` fakes the whole
 * specifier — and `mock.module` replaces a specifier for the entire process,
 * so any other test importing `draft.ts` gets that stub instead of the store.
 * Nothing mocks this file, so nothing has to be mocked to test it.
 */

export interface Choice {
  readonly id: string;
  readonly name: string;
}

export interface GenerationChoice extends Choice {
  readonly yearStart: number;
  readonly yearEnd: number | null;
  readonly years: string;
}

export interface VehicleChoices {
  readonly brand: Choice | null;
  readonly model: Choice | null;
  readonly generation: GenerationChoice | null;
  readonly year: number | null;
  readonly variant: Choice | null;
  /** Distinct from `variant === null`: "not chosen yet" cannot save, "skipped" can. */
  readonly variantSkipped: boolean;
}

export const NO_CHOICES: VehicleChoices = {
  brand: null,
  model: null,
  generation: null,
  year: null,
  variant: null,
  variantSkipped: false,
};

/**
 * Every level below the brand, cleared.
 *
 * Named rather than repeated inline because the three `with*` functions below
 * clear overlapping suffixes of the same list, and a hand-written subset is how
 * one of them ends up forgetting `variantSkipped`.
 */
const BELOW_BRAND = {
  model: null,
  generation: null,
  year: null,
  variant: null,
  variantSkipped: false,
} as const;

/**
 * A Civic generation under Toyota is not a thing, so a changed brand
 * invalidates the four rows under it.
 *
 * The unchanged-id guard mattered on the wizard because revisiting a step had
 * to clear nothing. It matters MORE on one screen: every row is a sheet you can
 * reopen, and confirming the brand you already had must not wipe the rest of
 * the form. Without it, tapping a select just to read it costs four choices.
 */
export function withBrand(choices: VehicleChoices, brand: Choice): VehicleChoices {
  if (choices.brand?.id === brand.id) return choices;
  return { ...choices, brand, ...BELOW_BRAND };
}

export function withModel(choices: VehicleChoices, model: Choice): VehicleChoices {
  if (choices.model?.id === model.id) return choices;
  const { model: _dropped, ...below } = BELOW_BRAND;
  return { ...choices, model, ...below };
}

export function withGeneration(
  choices: VehicleChoices,
  generation: GenerationChoice,
): VehicleChoices {
  if (choices.generation?.id === generation.id) return choices;
  // Year is cleared because the new generation's range may not contain it.
  // Variant is cleared because variants hang off the generation.
  return { ...choices, generation, year: null, variant: null, variantSkipped: false };
}

/**
 * Year does NOT cascade: `/catalog/generations/{id}/variants` is keyed by the
 * generation alone, so the variant list does not depend on the year. Clearing
 * the variant here would cost a choice for changing a field it never used.
 */
export function withYear(choices: VehicleChoices, year: number): VehicleChoices {
  return { ...choices, year };
}

export function withVariant(choices: VehicleChoices, variant: Choice): VehicleChoices {
  return { ...choices, variant, variantSkipped: false };
}

export function withVariantSkipped(choices: VehicleChoices): VehicleChoices {
  return { ...choices, variant: null, variantSkipped: true };
}

/**
 * Whether the form has everything `POST /vehicles` needs.
 *
 * The photo is absent on purpose. It is not a required choice — AM-113's
 * technical note authorises a vehicle without one, which then shows a neutral
 * placeholder rather than a stand-in car that could mislead.
 *
 * The variant has two ways to pass, which is why `variantSkipped` is a stored
 * field rather than something inferred: "not chosen yet" and "deliberately
 * skipped" are both a null variant, and only the second may save (AM-113 AC3).
 */
export function canSave(choices: VehicleChoices): boolean {
  return (
    choices.brand !== null &&
    choices.model !== null &&
    choices.generation !== null &&
    choices.year !== null &&
    (choices.variant !== null || choices.variantSkipped)
  );
}
