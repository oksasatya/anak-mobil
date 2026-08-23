import type Ionicons from "@expo/vector-icons/Ionicons";

import type { ServiceCategory, ServiceRecord } from "./types";

/**
 * A service record, turned into a row a person can scan.
 *
 * Pure, and free of anything React Native at runtime — the Ionicons import
 * above is TYPE-ONLY, which is what lets `bun test` import this file.
 * `features/shell/addActions.ts` does the same thing for the same reason.
 */

type IconName = keyof (typeof Ionicons)["glyphMap"];

/**
 * What each category is called in the product.
 *
 * Workshop Indonesian, not a literal translation of the enum: an owner books
 * "servis kaki-kaki", never "servis suspensi", and asks for "tune up" in
 * English because that is what the invoice says. The keys are the wire values
 * and the Record is exhaustive, so adding a category to the API fails this
 * file to compile rather than rendering a raw `engine_oil` to somebody.
 */
export const CATEGORY_LABEL: Readonly<Record<ServiceCategory, string>> = {
  engine_oil: "Ganti Oli Mesin",
  transmission_oil: "Ganti Oli Transmisi",
  brakes: "Servis Rem",
  suspension: "Servis Kaki-kaki",
  tune_up: "Tune Up",
  air_conditioning: "Servis AC",
  electrical: "Kelistrikan",
  bodywork: "Bodi & Cat",
  other: "Servis Lainnya",
};

/**
 * One glyph per category, all from Ionicons' outline set.
 *
 * One family and one weight throughout: a row mixing filled and outline marks
 * reads as two different lists. Decorative in every mount — the label beside
 * each is what a screen reader announces.
 */
export const CATEGORY_ICON: Readonly<Record<ServiceCategory, IconName>> = {
  engine_oil: "water-outline",
  transmission_oil: "cog-outline",
  brakes: "disc-outline",
  suspension: "car-sport-outline",
  tune_up: "build-outline",
  air_conditioning: "snow-outline",
  electrical: "flash-outline",
  bodywork: "color-fill-outline",
  other: "construct-outline",
};

/**
 * The second line of an activity row — what was actually done.
 *
 * Parts first because they are the specific answer ("Oli, Filter Oli"), the
 * workshop name second because it is the next most useful, and null when
 * neither was recorded. A row with nothing to add renders one line rather
 * than a placeholder dash.
 */
export function activityDetail(record: ServiceRecord): string | null {
  if (record.parts_replaced.length > 0) return record.parts_replaced.join(", ");
  return record.garage_name;
}

/**
 * How far the car has been driven since its newest service.
 *
 * Null unless BOTH readings exist — `odometer_km` is null on a car with no
 * recorded mileage, and `mileage_km` is optional on every service record.
 * Also null when the subtraction comes out negative, which means the service
 * carries a reading higher than the odometer rollup; that is a data problem,
 * and "-400 km sejak servis" is not the way to report one.
 */
export function kmSinceService(
  odometerKm: number | null | undefined,
  serviceKm: number | null | undefined,
): number | null {
  if (odometerKm === null || odometerKm === undefined) return null;
  if (serviceKm === null || serviceKm === undefined) return null;
  const travelled = odometerKm - serviceKm;
  return travelled >= 0 ? travelled : null;
}
